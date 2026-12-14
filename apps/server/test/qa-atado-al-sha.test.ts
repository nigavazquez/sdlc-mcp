import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import type { PullRequestAdapter, PullRequestRef, TenantCtx } from '@sdlc/adapters-contracts';
import { Catalog } from '@sdlc/catalog';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { InMemoryTaskSystemAdapter } from '../src/adapters/in-memory-task-system.js';
import { ConfigBackedTaskSystemProvider } from '../src/adapters/task-system-provider.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import type { PullRequestProvider } from '../src/adapters/pull-request-provider.js';
import { buildToolRegistry } from '../src/mcp/tools/index.js';
import { testCtx } from './helpers/tenant-ctx.js';
import { qaBinding, samePr } from '../src/mcp/tools/qa-head.js';
import { recordedHeadSha } from '../src/mcp/tools/submit-review-outcome.js';
import { seedFlowStatus } from './helpers/flow-status.js';
import { reviewOk } from './helpers/review-envelope.js';

// #518: el QA queda atado al head del PR. Seam: las tools por el registry, con un PR adapter
// de mentira cuyo head y estado controla el test.

const PR_URL = 'https://github.com/acme/app/pull/7';
const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);

const ctx = (userId: string, roles: string[]): TenantCtx =>
  testCtx({ tenantId: 't1', userId, roles, workspaces: ['demo'] });
const dev = () => ctx('alice', ['developer']);
const qa = () => ctx('quincy', ['qa']);
const reviewer = () => ctx('bob', ['reviewer']);

class FakePrAdapter implements PullRequestAdapter {
  readonly kind = 'github' as const;
  head: string | undefined = HEAD_A;
  merged = false;
  readFails = false;
  async annotate(): Promise<void> {}
  parsePrUrl(url: string): PullRequestRef {
    return { url, pr_id: '7', _parsed: { owner: 'acme', repo: 'app', number: 7 } } as PullRequestRef;
  }
  async requestReview(): Promise<void> {}
  async submitOutcome(): Promise<void> {}
  async getFileAtRef(): Promise<string | null> {
    return null;
  }
  async getChangedLines(): Promise<Map<string, 'none' | 'any' | Set<number>>> {
    return new Map();
  }
  async publishReview(): Promise<{ published_inline: number }> {
    return { published_inline: 0 };
  }
  async resolveFindingThreads(): Promise<{ resolved: number }> {
    return { resolved: 0 };
  }
  async getPullRequest() {
    if (this.readFails) throw new Error('GitHub 502');
    return {
      pr_id: '7',
      url: PR_URL,
      title: 't',
      status: this.merged ? 'closed' : 'open',
      created_by: 'alice',
      base_ref: 'main',
      head_ref: 'f',
      ...(this.head ? { head_sha: this.head } : {}),
      ...(this.merged ? { merged: true, merge_commit_sha: 'c'.repeat(40) } : {}),
    };
  }
}

type Out = { ok: boolean; error?: string; data?: Record<string, unknown> };

async function setup(opts: { noProvider?: boolean } = {}) {
  const catalog = await Catalog.load(resolve(__dirname, '../../../packages/catalog'));
  const store = new InMemoryFlowStore();
  const taskSystem = new InMemoryTaskSystemAdapter();
  const pr = new FakePrAdapter();
  const pullRequestProvider: PullRequestProvider = { resolve: async () => pr };
  const registry = buildToolRegistry({
    catalog,
    store,
    taskSystemProvider: new ConfigBackedTaskSystemProvider({
      configStore: new InMemoryIntegrationConfigStore(),
      inMemory: taskSystem,
    }),
    ...(opts.noProvider ? {} : { pullRequestProvider }),
  });
  const flow = await store.createFlow({ tenant_id: 't1', project: 'demo', slug: 'qa', title: 'QA' });
  await seedFlowStatus(store, flow.flow_id, { status: 'backlog_ready', current_phase: 'implementation' });
  const epic = await taskSystem.createEpic({ project_key: 'demo', title: 'E', description: 'x' }, dev());
  const ref = await taskSystem.createStory(
    { project_key: 'demo', epic_id: epic.external_id, title: 'Login', description: 'd', acceptance_criteria: ['a'] },
    dev(),
  );
  const story = await store.createStory({
    flow_id: flow.flow_id,
    external_id: ref.external_id,
    external_url: ref.url,
    title: 'Login',
    acceptance_criteria: ['a'],
    target_repo: 'https://github.com/acme/app',
  });
  const call = (tool: string, input: Record<string, unknown>, who: TenantCtx) =>
    registry.get(tool)!.handler(input, who) as Promise<Out>;
  await call('claim_story', { story_id: story.story_id, developer_id: 'alice' }, dev());
  await call('report_progress', { story_id: story.story_id, status: 'in_review', pr_url: PR_URL }, dev());
  const plan = (await call('generate_qa_plan', { story_id: story.story_id }, qa())) as unknown as {
    data: { qa_plan: { cases: Array<{ case_id: string }> } };
  };
  const submitQa = () =>
    call(
      'submit_qa_results',
      {
        story_id: story.story_id,
        verdict: 'passed',
        results: plan.data.qa_plan.cases.map((c) => ({
          case_id: c.case_id,
          status: 'passed',
          evidence_url: `https://github.com/acme/app/actions/runs/${c.case_id}`,
        })),
        envelope: {
          schema: 'sdlc.qa-result/v1',
          test_command: 'pnpm --filter @sdlc/server test',
          test_exit_code: 0,
          test_output_hash: `sha256:${'a'.repeat(64)}`,
          acceptance_criteria: '1/1',
        },
      },
      qa(),
    );
  const requestReview = () =>
    call('request_code_review', { story_id: story.story_id, reviewer_ids: ['bob'] }, qa());
  const approve = () =>
    call('submit_review_outcome', { story_id: story.story_id, outcome: 'approved', comment: 'LGTM', review: reviewOk() }, reviewer());
  const events = async (type: string) => (await store.listEvents(flow.flow_id)).filter((e) => e.type === type);
  return { store, flow, story, pr, call, submitQa, requestReview, approve, events };
}

describe('el QA queda atado al head del PR (#518)', () => {
  it('AC1: submit_qa_results con pr_url y provider guarda head_sha en qa.results.submitted', async () => {
    const { submitQa, events, story } = await setup();
    const out = await submitQa();
    expect(out.ok).toBe(true);
    const [ev] = await events('qa.results.submitted');
    expect(ev!.payload).toMatchObject({ story_id: story.story_id, pr_url: PR_URL, head_sha: HEAD_A });
  });

  it('AC2: si el head cambia después del QA, request_code_review se rechaza con el próximo paso y no emite review.requested', async () => {
    const { submitQa, requestReview, events, pr } = await setup();
    expect((await submitQa()).ok).toBe(true);
    pr.head = HEAD_B;
    const out = await requestReview();
    expect(out.ok).toBe(false);
    expect(out.error).toContain(HEAD_A);
    expect(out.error).toContain(HEAD_B);
    expect(out.error).toMatch(/QA nuevo/);
    expect(out.error).toContain('in_progress');
    expect(await events('review.requested')).toHaveLength(0);
  });

  it('AC2 (cont): si no se puede leer el PR con un QA atado, request_code_review se rechaza', async () => {
    const { submitQa, requestReview, events, pr } = await setup();
    await submitQa();
    pr.readFails = true;
    const out = await requestReview();
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/Reintent/);
    expect(await events('review.requested')).toHaveLength(0);
  });

  it('AC3: con el mismo head que el QA, request_code_review se acepta y review.requested registra ese head', async () => {
    const { submitQa, requestReview, events } = await setup();
    await submitQa();
    const out = await requestReview();
    expect(out.ok).toBe(true);
    const [ev] = await events('review.requested');
    expect(ev!.payload['head_sha']).toBe(HEAD_A);
  });

  it('tras el rechazo, el camino del mensaje funciona de punta a punta: in_progress, commit, in_review, QA nuevo y review aceptado', async () => {
    const { store, story, call, submitQa, requestReview, pr, events } = await setup();
    await submitQa();
    pr.head = HEAD_B; // commit después del QA
    const rejected = await requestReview();
    expect(rejected.ok).toBe(false);
    expect(rejected.error).toContain('report_progress({status:"in_progress"})');
    expect((await store.getStory(story.story_id))?.status).toBe('qa_passed');
    expect((await call('report_progress', { story_id: story.story_id, status: 'in_progress' }, dev())).ok).toBe(true);
    expect((await call('report_progress', { story_id: story.story_id, status: 'in_review', pr_url: PR_URL }, dev())).ok).toBe(true);
    await call('generate_qa_plan', { story_id: story.story_id }, qa());
    expect((await submitQa()).ok).toBe(true);
    const out = await requestReview();
    expect(out.ok).toBe(true);
    const [ev] = await events('review.requested');
    expect(ev!.payload['head_sha']).toBe(HEAD_B);
  });

  it('un QA passed sin sha no desata el sha anterior: A, QA sin sha en B, commit C -> el review se rechaza', async () => {
    const { store, story, submitQa, requestReview, approve, pr, events } = await setup();
    await submitQa(); // sha A
    await store.updateStory(story.story_id, { status: 'in_review' });
    pr.head = HEAD_B;
    pr.readFails = true;
    expect((await submitQa()).ok).toBe(true); // provider caído: sin sha
    expect((await events('qa.results.submitted')).at(-1)!.payload['head_sha']).toBeUndefined();
    pr.readFails = false;
    pr.head = 'c'.repeat(40);
    const out = await requestReview();
    expect(out.ok).toBe(false);
    expect(out.error).toContain(HEAD_A);
    expect(await events('review.requested')).toHaveLength(0);
    expect((await approve()).ok).toBe(false);
  });

  it('falla cerrado con otro PR: sha A sobre el PR 7, pr_url al PR 8, QA sin sha -> review y approved rechazados', async () => {
    const { store, story, call, submitQa, requestReview, approve, pr, events } = await setup();
    await submitQa(); // sha A sobre PR 7
    expect((await call('report_progress', { story_id: story.story_id, status: 'in_progress' }, dev())).ok).toBe(true);
    const other = 'https://github.com/acme/app/pull/8';
    expect((await call('report_progress', { story_id: story.story_id, status: 'in_review', pr_url: other }, dev())).ok).toBe(true);
    pr.head = HEAD_B; // código sin probar en el PR 8
    await call('generate_qa_plan', { story_id: story.story_id }, qa());
    pr.readFails = true;
    expect((await submitQa()).ok).toBe(true); // provider caído: sin sha
    pr.readFails = false;
    const out = await requestReview();
    expect(out.ok).toBe(false);
    expect(out.error).toContain(PR_URL);
    expect(out.error).toMatch(/otro PR/);
    expect(out.error).toContain('report_progress({status:"in_progress"})');
    expect(await events('review.requested')).toHaveLength(0);
    expect((await approve()).ok).toBe(false);
    expect((await store.getStory(story.story_id))?.status).toBe('qa_passed');
  });

  it('con otro PR y un QA nuevo con sha sobre ese PR, el review se acepta', async () => {
    const { story, call, submitQa, requestReview, pr } = await setup();
    await submitQa();
    await call('report_progress', { story_id: story.story_id, status: 'in_progress' }, dev());
    await call('report_progress', { story_id: story.story_id, status: 'in_review', pr_url: 'https://github.com/acme/app/pull/8' }, dev());
    pr.head = HEAD_B;
    await call('generate_qa_plan', { story_id: story.story_id }, qa());
    expect((await submitQa()).ok).toBe(true);
    expect((await requestReview()).ok).toBe(true);
  });

  it.each([`${PR_URL}/`, `${PR_URL}/files`, `${PR_URL}?x=1`])(
    'la variante %s del pr_url no desata el vínculo: sha A, commit C, in_review con la variante y QA sin sha -> review y approved rechazados',
    async (variant) => {
      const { store, story, call, submitQa, requestReview, approve, pr, events } = await setup();
      await submitQa(); // sha A sobre PR_URL
      pr.head = 'c'.repeat(40); // commit C
      expect((await call('report_progress', { story_id: story.story_id, status: 'in_progress' }, dev())).ok).toBe(true);
      expect((await call('report_progress', { story_id: story.story_id, status: 'in_review', pr_url: variant }, dev())).ok).toBe(true);
      expect((await store.getStory(story.story_id))?.pr_url).toBe(PR_URL); // se guarda canónica
      await call('generate_qa_plan', { story_id: story.story_id }, qa());
      pr.readFails = true;
      expect((await submitQa()).ok).toBe(true); // provider caído: sin sha
      pr.readFails = false;
      const out = await requestReview();
      expect(out.ok).toBe(false);
      expect(out.error).toContain(HEAD_A);
      expect(await events('review.requested')).toHaveLength(0);
      expect((await approve()).ok).toBe(false);
    },
  );

  it('qaBinding y recordedHeadSha comparan por PR, no por string (aunque el evento traiga una variante)', () => {
    const qaEv = (pr_url: string) => ({
      type: 'qa.results.submitted',
      payload: { story_id: 's', verdict: 'passed', pr_url, head_sha: HEAD_A },
    });
    for (const v of [`${PR_URL}/`, `${PR_URL}/files`, `${PR_URL}?x=1`, PR_URL.toUpperCase().replace('HTTPS', 'https')]) {
      expect(qaBinding([qaEv(v)], 's')?.head_sha).toBe(HEAD_A);
      expect(samePr(qaBinding([qaEv(v)], 's')?.pr_url, PR_URL)).toBe(true);
      expect(
        recordedHeadSha([{ type: 'review.requested', payload: { story_id: 's', pr_url: v, head_sha: HEAD_B } }], 's', PR_URL),
      ).toBe(HEAD_B);
    }
  });

  it('un pr_url de otro PR (otro número, otro repo, otro provider) no se confunde con el de la historia', () => {
    for (const other of [
      'https://github.com/acme/app/pull/8',
      'https://github.com/acme/other/pull/7',
      'https://dev.azure.com/acme/p/_git/app/pullrequest/7',
    ]) {
      expect(samePr(other, PR_URL)).toBe(false);
    }
    expect(samePr('https://dev.azure.com/o/p/_git/r/pullrequest/9/', 'https://dev.azure.com/O/p/_git/r/pullrequest/9?a=1')).toBe(true);
  });

  it('sin pr_provider, report_progress guarda tal cual un pr_url que no se puede parsear', async () => {
    const { store, story, call } = await setup({ noProvider: true });
    await store.updateStory(story.story_id, { status: 'in_progress' });
    const out = await call('report_progress', { story_id: story.story_id, status: 'in_review', pr_url: 'https://example.com/pr/1' }, dev());
    expect(out.ok).toBe(true);
    expect((await store.getStory(story.story_id))?.pr_url).toBe('https://example.com/pr/1');
  });

  it('con pr_provider, report_progress rechaza un pr_url que no se puede parsear', async () => {
    const { story, call } = await setup();
    await call('report_progress', { story_id: story.story_id, status: 'in_progress' }, dev()).catch(() => undefined);
    const out = await call('report_progress', { story_id: story.story_id, status: 'in_review', pr_url: 'https://example.com/pr/1' }, dev());
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/pr_url no se reconoce/);
  });

  it('AC4: approved sobre un PR abierto cuyo head cambió después del QA se rechaza', async () => {
    const { submitQa, requestReview, approve, pr, story, store } = await setup();
    await submitQa();
    await requestReview();
    pr.head = HEAD_B;
    const out = await approve();
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/QA nuevo/);
    expect((await store.getStory(story.story_id))?.status).toBe('qa_passed');
  });

  it('AC4: approved sobre un PR mergeado cuyo head no es el del QA se rechaza aunque el review se haya registrado sobre ese head', async () => {
    const { submitQa, approve, pr, store, flow, story } = await setup();
    await submitQa();
    // review.requested registrado sobre el head mergeado (p. ej. un pedido posterior al push)
    await store.appendEvent({
      flow_id: flow.flow_id,
      type: 'review.requested',
      actor: 'quincy',
      payload: { story_id: story.story_id, pr_url: PR_URL, reviewer_ids: ['bob'], head_sha: HEAD_B },
    });
    pr.head = HEAD_B;
    pr.merged = true;
    const out = await approve();
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/QA nuevo/);
  });

  it('approved con el head del QA se acepta', async () => {
    const { submitQa, requestReview, approve, story, store } = await setup();
    await submitQa();
    await requestReview();
    expect((await approve()).ok).toBe(true);
    expect((await store.getStory(story.story_id))?.status).toBe('merged');
  });

  it('AC5: sin provider el QA se acepta sin head_sha y marcado; review y aprobación siguen como hoy', async () => {
    const { submitQa, events, store, flow, story, pr, approve } = await setup({ noProvider: true });
    expect((await submitQa()).ok).toBe(true);
    const [ev] = await events('qa.results.submitted');
    expect(ev!.payload['head_sha']).toBeUndefined();
    expect(ev!.payload['head_sha_unavailable']).toBe(true);
    // el review se pidió fuera del tool (sin provider no hay request_code_review): la aprobación sólo mira el QA
    expect(pr.head).toBe(HEAD_A);
    await store.appendEvent({
      flow_id: flow.flow_id,
      type: 'review.requested',
      actor: 'quincy',
      payload: { story_id: story.story_id, pr_url: PR_URL, reviewer_ids: ['bob'] },
    });
    // sin provider submit_review_outcome rechaza por otra razón (no-op), no por el sha
    const out = await approve();
    expect(out.error ?? '').not.toMatch(/QA nuevo/);
  });

  it('AC5: con el PR ilegible al hacer QA se acepta sin head_sha y request_code_review sigue como hoy', async () => {
    const { submitQa, requestReview, events, pr } = await setup();
    pr.readFails = true;
    expect((await submitQa()).ok).toBe(true);
    const [ev] = await events('qa.results.submitted');
    expect(ev!.payload['head_sha']).toBeUndefined();
    expect(ev!.payload['head_sha_unavailable']).toBe(true);
    pr.readFails = false;
    pr.head = HEAD_B;
    expect((await requestReview()).ok).toBe(true);
  });

  it('AC5: un QA sin head_sha no traba el destrabe del runbook (PR mergeado, sin sha registrado)', async () => {
    const { submitQa, requestReview, approve, pr } = await setup();
    pr.readFails = true;
    await submitQa();
    pr.readFails = false;
    pr.merged = true;
    expect((await requestReview()).ok).toBe(true);
    expect((await approve()).ok).toBe(true);
  });
});
