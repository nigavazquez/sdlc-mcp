import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Catalog } from '@sdlc/catalog';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { InMemoryTaskSystemAdapter } from '../src/adapters/in-memory-task-system.js';
import { ConfigBackedTaskSystemProvider } from '../src/adapters/task-system-provider.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { buildToolRegistry } from '../src/mcp/tools/index.js';
import { buildMcpServer } from '../src/mcp/server.js';
import { testCtx } from './helpers/tenant-ctx.js';

/** Historia #659, por el camino MCP real: la respuesta compacta no puede perder el flow_id. */
async function setup() {
  const catalog = await Catalog.load();
  const store = new InMemoryFlowStore();
  const registry = buildToolRegistry({
    catalog,
    store,
    taskSystemProvider: new ConfigBackedTaskSystemProvider({
      configStore: new InMemoryIntegrationConfigStore(),
      inMemory: new InMemoryTaskSystemAdapter(),
    }),
  });
  const flow = await store.createFlow({ tenant_id: 't1', project: 'demo', slug: 'checkout', title: 'Checkout con tarjeta' });
  await store.updateFlow(flow.flow_id, { prd_ref: { url: 'https://docs.example.com/prd' } });
  await store.createFlow({ tenant_id: 't1', project: 'ajeno', slug: 'checkout-ajeno', title: 'Checkout ajeno' });
  const logs: Array<Record<string, unknown>> = [];
  const server = buildMcpServer({
    registry,
    resolveCtx: () => testCtx({ tenantId: 't1', workspaces: ['demo'] }),
    logger: { info: (o) => logs.push(o), warn: (o) => logs.push(o) },
  });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(ct);
  const call = async (args: Record<string, unknown>) => {
    const res = await client.callTool({ name: 'find_flows', arguments: args });
    return JSON.parse((res.content as Array<{ text: string }>)[0]!.text) as Record<string, any>;
  };
  return { call, client, flow, logs };
}

describe('find_flows por MCP', () => {
  it('se anuncia en la lista de tools, con verbose y catalog opcionales', async () => {
    const { client } = await setup();
    const { tools } = await client.listTools();
    const t = tools.find((x) => x.name === 'find_flows')!;
    expect(t).toBeDefined();
    expect(t.inputSchema.required).toEqual(['query']);
  });

  it('responde con el flow_id completo y la forma final, en compacto y en verbose', async () => {
    const { call, flow } = await setup();
    const compacto = await call({ query: 'tarjeta' });
    const verbose = await call({ query: 'tarjeta', verbose: true });

    expect(compacto).toEqual(verbose);
    expect(compacto).toEqual({
      ok: true,
      data: {
        query: 'tarjeta',
        searched_workspaces: ['demo'],
        total: 1,
        has_more: false,
        flows: [
          {
            flow_id: flow.flow_id,
            title: 'Checkout con tarjeta',
            workspace: 'demo',
            phase: 'prd',
            status: 'draft',
            updated_at: expect.any(String),
            docs: { prd: 'https://docs.example.com/prd' },
          },
        ],
        note: 'El acceso a cada documento se pide en el sistema donde está publicado.',
      },
      next_actions: [`get_flow_state({flow_id:"${flow.flow_id}"})`],
    });
  });

  it('no deja ver el flow de un workspace ajeno', async () => {
    const { call } = await setup();
    const res = await call({ query: 'ajeno' });
    expect(res.data.flows).toEqual([]);
    expect(JSON.stringify(res)).not.toContain('checkout-ajeno');
  });

  it('un rechazo de la validación sale con ok:false', async () => {
    const { call } = await setup();
    expect((await call({ query: 'a' })).ok).toBe(false);
  });

  it('el log de la respuesta no lleva el texto buscado', async () => {
    const { call, logs } = await setup();
    await call({ query: 'tarjeta' });
    expect(JSON.stringify(logs)).not.toContain('tarjeta');
  });
});
