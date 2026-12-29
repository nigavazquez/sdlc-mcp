import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Catalog } from '@sdlc/catalog';
import type { PullRequestAdapter } from '@sdlc/adapters-contracts';
import { InMemoryFlowStore } from '../src/state/index.js';
import type { TaskSystemProvider } from '../src/adapters/index.js';
import type { PullRequestProvider } from '../src/adapters/pull-request-provider.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { ProcessConfig } from '../src/integrations/types.js';
import { buildToolRegistry } from '../src/mcp/tools/index.js';
import { shapeResponse } from '../src/mcp/shape/index.js';
import { testCtx } from './helpers/tenant-ctx.js';
import { reviewConHallazgos, reviewOk } from './helpers/review-envelope.js';
import { NOTA_OK } from './helpers/change-note.js';
import { seedFlowStatus } from './helpers/flow-status.js';

/** Historia 3 del flow historias-sin-tickets: el ciclo de una historia sin escribir en el tablero. */
const CATALOG = await Catalog.load(resolve(__dirname, '../../../packages/catalog'));
const WS = 'platform';

const as = (userId: string, roles: string[]) =>
  testCtx({ userId, roles: roles as never, workspaces: [WS] });
const DEV = as('nico', ['developer', 'pmo', 'tech-lead']);
const QA = as('quincy', ['qa']);
const REV = as('rob', ['reviewer', 'tech-lead']);
const SELF_QA = as('nico', ['qa']);

/** Cualquier intento de resolver el tablero falla (y con él, cualquier llamada o lectura de secreto). */
const SIN_TABLERO: TaskSystemProvider = {
  resolve: async () => {
    throw new Error('el tablero no se toca');
  },
};

function fakePr() {
  const annotated: string[] = [];
  const adapter = {
    kind: 'github',
    parsePrUrl: (url: string) => ({ url, pr_id: '7', _parsed: { owner: 'acme', repo: 'api', number: '7' } }),
    requestReview: async () => {},
    submitOutcome: async () => {},
    annotate: async (_ref: unknown, a: { body: string }) => {
      annotated.push(a.body);
    },
    getPullRequest: async (ref: { pr_id: string; url: string }) => ({
      pr_id: ref.pr_id,
      url: ref.url,
      title: 'PR',
      status: 'open',
      created_by: 'alice',
    }),
  } as unknown as PullRequestAdapter;
  const provider: PullRequestProvider = { resolve: async () => adapter };
  return { annotated, provider };
}

type Out = { ok: boolean; error?: string; data?: any; next_actions?: string[] };

async function armar() {
  const store = new InMemoryFlowStore();
  const integrations = new InMemoryIntegrationConfigStore();
  const configurar = (mode: 'none' | 'managed') =>
    integrations.seed('default', WS, { process: ProcessConfig.parse({ creation: { default: mode } }) });
  configurar('none');
  const pr = fakePr();
  const registry = buildToolRegistry({
    catalog: CATALOG,
    store,
    integrationConfig: integrations,
    taskSystemProvider: SIN_TABLERO,
    pullRequestProvider: pr.provider,
  });
  const call = async (name: string, input: unknown, ctx = DEV) =>
    (await registry.get(name)!.handler(input as never, ctx)) as Out;
  const ok = async (name: string, input: unknown, ctx = DEV) => {
    const out = await call(name, input, ctx);
    expect(out.error, name).toBeUndefined();
    return out;
  };

  const created = await store.createFlow({ tenant_id: 'default', project: WS, slug: 'ciclo', title: 'Ciclo', creation: 'none' });
  await store.updateFlow(created.flow_id, {
    components: [{ name: 'api', kind: 'app', repo: 'https://github.com/acme/api' }],
  });
  const flow = await seedFlowStatus(store, created.flow_id, {
    status: 'rfc_ready',
    architecture_mode: 'reuse',
    codebase_status: 'existing',
  });
  await ok('create_epic', { flow_id: flow.flow_id, epic: { title: 'Épica', description: 'Plan' } });
  const creadas = await ok('create_stories', {
    flow_id: flow.flow_id,
    stories: ['a', 'b', 'c'].map((t) => ({
      title: t,
      description: `Detalle del plan de ${t}`,
      acceptance_criteria: [`${t} funciona`],
    })),
  });
  await ok('sync_backlog', { flow_id: flow.flow_id });
  const [a, b, c] = await store.listStoriesByFlow(flow.flow_id);

  const inReview = async (storyId: string) => {
    if ((await store.getStory(storyId))!.status !== 'in_progress') {
      await ok('report_progress', { story_id: storyId, status: 'in_progress' });
    }
    await ok('report_progress', { story_id: storyId, status: 'in_review', pr_url: 'https://github.com/acme/api/pull/7' });
  };
  const qa = async (storyId: string, verdict: 'passed' | 'blocked', ctx = QA) => {
    const plan = await ok('generate_qa_plan', { story_id: storyId }, ctx);
    const cases = (plan.data.qa_plan.cases as Array<{ case_id: string }>).map((x) => x.case_id);
    return ok(
      'submit_qa_results',
      {
        story_id: storyId,
        verdict,
        ...(verdict === 'blocked' ? { block_reason: 'falla el caso principal' } : {}),
        results: cases.map((id) => ({ case_id: id, status: verdict === 'passed' ? 'passed' : 'failed', evidence_url: `https://ci.acme-corp.dev/runs/${id}` })),
        envelope: {
          schema: 'sdlc.qa-result/v1',
          test_command: 'pnpm test',
          test_exit_code: verdict === 'passed' ? 0 : 1,
          test_output_hash: `sha256:${'a'.repeat(64)}`,
          acceptance_criteria: verdict === 'passed' ? '1/1' : '0/1',
        },
      },
      ctx,
    );
  };
  return { store, flow, pr, call, ok, configurar, creadas, a: a!, b: b!, c: c!, inReview, qa };
}

describe('ciclo de una historia sin ticket', () => {
  it('claim, progreso, bloqueo, QA, review, merge y descarte sin resolver el tablero', async () => {
    const t = await armar();
    const id = t.a.story_id;

    const claim = await t.ok('claim_story', { story_id: id, developer_id: 'nico' });
    expect(claim.data.story.description).toBe('Detalle del plan de a');
    await t.inReview(id);
    // Re-claim en in_review: vuelve a in_progress.
    await t.ok('claim_story', { story_id: id, developer_id: 'nico' });
    await t.ok('report_progress', { story_id: id, status: 'in_review', pr_url: 'https://github.com/acme/api/pull/7' });

    await t.ok('block_story', { story_id: id, reason: 'falta un caso' }, QA);
    await t.ok('claim_story', { story_id: id, developer_id: 'nico' });
    await t.inReview(id);
    await t.qa(id, 'blocked');
    await t.inReview(id);
    await t.qa(id, 'passed');

    await t.ok('request_code_review', { story_id: id, reviewer_ids: ['rob'] }, QA);
    await t.ok('submit_review_outcome', { story_id: id, outcome: 'changes_requested', review: reviewConHallazgos(), comment: 'revisar' }, REV);
    await t.inReview(id);
    await t.qa(id, 'passed');
    await t.ok('request_code_review', { story_id: id, reviewer_ids: ['rob'] }, QA);
    await t.ok('submit_review_outcome', { story_id: id, outcome: 'approved', review: reviewOk() }, REV);
    expect((await t.store.getStory(id))!.status).toBe('merged');

    await t.ok('discard_story', { story_id: t.b.story_id, reason: 'no va' });
    expect((await t.store.getStory(t.b.story_id))!.status).toBe('discarded');

    // La evidencia de QA y el review quedan consultables, y la descripción sigue en el contexto.
    const context = await t.ok('get_implementation_context', { story_id: id });
    expect(context.data.story.description).toBe('Detalle del plan de a');
    const stored = (await t.store.getStory(id))!;
    expect(stored.qa_results![0]!.evidence_url).toContain('https://ci.acme-corp.dev/');
    expect(stored.qa_envelope).toBeDefined();
    const events = (await t.store.listEvents(t.flow.flow_id)).map((e) => e.type);
    expect(events).toContain('qa.results.submitted');
    expect(events).toContain('review.outcome.submitted');
  });

  it('la firma propia de QA y review deja la marca sólo en el PR', async () => {
    const t = await armar();
    const id = t.a.story_id;
    await t.ok('claim_story', { story_id: id, developer_id: 'nico' });
    await t.inReview(id);

    await t.qa(id, 'passed', SELF_QA);
    await t.ok('request_code_review', { story_id: id, reviewer_ids: ['rob'] }, SELF_QA);
    await t.ok('submit_review_outcome', { story_id: id, outcome: 'approved', review: reviewOk() }, as('nico', ['reviewer']));

    expect(t.pr.annotated.length).toBeGreaterThanOrEqual(2);
    expect((await t.store.getStory(id))!.status).toBe('merged');
  });

  it('get_flow_state marca ticket: false y la marca no depende de la configuración', async () => {
    const t = await armar();
    const esperado = [t.a, t.b, t.c].map((s) => ({ story_id: s.story_id, ticket: false }));

    const antes = await t.ok('get_flow_state', { flow_id: t.flow.flow_id });
    expect(antes.data.stories_without_ticket).toEqual(esperado);

    t.configurar('managed');
    const despues = await t.ok('get_flow_state', { flow_id: t.flow.flow_id });
    const compacta = shapeResponse('get_flow_state', despues, { input: { flow_id: t.flow.flow_id } }).response as Out;
    expect(compacta.data.stories_without_ticket).toEqual(esperado);
    // Y el ciclo sigue sin tablero.
    await t.ok('claim_story', { story_id: t.a.story_id, developer_id: 'nico' });
  });

  it('link_subtasks sobre una historia local se rechaza, y create_stories no lo sugiere', async () => {
    const t = await armar();
    expect(t.creadas.next_actions).toEqual(['sync_backlog']);

    for (const story_id of [t.a.external_id, t.a.story_id]) {
      const out = await t.call('link_subtasks', { flow_id: t.flow.flow_id, story_id, subtasks: [{ title: 'x' }] });
      expect(out.ok).toBe(false);
      expect(out.error).toContain('Las sub-tareas van en la descripción');
    }
    expect((await t.store.listEvents(t.flow.flow_id)).some((e) => e.type === 'subtasks.linked')).toBe(false);
  });
});

describe('submit_change_note con una story inválida', () => {
  it.each([
    ['componente no declarado', { component: 'otro', acceptance_criteria: ['algo anda'] }],
    ['criterio sin contenido', { acceptance_criteria: ['TBD'] }],
  ])('%s: no queda ni la épica creada', async (_caso, extra) => {
    const store = new InMemoryFlowStore();
    const integrations = new InMemoryIntegrationConfigStore();
    integrations.seed('default', WS, { process: ProcessConfig.parse({ creation: { default: 'none' } }) });
    const registry = buildToolRegistry({ catalog: CATALOG, store, integrationConfig: integrations, taskSystemProvider: SIN_TABLERO });
    const call = async (name: string, input: unknown) => (await registry.get(name)!.handler(input as never, DEV)) as Out;
    const opened = await call('start_flow', { project: WS, title: 'Fix', initiative_type: 'fix' });
    const flowId = opened.data.flow_id as string;

    const note = await call('submit_change_note', {
      flow_id: flowId,
      change_note_markdown: NOTA_OK,
      stories: [{ title: 'Fix', description: 'x', ...extra }],
    });

    expect(note.ok).toBe(false);
    expect((await store.getFlow(flowId))!.epic_external_id).toBeUndefined();
    expect((await store.listEvents(flowId)).some((e) => e.type === 'epic.created')).toBe(false);
  });
});
