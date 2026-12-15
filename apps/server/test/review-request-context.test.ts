import { describe, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import type { CommentableLines, PullRequestRef, TenantCtx } from '@sdlc/adapters-contracts';
import { Catalog } from '@sdlc/catalog';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { InMemoryTaskSystemAdapter } from '../src/adapters/in-memory-task-system.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { GitHubPullRequestAdapter } from '../src/adapters/github-pr-adapter.js';
import type { PullRequestProvider } from '../src/adapters/pull-request-provider.js';
import { makeRequestCodeReviewTool } from '../src/mcp/tools/request-code-review.js';
import { makeGetImplementationContextTool } from '../src/mcp/tools/get-implementation-context.js';
import { ConfigBackedTaskSystemProvider } from '../src/adapters/task-system-provider.js';
import { reviewConfigOf, resolveReviewLevel } from '../src/review/plan.js';
import { PrApiError, PrAuthError, PrRateLimitError } from '../src/adapters/pull-request-errors.js';
import { seedFlowStatus } from './helpers/flow-status.js';
import { testCtx } from './helpers/tenant-ctx.js';

const PR_URL = 'https://github.com/Owner/Repo/pull/7';
const BASE_SHA = 'b'.repeat(40);
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

const qa = (): TenantCtx =>
  testCtx({ tenantId: 't1', userId: 'quincy', roles: ['qa'], workspaces: ['demo'] });
const reviewer = (): TenantCtx =>
  testCtx({ tenantId: 't1', userId: 'rob', roles: ['reviewer'], workspaces: ['demo'] });

/** Adapter de GitHub real en el parseo del PR; el resto, controlado por el test. */
class FakeAdapter extends GitHubPullRequestAdapter {
  reads: Array<{ path: string; ref: string }> = [];
  prCalls = 0;
  constructor(
    private readonly opts: {
      files?: Record<string, string>;
      baseSha?: string | undefined;
      readError?: Error;
      hang?: boolean;
      changed?: string[];
      merged?: boolean;
      prError?: Error;
    },
  ) {
    super({ resolveSecret: async () => 'tok' } as never);
    this.merged = opts.merged ?? false;
  }
  merged: boolean;
  failRead = false;
  override async getPullRequest() {
    this.prCalls++;
    if (this.failRead) throw new Error('GitHub 502');
    if (this.opts.prError) throw this.opts.prError;
    return {
      ...(this.merged ? { merged: true } : {}),
      pr_id: '7', url: PR_URL, title: 't', status: 'open', created_by: 'alice',
      base_ref: 'main', head_ref: 'f', head_sha: 'a'.repeat(40),
      ...(this.opts.baseSha ? { base_sha: this.opts.baseSha } : {}),
    };
  }
  override async requestReview() {}
  override async getFileAtRef(_r: PullRequestRef, path: string, ref: string): Promise<string | null> {
    this.reads.push({ path, ref });
    if (this.opts.hang) return new Promise<string | null>(() => undefined);
    if (this.opts.readError) throw this.opts.readError;
    return this.opts.files?.[path] ?? null;
  }
  override async getChangedLines(): Promise<Map<string, CommentableLines>> {
    return new Map((this.opts.changed ?? []).map((p) => [p, 'any' as CommentableLines]));
  }
}

async function setup(opts: {
  process?: unknown;
  adapter: FakeAdapter;
  logger?: { info: (o: Record<string, unknown>) => void; warn?: (o: Record<string, unknown>, msg?: string) => void };
  /** Catálogo a usar en vez del real (para probar que el plan sale de `review_levels`). */
  catalog?: Catalog;
}) {
  const store = new InMemoryFlowStore();
  const configs = new InMemoryIntegrationConfigStore();
  configs.seed('t1', '', {
    task_system: { kind: 'in-memory', settings: {} },
    ...(opts.process !== undefined ? { process: opts.process as never } : {}),
  } as never);
  const provider: PullRequestProvider = { resolve: async () => opts.adapter };
  const flow = await store.createFlow({ tenant_id: 't1', project: 'demo', slug: 'f', title: 'F' });
  await seedFlowStatus(store, flow.flow_id, {
    status: 'qa_passed', current_phase: 'qa', epic_external_id: 'E-1',
    architecture_mode: 'new', codebase_status: 'greenfield',
  });
  const story = await store.createStory({
    flow_id: flow.flow_id, external_id: 'S-1', external_url: 'https://x', title: 'S',
    acceptance_criteria: ['a'], target_repo: 'https://github.com/owner/repo',
  });
  await store.updateStory(story.story_id, { status: 'qa_passed', pr_url: PR_URL });
  const request = makeRequestCodeReviewTool(store, provider, {}, configs, opts.logger);
  const catalog = opts.catalog ?? (await Catalog.load(resolve(__dirname, '../../../packages/catalog')));
  const context = makeGetImplementationContextTool(store, catalog, {
    taskSystemProvider: new ConfigBackedTaskSystemProvider({
      configStore: new InMemoryIntegrationConfigStore(), inMemory: new InMemoryTaskSystemAdapter(),
    }),
    integrations: configs,
    pullRequestProvider: provider,
    ...(opts.logger ? { logger: opts.logger } : {}),
  });
  return { store, flow, story, request, context };
}

const ENABLED = { review: { enabled: true, level: 'standard', by_repo: { 'owner/repo': 'deep' } } };
type Out = { ok: boolean; error?: string; data?: any };

describe('request_code_review resuelve nivel, ronda e instrucciones (#389)', () => {
  it('AC1: enabled + by_repo deep -> review.requested con nivel deep, ronda y sha256 de la base', async () => {
    const files = { 'REVIEW.md': 'reglas', 'CLAUDE.md': 'claude' };
    const adapter = new FakeAdapter({ files, baseSha: BASE_SHA });
    const { store, flow, story, request } = await setup({ process: ENABLED, adapter });
    const out = (await request.handler({ story_id: story.story_id, reviewer_ids: ['bob'] }, qa())) as Out;
    expect(out.ok).toBe(true);
    expect(out.data.level).toBe('deep');
    expect(out.data.round).toBe(1);
    expect(adapter.reads.every((r) => r.ref === BASE_SHA)).toBe(true);
    const ev = (await store.listEvents(flow.flow_id)).find((e) => e.type === 'review.requested')!;
    expect(ev.payload).toMatchObject({
      level: 'deep', round: 1, base_sha: BASE_SHA, instructions_ref: BASE_SHA,
      instructions: [
        { path: 'REVIEW.md', sha256: sha('reglas') },
        { path: 'CLAUDE.md', sha256: sha('claude') },
      ],
    });
  });

  it('la ronda sube con cada pedido de la misma historia', async () => {
    const adapter = new FakeAdapter({ baseSha: BASE_SHA });
    const { store, story, request } = await setup({ process: ENABLED, adapter });
    await request.handler({ story_id: story.story_id, reviewer_ids: ['bob'] }, qa());
    await store.updateStory(story.story_id, { status: 'qa_passed' });
    const second = (await request.handler({ story_id: story.story_id, reviewer_ids: ['bob'] }, qa())) as Out;
    expect(second.data.round).toBe(2);
  });

  it('sin base_sha usa la branch base con aviso', async () => {
    const adapter = new FakeAdapter({ files: { 'AGENTS.md': 'x' }, baseSha: undefined });
    const { store, flow, story, request } = await setup({ process: ENABLED, adapter });
    const out = (await request.handler({ story_id: story.story_id, reviewer_ids: ['bob'] }, qa())) as Out;
    expect(out.data.warnings.join(' ')).toMatch(/base_sha/);
    const ev = (await store.listEvents(flow.flow_id)).find((e) => e.type === 'review.requested')!;
    expect(ev.payload['instructions_ref']).toBe('branch:main');
  });

  it('AC5: token sin permiso -> no falla, instrucciones vacías y aviso con el permiso', async () => {
    const adapter = new FakeAdapter({ baseSha: BASE_SHA, readError: new PrAuthError('GitHub auth failed (HTTP 403)', 403) });
    const { store, flow, story, request } = await setup({ process: ENABLED, adapter });
    const out = (await request.handler({ story_id: story.story_id, reviewer_ids: ['bob'] }, qa())) as Out;
    expect(out.ok).toBe(true);
    expect(out.data.warnings.join(' ')).toMatch(/Contents: read/);
    const ev = (await store.listEvents(flow.flow_id)).find((e) => e.type === 'review.requested')!;
    expect(ev.payload['instructions']).toEqual([]);
  });

  it('process en null: defaults (enabled=false, standard) y no lee nada del repo', async () => {
    const adapter = new FakeAdapter({ files: { 'REVIEW.md': 'x' }, baseSha: BASE_SHA });
    const { story, request } = await setup({ process: undefined, adapter });
    const out = (await request.handler({ story_id: story.story_id, reviewer_ids: ['bob'] }, qa())) as Out;
    expect(out.data.level).toBe('standard');
    expect(out.data.plan).toBeUndefined();
    expect(adapter.reads).toEqual([]);
  });

  it('reviewConfigOf(null) aplica los defaults del RFC', () => {
    expect(reviewConfigOf(null)).toEqual({ enabled: false, inline: true, level: 'standard', by_repo: {} });
    const ref = { url: PR_URL, pr_id: '7', _parsed: { owner: 'Owner', repo: 'Repo' } };
    expect(resolveReviewLevel(reviewConfigOf(null), 'github', ref)).toBe('standard');
  });
});

describe('#471 AC2: el plan sale de catalog.reviewLevels', () => {
  it('cambiar un nivel en el catálogo cambia el plan de review_plan sin tocar el server', async () => {
    const real = await Catalog.load(resolve(__dirname, '../../../packages/catalog'));
    const edited = Object.create(real, {
      reviewLevels: {
        get: () => ({
          ...real.reviewLevels,
          standard: [{ axis: 'spec', pass: 'solo-esta', model: 'opus' }],
        }),
      },
    }) as Catalog;
    const adapter = new FakeAdapter({ baseSha: BASE_SHA });
    const { story, request, context } = await setup({
      process: { review: { enabled: true, level: 'standard' } },
      adapter,
      catalog: edited,
    });
    await request.handler({ story_id: story.story_id, reviewer_ids: ['bob'] }, qa());
    const out = (await context.handler({ story_id: story.story_id, for: 'review_plan' }, reviewer())) as Out;
    expect(out.ok).toBe(true);
    expect(out.data.review.level).toBe('standard');
    expect(out.data.review.plan).toEqual([{ axis: 'spec', pass: 'solo-esta', model: 'opus' }]);
  });
});

describe('get_implementation_context for:review / review_plan (#389)', () => {
  it('AC2: for:review entrega REVIEW.md de la base y marca los archivos que el PR cambia', async () => {
    const adapter = new FakeAdapter({ files: { 'REVIEW.md': 'de la base' }, baseSha: BASE_SHA, changed: ['REVIEW.md', 'src/a.ts'] });
    const { story, request, context } = await setup({ process: ENABLED, adapter });
    await request.handler({ story_id: story.story_id, reviewer_ids: ['bob'] }, qa());
    const out = (await context.handler({ story_id: story.story_id, for: 'review' }, reviewer())) as Out;
    expect(out.ok).toBe(true);
    const r = out.data.review;
    expect(r.instructions).toEqual([
      { path: 'REVIEW.md', sha256: sha('de la base'), content: 'de la base', truncated: false },
    ]);
    expect(r.instructions_changed_in_pr).toEqual(['REVIEW.md']);
    expect(r.envelope).toBe('v2');
    expect(adapter.reads.at(-1)!.ref).toBe(BASE_SHA);
  });

  it('un archivo que cambió desde el pedido no se entrega', async () => {
    const files: Record<string, string> = { 'REVIEW.md': 'uno' };
    const adapter = new FakeAdapter({ files, baseSha: BASE_SHA });
    const { story, request, context } = await setup({ process: ENABLED, adapter });
    await request.handler({ story_id: story.story_id, reviewer_ids: ['bob'] }, qa());
    files['REVIEW.md'] = 'dos';
    const out = (await context.handler({ story_id: story.story_id, for: 'review' }, reviewer())) as Out;
    expect(out.data.review.instructions).toEqual([]);
    expect(out.data.review.warnings.join(' ')).toMatch(/cambió/);
  });

  it('AC3: for:review_plan devuelve sólo envelope, ronda, nivel y plan en <= 600 bytes', async () => {
    const adapter = new FakeAdapter({ files: { 'REVIEW.md': 'x' }, baseSha: BASE_SHA });
    const { story, request, context } = await setup({ process: ENABLED, adapter });
    await request.handler({ story_id: story.story_id, reviewer_ids: ['bob'] }, qa());
    const out = (await context.handler({ story_id: story.story_id, for: 'review_plan' }, reviewer())) as Out;
    expect(Object.keys(out.data)).toEqual(['review']);
    expect(Object.keys(out.data.review).sort()).toEqual(['envelope', 'level', 'plan', 'round']);
    expect(out.data.review.level).toBe('deep');
    expect(out.data.review.plan).toHaveLength(6);
    expect(Buffer.byteLength(JSON.stringify(out.data), 'utf8')).toBeLessThanOrEqual(600);
  });

  it('AC4: sin review.enabled el envelope es v1 y el plan viene vacío', async () => {
    const adapter = new FakeAdapter({ baseSha: BASE_SHA });
    const { story, request, context } = await setup({ process: undefined, adapter });
    await request.handler({ story_id: story.story_id, reviewer_ids: ['bob'] }, qa());
    const out = (await context.handler({ story_id: story.story_id, for: 'review_plan' }, reviewer())) as Out;
    expect(out.data.review).toMatchObject({ envelope: 'v1', round: 1, level: 'standard', plan: [] });
  });

  it('sin for la respuesta no cambia (no trae review)', async () => {
    const adapter = new FakeAdapter({ baseSha: BASE_SHA });
    const { story, context } = await setup({ process: ENABLED, adapter });
    const out = (await context.handler({ story_id: story.story_id }, reviewer())) as Out;
    expect(out.ok).toBe(true);
    expect(out.data.review).toBeUndefined();
    expect(out.data.story.story_id).toBe(story.story_id);
  });

  it('sin review pedido da un error que dice qué hacer', async () => {
    const adapter = new FakeAdapter({ baseSha: BASE_SHA });
    const { story, context } = await setup({ process: ENABLED, adapter });
    const out = (await context.handler({ story_id: story.story_id, for: 'review_plan' }, reviewer())) as Out;
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/request_code_review/);
  });
});

describe('instrucciones de la base en paralelo con timeout (#403)', () => {
  it('AC1: con un provider que no responde, request_code_review termina en < 6 s con un aviso por archivo', async () => {
    const adapter = new FakeAdapter({ baseSha: BASE_SHA, hang: true });
    const { story, request } = await setup({ process: ENABLED, adapter });
    const t0 = Date.now();
    const out = (await request.handler({ story_id: story.story_id, reviewer_ids: ['bob'] }, qa())) as Out;
    expect(Date.now() - t0).toBeLessThan(6000);
    expect(out.ok).toBe(true);
    // Los tres a la vez: en serie serían 12 s.
    expect(adapter.reads.map((r) => r.path)).toEqual(['REVIEW.md', 'CLAUDE.md', 'AGENTS.md']);
    expect(out.data.warnings).toHaveLength(3);
    for (const p of ['REVIEW.md', 'CLAUDE.md', 'AGENTS.md']) {
      expect(out.data.warnings.join(' ')).toContain(`${p} de la base no respondió en 4 s`);
    }
    expect(out.data.warnings.join(' ')).not.toMatch(/Contents: read/);
  }, 10_000);

  it('AC2: 403 avisa Contents: read y loguea review.instructions_unavailable con story_id, path y status', async () => {
    const logs: Record<string, unknown>[] = [];
    const adapter = new FakeAdapter({ baseSha: BASE_SHA, readError: new PrAuthError('GitHub auth failed (HTTP 403)', 403) });
    const { story, request } = await setup({ process: ENABLED, adapter, logger: { info: (o) => logs.push(o) } });
    const out = (await request.handler({ story_id: story.story_id, reviewer_ids: ['bob'] }, qa())) as Out;
    expect(out.data.warnings.join(' ')).toMatch(/Contents: read/);
    expect(logs).toContainEqual({
      evt: 'review.instructions_unavailable', story_id: story.story_id, path: 'REVIEW.md', status: 403,
    });
    expect(logs.filter((l) => l['evt'] === 'review.instructions_unavailable')).toHaveLength(3);
  });

  it('#521: un 429 (PrRateLimitError) lleva status 429 y el log lo muestra en vez de unknown', async () => {
    expect(new PrRateLimitError('x').status).toBe(429);
    const logs: Record<string, unknown>[] = [];
    const adapter = new FakeAdapter({ baseSha: BASE_SHA, readError: new PrRateLimitError('GitHub rate limit reached; retry later') });
    const { story, request } = await setup({ process: ENABLED, adapter, logger: { info: (o) => logs.push(o) } });
    await request.handler({ story_id: story.story_id, reviewer_ids: ['bob'] }, qa());
    expect(logs[0]).toMatchObject({ evt: 'review.instructions_unavailable', path: 'REVIEW.md', status: 429 });
    expect(logs.some((l) => l['status'] === 'unknown')).toBe(false);
  });

  it('AC2: un 5xx no culpa al permiso y el log lleva el status', async () => {
    const logs: Record<string, unknown>[] = [];
    const adapter = new FakeAdapter({ baseSha: BASE_SHA, readError: new PrApiError(503, 'GitHub API error 503: x') });
    const { story, request } = await setup({ process: ENABLED, adapter, logger: { info: (o) => logs.push(o) } });
    const out = (await request.handler({ story_id: story.story_id, reviewer_ids: ['bob'] }, qa())) as Out;
    expect(out.ok).toBe(true);
    expect(out.data.warnings.join(' ')).toMatch(/503/);
    expect(out.data.warnings.join(' ')).not.toMatch(/Contents: read/);
    expect(logs[0]).toMatchObject({ evt: 'review.instructions_unavailable', path: 'REVIEW.md', status: 503 });
  });

  it('AC3: un PR que agrega un REVIEW.md que la base no tenía queda con instructions_changed_in_pr', async () => {
    const adapter = new FakeAdapter({ baseSha: BASE_SHA, files: {}, changed: ['REVIEW.md'] });
    const { story, request, context } = await setup({ process: ENABLED, adapter });
    await request.handler({ story_id: story.story_id, reviewer_ids: ['bob'] }, qa());
    const out = (await context.handler({ story_id: story.story_id, for: 'review' }, reviewer())) as Out;
    expect(out.data.review.instructions).toEqual([]);
    expect(out.data.review.instructions_changed_in_pr).toEqual(['REVIEW.md']);
  });

  it('AC5: request_code_review le pide el PR al provider una sola vez', async () => {
    const adapter = new FakeAdapter({ baseSha: BASE_SHA });
    const { story, request } = await setup({ process: ENABLED, adapter });
    await request.handler({ story_id: story.story_id, reviewer_ids: ['bob'] }, qa());
    expect(adapter.prCalls).toBe(1);
  });
});

describe('request_code_review sobre un PR mergeado (#475)', () => {
  it('con head_sha registrado en un review.requested previo se rechaza y no pisa el head_sha', async () => {
    const adapter = new FakeAdapter({ baseSha: BASE_SHA });
    const { store, flow, story, request } = await setup({ adapter });
    expect(((await request.handler({ story_id: story.story_id, reviewer_ids: ['bob'] }, qa())) as Out).ok).toBe(true);
    await store.updateStory(story.story_id, { status: 'qa_passed' });
    adapter.merged = true;
    const out = (await request.handler({ story_id: story.story_id, reviewer_ids: ['bob'] }, qa())) as Out;
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/mergeado/);
    expect(out.error).toContain('a'.repeat(40));
    const events = (await store.listEvents(flow.flow_id)).filter((e) => e.type === 'review.requested');
    expect(events).toHaveLength(1);
    expect(events[0]!.payload['head_sha']).toBe('a'.repeat(40));
  });

  it('con head_sha registrado y la lectura del PR fallando se rechaza; reintentado sobre el PR mergeado también, y el sha original sigue', async () => {
    const adapter = new FakeAdapter({ baseSha: BASE_SHA });
    const { store, flow, story, request } = await setup({ adapter });
    await request.handler({ story_id: story.story_id, reviewer_ids: ['bob'] }, qa());
    await store.updateStory(story.story_id, { status: 'qa_passed' });
    adapter.merged = true;
    adapter.failRead = true;
    const failed = (await request.handler({ story_id: story.story_id, reviewer_ids: ['bob'] }, qa())) as Out;
    expect(failed.ok).toBe(false);
    expect(failed.error).toMatch(/Reintent/);
    adapter.failRead = false;
    const retried = (await request.handler({ story_id: story.story_id, reviewer_ids: ['bob'] }, qa())) as Out;
    expect(retried.ok).toBe(false);
    expect(retried.error).toMatch(/mergeado/);
    const events = (await store.listEvents(flow.flow_id)).filter((e) => e.type === 'review.requested');
    expect(events).toHaveLength(1);
    expect(events[0]!.payload['head_sha']).toBe('a'.repeat(40));
  });

  it('sin head_sha registrado sigue aceptándolo: es el camino de destrabe del runbook', async () => {
    const adapter = new FakeAdapter({ baseSha: BASE_SHA, merged: true });
    const { store, flow, story, request } = await setup({ adapter });
    const out = (await request.handler({ story_id: story.story_id, reviewer_ids: ['bob'] }, qa())) as Out;
    expect(out.ok).toBe(true);
    const ev = (await store.listEvents(flow.flow_id)).find((e) => e.type === 'review.requested')!;
    expect(ev.payload['head_sha']).toBe('a'.repeat(40));
  });

  it('si no se puede leer el PR deja un log warn y sigue sin head_sha', async () => {
    const warn = vi.fn();
    const adapter = new FakeAdapter({ prError: new Error('GitHub 502') });
    const { request, story } = await setup({ adapter, logger: { info: () => {}, warn } });
    const out = (await request.handler({ story_id: story.story_id, reviewer_ids: ['bob'] }, qa())) as Out;
    expect(out.ok).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls[0])).toContain('GitHub 502');
  });
});

describe('#521: recorte de for:review en el borde de 40 KB', () => {
  const MAX = 40 * 1024;
  const sizeOf = (out: unknown) => Buffer.byteLength(JSON.stringify(out), 'utf8');

  /** Rellena la story hasta que la respuesta completa pese `target` bytes. */
  async function padTo(target: number) {
    const adapter = new FakeAdapter({ baseSha: BASE_SHA, files: { 'REVIEW.md': 'regla\n'.repeat(500) } });
    const ctxd = await setup({ process: ENABLED, adapter });
    await ctxd.request.handler({ story_id: ctxd.story.story_id, reviewer_ids: ['bob'] }, qa());
    const call = async (pad: number) => {
      await ctxd.store.updateStory(ctxd.story.story_id, { acceptance_criteria: ['a', 'x'.repeat(pad)] });
      return (await ctxd.context.handler({ story_id: ctxd.story.story_id, for: 'review' }, reviewer())) as Out;
    };
    const base = sizeOf(await call(0));
    const out = await call(Math.max(target - base, 0));
    return { out, ...ctxd };
  }

  it('una respuesta entre 40192 y 40960 bytes no se recorta ni avisa', async () => {
    const { out } = await padTo(40500);
    expect(sizeOf(out)).toBeGreaterThan(MAX - 768);
    expect(sizeOf(out)).toBeLessThanOrEqual(MAX);
    expect(out.data.review.instructions[0].truncated).toBe(false);
    expect(out.data.review.warnings ?? []).toEqual([]);
  });

  it('si tras vaciar todo sigue arriba de 40 KB, el aviso lo dice', async () => {
    const { out } = await padTo(MAX + 5000);
    expect(sizeOf(out)).toBeGreaterThan(MAX);
    expect(out.data.review.candidates).toEqual([]);
    expect(out.data.review.warnings.join(' ')).toMatch(/sigue arriba de 40 KB.*story o el review_envelope/);
  });
});
