import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import Fastify from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DocPublishInput, DocRef, DocStoreAdapter, TenantCtx } from '@sdlc/adapters-contracts';
import type { Approval, Flow } from '@sdlc/core';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { InMemoryDirectoryStore } from '../src/oauth/directory-in-memory.js';
import { NoOpDocStoreAdapter, type DocStoreProvider, singleDocStore } from '../src/adapters/doc-store-provider.js';
import {
  DOC_STATUS_ATTEMPTS,
  DOC_STATUS_BACKOFF_MS,
  approvedLabel,
  rewriteEstado,
  updateDocStatus,
} from '../src/approvals/doc-status.js';
import { registerApprovalRoutes } from '../src/approvals/routes.js';
import { issueApprovalLink, hashApprovalToken } from '../src/approvals/links.js';
import { APPROVER_COOKIE, createApproverSession, csrfToken } from '../src/approvals/session.js';
import { makeGetFlowStateTool } from '../src/mcp/tools/get-flow-state.js';
import { approvalPolicyFrom } from '../src/approvals/policy.js';
import { seedFlowStatus } from './helpers/flow-status.js';
import { testCtx } from './helpers/tenant-ctx.js';

/**
 * Historia A5 (#70): el documento en Drive pasa a `Aprobado por X el Y`.
 * Seams: `rewriteEstado` (pura, contra los templates y documentos reales del repo),
 * `updateDocStatus` con un doc store falso que guarda por ruta como el de Drive, y la
 * página de aprobación con `app.inject`.
 */

const ROOT = resolve(__dirname, '../../..');
const read = (p: string) => readFileSync(resolve(ROOT, p), 'utf8');
const LABEL = 'Aprobado por pm@example.com el 2026-11-29';

describe('rewriteEstado', () => {
  it('PRD: reemplaza la fila de tabla Estado del template y no toca otras filas', () => {
    const prd = read('packages/catalog/templates/prd-template.md');
    const out = rewriteEstado(prd, LABEL);
    expect(out).toContain(`| Estado | ${LABEL} |`);
    expect(out).not.toContain('| Estado | Draft |');
    expect(out.split('\n').length).toBe(prd.split('\n').length);
  });

  it('PRD real: la fila Estado cambia y la fila de riesgos que menciona "Estado" no', () => {
    const prd = read('docs/prd/self-qa-single-member.md');
    const out = rewriteEstado(prd, LABEL);
    expect(out).toContain(`| Estado | ${LABEL} |`);
    expect(out).toContain('| M | H | Estado visible en el panel');
    expect(out.split('\n').filter((l, i) => l !== prd.split('\n')[i])).toHaveLength(1);
  });

  it('RFC: reemplaza la línea **Estado:** del template y de un RFC real', () => {
    for (const p of ['packages/catalog/templates/rfc-template.md', 'docs/rfc/self-qa-single-member.md']) {
      const rfc = read(p);
      const out = rewriteEstado(rfc, LABEL);
      expect(out).toContain(`**Estado:** ${LABEL}`);
      expect(out).not.toContain('**Estado:** draft');
      expect(out.split('\n').length).toBe(rfc.split('\n').length);
    }
  });

  it('la línea sin negrita (Estado: …) también', () => {
    expect(rewriteEstado('# RFC\n\nEstado: Draft\n\nCuerpo', LABEL)).toBe(`# RFC\n\nEstado: ${LABEL}\n\nCuerpo`);
  });

  it('sin línea Estado: la agrega debajo del título, o al inicio si no hay título', () => {
    expect(rewriteEstado('# Mi PRD\n\nCuerpo', LABEL)).toBe(`# Mi PRD\n\n**Estado:** ${LABEL}\n\n\nCuerpo`);
    expect(rewriteEstado('Cuerpo', LABEL)).toBe(`**Estado:** ${LABEL}\n\nCuerpo`);
  });

  it('el texto del label usa el email y la fecha de la aprobación', () => {
    expect(approvedLabel({ approved_by: 'pm@example.com', approved_at: '2026-11-29T12:34:56.000Z' })).toBe(LABEL);
  });
});

/** Doc store falso con la misma semántica que Drive: upsert por carpeta + tipo, id estable. */
class FakeDriveDocStore implements DocStoreAdapter {
  readonly kind = 'google-drive' as const;
  readonly files = new Map<string, { id: string; markdown: string }>();
  publishes: DocPublishInput[] = [];
  failures = 0;
  private seq = 0;

  private keyOf(i: DocPublishInput) {
    return [...(i.folder_path ?? []), i.flow_folder, i.doc_kind].join('/');
  }

  async publish(input: DocPublishInput): Promise<DocRef> {
    if (this.failures > 0) {
      this.failures--;
      throw new Error('drive 503');
    }
    this.publishes.push(input);
    const key = this.keyOf(input);
    const prev = this.files.get(key);
    const id = prev?.id ?? `md-${++this.seq}`;
    this.files.set(key, { id, markdown: input.markdown });
    return { id, url: `https://docs.example.com/${id}`, gdoc_id: `g-${id}` };
  }

  async fetch(id: string): Promise<{ markdown: string; version: string }> {
    for (const f of this.files.values()) if (f.id === id) return { markdown: f.markdown, version: id };
    throw new Error(`no existe ${id}`);
  }
}

const PRD = read('packages/catalog/templates/prd-template.md');
const RFC = read('packages/catalog/templates/rfc-template.md');
const SHA = 'a'.repeat(64);
const ctx: TenantCtx = testCtx({ tenantId: 't1', userId: 'pm@example.com', roles: ['product-manager'], workspaces: ['p1'] });

describe('updateDocStatus', () => {
  let store: InMemoryFlowStore;
  let drive: FakeDriveDocStore;
  let docs: DocStoreProvider;
  let flow: Flow;
  let sleeps: number[];
  const sleep = async (ms: number) => {
    sleeps.push(ms);
  };

  async function publicar(kind: 'prd' | 'rfc', markdown: string) {
    const ref = await drive.publish({ title: 'x', markdown, doc_kind: kind, flow_folder: 'mi-flow', folder_path: ['nigav', 'p1'] });
    drive.publishes = [];
    const field = kind === 'prd' ? 'prd_ref' : 'rfc_ref';
    flow = await store.updateFlow(flow.flow_id, {
      doc_folder_path: ['nigav', 'p1'],
      [field]: { sha256: SHA, external_id: ref.id, gdoc_id: ref.gdoc_id, url: ref.url },
    });
    return ref;
  }

  async function aprobar(artifact: 'prd' | 'rfc'): Promise<Approval> {
    return store.recordApproval({
      tenant_id: 't1', flow_id: flow.flow_id, artifact, sha256: SHA,
      approved_by: 'pm@example.com', approver_roles: ['product-manager'], self_signed: false,
    });
  }

  beforeEach(async () => {
    store = new InMemoryFlowStore();
    drive = new FakeDriveDocStore();
    docs = { resolve: async () => singleDocStore(drive) };
    sleeps = [];
    flow = await store.createFlow({ tenant_id: 't1', project: 'p1', slug: 'mi-flow', title: 'Mi flow' });
  });

  it('GIVEN una aprobación del PRD WHEN corre THEN el documento muestra Aprobado por X el Y en el mismo id', async () => {
    const ref = await publicar('prd', PRD);
    const approval = await aprobar('prd');
    const r = await updateDocStatus({ store, docs, ctx, sleep }, flow.flow_id, approval);
    expect(r).toMatchObject({ artifact: 'prd', status: 'updated', attempts: 1 });

    expect(drive.publishes).toHaveLength(1);
    expect(drive.publishes[0]).toMatchObject({ doc_kind: 'prd', flow_folder: 'mi-flow', folder_path: ['nigav', 'p1'] });
    expect(drive.files.size).toBe(1);
    const doc = await drive.fetch(ref.id);
    expect(doc.markdown).toContain(`| Estado | ${approvedLabel(approval)} |`);
    // El flow no se toca: el sha256 aprobado sigue siendo el del flow.
    expect((await store.getFlow(flow.flow_id))!.prd_ref).toMatchObject({ sha256: SHA, external_id: ref.id });
  });

  it('con el RFC reescribe la línea **Estado:**', async () => {
    const ref = await publicar('rfc', RFC);
    const approval = await aprobar('rfc');
    await updateDocStatus({ store, docs, ctx, sleep }, flow.flow_id, approval);
    expect((await drive.fetch(ref.id)).markdown).toContain(`**Estado:** ${approvedLabel(approval)}`);
  });

  it('Drive falla un par de veces: reintenta con backoff y termina updated', async () => {
    await publicar('prd', PRD);
    drive.failures = 2;
    const r = await updateDocStatus({ store, docs, ctx, sleep }, flow.flow_id, await aprobar('prd'));
    expect(r).toMatchObject({ status: 'updated', attempts: 3 });
    expect(sleeps).toEqual([1_000, 5_000]);
  });

  it('un reintento tras publicar el sello no marca content_changed ni pierde published_sha256 (#475)', async () => {
    const real = createHash('sha256').update(PRD, 'utf8').digest('hex');
    const ref = await drive.publish({ title: 'x', markdown: PRD, doc_kind: 'prd', flow_folder: 'mi-flow', folder_path: ['nigav', 'p1'] });
    flow = await store.updateFlow(flow.flow_id, {
      doc_folder_path: ['nigav', 'p1'],
      prd_ref: { sha256: real, external_id: ref.id, gdoc_id: ref.gdoc_id, url: ref.url },
    });
    const approval = await store.recordApproval({
      tenant_id: 't1', flow_id: flow.flow_id, artifact: 'prd', sha256: real,
      approved_by: 'pm@example.com', approver_roles: ['product-manager'], self_signed: false,
    });
    // El primer intento publica el sello y falla al emitir el evento: el reintento lee el sello.
    vi.spyOn(store, 'appendEvent').mockRejectedValueOnce(new Error('db down'));
    const warn = vi.fn();
    const r = await updateDocStatus({ store, docs, ctx, sleep, log: { info: () => {}, warn } }, flow.flow_id, approval);
    expect(r).toMatchObject({ status: 'updated', attempts: 2 });
    expect(r!.unverified_reason).toBeUndefined();
    const sealed = (await drive.fetch(ref.id)).markdown;
    expect(r!.published_sha256).toBe(createHash('sha256').update(sealed, 'utf8').digest('hex'));
    expect(warn.mock.calls.some(([o]) => (o as { evt?: string }).evt === 'doc.status.content_changed')).toBe(false);
  });

  it('GIVEN Drive falla WHEN se agotan los 5 reintentos THEN get_flow_state muestra failed y la aprobación sigue vigente', async () => {
    await publicar('prd', PRD);
    await seedFlowStatus(store, flow.flow_id, { status: 'prd_ready', current_phase: 'rfc' });
    drive.failures = 99;
    const r = await updateDocStatus({ store, docs, ctx, sleep }, flow.flow_id, await aprobar('prd'));
    expect(DOC_STATUS_ATTEMPTS).toBe(5);
    expect(r).toMatchObject({ status: 'failed', attempts: 5, error: 'drive 503' });
    expect(sleeps).toEqual([...DOC_STATUS_BACKOFF_MS]);
    expect(Math.min(...sleeps)).toBe(1_000);
    expect(Math.max(...sleeps)).toBe(60_000);

    const s = (await makeGetFlowStateTool(store, undefined, approvalPolicyFrom(['p1'])).handler({ flow_id: flow.flow_id }, ctx)) as {
      data: { flow: Flow; approvals: Record<string, { approved_by: string; doc_status: { status: string; attempts: number } | null }>; pending_approval: unknown };
    };
    expect(s.data.approvals.prd).toMatchObject({ approved_by: 'pm@example.com', doc_status: { status: 'failed', attempts: 5 } });
    expect(s.data.pending_approval).toBeNull();
    expect(s.data.flow.status).toBe('prd_ready');
  });

  it('get_flow_state muestra doc_status updated, y null antes de correr', async () => {
    await publicar('prd', PRD);
    const approval = await aprobar('prd');
    const gs = makeGetFlowStateTool(store, undefined, approvalPolicyFrom(['p1']));
    type S = { data: { approvals: Record<string, { doc_status: unknown }> } };
    expect(((await gs.handler({ flow_id: flow.flow_id }, ctx)) as S).data.approvals.prd!.doc_status).toBeNull();
    await updateDocStatus({ store, docs, ctx, sleep }, flow.flow_id, approval);
    expect(((await gs.handler({ flow_id: flow.flow_id }, ctx)) as S).data.approvals.prd!.doc_status).toMatchObject({ status: 'updated', attempts: 1 });
  });

  it('si el documento se reenvió mientras tanto, no pisa la versión nueva', async () => {
    await publicar('prd', PRD);
    const approval = await aprobar('prd');
    await store.updateFlow(flow.flow_id, { prd_ref: { ...flow.prd_ref!, sha256: 'b'.repeat(64) } });
    expect(await updateDocStatus({ store, docs, ctx, sleep }, flow.flow_id, approval)).toBeUndefined();
    expect(drive.publishes).toEqual([]);
  });

  it('un flow archivado (merged_from) no publica nada sobre su documento ni deja eventos', async () => {
    const ref = await publicar('prd', PRD);
    const approval = await aprobar('prd');
    store.archiveFlow(flow.flow_id, 'p1', 'nuevo');
    expect(await updateDocStatus({ store, docs, ctx, sleep }, flow.flow_id, approval)).toBeUndefined();
    expect(drive.publishes).toEqual([]);
    expect((await drive.fetch(ref.id)).markdown).not.toContain('Aprobado por');
    expect((await store.listEvents(flow.flow_id)).some((e) => e.type === 'doc.status.updated')).toBe(false);
  });

  it('sin doc store configurado o para criterios de aceptación no hace nada', async () => {
    await publicar('prd', PRD);
    const noop: DocStoreProvider = { resolve: async () => singleDocStore(new NoOpDocStoreAdapter()) };
    expect(await updateDocStatus({ store, docs: noop, ctx, sleep }, flow.flow_id, await aprobar('prd'))).toBeUndefined();
    const ac = { ...(await aprobar('prd')), artifact: 'acceptance_criteria' as const };
    expect(await updateDocStatus({ store, docs, ctx, sleep }, flow.flow_id, ac)).toBeUndefined();
    expect(drive.publishes).toEqual([]);
    expect((await store.listEvents(flow.flow_id)).some((e) => e.type === 'doc.status.updated')).toBe(false);
  });
});

describe('la página de aprobación actualiza el documento', () => {
  const SECRET = 's'.repeat(64);
  const PM = 'pm@example.com';

  it('POST que aprueba dispara la actualización con la credencial del workspace y responde sin esperar a Drive', async () => {
    const store = new InMemoryFlowStore();
    const directory = new InMemoryDirectoryStore();
    await directory.upsertMember({ email: PM, workspace_id: 'p1', roles: ['product-manager'] });
    const drive = new FakeDriveDocStore();
    const ref = await drive.publish({ title: 'x', markdown: PRD, doc_kind: 'prd', flow_folder: 'mi-flow', folder_path: ['p1'] });
    drive.publishes = [];

    let flow = await store.createFlow({ tenant_id: 't1', project: 'p1', slug: 'mi-flow', title: 'Mi flow' });
    flow = await store.updateFlow(flow.flow_id, { prd_ref: { sha256: SHA, external_id: ref.id } });
    flow = await seedFlowStatus(store, flow.flow_id, { status: 'prd_in_review', current_phase: 'prd' });
    const link = await issueApprovalLink({ store, flow, artifact: 'prd', requestedBy: 'autor@example.com', publicUrl: 'https://x' });
    const token = link.url.split('/approve/')[1]!;

    const resolveSecret = vi.fn(async () => 'cred');
    const resolved: TenantCtx[] = [];
    const docs: DocStoreProvider = {
      resolve: async (c) => {
        resolved.push(c);
        await c.resolveSecret('vault://drive');
        return singleDocStore(drive);
      },
    };
    const app = Fastify();
    registerApprovalRoutes(app, { flowStore: store, directory, sessionSecret: SECRET, docStatus: { docs, resolveSecret, sleep: async () => {} } });
    await app.ready();

    const r = await app.inject({
      method: 'POST',
      url: `/approve/${token}`,
      headers: {
        cookie: `${APPROVER_COOKIE}=${createApproverSession(SECRET, PM)}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({ csrf: csrfToken(SECRET, hashApprovalToken(token), PM), slug: 'mi-flow' }).toString(),
    });
    expect(r.statusCode).toBe(200);

    await vi.waitFor(async () => {
      expect((await store.listEvents(flow.flow_id)).find((e) => e.type === 'doc.status.updated')?.payload).toMatchObject({
        artifact: 'prd', status: 'updated',
      });
    });
    expect((await drive.fetch(ref.id)).markdown).toMatch(/\| Estado \| Aprobado por pm@example\.com el \d{4}-\d{2}-\d{2} \|/);
    expect(resolved[0]).toMatchObject({ tenantId: 't1', userId: PM, workspaces: { p1: ['product-manager'] } });
    expect(resolveSecret).toHaveBeenCalledWith('vault://drive');
    await app.close();
  });
});
