import { afterEach, describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import Fastify from 'fastify';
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
import { buildMcpServer } from '../src/mcp/server.js';
import { InMemoryGateStore } from '../src/gate/index.js';
import { registerDebugToolRoute } from '../src/http/mcp-transport.js';
import { projectFlowForStory, shapeResponse, summarizeBacklogDraft, splitCommonInput, verbosePolicyFrom, workspaceOf } from '../src/mcp/shape/index.js';
import { loadConfig } from '../src/config.js';
import { testCtx } from './helpers/tenant-ctx.js';
import { seedFlowStatus } from './helpers/flow-status.js';

/**
 * Historia #107 (épica #105, RFC optimizer-tokens): el proyector de respuestas compactas.
 *
 * Seams:
 *  - El borde MCP (`buildMcpServer`), con un cliente MCP real sobre un transport en
 *    memoria: lo que ve Claude Code.
 *  - `shapeResponse`, para el contrato por tool de las tools cuyo camino feliz exige un
 *    PR provider real (submit_qa_results, request_code_review, submit_review_outcome).
 *  - La debug surface REST (`registerDebugToolRoute`), que sigue cruda.
 */

const CATALOG_ROOT = resolve(__dirname, '../../../packages/catalog');

const ctxAs = (userId: string, roles: RoleId[]): TenantCtx =>
  testCtx({ tenantId: 't1', userId, roles, workspaces: ['demo'] });

async function setup(opts: { verboseResponses?: string[] } = {}) {
  const catalog = await Catalog.load(CATALOG_ROOT);
  const store = new InMemoryFlowStore();
  const taskSystem = new InMemoryTaskSystemAdapter();
  const registry = buildToolRegistry({
    catalog,
    store,
    taskSystemProvider: new ConfigBackedTaskSystemProvider({
      configStore: new InMemoryIntegrationConfigStore(),
      inMemory: taskSystem,
    }),
    gate: { store: new InMemoryGateStore(), enabled: true },
  });

  const flow = await store.createFlow({ tenant_id: 't1', project: 'demo', slug: 'compact', title: 'Compact' });
  await seedFlowStatus(store, flow.flow_id, { status: 'backlog_ready', current_phase: 'implementation' });
  const epic = await taskSystem.createEpic({ project_key: 'demo', title: 'E', description: 'x' }, ctxAs('alice', ['developer']));
  const newStory = async (title: string) => {
    const ref = await taskSystem.createStory(
      { project_key: 'demo', epic_id: epic.external_id, title, description: 'd', acceptance_criteria: ['a', 'b'] },
      ctxAs('alice', ['developer']),
    );
    return store.createStory({
      flow_id: flow.flow_id,
      external_id: ref.external_id,
      external_url: ref.url,
      title,
      acceptance_criteria: ['a', 'b'],
      target_repo: 'https://github.com/owner/repo',
    });
  };
  const story = await newStory('S');

  let ctx = ctxAs('alice', ['developer']);
  const server = buildMcpServer({
    registry,
    resolveCtx: () => ctx,
    ...(opts.verboseResponses ? { verboseWorkspace: verbosePolicyFrom(opts.verboseResponses) } : {}),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientTransport);

  /** Llama la tool por MCP y devuelve el texto crudo y el JSON parseado. */
  const call = async (name: string, args: Record<string, unknown>, as?: TenantCtx) => {
    if (as) ctx = as;
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as Array<{ type: string; text: string }>)[0]!.text;
    return { text, body: JSON.parse(text) as Record<string, any>, isError: res.isError === true };
  };

  return { store, registry, flow, story, newStory, call, client };
}

/** Una respuesta compacta de story: exactamente estas claves en `data`. */
function expectCompact(body: Record<string, any>, keys: string[], detail: string) {
  expect(body.ok).toBe(true);
  expect(Object.keys(body.data).sort()).toEqual([...keys].sort());
  expect(Array.isArray(body.next_actions)).toBe(true);
  expect(body.detail).toBe(detail);
}

describe('borde MCP: respuestas compactas por defecto (AC1, AC2)', () => {
  it('claim_story compacto trae story_id, status, target_repo, component_kind, gate_lease y skills', async () => {
    const { story, call } = await setup();
    const { text, body } = await call('claim_story', { story_id: story.story_id, developer_id: 'alice' });

    expect(text).not.toMatch(/\n/); // sin indentación
    expectCompact(
      body,
      ['story_id', 'status', 'target_repo', 'component_kind', 'gate_lease', 'skills'],
      'get_implementation_context',
    );
    expect(body.data.story_id).toBe(story.story_id);
    expect(body.data.status).toBe('claimed');
    expect(body.next_actions).toEqual(['report_progress({status:"in_progress"})']);
    expect(body).not.toHaveProperty('data.story');
    expect(body).not.toHaveProperty('data.rfc_ref');
  });

  it('claim_story compacto conserva gate_lease también en el re-claim idempotente', async () => {
    const { story, call } = await setup();
    await call('claim_story', { story_id: story.story_id, developer_id: 'alice' });
    const { body } = await call('claim_story', { story_id: story.story_id, developer_id: 'alice' });

    expect(body.data.idempotent).toBe(true);
    expect(body.data.gate_lease).toEqual({ lease_id: expect.any(String), expires_at: expect.any(String) });
  });

  it('report_progress, generate_qa_plan, block_story y discard_story devuelven su contrato compacto', async () => {
    const { story, newStory, call } = await setup();
    await call('claim_story', { story_id: story.story_id, developer_id: 'alice' });

    const progress = await call('report_progress', {
      story_id: story.story_id,
      status: 'in_review',
      pr_url: 'https://github.com/owner/repo/pull/1',
    });
    expect(progress.text).not.toMatch(/\n/);
    expectCompact(progress.body, ['story_id', 'status', 'pr_url'], 'get_implementation_context');
    expect(progress.body.data).toEqual({
      story_id: story.story_id,
      status: 'in_review',
      pr_url: 'https://github.com/owner/repo/pull/1',
    });
    expect(progress.body.next_actions.length).toBeGreaterThan(0);

    const qa = ctxAs('quincy', ['qa']);
    const plan = await call('generate_qa_plan', { story_id: story.story_id }, qa);
    expectCompact(plan.body, ['story_id', 'qa_plan'], 'get_implementation_context');
    expect(plan.body.data.qa_plan).not.toHaveProperty('generated_at');
    // Un caso de criterio no repite el texto del criterio ni `ac_ref` igual a `case_id` (#112).
    expect(plan.body.data.qa_plan.cases[0]).toEqual({ case_id: 'AC-1' });
    expect(plan.body.data.qa_plan.cases.at(-1)).toEqual({
      case_id: 'EDGE-2',
      description: 'Concurrent or duplicate request handling',
    });
    expect(plan.body.next_actions).toEqual(['submit_qa_results']);

    const blocked = await call('block_story', { story_id: story.story_id, reason: 'smoke falla' }, qa);
    expectCompact(blocked.body, ['story_id', 'status'], 'get_implementation_context');
    expect(blocked.body.data.status).toBe('blocked');

    const extra = await newStory('De más');
    const discarded = await call(
      'discard_story',
      { story_id: extra.story_id, reason: 'duplicada' },
      ctxAs('tina', ['tech-lead']),
    );
    expectCompact(discarded.body, ['story_id', 'status'], 'get_flow_state');
    expect(discarded.body.data).toEqual({ story_id: extra.story_id, status: 'discarded' });
  });
});

describe('verbose por llamada y VERBOSE_RESPONSES (AC3)', () => {
  it('todas las tools anuncian verbose y catalog como opcionales', async () => {
    const { client } = await setup();
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(20);
    for (const t of tools) {
      const props = t.inputSchema.properties as Record<string, unknown>;
      expect(props, t.name).toHaveProperty('verbose');
      expect(props, t.name).toHaveProperty('catalog');
      expect(t.inputSchema.required ?? [], t.name).not.toContain('verbose');
      expect(t.inputSchema.required ?? [], t.name).not.toContain('catalog');
    }
  });

  it('una llamada con catalog y verbose:false valida y responde compacto', async () => {
    const { story, call } = await setup();
    const { body } = await call('claim_story', {
      story_id: story.story_id,
      developer_id: 'alice',
      verbose: false,
      catalog: { digest: 'sha256:abc', have: [] },
    });
    expect(body.ok).toBe(true);
    expect(body.detail).toBe('get_implementation_context');
  });

  it('catalog.have con más de 500 entradas se rechaza en la validación del input', async () => {
    const { story, client } = await setup();
    const have = Array.from({ length: 501 }, (_, i) => `sha-${i}`);
    const res = await client.callTool({
      name: 'claim_story',
      arguments: { story_id: story.story_id, developer_id: 'alice', catalog: { digest: 'sha256:d', have } },
    });
    expect(res.isError).toBe(true);
    expect((res.content as Array<{ text: string }>)[0]!.text).toMatch(/validation/i);
  });

  it('verbose:true devuelve el shape completo, sin indentación y sin detail', async () => {
    const { story, registry, call } = await setup();
    const { text, body } = await call('claim_story', { story_id: story.story_id, developer_id: 'alice', verbose: true });

    expect(text).not.toMatch(/\n/);
    expect(body).not.toHaveProperty('detail');
    // El mismo shape que devuelve el handler (lo que ve la debug surface REST); el
    // re-claim de abajo sólo agrega `idempotent`.
    const raw = (await registry
      .get('claim_story')!
      .handler({ story_id: story.story_id, developer_id: 'alice' }, ctxAs('alice', ['developer']))) as Record<string, any>;
    expect([...Object.keys(body.data), 'idempotent'].sort()).toEqual(Object.keys(raw.data).sort());
    expect(body.data.story.story_id).toBe(story.story_id);
    expect(body.data.rfc_ref).toBeDefined();
  });

  it.each([
    ['*', ['*']],
    ['lista con el workspace', ['otro', 'demo']],
  ])('VERBOSE_RESPONSES %s devuelve el shape completo', async (_label, list) => {
    const { story, call } = await setup({ verboseResponses: list });
    const { text, body } = await call('claim_story', { story_id: story.story_id, developer_id: 'alice' });
    expect(text).not.toMatch(/\n/);
    expect(body.data.story.story_id).toBe(story.story_id);
    expect(body).not.toHaveProperty('detail');
  });

  it.each([
    ['vacía', []],
    ['con otros workspaces', ['otro', 'kanso']],
  ])('VERBOSE_RESPONSES %s deja el compacto', async (_label, list) => {
    const { story, call } = await setup({ verboseResponses: list });
    const { body } = await call('claim_story', { story_id: story.story_id, developer_id: 'alice' });
    expect(body).not.toHaveProperty('data.story');
    expect(body.detail).toBe('get_implementation_context');
  });

  it('loadConfig parsea VERBOSE_RESPONSES con la sintaxis de APPROVALS_REQUIRED', () => {
    const prev = process.env.VERBOSE_RESPONSES;
    try {
      delete process.env.VERBOSE_RESPONSES;
      expect(loadConfig().verboseResponses).toEqual([]);
      process.env.VERBOSE_RESPONSES = '';
      expect(loadConfig().verboseResponses).toEqual([]);
      process.env.VERBOSE_RESPONSES = '*';
      expect(loadConfig().verboseResponses).toEqual(['*']);
      process.env.VERBOSE_RESPONSES = ' nigav-web, kanso ,';
      expect(loadConfig().verboseResponses).toEqual(['nigav-web', 'kanso']);
    } finally {
      if (prev === undefined) delete process.env.VERBOSE_RESPONSES;
      else process.env.VERBOSE_RESPONSES = prev;
    }
  });

  it('el input común se separa del de la tool antes del handler', () => {
    const { common, rest } = splitCommonInput({
      story_id: 's',
      verbose: true,
      catalog: { digest: 'sha256:d', have: ['x'] },
    });
    expect(common).toEqual({ verbose: true, catalog: { digest: 'sha256:d', have: ['x'] } });
    expect(rest).toEqual({ story_id: 's' });
    expect(splitCommonInput({ story_id: 's' })).toEqual({ common: {}, rest: { story_id: 's' } });
  });
});

describe('get_flow_state y rechazos (AC4)', () => {
  async function withEvents() {
    const s = await setup();
    for (let i = 0; i < 12; i++) {
      await s.store.appendEvent({ flow_id: s.flow.flow_id, type: 'story.claimed', actor: `u${i}`, payload: { i } });
    }
    return s;
  }

  it('compacto: los últimos 5 eventos con {type, ts, actor}, sin payload', async () => {
    const { flow, call } = await withEvents();
    const { text, body } = await call('get_flow_state', { flow_id: flow.flow_id });

    expect(text).not.toMatch(/\n/);
    expect(body.ok).toBe(true);
    expect(body.data.recent_events).toHaveLength(5);
    for (const e of body.data.recent_events) expect(Object.keys(e).sort()).toEqual(['actor', 'ts', 'type']);
    expect(body.data.recent_events.map((e: { actor: string }) => e.actor)).toEqual(['u7', 'u8', 'u9', 'u10', 'u11']);
    // El resto del estado (el flow_id es el input: no se repite en el flow, #609).
    expect(body.data.flow.flow_id).toBeUndefined();
    expect(body.data.flow.status).toBe('backlog_ready');
    expect(body.data).toHaveProperty('workspace');
    // Sin aprobaciones ni aprobación pendiente no viajan (#609).
    expect(body.data).not.toHaveProperty('approvals');
    expect(body.data).not.toHaveProperty('pending_approval');
    expect(body.next_actions.length).toBeGreaterThan(0);
  });

  it('compacto con menos de 5 eventos los devuelve todos', async () => {
    const { flow, store, call } = await setup();
    await store.appendEvent({ flow_id: flow.flow_id, type: 'story.claimed', actor: 'solo', payload: {} });
    const { body } = await call('get_flow_state', { flow_id: flow.flow_id });
    const events = await store.listEvents(flow.flow_id);
    expect(events.length).toBeLessThan(5);
    expect(body.data.recent_events).toHaveLength(events.length);
    expect(body.data.recent_events.at(-1)).toEqual({ type: 'story.claimed', ts: expect.any(String), actor: 'solo' });
  });

  it.each([false, true])('story_status: una entrada por historia, clave external_id (verbose=%s)', async (verbose) => {
    const { flow, story, newStory, store, call } = await setup();
    const other = await newStory('T');
    await store.updateStory(other.story_id, { status: 'in_review' });
    const { body } = await call('get_flow_state', { flow_id: flow.flow_id, ...(verbose ? { verbose } : {}) });
    expect(body.data.story_status).toEqual({ [story.external_id]: 'created', [other.external_id]: 'in_review' });
    // `stories` conserva su forma: la lista de story_id.
    expect(body.data.stories).toEqual([story.story_id, other.story_id]);
  });

  it.each([false, true])('story_status: una historia reabierta no pisa a la original (verbose=%s)', async (verbose) => {
    const { flow, story, store, call } = await setup();
    const reopened = await store.createStory({
      flow_id: flow.flow_id,
      external_id: story.external_id,
      external_url: story.external_url,
      title: 'S (reabierta)',
      acceptance_criteria: ['a'],
      target_repo: 'https://github.com/owner/repo',
      rework: 2,
    });
    expect(reopened.story_id).toBe(`${story.story_id}~2`);
    // Cambia el status con tools reales: la original se reclama y la reabierta pasa a in_progress.
    const claimed = await call('claim_story', { story_id: story.story_id, developer_id: 'alice' });
    expect(claimed.body.ok).toBe(true);
    const reclaimed = await call('claim_story', { story_id: reopened.story_id, developer_id: 'alice' });
    expect(reclaimed.body.ok).toBe(true);
    const progress = await call('report_progress', { story_id: reopened.story_id, status: 'in_progress' });
    expect(progress.body.ok).toBe(true);

    const { body } = await call('get_flow_state', { flow_id: flow.flow_id, ...(verbose ? { verbose } : {}) });
    expect(body.data.story_status).toEqual({ [story.external_id]: 'claimed', [`${story.external_id}~2`]: 'in_progress' });
    expect(body.data.stories).toEqual([story.story_id, reopened.story_id]);
  });

  it('verbose: los últimos 10 eventos completos', async () => {
    const { flow, call } = await withEvents();
    const { body } = await call('get_flow_state', { flow_id: flow.flow_id, verbose: true });
    expect(body.data.recent_events).toHaveLength(10);
    expect(body.data.recent_events.at(-1)).toMatchObject({ actor: 'u11', payload: { i: 11 } });
  });

  it.each([false, true])('un ok:false sale sin cambios (verbose=%s)', async (verbose) => {
    const { story, registry, call } = await setup();
    const args = { story_id: story.story_id, developer_id: 'otra-persona' };
    const raw = await registry.get('claim_story')!.handler(args, ctxAs('alice', ['developer']));
    const { text, body, isError } = await call('claim_story', { ...args, verbose });

    expect(isError).toBe(true);
    expect(body).toEqual(raw);
    expect(text).toBe(JSON.stringify(raw));
    expect(body).not.toHaveProperty('detail');
  });

  it('un ok:false en get_flow_state también sale tal cual', async () => {
    const { call } = await setup();
    const { body, isError } = await call('get_flow_state', { flow_id: 't1:demo:no-existe' });
    expect(isError).toBe(true);
    expect(Object.keys(body).sort()).toEqual(['error', 'ok']);
  });
});

describe('debug surface REST (AC5)', () => {
  const apps: Array<{ close: () => Promise<unknown> }> = [];
  afterEach(async () => {
    while (apps.length) await apps.pop()!.close();
  });

  it('POST /mcp/tools/:name devuelve el resultado crudo del handler, también con verbose:false', async () => {
    const { story, registry } = await setup();
    const app = Fastify();
    apps.push(app);
    registerDebugToolRoute(app, { registry, authenticate: async () => ctxAs('alice', ['developer']) });
    await app.ready();

    const res = await app.inject({
      method: 'POST',
      url: '/mcp/tools/claim_story',
      payload: { story_id: story.story_id, developer_id: 'alice', verbose: false },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(body.data.story.story_id).toBe(story.story_id);
    expect(body.data.gate_lease).toBeDefined();
    expect(body).not.toHaveProperty('detail');
  });
});

// ---------------------------------------------------------------------------
// Contrato por tool de las que necesitan un PR provider real para el camino feliz.
// El fixture tiene el shape que devuelven los handlers (ver review-tools.test.ts).
// ---------------------------------------------------------------------------

const fullStory = {
  story_id: 't1:demo:f::7',
  flow_id: 't1:demo:f',
  external_id: '7',
  external_url: 'https://github.com/owner/repo/issues/7',
  title: 'S',
  acceptance_criteria: ['a', 'b'],
  status: 'qa_passed',
  assignee: 'alice',
  pr_url: 'https://github.com/owner/repo/pull/9',
  qa_plan: { cases: [{ case_id: 'AC-1', description: 'a', ac_ref: 'AC-1', type: 'ac' }], generated_at: 'x' },
  created_at: 'x',
  updated_at: 'x',
};
const fullFlow = { flow_id: 't1:demo:f', project: 'demo', status: 'impl_in_review', current_phase: 'review', title: 'F' };

describe('contrato compacto por tool (AC1)', () => {
  it('submit_qa_results: story_id, status, verdict', () => {
    const { response } = shapeResponse('submit_qa_results', {
      ok: true,
      data: { story: fullStory, verdict: 'passed', envelope: { schema: 'sdlc.qa-result/v1' } },
      next_actions: ['request_code_review'],
    });
    expect(response).toEqual({
      ok: true,
      data: { story_id: fullStory.story_id, status: 'qa_passed', verdict: 'passed' },
      next_actions: ['request_code_review'],
      detail: 'get_implementation_context',
    });
  });

  it('request_code_review: story_id, status, pr_url, reviewer_ids (del input)', () => {
    const { response } = shapeResponse(
      'request_code_review',
      { ok: true, data: { story: fullStory, flow: fullFlow }, next_actions: ['submit_review_outcome'] },
      { input: { story_id: fullStory.story_id, reviewer_ids: ['bob'] } },
    );
    expect(response).toEqual({
      ok: true,
      data: { story_id: fullStory.story_id, status: 'qa_passed', pr_url: fullStory.pr_url, reviewer_ids: ['bob'] },
      next_actions: ['submit_review_outcome'],
      detail: 'get_flow_state',
    });
  });

  it('submit_review_outcome: story_id, status, flow_status, stories_pending', () => {
    const { response } = shapeResponse('submit_review_outcome', {
      ok: true,
      data: { story: { ...fullStory, status: 'merged' }, flow: fullFlow, stories_pending: 2 },
      next_actions: ['get_flow_state({flow_id:"t1:demo:f"})'],
    });
    expect(response).toEqual({
      ok: true,
      data: { story_id: fullStory.story_id, status: 'merged', flow_status: 'impl_in_review', stories_pending: 2 },
      next_actions: ['get_flow_state({flow_id:"t1:demo:f"})'],
      detail: 'get_flow_state',
    });
  });

  it('una tool sin compacto sale tal cual', () => {
    const result = { ok: true, data: { user_id: 'alice', catalog_digest: 'sha256:x' }, next_actions: [] };
    expect(shapeResponse('whoami', result).response).toBe(result);
  });

  it('no compacta submit_prd, submit_rfc ni submit_backlog_draft', () => {
    for (const tool of ['submit_prd', 'submit_rfc', 'submit_backlog_draft']) {
      const result = { ok: true, data: { flow: fullFlow, doc: { url: 'https://x' } }, next_actions: ['x'] };
      expect(shapeResponse(tool, result).response).toBe(result);
    }
  });

  it('VERBOSE_RESPONSES se evalúa contra el workspace del flow que devolvió el handler', () => {
    expect(workspaceOf({ ok: true, data: { story: fullStory } }, {})).toBe('demo');
    expect(workspaceOf({ ok: true, data: { flow: { project: 'kanso' } } }, {})).toBe('kanso');
    expect(workspaceOf({ ok: false, error: 'x' }, { story_id: 't1:nigav-web:s::1' })).toBe('nigav-web');
    expect(workspaceOf({ ok: true, data: {} }, { project: 'p' })).toBe('p');

    const policy = verbosePolicyFrom(['demo']);
    const result = { ok: true, data: { story: fullStory, flow: fullFlow, stories_pending: 0 }, next_actions: [] };
    expect(shapeResponse('submit_review_outcome', result, { workspaceVerbose: policy })).toEqual({
      // El detail no depende de si el flow trae borrador (#214).
      response: { ...result, detail: 'get_flow_state' },
      mode: 'verbose',
    });
  });
});

describe('las tools de historia no traen backlog_draft (#155)', () => {
  const STORY_TOOLS = [
    'claim_story', 'report_progress', 'generate_qa_plan', 'submit_qa_results',
    'request_code_review', 'submit_review_outcome', 'block_story', 'discard_story',
  ];
  const flow = { flow_id: 'f', status: 'impl_in_review', backlog_draft: { epic: {}, stories: [{ title: 'x'.repeat(500) }], sha256: 'a' } };
  const story = { story_id: 'f::1', status: 'in_progress' };
  const raw = { ok: true, data: { story, flow }, next_actions: ['get_flow_state'] };

  it('projectFlowForStory saca backlog_draft y no muta el flow', () => {
    const out = projectFlowForStory(flow);
    expect(out).not.toHaveProperty('backlog_draft');
    expect(out).toMatchObject({ flow_id: 'f', status: 'impl_in_review' });
    expect(flow).toHaveProperty('backlog_draft');
  });

  for (const tool of STORY_TOOLS) {
    for (const verbose of [true, false]) {
      it(`${tool} (${verbose ? 'verbose' : 'compacto'}) no lleva backlog_draft`, () => {
        const { response } = shapeResponse(tool, raw, { verbose, input: {} });
        expect(JSON.stringify(response)).not.toContain('backlog_draft');
        if (verbose) expect((response as any).data.flow).toMatchObject({ flow_id: 'f' });
        if (verbose) expect((response as any).detail).toBe('get_flow_state');
      });
    }
  }

  const draft = {
    epic: { title: 'e' },
    stories: [
      { title: 'a', acceptance_criteria: ['c1', 'c2'] },
      { title: 'b', acceptance_criteria: ['c3'] },
    ],
    sha256: 'abc',
    submitted_by: 'pmo',
    submitted_at: '2026-01-01T00:00:00Z',
  };
  const planFlow = { flow_id: 'f', status: 'rfc_ready', backlog_draft: draft };
  const SUMMARY = { sha256: 'abc', story_count: 2, criteria_count: 3, submitted_at: '2026-01-01T00:00:00Z' };

  it('summarizeBacklogDraft resume el borrador y no muta el flow (#172)', () => {
    const out = summarizeBacklogDraft(planFlow) as any;
    expect(out.backlog_draft).toEqual(SUMMARY);
    expect(out.flow_id).toBe('f');
    expect(planFlow.backlog_draft).toBe(draft);
    const sin = { flow_id: 'f' };
    expect(summarizeBacklogDraft(sin)).toBe(sin);
  });

  it('get_flow_state compacto resume backlog_draft; con verbose:true lo devuelve completo (#172)', () => {
    const raw = { ok: true, data: { flow: planFlow, recent_events: [] }, next_actions: [] };
    const compact = shapeResponse('get_flow_state', raw, { input: {} }).response as any;
    expect(compact.data.flow.backlog_draft).toEqual(SUMMARY);
    expect(JSON.stringify(compact)).not.toContain('acceptance_criteria');
    const verbose = shapeResponse('get_flow_state', raw, { verbose: true, input: {} }).response as any;
    expect(verbose.data.flow.backlog_draft).toEqual(draft);
  });

  const ref = (n: number) => ({ external_id: String(n), url: `https://x.test/${n}`, extra: 'x'.repeat(50) });
  const planRaw: Record<string, Record<string, unknown>> = {
    create_epic: { flow: planFlow, epic_ref: ref(1) },
    create_stories: { story_refs: [ref(2), ref(3)], criteria_confirmed: { by: 'pm', at: 't', self_signed: false } },
    sync_backlog: { flow: planFlow, backlog: { epic: ref(1), stories: [ref(2), ref(3)], subtasks: [ref(4)] } },
  };

  for (const [tool, data] of Object.entries(planRaw)) {
    it(`${tool} compacto: ids, urls y conteos, sin backlog_draft; verbose lo trae entero (#172)`, () => {
      const raw = { ok: true, data, next_actions: ['x'] };
      const compact = shapeResponse(tool, raw, { input: {} }).response as any;
      const text = JSON.stringify(compact);
      expect(text).not.toContain('backlog_draft');
      expect(text).not.toContain('extra');
      expect(compact.next_actions).toEqual(['x']);
      expect(compact.detail).toBe('get_flow_state');
      expect(shapeResponse(tool, raw, { verbose: true, input: {} }).response).toBe(raw);
    });
  }

  it('create_epic, create_stories y sync_backlog compactos conservan lo que usa el paso siguiente (#172)', () => {
    const out = (tool: string) => (shapeResponse(tool, { ok: true, data: planRaw[tool], next_actions: [] }, { input: {} }).response as any).data;
    expect(out('create_epic')).toEqual({ flow_id: 'f', status: 'rfc_ready', epic_ref: { external_id: '1', url: 'https://x.test/1' } });
    expect(out('create_stories')).toMatchObject({
      story_count: 2,
      story_refs: [{ external_id: '2', url: 'https://x.test/2' }, { external_id: '3', url: 'https://x.test/3' }],
      criteria_confirmed: { by: 'pm' },
    });
    expect(out('sync_backlog')).toMatchObject({ flow_id: 'f', story_count: 2, subtask_count: 1, epic_ref: { external_id: '1' } });
  });
});

describe('get_flow_state compacto (#609)', () => {
  const flowFull = {
    flow_id: 't1:demo:compact',
    tenant_id: 't1',
    project: 'demo',
    slug: 'compact',
    title: 'Compact',
    status: 'rfc_ready',
    current_phase: 'shaping',
    doc_folder_path: ['a', 'b'],
    adr_count: 1,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-02T00:00:00Z',
    prd_ref: { url: 'https://d/prd', repo_path: 'docs/prd.md', sha256: 'a'.repeat(64), external_id: 'x', gdoc_id: 'g' },
    rfc_ref: { url: 'https://d/rfc', repo_path: 'docs/rfc.md', sha256: 'b'.repeat(64), mirrors: [{ url: 'https://m' }] },
    change_note_ref: { url: 'https://d/cn', sha256: 'c'.repeat(64) },
    adr_refs: [{ url: 'https://d/adr1', repo_path: 'docs/adr/1.md', sha256: 'd'.repeat(64) }],
    epic_external_id: null,
    components: [],
    backlog_draft: { stories: [{ acceptance_criteria: ['a', 'b'] }], sha256: 'e'.repeat(64), submitted_at: 't' },
  };
  const rawData = {
    flow: flowFull,
    workspace: { workspace_id: 'demo', self_signoff: false },
    approvals: {
      rfc: { sha256: 'b'.repeat(64), approved_by: 'pm', approved_at: 't', self_signed: false, doc_status: { status: 'updated', attempts: 1, at: 't' } },
      prd: { sha256: 'a'.repeat(64), approved_by: 'pm', approved_at: 't', self_signed: true, doc_status: null },
      acceptance_criteria: { sha256: 'f'.repeat(64), approved_by: 'pm', approved_at: 't', self_signed: false, doc_status: { status: 'failed', attempts: 3, at: 't', error: 'x' } },
    },
    pending_approval: { artifact: 'acceptance_criteria', owner_role: 'product-manager' },
    stories: ['t1:demo:compact::1'],
    story_status: { '1': 'created' },
    recent_events: [{ flow_id: 'x', type: 'story.claimed', actor: 'u', ts: 't', payload: { a: 1 } }],
  };
  const raw = { ok: true, data: rawData, next_actions: ['claim_story'] };
  const compact = () => (shapeResponse('get_flow_state', raw, { input: {} }).response as any).data;

  const hasEmpty = (v: unknown): boolean => {
    if (v === null) return true;
    if (Array.isArray(v)) return v.length === 0 || v.some(hasEmpty);
    if (typeof v === 'object') {
      const vals = Object.values(v as object);
      return vals.length === 0 || vals.some(hasEmpty);
    }
    return false;
  };

  it('el flow no trae tenant_id, project, slug, doc_folder_path, adr_count ni created_at', () => {
    const flow = compact().flow;
    for (const k of ['tenant_id', 'project', 'slug', 'doc_folder_path', 'adr_count', 'created_at']) {
      expect(flow, k).not.toHaveProperty(k);
    }
    expect(flow).toMatchObject({ title: 'Compact', status: 'rfc_ready', current_phase: 'shaping' });
  });

  it('prd_ref, rfc_ref, change_note_ref y cada adr_refs salen como {url, repo_path}', () => {
    const flow = compact().flow;
    expect(flow.prd_ref).toEqual({ url: 'https://d/prd', repo_path: 'docs/prd.md' });
    expect(flow.rfc_ref).toEqual({ url: 'https://d/rfc', repo_path: 'docs/rfc.md' });
    expect(flow.change_note_ref).toEqual({ url: 'https://d/cn' });
    expect(flow.adr_refs).toEqual([{ url: 'https://d/adr1', repo_path: 'docs/adr/1.md' }]);
  });

  it('approvals: doc_status sólo cuando su status no es updated (failed, pending), decisión de la sesión principal', () => {
    expect(compact().approvals.acceptance_criteria.doc_status).toEqual({ status: 'failed', attempts: 3, at: 't', error: 'x' });
    expect(shapeResponse('get_flow_state', raw, { verbose: true, input: {} }).response).toBe(raw);
  });

  it('adr_refs no deja elementos vacíos', () => {
    const r = shapeResponse(
      'get_flow_state',
      { ok: true, data: { ...rawData, flow: { ...flowFull, adr_refs: [{ sha256: 'x' }, { url: 'https://d/a', repo_path: 'p' }] } }, next_actions: [] },
      { input: {} },
    ).response as any;
    expect(r.data.flow.adr_refs).toEqual([{ url: 'https://d/a', repo_path: 'p' }]);
  });

  it('approvals sin doc_status updated, con el resto de cada aprobación', () => {
    const { approvals } = compact();
    expect(approvals.rfc).toEqual({ sha256: 'b'.repeat(64), approved_by: 'pm', approved_at: 't', self_signed: false });
    expect(approvals.prd).not.toHaveProperty('doc_status');
  });

  it('no trae claves null ni arrays u objetos vacíos', () => {
    const flow = compact().flow;
    expect(flow).not.toHaveProperty('epic_external_id');
    expect(flow).not.toHaveProperty('components');
    const empty = shapeResponse(
      'get_flow_state',
      { ok: true, data: { ...rawData, approvals: {}, pending_approval: null, stories: [], story_status: {} }, next_actions: [] },
      { input: {} },
    ).response as any;
    for (const k of ['approvals', 'pending_approval', 'stories', 'story_status']) expect(empty.data, k).not.toHaveProperty(k);
    expect(hasEmpty(compact())).toBe(false);
  });

  it('lo demás queda: pending_approval no nulo, story_status, stories, backlog_draft resumido, workspace y eventos', () => {
    const data = compact();
    expect(data.pending_approval).toEqual(rawData.pending_approval);
    expect(data.stories).toEqual(rawData.stories);
    expect(data.story_status).toEqual(rawData.story_status);
    expect(data.workspace).toEqual({ workspace_id: 'demo', self_signoff: false });
    expect(data.flow.backlog_draft).toEqual({ sha256: 'e'.repeat(64), story_count: 1, criteria_count: 2, submitted_at: 't' });
    expect(data.recent_events).toEqual([{ type: 'story.claimed', ts: 't', actor: 'u' }]);
  });

  it('verbose:true devuelve el shape completo, idéntico al de hoy, y no muta la entrada', () => {
    const before = JSON.stringify(raw);
    expect(shapeResponse('get_flow_state', raw, { verbose: true, input: {} }).response).toBe(raw);
    compact();
    expect(JSON.stringify(raw)).toBe(before);
  });

  it('por MCP: el compacto no lleva project y VERBOSE_RESPONSES se decide con el project del flow antes de proyectar', async () => {
    const compactRun = await setup({ verboseResponses: ['otro'] });
    const c = await compactRun.call('get_flow_state', { flow_id: compactRun.flow.flow_id });
    expect(c.body.data.flow).not.toHaveProperty('project');
    expect(c.body.data.flow).not.toHaveProperty('tenant_id');
    expect(c.body.data.workspace.workspace_id).toBe('demo');

    const verboseRun = await setup({ verboseResponses: ['demo'] });
    const v = await verboseRun.call('get_flow_state', { flow_id: verboseRun.flow.flow_id });
    expect(v.body.data.flow.project).toBe('demo');
    expect(v.body.data.flow.tenant_id).toBe('t1');
    expect(v.body).not.toHaveProperty('detail');
  });
});
