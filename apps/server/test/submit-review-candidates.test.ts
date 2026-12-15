import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import type { PullRequestAdapter, TenantCtx } from '@sdlc/adapters-contracts';
import { Catalog } from '@sdlc/catalog';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { InMemoryTaskSystemAdapter } from '../src/adapters/in-memory-task-system.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { ConfigBackedTaskSystemProvider } from '../src/adapters/task-system-provider.js';
import type { PullRequestProvider } from '../src/adapters/pull-request-provider.js';
import { makeRequestCodeReviewTool } from '../src/mcp/tools/request-code-review.js';
import { makeSubmitReviewCandidatesTool } from '../src/mcp/tools/submit-review-candidates.js';
import { makeGetImplementationContextTool } from '../src/mcp/tools/get-implementation-context.js';
import { seedFlowStatus } from './helpers/flow-status.js';
import { testCtx } from './helpers/tenant-ctx.js';

const PR_URL = 'https://github.com/acme/web/pull/7';
const as = (userId: string, roles: string[]): TenantCtx =>
  testCtx({ tenantId: 't1', userId, roles: roles as never, workspaces: ['demo'] });
const qa = () => as('quincy', ['qa']);
const reviewer = () => as('rob', ['reviewer']);

const adapter: PullRequestAdapter = {
  kind: 'github',
  parsePrUrl: (url: string) => ({ url, pr_id: '7', _parsed: { owner: 'acme', repo: 'web', number: '7' } }),
  requestReview: async () => {},
  submitOutcome: async () => {},
  getPullRequest: async (ref) => ({ pr_id: ref.pr_id, url: ref.url, title: 'PR', status: 'open', created_by: 'alice' }),
  getFileAtRef: async () => null,
  getChangedLines: async () => new Map(),
} as never;

type Out = { ok: boolean; error?: string; data?: any };
const finding = (why: string) => ({ file: 'src/a.ts', line: 3, severity: 'important' as const, why });

async function setup(opts: { process?: unknown; requestReview?: boolean } = {}) {
  const store = new InMemoryFlowStore();
  const configs = new InMemoryIntegrationConfigStore();
  configs.seed('t1', '', {
    task_system: { kind: 'in-memory', settings: {} },
    ...(opts.process !== undefined ? { process: opts.process as never } : {}),
  } as never);
  const provider: PullRequestProvider = { resolve: async () => adapter };
  const flow = await store.createFlow({ tenant_id: 't1', project: 'demo', slug: 'f', title: 'F' });
  await seedFlowStatus(store, flow.flow_id, {
    status: 'qa_passed', current_phase: 'qa', epic_external_id: 'E-1',
    architecture_mode: 'new', codebase_status: 'greenfield',
  });
  const story = await store.createStory({
    flow_id: flow.flow_id, external_id: 'S-1', external_url: 'https://x', title: 'S',
    acceptance_criteria: ['a'], target_repo: 'https://github.com/acme/web',
  });
  await store.updateStory(story.story_id, { status: 'qa_passed', pr_url: PR_URL });
  const request = makeRequestCodeReviewTool(store, provider, {}, configs);
  if (opts.requestReview !== false) {
    const r = (await request.handler({ story_id: story.story_id, reviewer_ids: ['bob'] }, qa())) as Out;
    expect(r.ok).toBe(true);
    await store.updateStory(story.story_id, { status: 'qa_passed' });
  }
  const catalog = await Catalog.load(resolve(__dirname, '../../../packages/catalog'));
  const context = makeGetImplementationContextTool(store, catalog, {
    taskSystemProvider: new ConfigBackedTaskSystemProvider({
      configStore: new InMemoryIntegrationConfigStore(), inMemory: new InMemoryTaskSystemAdapter(),
    }),
    integrations: configs,
    pullRequestProvider: provider,
  });
  const submit = makeSubmitReviewCandidatesTool(store, catalog, configs);
  const send = (input: Record<string, unknown>, ctx = reviewer()) =>
    submit.handler({ story_id: story.story_id, ...input } as never, ctx) as Promise<Out>;
  const read = async () =>
    ((await context.handler({ story_id: story.story_id, for: 'review' } as never, reviewer())) as Out).data.review;
  return { store, flow, story, send, read, request, submit };
}

const ENABLED = { review: { enabled: true, level: 'standard' } };

describe('submit_review_candidates (#390)', () => {
  it('AC1: confirma cuántos recibió en <= 200 bytes y for:review los devuelve agrupados por eje y pasada', async () => {
    const { send, read } = await setup({ process: ENABLED });
    await send({ axis: 'correctness', pass: 'logic', findings: [finding('a'), finding('b')] });
    const out = await send({ axis: 'standards', pass: 'conventions', findings: [finding('c')] });
    expect(out.ok).toBe(true);
    expect(out.data.received).toBe(1);
    expect(Buffer.byteLength(JSON.stringify(out), 'utf8')).toBeLessThanOrEqual(200);
    const review = await read();
    // En el orden del plan: standards antes que correctness.
    expect(review.candidates.map((c: any) => `${c.axis}/${c.pass}:${c.findings.length}`)).toEqual([
      'standards/conventions:1',
      'correctness/logic:2',
    ]);
  });

  it('AC2: la misma pasada dos veces en la ronda deja sólo el segundo envío', async () => {
    const { send, read } = await setup({ process: ENABLED });
    await send({ axis: 'correctness', pass: 'logic', findings: [finding('primero')] });
    const second = await send({ axis: 'correctness', pass: 'logic', findings: [finding('segundo 1'), finding('segundo 2')] });
    expect(second.data).toEqual({ received: 2, pass_total: 2 });
    const review = await read();
    expect(review.candidates).toHaveLength(1);
    expect(review.candidates[0].findings.map((f: any) => f.why)).toEqual(['segundo 1', 'segundo 2']);
  });

  it('AC2: una ronda nueva no arrastra los candidatos de la anterior', async () => {
    const { send, read, request, story, store } = await setup({ process: ENABLED });
    await send({ axis: 'correctness', pass: 'logic', findings: [finding('ronda 1')] });
    await store.updateStory(story.story_id, { status: 'qa_passed' });
    const again = (await request.handler({ story_id: story.story_id, reviewer_ids: ['bob'] }, qa())) as Out;
    expect(again.data.round).toBe(2);
    await store.updateStory(story.story_id, { status: 'qa_passed' });
    expect((await read()).candidates).toEqual([]);
  });

  it('AC3: pasada fuera del plan del nivel -> rechaza con las válidas y no registra', async () => {
    const { send, read, store, flow } = await setup({ process: ENABLED });
    const out = await send({ axis: 'correctness', pass: 'contracts-data', findings: [] });
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/no está en el plan del nivel standard/);
    expect(out.error).toMatch(/correctness\/logic/);
    expect((await store.listEvents(flow.flow_id)).some((e) => e.type === 'review.candidates.submitted')).toBe(false);
    expect((await read()).candidates).toEqual([]);
  });

  it('AC3: historia que no está en qa_passed -> rechaza y no registra', async () => {
    const { send, store, story, flow } = await setup({ process: ENABLED });
    await store.updateStory(story.story_id, { status: 'in_review' });
    const out = await send({ axis: 'correctness', pass: 'logic', findings: [] });
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/qa_passed/);
    expect((await store.listEvents(flow.flow_id)).some((e) => e.type === 'review.candidates.submitted')).toBe(false);
  });

  it('AC3: sin review pedido -> rechaza diciendo que falta request_code_review', async () => {
    const { send } = await setup({ process: ENABLED, requestReview: false });
    const out = await send({ axis: 'correctness', pass: 'logic', findings: [] });
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/request_code_review/);
    // AC6 (#403): una sola tool siguiente, sin repetir el cómo pedirlo.
    expect(out.error).not.toMatch(/submit_review_outcome/);
    expect(out.error!.match(/request_code_review/g)).toHaveLength(1);
  });

  it('AC3: workspace sin review.enabled -> rechaza y no registra', async () => {
    const { send, store, flow } = await setup({});
    const out = await send({ axis: 'correctness', pass: 'logic', findings: [] });
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/process\.review\.enabled/);
    expect((await store.listEvents(flow.flow_id)).some((e) => e.type === 'review.candidates.submitted')).toBe(false);
  });

  it('AC4: sin rol reviewer ni tech-lead -> rechaza por rol; tech-lead pasa', async () => {
    const { send } = await setup({ process: ENABLED });
    const denied = await send({ axis: 'correctness', pass: 'logic', findings: [] }, as('dev', ['developer']));
    expect(denied.ok).toBe(false);
    expect(denied.error).toMatch(/requiere rol reviewer o tech-lead/);
    const ok = await send({ axis: 'correctness', pass: 'logic', findings: [] }, as('lead', ['tech-lead']));
    expect(ok.ok).toBe(true);
  });

  it('rechaza más de 30 hallazgos por pasada', async () => {
    const { submit, story } = await setup({ process: ENABLED });
    const parsed = submit.inputSchema.safeParse({
      story_id: story.story_id, axis: 'correctness', pass: 'logic', findings: Array.from({ length: 31 }, () => finding('x')),
    });
    expect(parsed.success).toBe(false);
  });
});
