import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import { Catalog } from '@sdlc/catalog';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { InMemoryTaskSystemAdapter } from '../src/adapters/in-memory-task-system.js';
import { ConfigBackedTaskSystemProvider } from '../src/adapters/task-system-provider.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { buildToolRegistry } from '../src/mcp/tools/index.js';
import { InMemoryGateStore, hashLeaseId } from '../src/gate/index.js';
import { makeGetFlowStateTool } from '../src/mcp/tools/get-flow-state.js';
import { testCtx } from './helpers/tenant-ctx.js';
import { seedFlowStatus } from './helpers/flow-status.js';

// Historia #467 (cierra #380): id de historia legible y corregir en in_review antes del QA.

const ctx = (userId = 'alice'): TenantCtx =>
  testCtx({
    tenantId: 't1',
    userId,
    roles: ['developer'],
    workspaces: ['demo'],
    resolveSecret: async () => {
      throw new Error('no secrets');
    },
  });

type Out = { ok: boolean; error?: string; data?: Record<string, unknown> & { gate_lease?: { lease_id: string } } };

/** Una historia por entrada; 'dup' repite el external_id de la primera. */
async function setup(externalIds: string[] = ['one']) {
  const catalog = await Catalog.load(resolve(__dirname, '../../../packages/catalog'));
  const store = new InMemoryFlowStore();
  const taskSystem = new InMemoryTaskSystemAdapter();
  const gateStore = new InMemoryGateStore();
  const registry = buildToolRegistry({
    catalog,
    store,
    taskSystemProvider: new ConfigBackedTaskSystemProvider({
      configStore: new InMemoryIntegrationConfigStore(),
      inMemory: taskSystem,
    }),
    gate: { store: gateStore, enabled: true },
  });
  const flows = [];
  const stories = [];
  const epic = await taskSystem.createEpic({ project_key: 'demo', title: 'E', description: 'x' }, ctx());
  for (const [i, key] of externalIds.entries()) {
    // El task system en memoria asigna su propio id: el external_id de la story es ése.
    const ref = await taskSystem.createStory(
      { project_key: 'demo', epic_id: epic.external_id, title: 'S', description: 'd', acceptance_criteria: ['a'] },
      ctx(),
    );
    const external_id = key === 'dup' ? stories[0]!.external_id : ref.external_id;
    const flow = await store.createFlow({ tenant_id: 't1', project: 'demo', slug: `f${i}`, title: 'F' });
    await seedFlowStatus(store, flow.flow_id, { status: 'backlog_ready', current_phase: 'implementation' });
    stories.push(
      await store.createStory({
        flow_id: flow.flow_id,
        external_id,
        external_url: 'http://x',
        title: 'S',
        acceptance_criteria: ['a'],
      }),
    );
    flows.push(flow);
  }
  const claim = async (story_id: string, userId = 'alice') =>
    (await registry.get('claim_story')!.handler({ story_id, developer_id: userId }, ctx(userId))) as Out;
  return { claim, store, gateStore, flows, stories, registry };
}

describe('claim_story con la clave sola (#467)', () => {
  it('una clave que no existe responde con el formato flow_id::external_id', async () => {
    const { claim } = await setup();
    const out = await claim('NOPE-1');
    expect(out.ok).toBe(false);
    expect(out.error).toContain('Unknown story: NOPE-1');
    expect(out.error).toContain('flow_id::external_id');
  });

  it('una clave única en el workspace toma la historia', async () => {
    const { claim, store, stories } = await setup();
    const out = await claim(stories[0]!.external_id);
    expect(out.ok).toBe(true);
    expect(out.data?.gate_lease?.lease_id).toBeTruthy();
    expect((await store.getStory(stories[0]!.story_id))?.assignee).toBe('alice');
  });

  it('una clave ambigua no toma nada y lista los ids completos', async () => {
    const { claim, store, stories } = await setup(['one', 'dup']);
    const out = await claim(stories[0]!.external_id);
    expect(out.ok).toBe(false);
    expect(out.error).toContain('ambigua');
    for (const s of stories) expect(out.error).toContain(s.story_id);
    expect((await store.getStory(stories[0]!.story_id))?.status).toBe('created');
  });
});

describe('get_flow_state lista los ids de las historias (#467)', () => {
  it('devuelve story_id de cada historia del flow', async () => {
    const { store, flows, stories } = await setup(['one', 'two']);
    const tool = makeGetFlowStateTool(store);
    const out = (await tool.handler({ flow_id: flows[0]!.flow_id }, ctx())) as {
      data: { stories: string[] };
    };
    expect(out.data.stories).toEqual([stories[0]!.story_id]);
  });
});

describe('claim_story en in_review (#467)', () => {
  async function inReview() {
    const t = await setup();
    const first = (await t.claim(t.stories[0]!.story_id)).data!.gate_lease!;
    await t.store.updateStory(t.stories[0]!.story_id, { status: 'in_review', pr_url: 'http://pr/1' });
    await t.store.appendEvent({
      flow_id: t.flows[0]!.flow_id,
      type: 'progress.reported',
      actor: 'alice',
      payload: { story_id: t.stories[0]!.story_id, status: 'in_review' },
    });
    return { ...t, first };
  }

  it('el mismo assignee sin QA vuelve a in_progress con lease nuevo', async () => {
    const { claim, store, gateStore, stories, first } = await inReview();
    const out = await claim(stories[0]!.story_id);
    expect(out.ok).toBe(true);
    expect(out.data?.reopened).toBe(true);
    expect(out.data?.gate_lease?.lease_id).not.toBe(first.lease_id);
    expect((await gateStore.getLease(hashLeaseId(first.lease_id)))?.revoked_at).not.toBeNull();
    const s = await store.getStory(stories[0]!.story_id);
    expect(s?.status).toBe('in_progress');
    expect(s?.pr_url).toBe('http://pr/1');
  });

  it('con QA enviado sigue rechazado y dice el próximo paso', async () => {
    const { claim, store, flows, stories } = await inReview();
    await store.appendEvent({
      flow_id: flows[0]!.flow_id,
      type: 'qa.results.submitted',
      actor: 'bob',
      payload: { story_id: stories[0]!.story_id },
    });
    const out = await claim(stories[0]!.story_id);
    expect(out.ok).toBe(false);
    expect(out.error).toContain('resultado de QA');
    expect(out.error).toContain('blocked');
    expect((await store.getStory(stories[0]!.story_id))?.status).toBe('in_review');
  });

  it('otro developer sigue rechazado', async () => {
    const { claim, stories } = await inReview();
    const out = await claim(stories[0]!.story_id, 'bob');
    expect(out.ok).toBe(false);
    expect(out.error).toContain('status=in_review');
  });
});
