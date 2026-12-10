import { describe, expect, it } from 'vitest';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { makeGetFlowStateTool } from '../src/mcp/tools/get-flow-state.js';
import { testCtx } from './helpers/tenant-ctx.js';

const ctx = testCtx({ tenantId: 't1', userId: 'lee', roles: ['pmo'], workspaces: ['demo'] });

describe('get_flow_state: event_types', () => {
  it('devuelve los eventos de esos tipos aunque no estén entre los últimos 10', async () => {
    const store = new InMemoryFlowStore();
    const flow = await store.createFlow({
      tenant_id: 't1',
      project: 'demo',
      slug: 's-1',
      title: 'x',
      initiative_type: 'fix',
    });
    await store.appendEvent({
      flow_id: flow.flow_id,
      type: 'change_note.submitted',
      actor: 'lee',
      payload: { repro: { kind: 'repro', value: 'pnpm test' } },
    });
    for (let i = 0; i < 15; i++) {
      await store.appendEvent({ flow_id: flow.flow_id, type: 'progress.reported', actor: 'lee', payload: {} });
    }
    const tool = makeGetFlowStateTool(store);
    type Out = { data: { recent_events: { type: string }[] } };
    const plain = (await tool.handler({ flow_id: flow.flow_id }, ctx)) as Out;
    expect(plain.data.recent_events.map((e) => e.type)).not.toContain('change_note.submitted');
    const filtered = (await tool.handler(
      { flow_id: flow.flow_id, event_types: ['change_note.submitted'] },
      ctx,
    )) as Out;
    expect(filtered.data.recent_events.map((e) => e.type)).toEqual(['change_note.submitted']);
  });
});
