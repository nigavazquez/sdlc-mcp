import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Catalog } from '@sdlc/catalog';
import type {
  CommentableLines,
  PublishReviewInput,
  PullRequestAdapter,
  TenantCtx,
} from '@sdlc/adapters-contracts';
import { REVIEW_ENVELOPE_SCHEMA_V2 } from '@sdlc/core';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { InMemoryTaskSystemAdapter } from '../src/adapters/in-memory-task-system.js';
import { ConfigBackedTaskSystemProvider } from '../src/adapters/task-system-provider.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import type { PullRequestProvider } from '../src/adapters/pull-request-provider.js';
import { makeRequestCodeReviewTool } from '../src/mcp/tools/request-code-review.js';
import { makeSubmitReviewCandidatesTool } from '../src/mcp/tools/submit-review-candidates.js';
import { makeSubmitReviewOutcomeTool } from '../src/mcp/tools/submit-review-outcome.js';
import { reviewOk } from './helpers/review-envelope.js';
import { seedFlowStatus } from './helpers/flow-status.js';
import { testCtx } from './helpers/tenant-ctx.js';
import { redactSecrets } from '../src/signoff/redact.js';

const PR_URL = 'https://github.com/acme/web/pull/7';
const as = (userId: string, roles: string[]): TenantCtx =>
  testCtx({ tenantId: 't1', userId, roles: roles as never, workspaces: ['demo'] });
const qa = () => as('quincy', ['qa']);
const reviewer = () => as('rob', ['reviewer']);

type Out = { ok: boolean; error?: string; data?: any };

const GH_TOKEN = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';

function fakeAdapter(
  opts: { changed?: Map<string, CommentableLines>; publishFailures?: number } = {},
) {
  const published: PublishReviewInput[] = [];
  const resolved: string[][] = [];
  let failures = opts.publishFailures ?? 0;
  const state = { resolveFails: false, merged: false };
  const annotated: Array<{ labels: string[]; body: string }> = [];
  const adapter = {
    kind: 'github',
    parsePrUrl: (url: string) => ({
      url,
      pr_id: '7',
      _parsed: { owner: 'acme', repo: 'web', number: '7' },
    }),
    requestReview: async () => {},
    submitOutcome: async () => {
      throw new Error('v2 no usa submitOutcome');
    },
    annotate: async (_ref: unknown, a: { labels: string[]; body: string }) => {
      annotated.push(a);
    },
    getPullRequest: async (ref: { pr_id: string; url: string }) => ({
      pr_id: ref.pr_id,
      url: ref.url,
      title: 'PR',
      status: state.merged ? 'closed' : 'open',
      ...(state.merged ? { merged: true, merge_commit_sha: 'merge123' } : {}),
      created_by: 'alice',
      head_sha: 'abc123',
    }),
    getFileAtRef: async () => null,
    getChangedLines: async () => opts.changed ?? new Map([['src/a.ts', new Set([3, 4])]]),
    publishReview: async (input: PublishReviewInput) => {
      if (failures > 0) {
        failures--;
        throw Object.assign(new Error('GitHub 502'), { status: 502 });
      }
      published.push(input);
      return { published_inline: input.comments.length, already_open: 0 };
    },
    resolveFindingThreads: async (_ref: unknown, keys: string[]) => {
      if (state.resolveFails) throw new Error('graphql down');
      resolved.push(keys);
      return { resolved: keys.length };
    },
  } as unknown as PullRequestAdapter;
  return { adapter, published, resolved, state, annotated };
}

async function setup(
  opts: { process?: unknown; adapter?: ReturnType<typeof fakeAdapter>; assignee?: string } = {},
) {
  const fake = opts.adapter ?? fakeAdapter();
  const taskSystem = new InMemoryTaskSystemAdapter();
  const item = await taskSystem.createStory(
    {
      project_key: 'demo',
      epic_id: 'E-1',
      title: 'S',
      description: 'x',
      acceptance_criteria: ['a'],
    },
    reviewer(),
  );
  const store = new InMemoryFlowStore();
  const configs = new InMemoryIntegrationConfigStore();
  configs.seed('t1', '', {
    task_system: { kind: 'in-memory', settings: {} },
    ...(opts.process !== undefined ? { process: opts.process as never } : {}),
  } as never);
  const provider: PullRequestProvider = { resolve: async () => fake.adapter };
  const flow = await store.createFlow({ tenant_id: 't1', project: 'demo', slug: 'f', title: 'F' });
  await seedFlowStatus(store, flow.flow_id, {
    status: 'qa_passed',
    current_phase: 'qa',
    epic_external_id: 'E-1',
    architecture_mode: 'new',
    codebase_status: 'greenfield',
  });
  const story = await store.createStory({
    flow_id: flow.flow_id,
    external_id: item.external_id,
    external_url: 'https://x',
    title: 'S',
    acceptance_criteria: ['a'],
    target_repo: 'https://github.com/acme/web',
  });
  await store.updateStory(story.story_id, {
    status: 'qa_passed',
    pr_url: PR_URL,
    ...(opts.assignee ? { assignee: opts.assignee } : {}),
  });
  const request = makeRequestCodeReviewTool(store, provider, {}, configs);
  const catalog = await Catalog.load(resolve(__dirname, '../../../packages/catalog'));
  const candidates = makeSubmitReviewCandidatesTool(store, catalog, configs);
  const outcome = makeSubmitReviewOutcomeTool(store, provider, {
    catalog,
    taskSystemProvider: new ConfigBackedTaskSystemProvider({
      configStore: new InMemoryIntegrationConfigStore(),
      inMemory: taskSystem,
    }),
    integrations: configs,
  });
  const requestReview = async () => {
    const r = (await request.handler(
      { story_id: story.story_id, reviewer_ids: ['bob'] },
      qa(),
    )) as Out;
    expect(r.ok).toBe(true);
    await store.updateStory(story.story_id, { status: 'qa_passed' });
  };
  await requestReview();
  const submit = (input: Record<string, unknown>) =>
    outcome.handler({ story_id: story.story_id, ...input } as never, reviewer()) as Promise<Out>;
  const sendCandidates = (axis: string, pass: string, n: number) =>
    candidates.handler(
      {
        story_id: story.story_id,
        axis,
        pass,
        findings: Array.from({ length: n }, (_, i) => ({
          file: 'src/a.ts',
          line: 3,
          severity: 'important',
          why: `c${i}`,
        })),
      } as never,
      reviewer(),
    ) as Promise<Out>;
  const events = async () => (await store.listEvents(flow.flow_id)).map((e) => e.type);
  return { store, flow, story, submit, requestReview, sendCandidates, events, fake, taskSystem };
}

const ENABLED = { review: { enabled: true, level: 'standard' } };
const axis = (verdict: 'ok' | 'advisory' | 'blocking', findings: unknown[] = []) => ({
  verdict,
  findings,
});
const f = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  file: 'src/a.ts',
  line: 3,
  severity: 'important',
  why: `problema ${id}`,
  ...extra,
});
const v2 = (over: Record<string, unknown> = {}) => ({
  schema: REVIEW_ENVELOPE_SCHEMA_V2,
  level: 'standard',
  standards: axis('ok'),
  spec: axis('ok'),
  correctness: axis('ok'),
  discarded: [],
  resolved_ids: [],
  ...over,
});

describe('submit_review_outcome v2 (#393)', () => {
  it('AC1: approved publica los important del diff en línea y el resto al resumen, mergea y registra stats y duration_ms', async () => {
    const { submit, sendCandidates, store, story, flow, fake } = await setup({ process: ENABLED });
    await sendCandidates('correctness', 'logic', 1);
    const out = await submit({
      outcome: 'approved',
      review: v2({
        standards: axis('advisory', [f('nit-nombre', { severity: 'nit', line: 99 })]),
        correctness: axis('advisory', [f('fuera-del-diff', { line: 500 }), f('dentro-del-diff')]),
      }),
    });
    expect(out.ok).toBe(true);
    expect(fake.published).toHaveLength(1);
    const pub = fake.published[0]!;
    expect(pub.review_key).toBe(`${story.story_id}:1`);
    expect(pub.outcome).toBe('approved');
    expect(pub.commit_sha).toBe('abc123');
    expect(pub.comments.map((c) => c.key)).toEqual([`${story.story_id}:dentro-del-diff`]);
    expect(pub.body).toContain('nit-nombre');
    expect(pub.body).toContain('fuera-del-diff');
    expect((await store.getStory(story.story_id))!.status).toBe('merged');
    const ev = (await store.listEvents(flow.flow_id)).find(
      (e) => e.type === 'review.outcome.submitted',
    )!;
    const p = ev.payload as any;
    expect(p.round).toBe(1);
    expect(p.level).toBe('standard');
    expect(typeof p.duration_ms).toBe('number');
    expect(p.stats).toMatchObject({
      candidates: { correctness: 1, standards: 0, spec: 0 },
      published_inline: 1,
      in_summary: 2,
      redactions: 0,
    });
    const saved = (await store.getStory(story.story_id))!.review_envelope as any;
    expect(saved.schema).toBe(REVIEW_ENVELOPE_SCHEMA_V2);
    expect(saved.stats.published_inline).toBe(1);
  });

  it('AC2: ronda 2 que omite un important abierto sin resolved_ids se rechaza sin publicar ni cambiar la historia', async () => {
    const { submit, requestReview, store, story, fake } = await setup({ process: ENABLED });
    const r1 = await submit({
      outcome: 'changes_requested',
      comment: 'arreglar',
      review: v2({ correctness: axis('blocking', [f('retry-sin-limite')]) }),
    });
    expect(r1.ok).toBe(true);
    expect((await store.getStory(story.story_id))!.status).toBe('in_progress');
    await store.updateStory(story.story_id, { status: 'qa_passed' });
    await requestReview();
    const publishedBefore = fake.published.length;
    const out = await submit({ outcome: 'approved', review: v2() });
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/retry-sin-limite/);
    expect(fake.published).toHaveLength(publishedBefore);
    expect((await store.getStory(story.story_id))!.status).toBe('qa_passed');

    // Con el id en resolved_ids pasa, y se resuelve su hilo.
    const ok = await submit({
      outcome: 'approved',
      review: v2({ resolved_ids: ['retry-sin-limite'] }),
    });
    expect(ok.ok).toBe(true);
    expect(fake.resolved).toEqual([[`${story.story_id}:retry-sin-limite`]]);
  });

  it('AC2: un nivel distinto del pedido se rechaza', async () => {
    const { submit, store, story, fake } = await setup({ process: ENABLED });
    const out = await submit({ outcome: 'approved', review: v2({ level: 'quick' }) });
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/level/);
    expect(fake.published).toHaveLength(0);
    expect((await store.getStory(story.story_id))!.status).toBe('qa_passed');
  });

  it('AC2: un id en un eje y en resolved_ids a la vez se rechaza', async () => {
    const { submit, requestReview, store, story } = await setup({ process: ENABLED });
    await submit({
      outcome: 'changes_requested',
      comment: 'x',
      review: v2({ correctness: axis('blocking', [f('abierto-aun')]) }),
    });
    await store.updateStory(story.story_id, { status: 'qa_passed' });
    await requestReview();
    const out = await submit({
      outcome: 'changes_requested',
      comment: 'x',
      review: v2({
        correctness: axis('blocking', [f('abierto-aun')]),
        resolved_ids: ['abierto-aun'],
      }),
    });
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/a la vez/);
  });

  it('un v2 approved con correctness en blocking se rechaza', async () => {
    const { submit } = await setup({ process: ENABLED });
    const out = await submit({
      outcome: 'approved',
      review: v2({ correctness: axis('blocking', [f('bug-grave')]) }),
    });
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/correctness/);
  });

  it('los avisos del validador (candidatos sin discarded) llegan en la respuesta', async () => {
    const { submit, sendCandidates } = await setup({ process: ENABLED });
    await sendCandidates('correctness', 'logic', 3);
    const out = await submit({ outcome: 'approved', review: v2() });
    expect(out.ok).toBe(true);
    expect(out.data.warnings.join(' ')).toMatch(/3 candidato/);
  });

  it('AC3: tokens y claves privadas salen como [redactado] en el PR y en el envelope guardado', async () => {
    const { submit, story, store, fake } = await setup({ process: ENABLED });
    const key = '-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJB\n-----END RSA PRIVATE KEY-----';
    const out = await submit({
      outcome: 'changes_requested',
      comment: `mirar ${GH_TOKEN}`,
      review: v2({
        correctness: axis('blocking', [
          f('secreto-en-codigo', { why: `el token ${GH_TOKEN} está hardcodeado\n${key}` }),
        ]),
      }),
    });
    expect(out.ok).toBe(true);
    const pub = fake.published[0]!;
    const todo = JSON.stringify([pub.body, pub.comments]);
    expect(todo).not.toContain(GH_TOKEN);
    expect(todo).not.toContain('PRIVATE KEY');
    expect(todo).toContain('[redactado]');
    const saved = (await store.getStory(story.story_id))!.review_envelope as any;
    expect(JSON.stringify(saved)).not.toContain(GH_TOKEN);
    expect(JSON.stringify(saved)).not.toContain('PRIVATE KEY');
    expect(saved.stats.redactions).toBeGreaterThanOrEqual(3);
  });

  it('AC3 con firma propia: ni el issue ni el PR anotado llevan el secreto', async () => {
    const { submit, story, taskSystem, fake } = await setup({ process: ENABLED, assignee: 'rob' });
    const out = await submit({
      outcome: 'changes_requested',
      comment: `ojo ${GH_TOKEN}`,
      review: v2({
        correctness: axis('blocking', [
          f('secreto-en-codigo', { why: `token ${GH_TOKEN} hardcodeado` }),
        ]),
      }),
    });
    expect(out.ok, out.error).toBe(true);
    expect(fake.annotated.length).toBeGreaterThan(0);
    expect(JSON.stringify(fake.annotated)).not.toContain(GH_TOKEN);
    expect(JSON.stringify(fake.annotated)).toContain('[redactado]');
    expect(JSON.stringify(fake.published)).not.toContain(GH_TOKEN);
    expect(JSON.stringify(taskSystem.annotationsOf(story.external_id))).not.toContain(GH_TOKEN);
    expect(JSON.stringify(taskSystem.annotationsOf(story.external_id))).toContain('[redactado]');
  });

  it('post-merge v2: el resumen va con annotate, redactado y sin comentarios en línea', async () => {
    const { submit, fake, store, story } = await setup({ process: ENABLED });
    fake.state.merged = true;
    const out = await submit({
      outcome: 'approved',
      comment: `mirar ${GH_TOKEN}`,
      review: v2({
        correctness: axis('advisory', [f('bug-menor', { why: `el token ${GH_TOKEN} sobra` })]),
      }),
    });
    expect(out.ok, out.error).toBe(true);
    expect(fake.published).toHaveLength(0);
    const body = fake.annotated.map((a) => a.body).join('\n');
    expect(body).toContain('Review aprobado después del merge');
    expect(body).toContain('bug-menor');
    expect(body).toContain('[redactado]');
    expect(body).not.toContain(GH_TOKEN);
    expect((await store.getStory(story.story_id))!.status).toBe('merged');
  });

  it('post-merge con firma propia: el bloque de self-signoff sale una sola vez (#470)', async () => {
    const { submit, fake } = await setup({ process: ENABLED, assignee: 'rob' });
    fake.state.merged = true;
    const out = await submit({
      outcome: 'approved',
      comment: 'todo bien',
      review: v2({ correctness: axis('advisory', [f('bug-menor')]) }),
    });
    expect(out.ok, out.error).toBe(true);
    const postMerge = fake.annotated.find((a) =>
      a.body.includes('Review aprobado después del merge'),
    )!;
    const todo = fake.annotated.map((a) => a.body).join('\n');
    expect(todo.match(/Review propio — firmado por/g) ?? []).toHaveLength(1);
    expect(postMerge.body).not.toContain('firmado por');
    expect(postMerge.body).toContain('todo bien');
  });

  it('in_summary no cuenta los hallazgos que ya tenían hilo y no se republicaron (#470)', async () => {
    const adapter = fakeAdapter();
    const base = adapter.adapter.publishReview.bind(adapter.adapter);
    let calls = 0;
    adapter.adapter.publishReview = async (input, ctx) => {
      await base(input, ctx);
      // Ronda 2: el hallazgo ya tiene su hilo, el adapter no publica nada en línea.
      return ++calls === 1
        ? { published_inline: input.comments.length, already_open: 0 }
        : { published_inline: 0, already_open: input.comments.length };
    };
    const { submit, requestReview, store, story, flow } = await setup({
      process: ENABLED,
      adapter,
    });
    const open = v2({ correctness: axis('blocking', [f('sigue-abierto')]) });
    await submit({ outcome: 'changes_requested', comment: 'x', review: open });
    await store.updateStory(story.story_id, { status: 'qa_passed' });
    await requestReview();
    const out = await submit({ outcome: 'changes_requested', comment: 'x', review: open });
    expect(out.ok, out.error).toBe(true);
    const evs = (await store.listEvents(flow.flow_id)).filter(
      (e) => e.type === 'review.outcome.submitted',
    );
    expect((evs[1]!.payload as any).stats.in_summary).toBe(0);
  });

  it('in_summary: un hilo ya abierto más un hallazgo que el provider movió al resumen da 1 (#520)', async () => {
    const adapter = fakeAdapter();
    // Como ADO: uno de los dos hallazgos en línea ya tenía hilo activo y el otro recibió un 400.
    adapter.adapter.publishReview = async () => ({ published_inline: 0, already_open: 1 });
    const { submit, store, story, flow } = await setup({ process: ENABLED, adapter });
    const out = await submit({
      outcome: 'changes_requested',
      comment: 'x',
      review: v2({ correctness: axis('blocking', [f('sigue'), f('rechazado', { line: 4 })]) }),
    });
    expect(out.ok, out.error).toBe(true);
    const ev = (await store.listEvents(flow.flow_id)).find(
      (e) => e.type === 'review.outcome.submitted',
    )!;
    expect((ev.payload as any).stats).toMatchObject({ published_inline: 0, in_summary: 1 });
    expect(story.story_id).toBeTruthy();
  });

  it('in_summary: un hallazgo que estaba en el resumen y pasa a línea no se resta dos veces (#520)', async () => {
    const adapter = fakeAdapter();
    const { submit, requestReview, store, story, flow } = await setup({
      process: ENABLED,
      adapter,
    });
    // Ronda 1: el hallazgo está fuera del diff, va al resumen.
    await submit({
      outcome: 'changes_requested',
      comment: 'x',
      review: v2({ correctness: axis('blocking', [f('migra', { line: 500 })]) }),
    });
    await store.updateStory(story.story_id, { status: 'qa_passed' });
    await requestReview();
    // Ronda 2: la línea ahora entra en el diff y se publica en línea (hilo nuevo).
    const out = await submit({
      outcome: 'changes_requested',
      comment: 'x',
      review: v2({ correctness: axis('blocking', [f('migra', { line: 3 })]) }),
    });
    expect(out.ok, out.error).toBe(true);
    const evs = (await store.listEvents(flow.flow_id)).filter(
      (e) => e.type === 'review.outcome.submitted',
    );
    expect((evs[1]!.payload as any).stats).toMatchObject({ published_inline: 1, in_summary: 0 });
  });

  it('AC4: una falla del provider deja la historia como estaba, registra review.publish_failed y el reintento publica', async () => {
    const adapter = fakeAdapter({ publishFailures: 1 });
    const { submit, store, story, events } = await setup({ process: ENABLED, adapter });
    const review = v2({ correctness: axis('advisory', [f('bug-menor')]) });
    const first = await submit({ outcome: 'approved', review });
    expect(first.ok).toBe(false);
    expect(first.error).toMatch(/reintentar/);
    expect((await store.getStory(story.story_id))!.status).toBe('qa_passed');
    const types = await events();
    expect(types).toContain('review.publish_failed');
    expect(types).not.toContain('review.outcome.submitted');
    const second = await submit({ outcome: 'approved', review });
    expect(second.ok).toBe(true);
    expect(adapter.published).toHaveLength(1);
    expect((await store.getStory(story.story_id))!.status).toBe('merged');
  });

  it('una falla al resolver hilos no frena la firma: queda review.resolve_failed y un aviso', async () => {
    const { submit, requestReview, store, story, events, fake } = await setup({ process: ENABLED });
    await submit({
      outcome: 'changes_requested',
      comment: 'x',
      review: v2({ correctness: axis('blocking', [f('arreglado-ya')]) }),
    });
    await store.updateStory(story.story_id, { status: 'qa_passed' });
    await requestReview();
    fake.state.resolveFails = true;
    const out = await submit({
      outcome: 'approved',
      review: v2({ resolved_ids: ['arreglado-ya'] }),
    });
    expect(out.ok).toBe(true);
    expect(out.data.warnings.join(' ')).toMatch(/resolver los hilos/);
    expect(await events()).toContain('review.resolve_failed');
  });

  it('AC5: con inline=false todo va al resumen sin comentarios en línea', async () => {
    const { submit, fake } = await setup({ process: { review: { enabled: true, inline: false } } });
    const out = await submit({
      outcome: 'changes_requested',
      comment: 'x',
      review: v2({ correctness: axis('blocking', [f('bug-en-diff')]) }),
    });
    expect(out.ok).toBe(true);
    expect(fake.published[0]!.comments).toEqual([]);
    expect(fake.published[0]!.body).toContain('bug-en-diff');
  });

  it('AC5: sin review.enabled un v1 firma como hoy y un v2 se rechaza', async () => {
    const { submit, store, story, fake } = await setup({});
    const rejected = await submit({ outcome: 'approved', review: v2() });
    expect(rejected.ok).toBe(false);
    expect(rejected.error).toMatch(/process\.review\.enabled/);
    expect((await store.getStory(story.story_id))!.status).toBe('qa_passed');
    const ok = await submit({ outcome: 'approved', review: reviewOk() });
    // El adapter falso no implementa submitOutcome en v1: se llega hasta ahí y sin publishReview.
    expect(fake.published).toHaveLength(0);
    expect(ok.ok === false ? ok.error : '').toMatch(/submitOutcome/);
  });

  it('con review.enabled un v1 se rechaza con la forma v2', async () => {
    const { submit } = await setup({ process: ENABLED });
    const out = await submit({ outcome: 'approved', review: reviewOk() });
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/sdlc\.review\/v2/);
    expect(out.error).toMatch(/correctness/);
  });
});

describe('redactSecrets', () => {
  it.each([
    ['AKIAABCDEFGHIJKLMNOP'],
    ['ghp_' + 'a'.repeat(36)],
    ['github_pat_' + 'a'.repeat(30)],
    ['xoxb-1234567890-abcdef'],
    ['AIza' + 'a'.repeat(35)],
    ['eyJhbGciOi.eyJzdWIiOiIx.firma'],
    ['password: hunter2'],
    ['api_key=abc123'],
  ])('redacta %s', (secret) => {
    const r = redactSecrets(`antes ${secret} después`);
    expect(r.text).toContain('[redactado]');
    expect(r.text).not.toContain(secret.split(/[:=]/).pop()!.trim());
    expect(r.count).toBeGreaterThanOrEqual(1);
  });

  it('no toca texto sin secretos', () => {
    expect(redactSecrets('nada raro acá')).toEqual({ text: 'nada raro acá', count: 0 });
  });
});
