import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { RoleId, StoryStatus } from '@sdlc/core';
import { Catalog } from '@sdlc/catalog';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { InMemoryTaskSystemAdapter } from '../src/adapters/in-memory-task-system.js';
import { ConfigBackedTaskSystemProvider } from '../src/adapters/task-system-provider.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { buildToolRegistry } from '../src/mcp/tools/index.js';
import { buildMcpServer } from '../src/mcp/server.js';
import { shapeResponse } from '../src/mcp/shape/index.js';
import { testCtx } from './helpers/tenant-ctx.js';
import { seedFlowStatus } from './helpers/flow-status.js';

/**
 * Historia #577 (épica #576): `get_implementation_context` compacto. Seam: el borde MCP
 * con un cliente real (lo que ve el agente) y `shapeResponse` para `for` y `verbose`.
 */

const CATALOG_ROOT = resolve(__dirname, '../../../packages/catalog');
const ACS = ['criterio uno', 'criterio dos', 'criterio tres'];
const PR = 'https://github.com/owner/repo/pull/7';
const ctxAs = (userId: string, roles: RoleId[]): TenantCtx => testCtx({ tenantId: 't1', userId, roles, workspaces: ['demo'] });

const RESULTS = [
  { case_id: 'AC-1', status: 'passed' as const, evidence_url: 'https://ci.acme-corp.dev/1' },
  { case_id: 'AC-2', status: 'failed' as const, evidence_url: 'https://ci.acme-corp.dev/2', notes: 'rompe' },
  { case_id: 'AC-3', status: 'passed' as const, evidence_url: 'https://ci.acme-corp.dev/3' },
];
const ENVELOPE = {
  schema: 'sdlc.qa-result/v1' as const,
  test_command: 'pnpm test',
  test_exit_code: 0,
  test_output_hash: `sha256:${'a'.repeat(64)}`,
  acceptance_criteria: { covered: 2, total: 3 },
  submitted_at: '2026-12-15T00:00:00.000Z',
};
const REVIEW_ENV = {
  schema: 'sdlc.review/v1' as const,
  standards: { verdict: 'ok' as const, findings: [] },
  spec: { verdict: 'ok' as const, findings: [] },
};

async function setup() {
  const catalog = await Catalog.load(CATALOG_ROOT);
  const store = new InMemoryFlowStore();
  const taskSystem = new InMemoryTaskSystemAdapter();
  const registry = buildToolRegistry({
    catalog,
    store,
    taskSystemProvider: new ConfigBackedTaskSystemProvider({ configStore: new InMemoryIntegrationConfigStore(), inMemory: taskSystem }),
  });
  const flow = await store.createFlow({ tenant_id: 't1', project: 'demo', slug: 'ctx', title: 'Ctx' });
  await seedFlowStatus(store, flow.flow_id, { status: 'backlog_ready', current_phase: 'implementation' });
  await store.updateFlow(flow.flow_id, { rfc_ref: { url: 'https://example.test/rfc', repo_path: 'docs/rfc.md', sha256: 'abc', external_id: 'x1' } });
  const epic = await taskSystem.createEpic({ project_key: 'demo', title: 'E', description: 'x' }, ctxAs('alice', ['developer']));
  const ref = await taskSystem.createStory(
    { project_key: 'demo', epic_id: epic.external_id, title: 'S', description: 'd', acceptance_criteria: ACS },
    ctxAs('alice', ['developer']),
  );
  const story = await store.createStory({
    flow_id: flow.flow_id,
    external_id: ref.external_id,
    external_url: ref.url,
    title: 'S',
    acceptance_criteria: ACS,
    target_repo: 'https://github.com/owner/repo',
    component: 'web',
    component_kind: 'app',
  });
  const server = buildMcpServer({ registry, resolveCtx: () => ctxAs('quincy', ['qa', 'developer']) });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(ct);
  const call = async (args: Record<string, unknown> = {}) => {
    const res = await client.callTool({ name: 'get_implementation_context', arguments: { story_id: story.story_id, ...args } });
    return JSON.parse((res.content as Array<{ text: string }>)[0]!.text) as { ok: boolean; data: any; detail?: string };
  };
  /** La story en el estado dado, con plan, resultados de QA y review envelope cargados. */
  const seed = async (status: StoryStatus, withQa = true) => {
    await store.updateStory(story.story_id, {
      status,
      pr_url: PR,
      qa_plan: {
        generated_at: '2026-12-15T00:00:00.000Z',
        cases: [
          { case_id: 'AC-1', ac_ref: 'AC-1', description: ACS[0]!, type: 'ac' },
          { case_id: 'AC-2', ac_ref: 'AC-2', description: ACS[1]!, type: 'ac' },
          { case_id: 'AC-3', ac_ref: 'AC-3', description: ACS[2]!, type: 'ac' },
          { case_id: 'EDGE-1', description: 'Boundary / empty / max input value', type: 'edge' },
        ],
      },
      ...(withQa ? { qa_verdict: 'passed' as const, qa_results: RESULTS, qa_envelope: ENVELOPE } : {}),
      review_envelope: REVIEW_ENV,
    });
  };
  return { call, seed, store, story };
}

describe('get_implementation_context compacto (#577)', () => {
  it('AC1: la story sale sin target_repo, component, component_kind, pr_url, created_at, updated_at ni qa_envelope; el destino va una vez en la raíz', async () => {
    const { call, seed } = await setup();
    await seed('in_review');
    const { data } = await call();
    for (const k of ['target_repo', 'component', 'component_kind', 'pr_url', 'created_at', 'updated_at', 'qa_envelope']) {
      expect(data.story, k).not.toHaveProperty(k);
    }
    expect(data).toMatchObject({ target_repo: 'https://github.com/owner/repo', component: 'web', component_kind: 'app', pr_url: PR });
    expect(data.story.acceptance_criteria).toEqual(ACS);
    expect(data.story.title).toBe('S');
  });

  it('AC2: los casos AC-n salen sin description y los EDGE-* la conservan, igual que generate_qa_plan', async () => {
    const { call, seed } = await setup();
    await seed('in_review', false);
    const { data } = await call();
    expect(data.story.qa_plan.cases).toEqual([
      { case_id: 'AC-1' },
      { case_id: 'AC-2' },
      { case_id: 'AC-3' },
      { case_id: 'EDGE-1', description: 'Boundary / empty / max input value' },
    ]);
    expect(data.story.qa_plan.generated_at).toBeTruthy();
  });

  it('AC2: la regla es la misma que la de generate_qa_plan, ac_ref incluido cuando difiere del case_id', () => {
    const cases = [
      { case_id: 'AC-1', ac_ref: 'AC-1', description: 'x', type: 'ac' },
      { case_id: 'QA-9', ac_ref: 'AC-2', description: 'y', type: 'ac' },
      { case_id: 'EDGE-1', description: 'e', type: 'edge' },
    ];
    const viaPlan = shapeResponse('generate_qa_plan', { ok: true, data: { story: { story_id: 's' }, qa_plan: { cases } }, next_actions: [] }).response as any;
    const viaCtx = shapeResponse('get_implementation_context', { ok: true, data: { story: { status: 'in_review', qa_plan: { cases } } }, next_actions: [] }).response as any;
    expect(viaCtx.data.story.qa_plan.cases).toEqual(viaPlan.data.qa_plan.cases);
    expect(viaCtx.data.story.qa_plan.cases[1]).toEqual({ case_id: 'QA-9', ac_ref: 'AC-2' });
  });

  it('AC3: con resultados de QA trae qa_summary {verdict, acceptance_criteria, failed}', async () => {
    const { call, seed } = await setup();
    await seed('in_review');
    const { data } = await call();
    expect(data.story.qa_summary).toEqual({ verdict: 'passed', acceptance_criteria: { covered: 2, total: 3 }, failed: ['AC-2'] });
  });

  it('AC3: sin resultados de QA no hay qa_summary', async () => {
    const { call, seed } = await setup();
    await seed('in_review', false);
    expect((await call()).data.story).not.toHaveProperty('qa_summary');
  });

  it('AC3: qa_block_reason se conserva', async () => {
    const { call, seed, store, story } = await setup();
    await seed('blocked');
    await store.updateStory(story.story_id, { qa_verdict: 'blocked', qa_block_reason: 'AC-2 rompe' });
    const { data } = await call();
    expect(data.story.qa_block_reason).toBe('AC-2 rompe');
    expect(data.story.qa_summary.failed).toEqual(['AC-2']);
  });

  it.each<[StoryStatus, boolean, boolean]>([
    ['in_progress', false, true],
    ['in_review', false, false],
    ['blocked', false, false],
    ['qa_passed', true, true],
  ])('AC3: con la historia en %s, qa_results=%s y review_envelope=%s', async (status, hasResults, hasReview) => {
    const { call, seed } = await setup();
    await seed(status);
    const { data } = await call();
    expect('qa_results' in data.story).toBe(hasResults);
    expect('review_envelope' in data.story).toBe(hasReview);
    if (hasResults) expect(data.story.qa_results).toEqual(RESULTS);
    // El resumen sale siempre que haya resultados.
    expect(data.story.qa_summary).toBeDefined();
  });

  it('una historia sin qa_plan no trae la clave', async () => {
    const { call, store, story } = await setup();
    await store.updateStory(story.story_id, { status: 'claimed' });
    const { data } = await call();
    expect(data.story).not.toHaveProperty('qa_plan');
  });

  it('con qa_envelope y sin qa_verdict, qa_summary trae acceptance_criteria y failed y omite verdict', async () => {
    const { call, store, story } = await setup();
    await store.updateStory(story.story_id, { status: 'in_review', qa_envelope: ENVELOPE });
    const { data } = await call();
    expect(data.story.qa_summary).toEqual({ acceptance_criteria: { covered: 2, total: 3 }, failed: [] });
    expect(data.story).not.toHaveProperty('qa_envelope');
  });

  it('AC4: rfc_ref sale como {url, repo_path}', async () => {
    const { call, seed } = await setup();
    await seed('in_review');
    expect((await call()).data.rfc_ref).toEqual({ url: 'https://example.test/rfc', repo_path: 'docs/rfc.md' });
  });

  it('AC4: verbose:true devuelve el shape completo del handler', async () => {
    const { call, seed, story, store } = await setup();
    await seed('qa_passed');
    const verbose = await call({ verbose: true });
    const full = await store.getStory(story.story_id);
    expect(verbose.data.story).toEqual(JSON.parse(JSON.stringify(full)));
    expect(verbose.data.rfc_ref).toMatchObject({ sha256: 'abc', external_id: 'x1' });
    expect(verbose.data.pr_url).toBe(PR);
    expect(verbose.data.rfc_excerpt).toBeNull();
  });

  describe('for:"review" (#616)', () => {
    const PLAN = {
      generated_at: '2026-12-15T00:00:00.000Z',
      cases: [
        { case_id: 'AC-1', ac_ref: 'AC-1', description: 'criterio uno', type: 'ac' },
        { case_id: 'EDGE-1', description: 'Boundary', type: 'edge' },
      ],
    };
    const REVIEW_BLOCK = {
      envelope: 'v2',
      round: 2,
      level: 'standard',
      plan: [{ axis: 'correctness', pass: 'logic' }],
      candidates: [{ axis: 'correctness', pass: 'logic', findings: [{ file: 'a.ts', line: 1, severity: 'important', why: 'x' }] }],
      instructions: [{ path: 'CLAUDE.md', sha256: 'h', content: 'reglas', truncated: false }],
      instructions_changed_in_pr: ['CLAUDE.md'],
      warnings: ['aviso'],
      reviewed_sha: 'a'.repeat(40),
      base_sha: 'b'.repeat(40),
      audit: { unregistered: [] },
    };
    const raw = () => ({
      story: {
        story_id: 's', status: 'qa_passed', title: 'S', acceptance_criteria: ACS, target_repo: 'r', component: 'web',
        component_kind: 'app', pr_url: PR, created_at: 'x', updated_at: 'y', qa_verdict: 'passed', qa_plan: PLAN,
        qa_results: RESULTS, qa_envelope: ENVELOPE, review_envelope: REVIEW_ENV,
      },
      rfc_ref: { url: 'u', repo_path: 'p', sha256: 'abc' },
      pr_url: PR,
      target_repo: 'r',
      rfc_excerpt: null,
      review: REVIEW_BLOCK,
      skills: [{ id: 'skill-qa', version: '1', summary: 'qa' }],
      base_path: '~/x/',
    });
    const shape = (input: Record<string, unknown>) =>
      shapeResponse('get_implementation_context', { ok: true, data: raw(), next_actions: ['generate_qa_plan'] }, { input }).response as any;

    it('AC1: la story tiene la misma proyección que el compacto sin for', () => {
      const withFor = shape({ for: 'review' });
      expect(withFor.data.story).toEqual(shape({}).data.story);
      for (const k of ['target_repo', 'component', 'component_kind', 'pr_url', 'created_at', 'updated_at', 'qa_envelope']) {
        expect(withFor.data.story, k).not.toHaveProperty(k);
      }
      expect(withFor.data.story.qa_plan.cases).toEqual([{ case_id: 'AC-1' }, { case_id: 'EDGE-1', description: 'Boundary' }]);
      expect(withFor.data.story.qa_summary).toEqual({ verdict: 'passed', acceptance_criteria: { covered: 2, total: 3 }, failed: ['AC-2'] });
      expect(Object.values(withFor.data)).not.toContain(null);
    });

    it('AC2: con la historia en qa_passed conserva qa_results, review_envelope y el bloque review sin cambios', () => {
      const out = shape({ for: 'review' });
      expect(out.data.story.qa_results).toEqual(RESULTS);
      expect(out.data.story.review_envelope).toEqual(REVIEW_ENV);
      expect(out.data.review).toEqual(REVIEW_BLOCK);
    });

    it('AC3: no trae skills ni base_path y su next_actions es submit_review_outcome', () => {
      const out = shape({ for: 'review' });
      expect(out.data).not.toHaveProperty('skills');
      expect(out.data).not.toHaveProperty('base_path');
      expect(out.next_actions).toEqual(['submit_review_outcome']);
      expect(out.detail).toBe('get_implementation_context({for:"review",verbose:true})');
    });

    it('AC3: for:"review_plan" y verbose:true salen como hoy', () => {
      const plan = shape({ for: 'review_plan' });
      expect(plan.data).toEqual(raw());
      expect(plan.next_actions).toEqual(['generate_qa_plan']);
      expect(plan).not.toHaveProperty('detail');
      const verbose = shapeResponse('get_implementation_context', { ok: true, data: raw(), next_actions: ['generate_qa_plan'] }, { verbose: true, input: { for: 'review' } }).response as any;
      expect(verbose.data).toEqual(raw());
      expect(verbose.next_actions).toEqual(['generate_qa_plan']);
    });

    it('sin for, next_actions no se pisa', () => {
      expect(shape({}).next_actions).toEqual(['generate_qa_plan']);
    });
  });

  it('for:"review_plan" con sólo el bloque review sale tal cual', () => {
    const planOnly = { review: { envelope: 'v1', round: 1, level: 'standard', plan: [] } };
    const out = shapeResponse('get_implementation_context', { ok: true, data: planOnly }, { input: { for: 'review_plan' } }).response as any;
    expect(out.data).toEqual(planOnly);
  });

  it('un rechazo sale sin tocar', () => {
    const rejected = { ok: false, error: 'Story has not been claimed yet' };
    expect(shapeResponse('get_implementation_context', rejected).response).toEqual(rejected);
  });

  it('lo que no es la story (skills, base_path, rfc_excerpt, ticket_spec) no se toca', () => {
    const data = {
      story: { status: 'in_review' },
      rfc_excerpt: '## Design',
      ticket_spec: { anchor: 'md' },
      skills: [{ id: 's', version: '1', summary: 'x' }],
      base_path: '~/x/',
    };
    const out = shapeResponse('get_implementation_context', { ok: true, data }, {}).response as any;
    expect(out.data).toMatchObject({ rfc_excerpt: '## Design', ticket_spec: { anchor: 'md' }, skills: data.skills, base_path: '~/x/' });
  });
});
