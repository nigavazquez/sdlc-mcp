import { afterEach, describe, expect, it } from 'vitest';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { StoryInput } from '@sdlc/core';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { InMemoryTaskSystemAdapter } from '../src/adapters/in-memory-task-system.js';
import type { TaskSystemProvider } from '../src/adapters/task-system-provider.js';
import { makeCreateEpicTool } from '../src/mcp/tools/create-epic.js';
import { makeCreateStoriesTool } from '../src/mcp/tools/create-stories.js';
import { loadConfig } from '../src/config.js';
import { stdioApprovals, stdioLocalModeNotice } from '../src/mcp-stdio.js';
import { seedFlowStatus } from './helpers/flow-status.js';
import { testCtx } from './helpers/tenant-ctx.js';

const pmo: TenantCtx = testCtx({ tenantId: 't1', userId: 'pmo@example.com', roles: ['pmo'], workspaces: ['p1'] });
const STORIES: StoryInput[] = [
  { title: 'Plan', description: 'Modelo del plan.', acceptance_criteria: ['El contrato está cubierto por tests', 'Rechaza montos negativos'] },
];

const savedEnv = process.env.BACKLOG_APPROVAL_REQUIRED;
afterEach(() => {
  if (savedEnv === undefined) delete process.env.BACKLOG_APPROVAL_REQUIRED;
  else process.env.BACKLOG_APPROVAL_REQUIRED = savedEnv;
});

async function setup() {
  const store = new InMemoryFlowStore();
  const tasks = new InMemoryTaskSystemAdapter();
  const provider = { resolve: async () => tasks } as unknown as TaskSystemProvider;
  let flow = await store.createFlow({ tenant_id: 't1', project: 'p1', slug: 'f', title: 'F' });
  await store.updateFlow(flow.flow_id, { existing_repo: 'https://github.com/acme/pagos', epic_external_id: 'E-0' });
  flow = await seedFlowStatus(store, flow.flow_id, { status: 'rfc_ready', current_phase: 'shaping' });
  return { store, provider, flow };
}

const approvalsFor = (env: Record<string, string>, databaseUrl?: string) => {
  if (databaseUrl) env = { ...env, DATABASE_URL: databaseUrl };
  return stdioApprovals({ ...loadConfig(), databaseUrl }, env);
};
async function crear(env: Record<string, string>, databaseUrl?: string) {
  const { store, provider, flow } = await setup();
  const tool = makeCreateStoriesTool(store, provider, approvalsFor(env, databaseUrl));
  return (await tool.handler({ flow_id: flow.flow_id, epic_id: 'E-0', stories: STORIES }, pmo)) as { ok: boolean; error?: string };
}

describe('stdio lee BACKLOG_APPROVAL_REQUIRED como HTTP (#376)', () => {
  it('con false explícito, create_stories no pide la aprobación del backlog', async () => {
    process.env.BACKLOG_APPROVAL_REQUIRED = 'false';
    const r = await crear({ BACKLOG_APPROVAL_REQUIRED: 'false' }, 'postgres://x/y');
    expect(r.ok, r.error).toBe(true);
  });

  it('modo local (sin DATABASE_URL) y sin la variable: crea historias sin aprobación', async () => {
    delete process.env.BACKLOG_APPROVAL_REQUIRED;
    const r = await crear({});
    expect(r.ok, r.error).toBe(true);
  });

  it('modo local con la variable en "*": la pide como HTTP', async () => {
    process.env.BACKLOG_APPROVAL_REQUIRED = '*';
    const r = await crear({ BACKLOG_APPROVAL_REQUIRED: '*' });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('submit_backlog_draft');
  });

  it('con DATABASE_URL y sin la variable: default de HTTP, la pide', async () => {
    delete process.env.BACKLOG_APPROVAL_REQUIRED;
    const r = await crear({}, 'postgres://x/y');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('submit_backlog_draft');
  });

  it('el aviso del modo local dice que las aprobaciones quedan apagadas', () => {
    expect(stdioLocalModeNotice({})).toContain('quedan apagadas');
  });
});

describe('create_epic en un flow de origen ticket (#376)', () => {
  it('dice que la épica es el ticket ancla y nombra el próximo paso', async () => {
    const { store, provider } = await setup();
    const f = await store.createFlow({ tenant_id: 't1', project: 'p1', slug: 'tk', title: 'Ticket' });
    await store.updateFlow(f.flow_id, { origin: 'ticket', epic_external_id: 'PRJ-101' });
    await seedFlowStatus(store, f.flow_id, { status: 'spec_ready', current_phase: 'shaping' });
    const tool = makeCreateEpicTool(store, provider);
    const r = (await tool.handler({ flow_id: f.flow_id, from_draft: true }, pmo)) as { ok: boolean; error?: string };
    expect(r.ok).toBe(false);
    expect(r.error).toContain('PRJ-101');
    expect(r.error).toContain('ticket ancla');
    expect(r.error).toContain('create_stories');
    expect(r.error).not.toContain('expected "rfc_ready"');
  });
});
