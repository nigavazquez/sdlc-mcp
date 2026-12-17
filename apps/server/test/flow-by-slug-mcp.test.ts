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

/** Historia #649, por el camino MCP real: la respuesta compacta tiene que devolver el id completo. */
async function setup(verbose = false) {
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
  const flow = await store.createFlow({ tenant_id: 't1', project: 'demo', slug: 'checkout', title: 'Checkout' });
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
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: verbose ? { ...args, verbose: true } : args });
    return JSON.parse((res.content as Array<{ text: string }>)[0]!.text) as Record<string, any>;
  };
  return { call, flow, logs };
}

describe('consulta por slug por MCP', () => {
  it('get_flow_state compacto con el slug devuelve el id completo', async () => {
    const { call, flow } = await setup();
    const body = await call('get_flow_state', { flow_id: 'checkout' });
    expect(body.ok).toBe(true);
    expect(body.data.flow.flow_id).toBe(flow.flow_id);
  });

  it('get_flow_state compacto con el id completo no cambia: no repite el flow_id', async () => {
    const { call, flow } = await setup();
    const body = await call('get_flow_state', { flow_id: flow.flow_id });
    expect(body.data.flow.flow_id).toBeUndefined();
  });

  it('verify_artifact con el slug informa el id completo; con el id completo no agrega nada', async () => {
    const { call, flow } = await setup();
    const porSlug = await call('verify_artifact', { flow_id: 'checkout', kind: 'prd' });
    const porId = await call('verify_artifact', { flow_id: flow.flow_id, kind: 'prd' });
    expect(porSlug.data.flow_id).toBe(flow.flow_id);
    expect(porId.data?.flow_id).toBeUndefined();
  });

  it('el log de la respuesta guarda el id completo resuelto, no el slug', async () => {
    const { call, flow, logs } = await setup();
    await call('get_flow_state', { flow_id: 'checkout' });
    const log = logs.filter((l) => l.evt === 'response').pop()!;
    expect(log.flow_id).toBe(flow.flow_id);
  });

  it.each([false, true])('un slug ajeno y uno inexistente dan la misma respuesta por MCP, con find_flows (verbose: %s)', async (verbose) => {
    const { call } = await setup(verbose);
    for (const [name, extra] of [['get_flow_state', {}], ['verify_artifact', { kind: 'prd' }]] as const) {
      const noExiste = await call(name, { flow_id: 'inexistente', ...extra });
      const otro = await call(name, { flow_id: 'otro', ...extra });
      expect(noExiste.ok).toBe(false);
      expect(noExiste.error).toContain('find_flows');
      expect({ ...otro, error: otro.error.replace('otro', 'inexistente') }).toEqual(noExiste);
    }
  });

  it.each([false, true])('sin el claim workspaces pide volver a loguearse por MCP (verbose: %s)', async (verbose) => {
    const store = new InMemoryFlowStore();
    await store.createFlow({ tenant_id: 't1', project: 'demo', slug: 'checkout', title: 'Checkout' });
    const registry = buildToolRegistry({
      catalog: await Catalog.load(),
      store,
      taskSystemProvider: new ConfigBackedTaskSystemProvider({
        configStore: new InMemoryIntegrationConfigStore(),
        inMemory: new InMemoryTaskSystemAdapter(),
      }),
    });
    const server = buildMcpServer({
      registry,
      resolveCtx: () => ({ ...testCtx({ tenantId: 't1' }), workspaces: undefined }),
      logger: { info: () => {}, warn: () => {} },
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(ct);
    for (const [name, extra] of [['get_flow_state', {}], ['verify_artifact', { kind: 'prd' }]] as const) {
      const res = await client.callTool({ name, arguments: { flow_id: 'checkout', ...extra, ...(verbose ? { verbose: true } : {}) } });
      const body = JSON.parse((res.content as Array<{ text: string }>)[0]!.text);
      expect(body.ok).toBe(false);
      expect(body.error).toContain('Volvé a autenticarte');
      expect(body.error).not.toMatch(/Unknown flow|No hay un flow|usá el id completo/i);
    }
  });
});
