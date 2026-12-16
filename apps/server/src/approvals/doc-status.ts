import { createHash } from 'node:crypto';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { Approval, Flow, FlowEvent } from '@sdlc/core';
import type { FlowStore } from '../state/index.js';
import type { DocStoreProvider } from '../adapters/doc-store-provider.js';
import { isNoOpDocStoreAdapter } from '../adapters/doc-store-provider.js';

/**
 * Estado del documento en Drive después de aprobar (RFC aprobacion-de-fases, historia A5).
 *
 * La aprobación vale desde que se registra: Drive es sólo la cara visible. Por eso la
 * actualización corre aparte, con reintentos, y si se agotan queda `failed` en el log
 * de eventos (y en `get_flow_state`) sin tocar la aprobación.
 */

/** Esperas entre intentos: 5 intentos, de 1 s a 1 min. */
export const DOC_STATUS_BACKOFF_MS = [1_000, 5_000, 20_000, 60_000] as const;
export const DOC_STATUS_ATTEMPTS = DOC_STATUS_BACKOFF_MS.length + 1;

export type DocStatus = 'updated' | 'failed';

export interface DocStatusPayload {
  artifact: 'prd' | 'rfc' | 'acceptance_criteria';
  sha256: string;
  status: DocStatus;
  attempts: number;
  error?: string;
  /**
   * sha256 del markdown que el server publicó con el sello (sólo con `updated`).
   * `verify_artifact` lo acepta como "el documento aprobado, sellado" (issue #295).
   */
  published_sha256?: string;
  /** Por qué no se registró `published_sha256` aunque el sello se aplicó. */
  unverified_reason?: 'content_changed';
}

/** `Aprobado por X el AAAA-MM-DD`, con la fecha de la aprobación (UTC). */
export function approvedLabel(approval: Pick<Approval, 'approved_by' | 'approved_at'>): string {
  return `Aprobado por ${approval.approved_by} el ${approval.approved_at.slice(0, 10)}`;
}

const TABLE_ROW = /^\|[ \t]*Estado[ \t]*\|[^\n]*\|[ \t]*$/m;
const LINE = /^(\*\*Estado:\*\*|Estado:)[^\n]*$/m;
const H1 = /^# [^\n]*$/m;

/**
 * Reescribe el estado del documento: la fila `| Estado | … |` del PRD o la línea
 * `**Estado:** …` del RFC (la primera que aparezca). Si no encuentra ninguna, agrega
 * la línea debajo del título, o al inicio si no hay título.
 */
export function rewriteEstado(markdown: string, label: string): string {
  if (TABLE_ROW.test(markdown)) return markdown.replace(TABLE_ROW, () => `| Estado | ${label} |`);
  if (LINE.test(markdown)) return markdown.replace(LINE, (_m, head: string) => `${head} ${label}`);
  const line = `**Estado:** ${label}`;
  const h1 = H1.exec(markdown);
  if (h1) {
    const end = h1.index + h1[0].length;
    return `${markdown.slice(0, end)}\n\n${line}\n${markdown.slice(end)}`;
  }
  return `${line}\n\n${markdown}`;
}

export interface UpdateDocStatusDeps {
  store: FlowStore;
  docs: DocStoreProvider;
  /** Contexto con el que se resuelve la credencial del doc store del workspace. */
  ctx: TenantCtx;
  sleep?: (ms: number) => Promise<void>;
  log?: { info(o: object, msg: string): void; warn(o: object, msg: string): void };
}

/**
 * Lleva el estado `Aprobado por X el Y` al documento del artefacto aprobado: lee el
 * `.md` publicado, reescribe la línea Estado y lo vuelve a publicar en el mismo lugar
 * (el adapter hace upsert por nombre, así que el id del documento no cambia).
 *
 * Devuelve el payload del `doc.status.updated` emitido, o `undefined` si no había nada
 * que actualizar (sin doc store, criterios de aceptación, o un artefacto sin documento).
 */
export async function updateDocStatus(
  deps: UpdateDocStatusDeps,
  flowId: string,
  approval: Approval,
): Promise<DocStatusPayload | undefined> {
  const artifact = approval.artifact;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  let lastError = '';
  // Hash del sello que un intento anterior ya publicó con contenido aprobado: si el intento falló
  // después de publicar (p. ej. al emitir el evento), el reintento lee ese sello y no es una edición.
  let sealedSha: string | undefined;
  for (let attempt = 1; attempt <= DOC_STATUS_ATTEMPTS; attempt++) {
    try {
      const flow = await deps.store.getFlow(flowId);
      // Historial de un workspace unido: no se publica nada sobre su documento.
      if (!flow || flow.merged_from) return undefined;
      // El documento de los criterios es el "Backlog" del borrador.
      const ref =
        artifact === 'prd'
          ? flow.prd_ref
          : artifact === 'rfc'
            ? flow.rfc_ref
            : flow.backlog_draft
              ? { ...flow.backlog_draft.doc_ref, sha256: flow.backlog_draft.sha256 }
              : undefined;
      // Se reenvió el documento mientras tanto: la aprobación ya no es la vigente y el
      // documento nuevo tiene que mostrar su propio estado, no éste.
      if (!ref?.external_id || ref.sha256 !== approval.sha256) return undefined;
      const { primary: ds, secondaries } = await deps.docs.resolve(deps.ctx, flow);
      if (isNoOpDocStoreAdapter(ds)) return undefined;

      const title = `${artifact === 'prd' ? 'PRD' : artifact === 'rfc' ? 'RFC' : 'Backlog'}: ${flow.title}`;
      const doc_kind = artifact === 'acceptance_criteria' ? ('backlog' as const) : artifact;
      const label = approvedLabel(approval);
      const { markdown } = await ds.fetch(ref.external_id, deps.ctx);
      const sealed = rewriteEstado(markdown, label);
      // Sólo se ancla el sello si lo que había en el doc store es exactamente lo aprobado:
      // si alguien lo editó entre el submit y la aprobación (o durante los reintentos),
      // sellarlo no lo "blanquea" para verify_artifact.
      const fetchedSha = sha256Of(markdown);
      const approvedContent = fetchedSha === approval.sha256 || (sealedSha !== undefined && fetchedSha === sealedSha);
      if (!approvedContent) {
        deps.log?.warn(
          { evt: 'doc.status.content_changed', flow_id: flowId, artifact },
          'the published document differs from the approved sha256; the seal is not anchored',
        );
      }
      if (approvedContent) sealedSha = sha256Of(sealed);
      await ds.publish(
        {
          title,
          markdown: sealed,
          doc_kind,
          flow_folder: flow.slug,
          folder_path: folderOf(flow),
        },
        deps.ctx,
      );
      // El estado también va a cada destino secundario que ya tiene la copia. Es
      // best-effort: la aprobación vale sobre el sha256 y el principal ya quedó.
      for (const sec of secondaries) {
        const mirror = ref.mirrors?.find((m) => m.store_kind === sec.kind && m.status === 'published');
        if (!mirror?.external_id) continue;
        try {
          const { markdown: md } = await sec.fetch(mirror.external_id, deps.ctx);
          await sec.publish(
            { title, markdown: rewriteEstado(md, label), doc_kind, flow_folder: flow.slug, folder_path: folderOf(flow) },
            deps.ctx,
          );
        } catch (err) {
          deps.log?.warn(
            { evt: 'doc.status.mirror_failed', flow_id: flowId, artifact, store_kind: sec.kind, error: err instanceof Error ? err.message : String(err) },
            'doc status update failed on a secondary store',
          );
        }
      }
      return await emit(deps, flowId, {
        artifact,
        sha256: approval.sha256,
        status: 'updated',
        attempts: attempt,
        ...(approvedContent
          ? { published_sha256: sha256Of(sealed) }
          : { unverified_reason: 'content_changed' as const }),
      });
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      deps.log?.warn({ evt: 'doc.status.retry', flow_id: flowId, artifact, attempt, error: lastError }, 'doc status update failed');
      const wait = DOC_STATUS_BACKOFF_MS[attempt - 1];
      if (wait !== undefined) await sleep(wait);
    }
  }
  return emit(deps, flowId, {
    artifact,
    sha256: approval.sha256,
    status: 'failed',
    attempts: DOC_STATUS_ATTEMPTS,
    error: lastError.slice(0, 300),
  });
}

function sha256Of(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function folderOf(flow: Flow): string[] {
  return flow.doc_folder_path ?? [flow.project];
}

async function emit(deps: UpdateDocStatusDeps, flowId: string, payload: DocStatusPayload): Promise<DocStatusPayload> {
  await deps.store.appendEvent({
    flow_id: flowId,
    type: 'doc.status.updated',
    actor: 'sdlc-server',
    payload: { ...payload },
  });
  deps.log?.info({ evt: 'doc.status.updated', flow_id: flowId, ...payload }, 'doc status updated');
  return payload;
}

/** El último estado del documento de cada artefacto, para la versión (sha256) dada. */
export function docStatusOf(
  events: FlowEvent[],
  artifact: string,
  sha256: string,
): { status: DocStatus; attempts: number; at: string; error?: string; published_sha256?: string } | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type !== 'doc.status.updated') continue;
    const p = e.payload as Partial<DocStatusPayload>;
    if (p.artifact !== artifact || p.sha256 !== sha256 || !p.status) continue;
    return {
      status: p.status,
      attempts: p.attempts ?? 0,
      at: e.ts,
      ...(p.error ? { error: p.error } : {}),
      ...(p.published_sha256 ? { published_sha256: p.published_sha256 } : {}),
    };
  }
  return undefined;
}
