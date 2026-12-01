import { afterEach, describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { trace } from '@opentelemetry/api';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { RoleId } from '@sdlc/core';
import { Catalog } from '@sdlc/catalog';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { InMemoryTaskSystemAdapter } from '../src/adapters/in-memory-task-system.js';
import { ConfigBackedTaskSystemProvider } from '../src/adapters/task-system-provider.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { buildToolRegistry } from '../src/mcp/tools/index.js';
import { buildMcpServer, type BuildMcpOptions } from '../src/mcp/server.js';
import { catalogRefSourceFrom, type CatalogRefSource } from '../src/mcp/shape/index.js';
import { instrumentRegistry } from '../src/telemetry/tracing.js';
import { testCtx } from './helpers/tenant-ctx.js';
import { seedFlowStatus } from './helpers/flow-status.js';

/**
 * Historia #112 (AC4): tamaño de respuesta en la span de cada tool y en el log
 * `evt:"response"` (RFC optimizer-tokens, § Observability).
 *
 * Seam: el borde MCP (`buildMcpServer`) con el registry instrumentado, como lo arman
 * index.ts y mcp-stdio.ts, y un cliente MCP real. Se mira lo que sale: las spans por la
 * API global de OTEL y lo que recibe el logger.
 */

const CATALOG_ROOT = resolve(__dirname, '../../../packages/catalog');
const ctxAs = (userId: string, roles: RoleId[]): TenantCtx => testCtx({ tenantId: 't1', userId, roles, workspaces: ['demo'] });

let provider: BasicTracerProvider | undefined;
afterEach(async () => {
  await provider?.shutdown();
  provider = undefined;
  trace.disable();
});

async function setup(opts: { catalogRefs?: BuildMcpOptions['catalogRefs'] } = {}) {
  const exporter = new InMemorySpanExporter();
  provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  trace.setGlobalTracerProvider(provider);

  const catalog = await Catalog.load(CATALOG_ROOT);
  const snapshot = await catalog.snapshot();
  const store = new InMemoryFlowStore();
  const taskSystem = new InMemoryTaskSystemAdapter();
  const registry = instrumentRegistry(
    buildToolRegistry({
      catalog,
      store,
      taskSystemProvider: new ConfigBackedTaskSystemProvider({
        configStore: new InMemoryIntegrationConfigStore(),
        inMemory: taskSystem,
      }),
    }),
    { enabled: true },
  );
  const flow = await store.createFlow({ tenant_id: 't1', project: 'demo', slug: 'obs', title: 'Obs' });
  await seedFlowStatus(store, flow.flow_id, { status: 'backlog_ready', current_phase: 'implementation' });
  // reuse + existing: get_implementation_context arma skills de escenario (si no, no trae ninguna).
  await store.updateFlow(flow.flow_id, { architecture_mode: 'reuse', codebase_status: 'existing' });
  const epic = await taskSystem.createEpic({ project_key: 'demo', title: 'E', description: 'x' }, ctxAs('alice', ['developer']));
  const ref = await taskSystem.createStory(
    { project_key: 'demo', epic_id: epic.external_id, title: 'S', description: 'd', acceptance_criteria: ['a'] },
    ctxAs('alice', ['developer']),
  );
  const story = await store.createStory({
    flow_id: flow.flow_id,
    external_id: ref.external_id,
    external_url: ref.url,
    title: 'S',
    acceptance_criteria: ['a'],
    target_repo: 'https://github.com/owner/repo',
  });

  const logs: Array<Record<string, unknown>> = [];
  const server = buildMcpServer({
    registry,
    resolveCtx: () => ctxAs('alice', ['developer', 'tech-lead']),
    catalogRefs: opts.catalogRefs ?? catalogRefSourceFrom(catalog),
    logger: { info: (obj) => logs.push(obj), warn: (obj) => logs.push(obj) },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientTransport);

  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as Array<{ type: string; text: string }>)[0]!.text;
    return { text, bytes: Buffer.byteLength(text, 'utf8') };
  };
  const full = { digest: snapshot.manifest.digest, have: snapshot.manifest.entries.map((e) => e.sha256) };
  /** get_implementation_context pide la historia tomada; el claim no se cuenta en lo que se mira. */
  const claim = async () => {
    await call('claim_story', { story_id: story.story_id, developer_id: 'alice' });
    logs.length = 0;
  };
  return { exporter, logs, call, claim, flow, story, full };
}

describe('tamaño de respuesta en la span de la tool (AC4)', () => {
  it('una sola span por llamada, con bytes, modo y refs/inline del catálogo', async () => {
    const { exporter, call, story, full } = await setup();
    const { bytes } = await call('claim_story', { story_id: story.story_id, developer_id: 'alice', catalog: full });

    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    const attrs = spans[0]!.attributes;
    expect(spans[0]!.name).toBe('mcp.tool claim_story');
    expect(attrs['sdlc.response.bytes']).toBe(bytes);
    expect(attrs['sdlc.response.mode']).toBe('compact');
    expect(attrs['sdlc.catalog.refs']).toBeGreaterThan(0);
    expect(attrs['sdlc.catalog.inline']).toBe(0);
    // Lo de siempre sigue ahí.
    expect(attrs['mcp.tool.ok']).toBe(true);
    expect(attrs['sdlc.story_id']).toBe(story.story_id);
  });

  it('sin catalog las skills cuentan como inline, y verbose queda en el modo', async () => {
    const { exporter, call, claim, story } = await setup();
    await claim();
    const { bytes } = await call('get_implementation_context', { story_id: story.story_id, verbose: true });

    const attrs = exporter.getFinishedSpans().at(-1)!.attributes;
    expect(attrs['sdlc.response.bytes']).toBe(bytes);
    expect(attrs['sdlc.response.mode']).toBe('verbose');
    expect(attrs['sdlc.catalog.refs']).toBe(0);
    expect(attrs['sdlc.catalog.inline']).toBeGreaterThan(0);
  });

  it('una tool sin contenido de catálogo marca 0 y 0', async () => {
    const { exporter, call, flow } = await setup();
    await call('get_flow_state', { flow_id: flow.flow_id });

    const attrs = exporter.getFinishedSpans()[0]!.attributes;
    expect(attrs['sdlc.catalog.refs']).toBe(0);
    expect(attrs['sdlc.catalog.inline']).toBe(0);
  });
});

describe('log evt:"response" (AC4)', () => {
  it('lleva tool, workspace, bytes, mode, catalog_hit, catalog_source, flow_id y story_id', async () => {
    const { logs, call, story, full } = await setup();
    const { bytes } = await call('claim_story', { story_id: story.story_id, developer_id: 'alice', catalog: full });

    expect(logs).toEqual([
      {
        evt: 'response',
        tool: 'claim_story',
        workspace: 'demo',
        bytes,
        mode: 'compact',
        catalog_hit: true,
        // #131: de dónde salió el catálogo declarado (input, claim o null).
        catalog_source: 'input',
        // #160: skills con contenido y skills como ref en la respuesta de claim_story.
        skills_sent: 0,
        skills_ref: expect.any(Number),
        flow_id: story.flow_id,
        story_id: story.story_id,
      },
    ]);
  });

  it('sin catalog, o con otro digest, catalog_hit es false', async () => {
    const { logs, call, claim, story, full } = await setup();
    await claim();
    await call('get_implementation_context', { story_id: story.story_id });
    await call('get_implementation_context', { story_id: story.story_id, catalog: { ...full, digest: 'sha256:otro' } });

    expect(logs.map((l) => l.catalog_hit)).toEqual([false, false]);
  });

  it('un rechazo también se loguea, con los ids del input', async () => {
    const { logs, call } = await setup();
    await call('get_flow_state', { flow_id: 't1:demo:no-existe' });

    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ evt: 'response', tool: 'get_flow_state', workspace: 'demo', flow_id: 't1:demo:no-existe', story_id: null });
  });

  it('no lleva contenido de la respuesta ni del input', async () => {
    const { logs, call, claim, story } = await setup();
    await claim();
    await call('get_implementation_context', { story_id: story.story_id, rfc_markdown: '# RFC secreto-del-rfc' });

    expect(JSON.stringify(logs)).not.toContain('secreto-del-rfc');
    expect(Object.keys(logs[0]!).sort()).toEqual(
      ['evt', 'tool', 'workspace', 'bytes', 'mode', 'catalog_hit', 'catalog_source', 'flow_id', 'story_id'].sort(),
    );
  });

  it('si el manifest falla, la tool responde con el contenido inline y queda un warn', async () => {
    const failing: () => Promise<CatalogRefSource> = async () => {
      throw new Error('snapshot roto');
    };
    const { logs, call, claim, story, full } = await setup({ catalogRefs: failing });
    await claim();
    const { text } = await call('get_implementation_context', { story_id: story.story_id, catalog: full });

    expect(JSON.parse(text).ok).toBe(true);
    expect(logs[0]).toMatchObject({ evt: 'catalog.refs_failed', tool: 'get_implementation_context' });
    expect(logs[1]).toMatchObject({ evt: 'response', catalog_hit: false });
  });
});
