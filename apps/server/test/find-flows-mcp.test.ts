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
import { StartFlowInput } from '../src/mcp/tools/start-flow.js';
import { testCtx } from './helpers/tenant-ctx.js';

/** Historia #659, por el camino MCP real: la respuesta compacta no puede perder el flow_id. */
async function setup() {
  const catalog = await Catalog.load();
  const store = new InMemoryFlowStore();
  const logs: Array<Record<string, unknown>> = [];
  const registry = buildToolRegistry({
    catalog,
    searchLogger: { info: (o) => logs.push(o) },
    store,
    taskSystemProvider: new ConfigBackedTaskSystemProvider({
      configStore: new InMemoryIntegrationConfigStore(),
      inMemory: new InMemoryTaskSystemAdapter(),
    }),
  });
  const flow = await store.createFlow({ tenant_id: 't1', project: 'demo', slug: 'checkout', title: 'Checkout con tarjeta' });
  await store.updateFlow(flow.flow_id, { prd_ref: { url: 'https://docs.example.com/prd' } });
  await store.createFlow({ tenant_id: 't1', project: 'ajeno', slug: 'checkout-ajeno', title: 'Checkout ajeno' });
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
  return { call, client, flow, logs, store, ct };
}

describe('find_flows por MCP', () => {
  it('se anuncia en la lista de tools, con verbose y catalog opcionales', async () => {
    const { client } = await setup();
    const { tools } = await client.listTools();
    const t = tools.find((x) => x.name === 'find_flows')!;
    expect(t).toBeDefined();
    expect(t.inputSchema.required).toEqual(['query']);
    expect((t.inputSchema.properties as any).query.maxLength).toBe(200);
    expect((t.inputSchema.properties as any).workspace.type).toBe('string');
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

  it('flow.search loguea sólo números: ni el texto buscado, ni los títulos, ni los ids', async () => {
    const { call, logs, flow } = await setup();
    await call({ query: 'tarjeta' });
    await call({ query: 'inexistente' });

    const searches = logs.filter((l) => l.evt === 'flow.search');
    expect(searches).toEqual([
      { evt: 'flow.search', results: 1, has_more: false, workspaces_count: 1, duration_ms: expect.any(Number) },
      { evt: 'flow.search', results: 0, has_more: false, workspaces_count: 1, duration_ms: expect.any(Number) },
    ]);
    const todo = JSON.stringify(logs);
    for (const prohibido of ['tarjeta', 'inexistente', 'Checkout', flow.flow_id, 'checkout']) expect(todo).not.toContain(prohibido);
  });

  it('acepta workspace y rechaza uno sin membresía', async () => {
    const { call } = await setup();
    expect((await call({ query: 'tarjeta', workspace: 'demo' })).data.total).toBe(1);
    const res = await call({ query: 'tarjeta', workspace: 'ajeno' });
    expect(res.ok).toBe(false);
    expect(res.error).toContain('No tenés acceso');
  });

  it('el tope de 200 caracteres sale en el schema y rechaza antes de la tool', async () => {
    const { client, call } = await setup();
    const r = await client.callTool({ name: 'find_flows', arguments: { query: 'x'.repeat(201) } });
    expect(r.isError).toBe(true);
    expect((await call({ query: `  ${'x'.repeat(200)}  ` })).ok).toBe(true);
  });

  // Los 8 KB valen para títulos típicos: el tope cuenta caracteres, no bytes. Con títulos llenos de
  // comillas, barras o eñes (escapes JSON o 2 bytes por carácter) 10 resultados pasan los 8 KB.
  it('10 flows de peor caso realista (título al tope del schema, slug de 60, 3 links): el mensaje JSON-RPC pesa menos de 8 KB', async () => {
    const { client, store, ct } = await setup();
    const maxTitle = StartFlowInput.shape.title.maxLength;
    // Sin tope, zod deja maxLength en null: tiene que ser un número positivo.
    expect(typeof maxTitle).toBe('number');
    expect(maxTitle!).toBeGreaterThan(0);
    const wire: string[] = [];
    const onmessage = ct.onmessage!;
    ct.onmessage = (m, e) => {
      wire.push(JSON.stringify(m));
      onmessage(m, e);
    };
    for (let i = 0; i < 10; i++) {
      const title = `Masivo ${i} ${'x'.repeat(maxTitle!)}`.slice(0, maxTitle! + 1);
      const f = await store.createFlow({ tenant_id: 't1', project: 'demo', slug: `masivo-${i}-${'s'.repeat(60)}`.slice(0, 60), title });
      await store.updateFlow(f.flow_id, {
        prd_ref: { url: `https://docs.example.com/documentos/prd/${i}/${'p'.repeat(60)}` },
        rfc_ref: { url: `https://docs.example.com/documentos/rfc/${i}/${'r'.repeat(60)}` },
        change_note_ref: { url: `https://docs.example.com/documentos/nota/${i}/${'n'.repeat(60)}` },
      } as never);
    }
    await client.callTool({ name: 'find_flows', arguments: { query: 'masivo' } });
    const msg = wire.at(-1)!;
    const body = JSON.parse(JSON.parse(msg).result.content[0].text);
    expect(body.data.flows).toHaveLength(10);
    expect(body.data.flows[0].docs).toEqual({ prd: expect.any(String), rfc: expect.any(String), change_note: expect.any(String) });
    expect(Buffer.byteLength(msg, 'utf8')).toBeLessThan(8192);
  });
});
