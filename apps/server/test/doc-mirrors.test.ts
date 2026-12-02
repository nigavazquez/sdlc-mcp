import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DocPublishInput, DocStoreAdapter, TenantCtx } from '@sdlc/adapters-contracts';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { makeSubmitPrdTool } from '../src/mcp/tools/submit-prd.js';
import { makeSubmitAdrTool } from '../src/mcp/tools/submit-adr.js';
import { makeVerifyArtifactTool } from '../src/mcp/tools/verify-artifact.js';
import { ConfigBackedDocStoreProvider, type DocStoreProvider } from '../src/adapters/doc-store-provider.js';
import { setDocMirrorTestHooks } from '../src/docs/mirrors.js';
import { DOC_STATUS_ATTEMPTS, DOC_STATUS_BACKOFF_MS, updateDocStatus, approvedLabel } from '../src/approvals/doc-status.js';
import { testCtx } from './helpers/tenant-ctx.js';

const ctx: TenantCtx = testCtx({
  tenantId: 't1', userId: 'u', roles: ['product-manager', 'tech-lead'], workspaces: ['p1'],
  resolveSecret: async () => 'secret',
});

const PRD = `# PRD

## Problem
Users cannot pay in installments on checkout.

## Users
Online shoppers in LATAM.

## Success Metrics
- Conversion +5 %

## Scope
Installments via Cuota-API.

## Out of Scope
Debit card flows.

## Risks
- Cuota-API downtime risk.
`;

function fakeStore(kind: 'google-drive' | 'github-repo', opts: { failTimes?: number } = {}) {
  let calls = 0;
  const files = new Map<string, string>();
  const adapter = {
    kind,
    calls: () => calls,
    files,
    publish: vi.fn(async (input: DocPublishInput) => {
      calls++;
      if (calls <= (opts.failTimes ?? 0)) throw new Error(`${kind} caído`);
      files.set(`${kind}-id`, input.markdown);
      return { id: `${kind}-id`, url: `https://${kind}.example.com/doc` };
    }),
    fetch: vi.fn(async (id: string) => ({ markdown: files.get(id) ?? '', version: id })),
  };
  return adapter as typeof adapter & DocStoreAdapter;
}

function providerOf(primary: DocStoreAdapter, secondaries: DocStoreAdapter[]): DocStoreProvider {
  return { resolve: async () => ({ primary, secondaries }) };
}

describe('documentos en varios destinos', () => {
  const sleeps: number[] = [];
  const recorded: { store_kind: string; result: string }[] = [];

  beforeEach(() => {
    sleeps.length = 0;
    recorded.length = 0;
    setDocMirrorTestHooks({
      metrics: { record: (a) => void recorded.push(a) },
      sleep: async (ms) => void sleeps.push(ms),
    });
  });
  afterEach(() => setDocMirrorTestHooks());

  async function nuevoFlow() {
    const store = new InMemoryFlowStore();
    const flow = await store.createFlow({ tenant_id: 't1', project: 'p1', slug: 'f', title: 'F' });
    return { store, flow };
  }

  // Deja correr la tarea de reintentos en segundo plano.
  const flush = () => new Promise((r) => setTimeout(r, 20));

  it('GIVEN Drive principal y github-repo secundario WHEN se envía un PRD THEN queda en los dos y mirrors lo registra', async () => {
    const { store, flow } = await nuevoFlow();
    const drive = fakeStore('google-drive');
    const gh = fakeStore('github-repo');
    const tool = makeSubmitPrdTool(store, providerOf(drive, [gh]));
    const r = await tool.handler({ flow_id: flow.flow_id, prd_markdown: PRD }, ctx);
    expect(r.ok).toBe(true);
    expect(drive.publish).toHaveBeenCalledTimes(1);
    expect(gh.publish).toHaveBeenCalledTimes(1);
    const saved = (await store.getFlow(flow.flow_id))!;
    expect(saved.prd_ref?.url).toBe('https://google-drive.example.com/doc');
    expect(saved.prd_ref?.mirrors).toEqual([
      { store_kind: 'github-repo', url: 'https://github-repo.example.com/doc', external_id: 'github-repo-id', status: 'published' },
    ]);
    const ev = (await store.listEvents(flow.flow_id)).find((e) => e.type === 'doc.mirror.published');
    expect(ev?.payload).toMatchObject({ doc_kind: 'prd', store_kind: 'github-repo', attempts: 1 });
    expect(recorded).toContainEqual({ store_kind: 'google-drive', result: 'published' });
    expect(recorded).toContainEqual({ store_kind: 'github-repo', result: 'published' });
  });

  it('GIVEN el principal falla con secundarios WHEN se envía THEN la tool falla y no se guarda nada', async () => {
    const { store, flow } = await nuevoFlow();
    const drive = fakeStore('google-drive', { failTimes: 9 });
    const gh = fakeStore('github-repo');
    const tool = makeSubmitPrdTool(store, providerOf(drive, [gh]));
    const r = await tool.handler({ flow_id: flow.flow_id, prd_markdown: PRD }, ctx);
    expect(r.ok).toBe(false);
    expect(gh.publish).not.toHaveBeenCalled();
    const saved = (await store.getFlow(flow.flow_id))!;
    expect(saved.prd_ref).toBeUndefined();
    expect(saved.status).toBe(flow.status);
    expect(await store.listEvents(flow.flow_id)).toEqual([]);
    expect(recorded).toContainEqual({ store_kind: 'google-drive', result: 'failed' });
  });

  it('GIVEN falla un secundario WHEN se envía THEN el flow avanza, reintenta con backoff y termina published', async () => {
    const { store, flow } = await nuevoFlow();
    const drive = fakeStore('google-drive');
    const gh = fakeStore('github-repo', { failTimes: 2 });
    const tool = makeSubmitPrdTool(store, providerOf(drive, [gh]));
    const r = await tool.handler({ flow_id: flow.flow_id, prd_markdown: PRD }, ctx);
    expect(r.ok).toBe(true);
    expect((await store.getFlow(flow.flow_id))!.prd_ref?.mirrors?.[0]?.status).toBe('failed');
    await flush();
    expect(sleeps).toEqual([DOC_STATUS_BACKOFF_MS[0], DOC_STATUS_BACKOFF_MS[1]]);
    const saved = (await store.getFlow(flow.flow_id))!;
    expect(saved.prd_ref?.mirrors).toEqual([expect.objectContaining({ store_kind: 'github-repo', status: 'published' })]);
    const ev = (await store.listEvents(flow.flow_id)).find((e) => e.type === 'doc.mirror.published');
    expect(ev?.payload).toMatchObject({ store_kind: 'github-repo', attempts: 3 });
  });

  it('GIVEN un reintento en vuelo WHEN el documento se reenvía con otro contenido THEN el reintento viejo no marca published la ref nueva', async () => {
    const { store, flow } = await nuevoFlow();
    const drive = fakeStore('google-drive');
    const gh = fakeStore('github-repo', { failTimes: 1 });
    const publicar = gh.publish.getMockImplementation()!;
    // El segundo publish (el reintento) tarda: mientras tanto el PRD se reenvía con otro contenido.
    gh.publish.mockImplementation(async (input: DocPublishInput) => {
      const ref = await publicar(input);
      if (gh.calls() === 2) {
        await store.updateFlow(flow.flow_id, { prd_ref: { sha256: 'otro-contenido', mirrors: [] } });
      }
      return ref;
    });
    const tool = makeSubmitPrdTool(store, providerOf(drive, [gh]));
    const r = await tool.handler({ flow_id: flow.flow_id, prd_markdown: PRD }, ctx);
    expect(r.ok).toBe(true);
    await flush();
    expect(gh.calls()).toBe(2);
    const saved = (await store.getFlow(flow.flow_id))!;
    expect(saved.prd_ref?.sha256).toBe('otro-contenido');
    expect(saved.prd_ref?.mirrors).toEqual([]);
    const eventos = (await store.listEvents(flow.flow_id)).filter((e) => e.type.startsWith('doc.mirror'));
    expect(eventos).toEqual([]);
    expect(recorded.filter((x) => x.store_kind === 'github-repo')).toEqual([]);
  });

  it('GIVEN el secundario agota los intentos THEN queda doc.mirror.failed con doc_kind, store_kind, attempts y url', async () => {
    const { store, flow } = await nuevoFlow();
    const drive = fakeStore('google-drive');
    const gh = fakeStore('github-repo', { failTimes: 99 });
    const tool = makeSubmitPrdTool(store, providerOf(drive, [gh]));
    const r = await tool.handler({ flow_id: flow.flow_id, prd_markdown: PRD }, ctx);
    expect(r.ok).toBe(true);
    await flush();
    expect(sleeps).toEqual([...DOC_STATUS_BACKOFF_MS]);
    const ev = (await store.listEvents(flow.flow_id)).find((e) => e.type === 'doc.mirror.failed');
    expect(ev?.payload).toEqual({ doc_kind: 'prd', store_kind: 'github-repo', attempts: DOC_STATUS_ATTEMPTS, url: null });
    expect((await store.getFlow(flow.flow_id))!.prd_ref?.mirrors?.[0]?.status).toBe('failed');
    expect(recorded.filter((x) => x.store_kind === 'github-repo')).toEqual([{ store_kind: 'github-repo', result: 'failed' }]);
  });

  it('con un solo destino no hay mirrors y la publicación suma doc_mirror_total', async () => {
    const { store, flow } = await nuevoFlow();
    const drive = fakeStore('google-drive');
    const tool = makeSubmitPrdTool(store, providerOf(drive, []));
    const r = await tool.handler({ flow_id: flow.flow_id, prd_markdown: PRD }, ctx);
    expect(r.ok).toBe(true);
    expect((await store.getFlow(flow.flow_id))!.prd_ref?.mirrors).toBeUndefined();
    expect(recorded).toEqual([{ store_kind: 'google-drive', result: 'published' }]);
  });

  it('un ADR queda en los dos destinos con mirrors en su ref', async () => {
    const { store, flow } = await nuevoFlow();
    const drive = fakeStore('google-drive');
    const gh = fakeStore('github-repo');
    const tool = makeSubmitAdrTool(store, providerOf(drive, [gh]));
    const r = await tool.handler({ flow_id: flow.flow_id, title: 'Usar X', adr_markdown: '# ADR\n\ncontenido' }, ctx);
    expect(r.ok).toBe(true);
    const saved = (await store.getFlow(flow.flow_id))!;
    expect(saved.adr_refs?.[0]?.mirrors).toEqual([expect.objectContaining({ store_kind: 'github-repo', status: 'published' })]);
  });

  it('al aprobar, el estado Aprobado va a cada destino que tiene la copia', async () => {
    const { store, flow } = await nuevoFlow();
    const drive = fakeStore('google-drive');
    const gh = fakeStore('github-repo');
    const md = '# PRD\n\n| Estado | Draft |\n';
    drive.files.set('google-drive-id', md);
    gh.files.set('github-repo-id', md);
    const sha = 'b'.repeat(64);
    await store.updateFlow(flow.flow_id, {
      prd_ref: {
        sha256: sha, external_id: 'google-drive-id',
        mirrors: [{ store_kind: 'github-repo', external_id: 'github-repo-id', status: 'published' }],
      },
    });
    const approval = await store.recordApproval({
      tenant_id: 't1', flow_id: flow.flow_id, artifact: 'prd', sha256: sha,
      approved_by: 'pm@example.com', approver_roles: ['product-manager'], self_signed: false,
    });
    const r = await updateDocStatus({ store, docs: providerOf(drive, [gh]), ctx, sleep: async () => {} }, flow.flow_id, approval);
    expect(r?.status).toBe('updated');
    expect(drive.files.get('google-drive-id')).toContain(approvedLabel(approval));
    expect(gh.files.get('github-repo-id')).toContain(approvedLabel(approval));
  });

  it('verify_artifact verifica contra el principal, no contra los secundarios', async () => {
    const { store, flow } = await nuevoFlow();
    const drive = fakeStore('google-drive');
    const gh = fakeStore('github-repo');
    const { createHash } = await import('node:crypto');
    drive.files.set('google-drive-id', PRD);
    gh.files.set('github-repo-id', 'otra cosa');
    await store.updateFlow(flow.flow_id, {
      prd_ref: { sha256: createHash('sha256').update(PRD).digest('hex'), external_id: 'google-drive-id' },
    });
    const tool = makeVerifyArtifactTool(store, providerOf(drive, [gh]));
    const r = await tool.handler({ flow_id: flow.flow_id, kind: 'prd' }, ctx);
    expect(r.ok).toBe(true);
    expect(gh.fetch).not.toHaveBeenCalled();
  });
});

describe('ConfigBackedDocStoreProvider con varios destinos', () => {
  const secret = JSON.stringify({ type: 'authorized_user', client_id: 'c', client_secret: 's', refresh_token: 'r' });
  const c: TenantCtx = testCtx({ tenantId: 't1', userId: 'u', roles: [], workspaces: ['p1'], resolveSecret: async () => secret });
  const FLOW = { project: 'p1' } as never;

  function cfg() {
    const configs = new InMemoryIntegrationConfigStore();
    configs.seed('t1', 'p1', {
      doc_store: [
        { kind: 'google-drive', secret_ref: 'x://d', settings: { rootFolderId: 'root' } },
        { kind: 'github-repo', secret_ref: 'x://g', settings: { owner: 'o', repo: 'r' } },
      ],
    });
    return configs;
  }

  it('el primero es el principal y el resto son secundarios', async () => {
    const p = new ConfigBackedDocStoreProvider({ configStore: cfg() });
    const r = await p.resolve(c, FLOW);
    expect(r.primary.kind).toBe('google-drive');
    expect(r.secondaries.map((s) => s.kind)).toEqual(['github-repo']);
  });

  it('flow.doc_stores acota los destinos y el orden de la config manda', async () => {
    const p = new ConfigBackedDocStoreProvider({ configStore: cfg() });
    const r = await p.resolve(c, { project: 'p1', doc_stores: ['github-repo'] } as never);
    expect(r.primary.kind).toBe('github-repo');
    expect(r.secondaries).toEqual([]);
  });

  it('un secundario mal configurado no tira el resolve: falla como copia', async () => {
    const configs = new InMemoryIntegrationConfigStore();
    configs.seed('t1', 'p1', {
      doc_store: [
        { kind: 'google-drive', secret_ref: 'x://d', settings: { rootFolderId: 'root' } },
        { kind: 'github-repo', settings: { owner: 'o', repo: 'r' } },
      ],
    });
    const r = await new ConfigBackedDocStoreProvider({ configStore: configs }).resolve(c, FLOW);
    expect(r.secondaries).toHaveLength(1);
    await expect(r.secondaries[0]!.publish({} as never, c)).rejects.toThrow('secret_ref');
  });
});
