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
import { testCtx } from './helpers/tenant-ctx.js';
import { seedFlowStatus } from './helpers/flow-status.js';

// Issue #177: `claim_story` es idempotente para el assignee en in_progress y blocked.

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

type ClaimOut = {
  ok: boolean;
  error?: string;
  data?: Record<string, unknown> & { gate_lease?: { lease_id: string; expires_at: string } };
};

async function setup(gate: { enabled: boolean } | null = { enabled: true }) {
  const catalog = await Catalog.load(resolve(__dirname, '../../../packages/catalog'));
  const store = new InMemoryFlowStore();
  const taskSystem = new InMemoryTaskSystemAdapter();
  const taskSystemProvider = new ConfigBackedTaskSystemProvider({
    configStore: new InMemoryIntegrationConfigStore(),
    inMemory: taskSystem,
  });
  const gateStore = new InMemoryGateStore();
  const registry = buildToolRegistry({
    catalog,
    store,
    taskSystemProvider,
    ...(gate ? { gate: { store: gateStore, enabled: gate.enabled } } : {}),
  });

  const flow = await store.createFlow({
    tenant_id: 't1',
    project: 'demo',
    slug: 'gate',
    title: 'Gate',
  });
  await seedFlowStatus(store, flow.flow_id, {
    status: 'backlog_ready',
    current_phase: 'implementation',
  });
  const epic = await taskSystem.createEpic(
    { project_key: 'demo', title: 'E', description: 'x' },
    ctx(),
  );
  const ref = await taskSystem.createStory(
    {
      project_key: 'demo',
      epic_id: epic.external_id,
      title: 'S',
      description: 'd',
      acceptance_criteria: ['a'],
    },
    ctx(),
  );
  const story = await store.createStory({
    flow_id: flow.flow_id,
    external_id: ref.external_id,
    external_url: ref.url,
    title: 'S',
    acceptance_criteria: ['a'],
  });

  const setStatus = (status: 'in_progress' | 'blocked' | 'in_review' | 'qa_passed' | 'merged') =>
    store.updateStory(story.story_id, { status });

  const claim = async (userId = 'alice') =>
    (await registry
      .get('claim_story')!
      .handler({ story_id: story.story_id, developer_id: userId }, ctx(userId))) as ClaimOut;

  return { claim, setStatus, gateStore, store, flow, story };
}

describe('claim_story idempotente para el assignee (#177)', () => {
  for (const status of ['in_progress', 'blocked'] as const) {
    it(`${status}: devuelve el bundle con idempotent, lease nuevo, sin cambiar estado ni emitir story.claimed`, async () => {
      const { claim, setStatus, gateStore, store, flow, story } = await setup();
      const first = (await claim()).data!.gate_lease!;
      await setStatus(status);
      const before = (await store.listEvents(flow.flow_id)).filter(
        (e) => e.type === 'story.claimed',
      ).length;

      const out = await claim();
      expect(out.ok).toBe(true);
      expect(out.data?.idempotent).toBe(true);
      expect(out.data?.gate_lease?.lease_id).not.toBe(first.lease_id);
      expect((await gateStore.getLease(hashLeaseId(first.lease_id)))?.revoked_at).not.toBeNull();
      expect((await store.getStory(story.story_id))?.status).toBe(status);
      const after = (await store.listEvents(flow.flow_id)).filter(
        (e) => e.type === 'story.claimed',
      ).length;
      expect(after).toBe(before);
      expect((out as { next_actions?: string[] }).next_actions).toEqual(
        status === 'blocked'
          ? ['report_progress({status:"in_progress"})']
          : ['report_progress({status:"in_review", pr_url})'],
      );
    });

    it(`${status}: otro developer sigue rechazado y no emite lease`, async () => {
      const { claim, setStatus, gateStore } = await setup();
      await claim();
      await setStatus(status);
      const n = gateStore.dump().length;
      const out = await claim('bob');
      expect(out.ok).toBe(false);
      expect(gateStore.dump()).toHaveLength(n);
    });
  }

  // in_review sin QA se reabre (claim-story-clave-e-in-review.test.ts, #467).
  for (const status of ['qa_passed', 'merged'] as const) {
    it(`${status}: el mismo assignee es rechazado`, async () => {
      const { claim, setStatus } = await setup();
      await claim();
      await setStatus(status);
      const out = await claim();
      expect(out.ok).toBe(false);
      expect(out.error).toContain(`status=${status}`);
    });
  }
});
