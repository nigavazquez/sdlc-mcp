import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DocPublishInput, DocRef, TenantCtx } from '@sdlc/adapters-contracts';
import type { Approval, Flow } from '@sdlc/core';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { singleDocStore, type DocStoreProvider } from '../src/adapters/doc-store-provider.js';
import { docStatusOf, updateDocStatus } from '../src/approvals/doc-status.js';
import { makeVerifyArtifactTool } from '../src/mcp/tools/verify-artifact.js';
import { testCtx } from './helpers/tenant-ctx.js';

// Spy sobre docStatusOf conservando su implementación (el módulo ESM no se puede espiar de otra forma).
vi.mock('../src/approvals/doc-status.js', async (importOriginal) => {
  const m = await importOriginal<typeof import('../src/approvals/doc-status.js')>();
  return { ...m, docStatusOf: vi.fn(m.docStatusOf) };
});

/**
 * Issue #295: tras aprobar, el server sella la línea Estado del documento publicado.
 * `verify_artifact` tiene que seguir dando ok para ese documento, y mismatch ante
 * cualquier otra edición.
 */

const ROOT = resolve(__dirname, '../../..');
const read = (p: string) => readFileSync(resolve(ROOT, p), 'utf8');
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
const ctx: TenantCtx = testCtx({ tenantId: 't1', userId: 'pm@example.com', roles: ['product-manager'], workspaces: ['p1'] });
const sleep = async () => {};

class FakeDrive {
  readonly kind = 'google-drive' as const;
  files = new Map<string, { id: string; markdown: string }>();
  async publish(input: DocPublishInput): Promise<DocRef> {
    const key = [...(input.folder_path ?? []), input.flow_folder, input.doc_kind].join('/');
    const id = this.files.get(key)?.id ?? `md-${this.files.size + 1}`;
    this.files.set(key, { id, markdown: input.markdown });
    return { id, url: `https://docs.example.com/${id}`, gdoc_id: `g-${id}` };
  }
  async fetch(id: string) {
    for (const f of this.files.values()) if (f.id === id) return { markdown: f.markdown, version: id };
    throw new Error(`no existe ${id}`);
  }
  edit(id: string, fn: (md: string) => string) {
    for (const f of this.files.values()) if (f.id === id) f.markdown = fn(f.markdown);
  }
}

describe.each([
  { kind: 'prd' as const, tpl: 'packages/catalog/templates/prd-template.md' },
  { kind: 'rfc' as const, tpl: 'packages/catalog/templates/rfc-template.md' },
])('verify_artifact después del sello de Estado ($kind)', ({ kind, tpl }) => {
  let store: InMemoryFlowStore;
  let drive: FakeDrive;
  let docs: DocStoreProvider;
  let flow: Flow;
  let approval: Approval;
  let externalId: string;
  const original = read(tpl);

  async function verify() {
    const tool = makeVerifyArtifactTool(store, docs);
    return (await tool.handler({ flow_id: flow.flow_id, kind }, ctx)) as {
      ok: boolean;
      data: { verdict: string; normalizations_applied: string[] };
    };
  }

  beforeEach(async () => {
    store = new InMemoryFlowStore();
    drive = new FakeDrive();
    docs = { resolve: async () => singleDocStore(drive) } as unknown as DocStoreProvider;
    flow = await store.createFlow({ tenant_id: 't1', project: 'p1', slug: 'mi-flow', title: 'Mi flow' });
    const ref = await drive.publish({ title: 'x', markdown: original, doc_kind: kind, flow_folder: 'mi-flow', folder_path: ['p1'] });
    externalId = ref.id;
    flow = await store.updateFlow(flow.flow_id, {
      doc_folder_path: ['p1'],
      [`${kind}_ref`]: { sha256: sha(original), external_id: ref.id, url: ref.url },
    } as Partial<Flow>);
    approval = await store.recordApproval({
      tenant_id: 't1', flow_id: flow.flow_id, artifact: kind, sha256: sha(original),
      approved_by: 'pm@example.com', approver_roles: ['product-manager'], self_signed: false,
    });
  });

  it('sin sello, el documento intacto da match', async () => {
    expect((await verify()).data.verdict).toBe('match');
  });

  it('con el sello puesto por el server da ok y reporta approval_status', async () => {
    const r = await updateDocStatus({ store, docs, ctx, sleep }, flow.flow_id, approval);
    expect(r?.status).toBe('updated');
    const v = await verify();
    expect(v.ok).toBe(true);
    expect(v.data.verdict).toBe('match_normalized');
    expect(v.data.normalizations_applied).toContain('approval_status');
  });

  it('docStatusOf se llama una sola vez por camino (#475)', async () => {
    await updateDocStatus({ store, docs, ctx, sleep }, flow.flow_id, approval);
    // Camino del sello que coincide.
    vi.mocked(docStatusOf).mockClear();
    expect((await verify()).ok).toBe(true);
    expect(docStatusOf).toHaveBeenCalledTimes(1);
    // Camino del mismatch tras una edición.
    drive.edit(externalId, (md) => md.replace(/^# .*$/m, (h) => `${h} (editado)`));
    vi.mocked(docStatusOf).mockClear();
    expect((await verify()).ok).toBe(false);
    expect(docStatusOf).toHaveBeenCalledTimes(1);
  });

  it('con el sello, una edición real del contenido sigue dando mismatch', async () => {
    await updateDocStatus({ store, docs, ctx, sleep }, flow.flow_id, approval);
    drive.edit(externalId, (md) => md.replace(/^# .*$/m, (h) => `${h} (editado)`));
    const v = await verify();
    expect(v.ok).toBe(false);
    expect(v.data.verdict).toBe('mismatch');
  });

  it('una edición hecha ANTES del sello no se blanquea: mismatch y sin hash del sello', async () => {
    drive.edit(externalId, (md) => `${md}\nedición previa a la aprobación\n`);
    const r = await updateDocStatus({ store, docs, ctx, sleep }, flow.flow_id, approval);
    expect(r?.status).toBe('updated');
    expect(r?.published_sha256).toBeUndefined();
    expect(r?.unverified_reason).toBe('content_changed');
    const v = await verify();
    expect(v.ok).toBe(false);
    expect(v.data.verdict).toBe('mismatch');
    expect((v.data as { sealed_without_hash?: boolean }).sealed_without_hash).toBe(true);
  });

  it('un documento sellado antes del fix (sin hash) da mismatch sin sugerir reenviar', async () => {
    await store.appendEvent({
      flow_id: flow.flow_id, type: 'doc.status.updated', actor: 'sdlc-server',
      payload: { artifact: kind, sha256: sha(original), status: 'updated', attempts: 1 },
    });
    drive.edit(externalId, (md) => md.replace(/^# .*$/m, (h) => `${h} (sellado)`));
    const tool = makeVerifyArtifactTool(store, docs);
    const v = (await tool.handler({ flow_id: flow.flow_id, kind }, ctx)) as { ok: boolean; error: string; data: { sealed_without_hash?: boolean } };
    expect(v.ok).toBe(false);
    expect(v.data.sealed_without_hash).toBe(true);
    expect(v.error).toContain('No reenvíes');
  });

  it('con el sello, BOM o CRLF agregados después dan mismatch', async () => {
    await updateDocStatus({ store, docs, ctx, sleep }, flow.flow_id, approval);
    drive.edit(externalId, (md) => md.replace(/\n/g, '\r\n'));
    expect((await verify()).data.verdict).toBe('mismatch');
  });

  it('con el sello, tocar la línea Estado a mano no se tolera', async () => {
    await updateDocStatus({ store, docs, ctx, sleep }, flow.flow_id, approval);
    drive.edit(externalId, (md) => md.replace(/Aprobado por [^\n|]*/, 'Aprobado por otra persona el 2020-01-01'));
    expect((await verify()).data.verdict).toBe('mismatch');
  });

  it('sin sello, una edición del contenido da mismatch', async () => {
    drive.edit(externalId, (md) => `${md}\nextra\n`);
    expect((await verify()).data.verdict).toBe('mismatch');
  });
});
