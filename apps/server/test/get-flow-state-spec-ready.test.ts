import { describe, expect, it } from 'vitest';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { makeGetFlowStateTool } from '../src/mcp/tools/get-flow-state.js';
import { testCtx } from './helpers/tenant-ctx.js';
import { seedFlowStatus } from './helpers/flow-status.js';

/**
 * Un flow desde un ticket en `spec_ready` está en fase shaping, pero su camino no es el del
 * shaping estándar (propose_breakdown / create_epic): el borrador ya está armado y falta la
 * confirmación y el registro con from_draft. RFC jira-y-flujo-configurable, "Catálogo".
 */
const ctx = testCtx({ tenantId: 't1', userId: 'lee', roles: ['pmo'], workspaces: ['demo'] });

async function nextActionsAt(status: 'spec_ready' | 'rfc_ready', withStory = false): Promise<string[]> {
  const store = new InMemoryFlowStore();
  const flow = await store.createFlow({
    tenant_id: 't1',
    project: 'demo',
    slug: 's-1',
    title: 'x',
    initiative_type: 'feature',
  });
  await seedFlowStatus(store, flow.flow_id, { status, current_phase: 'shaping' });
  if (withStory) {
    await store.createStory({
      flow_id: flow.flow_id,
      external_id: 'PROJ-2',
      external_url: 'http://x/2',
      title: 's',
      acceptance_criteria: ['a', 'b'],
    });
  }
  const res = (await makeGetFlowStateTool(store).handler({ flow_id: flow.flow_id }, ctx)) as { next_actions: string[] };
  return res.next_actions;
}

describe('get_flow_state: next_actions', () => {
  it('en spec_ready propone la confirmación, el registro del borrador y sync_ticket_spec', async () => {
    expect(await nextActionsAt('spec_ready')).toEqual(['request_approval', 'create_stories({from_draft})', 'sync_ticket_spec']);
  });

  it('en spec_ready con historias ya registradas propone sync_backlog', async () => {
    expect(await nextActionsAt('spec_ready', true)).toEqual(['sync_backlog']);
  });

  it('en shaping estándar sigue proponiendo el desglose', async () => {
    expect(await nextActionsAt('rfc_ready')).toEqual(['propose_breakdown', 'create_epic']);
  });
});
