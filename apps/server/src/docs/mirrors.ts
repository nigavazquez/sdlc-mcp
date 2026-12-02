import { metrics } from '@opentelemetry/api';
import type { DocPublishInput, DocRef, DocStoreAdapter, TenantCtx } from '@sdlc/adapters-contracts';
import type { ArtifactMirror, Flow } from '@sdlc/core';
import { DOC_STATUS_ATTEMPTS, DOC_STATUS_BACKOFF_MS } from '../approvals/doc-status.js';
import type { FlowStore } from '../state/index.js';

/**
 * Documentos en varios destinos (RFC jira-y-flujo-configurable, "Documentos en varios
 * destinos"). El principal se publica de forma sincrónica en cada tool; acá vive lo del
 * resto: el primer intento de cada secundario, los reintentos con el backoff de
 * `doc-status.ts` en segundo plano, el registro en `ArtifactRef.mirrors`, los eventos
 * `doc.mirror.published|failed` y la métrica `doc_mirror_total{store_kind,result}`.
 */

export type MirrorDocKind = 'prd' | 'rfc' | 'change-note' | 'backlog' | 'adr';

/** Dónde del flow vive la referencia del documento. */
export type MirrorTarget =
  | { kind: 'prd' | 'rfc' | 'change-note' | 'backlog' }
  | { kind: 'adr'; index: number };

export interface DocMirrorMetrics {
  record(attrs: { store_kind: string; result: 'published' | 'failed' }): void;
}

const counter = metrics.getMeter('sdlc-mcp').createCounter('doc_mirror_total', {
  description: 'Publicaciones de documentos por destino y resultado',
});
const otelMetrics: DocMirrorMetrics = { record: (a) => counter.add(1, a) };
const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
let activeMetrics: DocMirrorMetrics = otelMetrics;
let sleepImpl: (ms: number) => Promise<void> = realSleep;

/** Sólo para tests: reemplaza la métrica y la espera del backoff. Sin argumentos restaura. */
export function setDocMirrorTestHooks(hooks: { metrics?: DocMirrorMetrics; sleep?: (ms: number) => Promise<void> } = {}): void {
  activeMetrics = hooks.metrics ?? otelMetrics;
  sleepImpl = hooks.sleep ?? realSleep;
}

/** Cuenta la publicación en el destino principal (los secundarios cuentan acá adentro). */
export function recordPrimaryPublish(store_kind: string, ok: boolean): void {
  activeMetrics.record({ store_kind, result: ok ? 'published' : 'failed' });
}

export interface MirrorRun {
  /** Estado tras el primer intento de cada secundario, para guardar en `ref.mirrors`. */
  mirrors: ArtifactMirror[];
  /** Arranca los reintentos en segundo plano. Llamar DESPUÉS de guardar la ref en el flow. */
  startRetries(): void;
}

export interface PublishSecondariesInput {
  store: FlowStore;
  flow: Flow;
  ctx: TenantCtx;
  secondaries: DocStoreAdapter[];
  publishInput: DocPublishInput;
  target: MirrorTarget;
  /** sha256 del documento publicado: un reenvío con otro contenido corta los reintentos. */
  sha256: string;
  log?: { info(o: object, msg: string): void; warn(o: object, msg: string): void };
}

function toMirror(kind: string, ref: DocRef | undefined, status: 'published' | 'failed'): ArtifactMirror {
  return {
    store_kind: kind,
    ...(ref?.url ? { url: ref.url } : {}),
    ...(ref?.id && ref.id !== 'noop' ? { external_id: ref.id } : {}),
    status,
  };
}

export async function publishToSecondaries(input: PublishSecondariesInput): Promise<MirrorRun> {
  const { secondaries, publishInput, ctx } = input;
  const docKind = publishInput.doc_kind as MirrorDocKind;
  const mirrors: ArtifactMirror[] = [];
  const pending: DocStoreAdapter[] = [];

  for (const ds of secondaries) {
    try {
      const ref = await ds.publish(publishInput, ctx);
      const m = toMirror(ds.kind, ref, 'published');
      mirrors.push(m);
      await settle(input, docKind, ds.kind, 'published', 1, m.url);
    } catch (err) {
      mirrors.push(toMirror(ds.kind, undefined, 'failed'));
      pending.push(ds);
      input.log?.warn(
        { evt: 'doc.mirror', doc_kind: docKind, store_kind: ds.kind, attempt: 1, error: err instanceof Error ? err.message : String(err) },
        'doc mirror failed',
      );
    }
  }

  return {
    mirrors,
    startRetries() {
      for (const ds of pending) {
        void retry(input, ds, docKind).catch((err: unknown) =>
          input.log?.warn({ evt: 'doc.mirror', store_kind: ds.kind, error: String(err) }, 'doc mirror retry crashed'),
        );
      }
    },
  };
}

async function retry(input: PublishSecondariesInput, ds: DocStoreAdapter, docKind: MirrorDocKind): Promise<void> {
  for (let attempt = 2; attempt <= DOC_STATUS_ATTEMPTS; attempt++) {
    await sleepImpl(DOC_STATUS_BACKOFF_MS[attempt - 2]!);
    if (!(await sigueVigente(input))) return;
    try {
      const ref = await ds.publish(input.publishInput, input.ctx);
      // El publish tardó: si el documento se reenvió mientras tanto, este resultado es viejo.
      // La comparación del sha vive adentro de patchMirror, en la misma lectura que el update.
      if (!(await patchMirror(input, toMirror(ds.kind, ref, 'published')))) return;
      await settle(input, docKind, ds.kind, 'published', attempt, ref.url);
      return;
    } catch (err) {
      input.log?.warn(
        { evt: 'doc.mirror', doc_kind: docKind, store_kind: ds.kind, attempt, error: err instanceof Error ? err.message : String(err) },
        'doc mirror failed',
      );
    }
  }
  await settle(input, docKind, ds.kind, 'failed', DOC_STATUS_ATTEMPTS, undefined);
}

async function settle(
  input: PublishSecondariesInput,
  docKind: MirrorDocKind,
  storeKind: string,
  result: 'published' | 'failed',
  attempts: number,
  url: string | undefined,
): Promise<void> {
  activeMetrics.record({ store_kind: storeKind, result });
  await input.store.appendEvent({
    flow_id: input.flow.flow_id,
    type: result === 'published' ? 'doc.mirror.published' : 'doc.mirror.failed',
    actor: 'sdlc-server',
    payload: { doc_kind: docKind, store_kind: storeKind, attempts, url: url ?? null },
  });
  input.log?.info(
    { evt: 'doc.mirror', doc_kind: docKind, store_kind: storeKind, result, attempts, flow_id: input.flow.flow_id },
    'doc mirror',
  );
}

function refOf(flow: Flow, t: MirrorTarget): { sha256?: string | undefined } | undefined {
  switch (t.kind) {
    case 'prd':
      return flow.prd_ref;
    case 'rfc':
      return flow.rfc_ref;
    case 'change-note':
      return flow.change_note_ref;
    case 'backlog':
      return flow.backlog_draft
        ? { ...flow.backlog_draft.doc_ref, sha256: flow.backlog_draft.sha256 }
        : undefined;
    case 'adr':
      return flow.adr_refs?.[t.index];
  }
}

/** El documento sigue siendo el que se publicó (no se reenvió con otro contenido). */
async function sigueVigente(input: PublishSecondariesInput): Promise<boolean> {
  const flow = await input.store.getFlow(input.flow.flow_id);
  if (!flow) return false;
  const ref = refOf(flow, input.target);
  if (!ref) return false;
  return input.target.kind === 'adr' ? true : ref.sha256 === input.sha256;
}

function upsert(list: ArtifactMirror[] | undefined, m: ArtifactMirror): ArtifactMirror[] {
  const rest = (list ?? []).filter((x) => x.store_kind !== m.store_kind);
  return [...rest, m];
}

/** Guarda el espejo sólo si el documento sigue siendo el publicado; devuelve si lo guardó. */
async function patchMirror(input: PublishSecondariesInput, m: ArtifactMirror): Promise<boolean> {
  const flow = await input.store.getFlow(input.flow.flow_id);
  if (!flow) return false;
  const t = input.target;
  const ref = refOf(flow, t);
  if (!ref || (t.kind !== 'adr' && ref.sha256 !== input.sha256)) return false;
  switch (t.kind) {
    case 'prd':
      await input.store.updateFlow(flow.flow_id, { prd_ref: { ...flow.prd_ref, mirrors: upsert(flow.prd_ref?.mirrors, m) } });
      return true;
    case 'rfc':
      await input.store.updateFlow(flow.flow_id, { rfc_ref: { ...flow.rfc_ref, mirrors: upsert(flow.rfc_ref?.mirrors, m) } });
      return true;
    case 'change-note':
      await input.store.updateFlow(flow.flow_id, {
        change_note_ref: { ...flow.change_note_ref, mirrors: upsert(flow.change_note_ref?.mirrors, m) },
      });
      return true;
    case 'backlog': {
      if (!flow.backlog_draft?.doc_ref) return false;
      const doc_ref = { ...flow.backlog_draft.doc_ref, mirrors: upsert(flow.backlog_draft.doc_ref.mirrors, m) };
      await input.store.updateFlow(flow.flow_id, { backlog_draft: { ...flow.backlog_draft, doc_ref } });
      return true;
    }
    case 'adr': {
      const refs = [...(flow.adr_refs ?? [])];
      const cur = refs[t.index];
      if (!cur) return false;
      refs[t.index] = { ...cur, mirrors: upsert(cur.mirrors, m) };
      await input.store.updateFlow(flow.flow_id, { adr_refs: refs });
      return true;
    }
  }
  return false;
}
