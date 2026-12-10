import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { Catalog } from '@sdlc/catalog';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { InMemoryTaskSystemAdapter } from '../src/adapters/in-memory-task-system.js';
import { ConfigBackedTaskSystemProvider } from '../src/adapters/task-system-provider.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { buildToolRegistry } from '../src/mcp/tools/index.js';
import { InMemoryGateStore } from '../src/gate/index.js';
import { testCtx } from './helpers/tenant-ctx.js';
import { seedFlowStatus } from './helpers/flow-status.js';

// Historia #429: claim_story devuelve `repro_files` sólo en un flow fix, con la puerta
// `process.gate.lock_repro_tests` prendida y una nota de cambio que los declaró.

const ctx = testCtx({ tenantId: 't1', userId: 'alice', roles: ['developer'], workspaces: ['demo'] });

async function setup(opts: { lock: boolean; initiative: 'fix' | 'feature'; note?: Record<string, unknown> }) {
  const catalog = await Catalog.load(resolve(__dirname, '../../../packages/catalog'));
  const store = new InMemoryFlowStore();
  const taskSystem = new InMemoryTaskSystemAdapter();
  const integrationConfig = new InMemoryIntegrationConfigStore();
  integrationConfig.getProcessConfig = async () =>
    ({ gate: { lock_repro_tests: opts.lock, by_repo: {} } }) as never;
  const registry = buildToolRegistry({
    catalog,
    store,
    taskSystemProvider: new ConfigBackedTaskSystemProvider({
      configStore: new InMemoryIntegrationConfigStore(),
      inMemory: taskSystem,
    }),
    integrationConfig,
    gate: { store: new InMemoryGateStore(), enabled: true },
  });
  const flow = await store.createFlow({
    tenant_id: 't1',
    project: 'demo',
    slug: 'f',
    title: 'F',
    initiative_type: opts.initiative,
  });
  await seedFlowStatus(store, flow.flow_id, { status: 'backlog_ready', current_phase: 'implementation' });
  if (opts.note) {
    await store.appendEvent({ flow_id: flow.flow_id, type: 'change_note.submitted', actor: 'alice', payload: opts.note });
  }
  const epic = await taskSystem.createEpic({ project_key: 'demo', title: 'E', description: 'x' }, ctx);
  const ref = await taskSystem.createStory(
    { project_key: 'demo', epic_id: epic.external_id, title: 'S', description: 'd', acceptance_criteria: ['a'] },
    ctx,
  );
  const story = await store.createStory({
    flow_id: flow.flow_id,
    external_id: ref.external_id,
    external_url: ref.url,
    title: 'S',
    acceptance_criteria: ['a'],
  });
  return () =>
    registry.get('claim_story')!.handler({ story_id: story.story_id, developer_id: 'alice' }, ctx) as Promise<{
      ok: boolean;
      data?: { repro_files?: string[]; gate_lease?: unknown };
    }>;
}

const NOTE = { repro: { kind: 'repro', value: 'pnpm test' }, repro_files: ['test/a.test.ts', 'test/b.test.ts'] };

describe('claim_story y repro_files', () => {
  it('flow fix con la puerta prendida: la respuesta trae repro_files, también en el re-claim', async () => {
    const claim = await setup({ lock: true, initiative: 'fix', note: NOTE });
    const first = await claim();
    expect(first.ok).toBe(true);
    expect(first.data?.repro_files).toEqual(['test/a.test.ts', 'test/b.test.ts']);
    expect(first.data?.gate_lease).toBeDefined();
    expect((await claim()).data?.repro_files).toEqual(['test/a.test.ts', 'test/b.test.ts']);
  });

  it('puerta apagada: sin repro_files', async () => {
    const out = await (await setup({ lock: false, initiative: 'fix', note: NOTE }))();
    expect(out.ok).toBe(true);
    expect(out.data).not.toHaveProperty('repro_files');
  });

  it('flow que no es fix: sin repro_files', async () => {
    const out = await (await setup({ lock: true, initiative: 'feature', note: NOTE }))();
    expect(out.data).not.toHaveProperty('repro_files');
  });

  it('nota con no_repro o sin repro_files: sin repro_files', async () => {
    const noRepro = await (await setup({ lock: true, initiative: 'fix', note: { repro: { kind: 'no_repro', value: 'x' } } }))();
    expect(noRepro.data).not.toHaveProperty('repro_files');
    const sin = await (await setup({ lock: true, initiative: 'fix', note: { repro: { kind: 'repro', value: 'x' } } }))();
    expect(sin.data).not.toHaveProperty('repro_files');
  });
});
