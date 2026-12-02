import { beforeEach, describe, expect, it } from 'vitest';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { Flow, StoryInput } from '@sdlc/core';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import type { DocStoreProvider } from '../src/adapters/doc-store-provider.js';
import { NoOpDocStoreAdapter, singleDocStore } from '../src/adapters/doc-store-provider.js';
import { makeExportBacklogTool } from '../src/mcp/tools/export-backlog.js';
import { makeSubmitBacklogDraftTool } from '../src/mcp/tools/submit-backlog-draft.js';
import { seedFlowStatus } from './helpers/flow-status.js';
import { testCtx } from './helpers/tenant-ctx.js';

/** Historia #278: export_backlog devuelve el backlog aprobado de un flow estándar con creation external. */

const pmo: TenantCtx = testCtx({ tenantId: 't1', userId: 'pmo@example.com', roles: ['pmo'], workspaces: ['p1'] });
const dev: TenantCtx = testCtx({ tenantId: 't1', userId: 'dev@example.com', roles: ['developer'], workspaces: ['p1'] });
const EPIC = { title: 'Apagar la luz', description: 'Épica del RFC.' };
const STORIES: StoryInput[] = [
  { title: 'Pantalla de apagado', description: 'Botón en el panel.', acceptance_criteria: ['El botón apaga la luz', 'Pide confirmación'], component: 'Backoffice' },
  { title: 'Endpoint de apagado', description: 'API.', acceptance_criteria: ['Responde 204'], component: 'App' },
];

type R = { ok: boolean; error?: string; data?: Record<string, unknown> };

describe('export_backlog', () => {
  let store: InMemoryFlowStore;
  let flow: Flow;
  const docs: DocStoreProvider = { resolve: async () => singleDocStore(new NoOpDocStoreAdapter()) };
  const tool = () => makeExportBacklogTool(store);
  const call = (input: Record<string, unknown>, ctx = pmo) => tool().handler(input as never, ctx) as Promise<R>;

  async function submitDraft() {
    const r = (await makeSubmitBacklogDraftTool(store, docs).handler({ flow_id: flow.flow_id, epic: EPIC, stories: STORIES }, pmo)) as {
      data: { sha256: string };
    };
    return r.data.sha256;
  }
  async function approve(sha: string, by = 'po@example.com') {
    await store.recordApproval({
      tenant_id: 't1', flow_id: flow.flow_id, artifact: 'acceptance_criteria', sha256: sha,
      approved_by: by, approver_roles: ['product-manager'], self_signed: false,
    });
  }

  beforeEach(async () => {
    store = new InMemoryFlowStore();
    flow = await store.createFlow({ tenant_id: 't1', project: 'p1', slug: 'luz', title: 'Luz' });
    await store.updateFlow(flow.flow_id, {
      creation: 'external',
      components: [
        { name: 'Backoffice', kind: 'app', repo: 'https://github.com/acme/backoffice' },
        { name: 'App', kind: 'app', repo: 'https://github.com/acme/app' },
      ],
    });
    flow = await seedFlowStatus(store, flow.flow_id, { status: 'rfc_ready', current_phase: 'shaping' });
  });

  it('con el borrador aprobado devuelve sdlc.backlog-export/v1 con sha256, approved_by, épica e historias con componente y repo', async () => {
    const sha = await submitDraft();
    await approve(sha);
    const r = await call({ flow_id: flow.flow_id });
    expect(r.ok).toBe(true);
    expect(r.data?.export).toEqual({
      schema: 'sdlc.backlog-export/v1',
      flow_id: flow.flow_id,
      sha256: sha,
      approved_by: 'po@example.com',
      epic: EPIC,
      stories: [
        { key: 's1', title: 'Pantalla de apagado', description: 'Botón en el panel.', acceptance_criteria: ['El botón apaga la luz', 'Pide confirmación'], component: 'Backoffice', repo: 'https://github.com/acme/backoffice' },
        { key: 's2', title: 'Endpoint de apagado', description: 'API.', acceptance_criteria: ['Responde 204'], component: 'App', repo: 'https://github.com/acme/app' },
      ],
    });
  });

  it('format markdown devuelve la misma información como lista legible', async () => {
    const sha = await submitDraft();
    await approve(sha);
    const r = await call({ flow_id: flow.flow_id, format: 'markdown' });
    expect(r.ok).toBe(true);
    const md = r.data?.markdown as string;
    expect(md).toContain('# Apagar la luz');
    expect(md).toContain(sha);
    expect(md).toContain('po@example.com');
    expect(md).toContain('## s1. Pantalla de apagado');
    expect(md).toContain('Componente: Backoffice (https://github.com/acme/backoffice)');
    expect(md).toContain('- Responde 204');
  });

  it('sin aprobación vigente se rechaza', async () => {
    await submitDraft();
    const r = await call({ flow_id: flow.flow_id });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/aprobación vigente/);
  });

  it('si el borrador cambió después de aprobar, la aprobación anterior no vale', async () => {
    const sha = await submitDraft();
    await approve(sha);
    await makeSubmitBacklogDraftTool(store, docs).handler(
      { flow_id: flow.flow_id, epic: EPIC, stories: [{ ...STORIES[0]!, title: 'Otro título' }, STORIES[1]!] },
      pmo,
    );
    const r = await call({ flow_id: flow.flow_id });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/aprobación vigente/);
  });

  it('sin borrador se rechaza', async () => {
    const r = await call({ flow_id: flow.flow_id });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/submit_backlog_draft/);
  });

  it('un flow con creation managed se rechaza', async () => {
    const sha = await submitDraft();
    await approve(sha);
    await store.updateFlow(flow.flow_id, { creation: 'managed' });
    const r = await call({ flow_id: flow.flow_id });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/creation: external/);
  });

  it('un flow abierto desde un ticket se rechaza', async () => {
    const sha = await submitDraft();
    await approve(sha);
    await store.updateFlow(flow.flow_id, { origin: 'ticket' });
    const r = await call({ flow_id: flow.flow_id });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/ticket/);
  });

  it('exige rol pmo, tech-lead o product-manager', async () => {
    const sha = await submitDraft();
    await approve(sha);
    const r = await call({ flow_id: flow.flow_id }, dev);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/requiere rol/);
  });
});
