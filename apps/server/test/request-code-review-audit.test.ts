import { describe, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import type { PrCommit, TenantCtx } from '@sdlc/adapters-contracts';
import { Catalog } from '@sdlc/catalog';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { InMemoryTaskSystemAdapter } from '../src/adapters/in-memory-task-system.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { GitHubPullRequestAdapter } from '../src/adapters/github-pr-adapter.js';
import { ConfigBackedTaskSystemProvider } from '../src/adapters/task-system-provider.js';
import type { PullRequestProvider } from '../src/adapters/pull-request-provider.js';
import { InMemoryGateStore } from '../src/gate/in-memory.js';
import type { GateEventKind, GateEventRow } from '../src/gate/types.js';
import { makeRequestCodeReviewTool } from '../src/mcp/tools/request-code-review.js';
import { makeGetImplementationContextTool } from '../src/mcp/tools/get-implementation-context.js';
import { seedFlowStatus } from './helpers/flow-status.js';
import { testCtx } from './helpers/tenant-ctx.js';

const PR_URL = 'https://github.com/Owner/Repo/pull/7';
const qa = (): TenantCtx => testCtx({ tenantId: 't1', userId: 'quincy', roles: ['qa'], workspaces: ['demo'] });
const hex = (n: number) => n.toString(16).padStart(40, '0');
const commit = (n: number, o: Partial<PrCommit> = {}): PrCommit => ({
  sha: hex(n), author: 'ana', committer: 'ana', committer_login: 'ana', merges_base: false, ...o,
});

class FakeAdapter extends GitHubPullRequestAdapter {
  listed = 0;
  requested = 0;
  annotations: string[] = [];
  constructor(
    private readonly commits: PrCommit[],
    private readonly opts: { truncated?: boolean; error?: Error; annotateError?: Error } = {},
  ) {
    super({ token: 't' });
  }
  override async getPullRequest() {
    return {
      pr_id: '7', url: PR_URL, title: 't', status: 'open', created_by: 'alice',
      base_ref: 'main', head_ref: 'f', head_sha: hex(9), base_sha: 'b'.repeat(40),
    };
  }
  override async getFileAtRef() {
    return null;
  }
  override async listCommits() {
    this.listed++;
    if (this.opts.error) throw this.opts.error;
    return { commits: this.commits, truncated: this.opts.truncated ?? false };
  }
  override async requestReview() {
    this.requested++;
  }
  override async annotate(_r: unknown, a: { body: string }) {
    if (this.opts.annotateError) throw this.opts.annotateError;
    this.annotations.push(a.body);
  }
}

const allowed = (n: number, o: Partial<GateEventRow> = {}): GateEventRow => ({
  tenant_id: 't1', workspace_id: 'demo', user_id: 'dev', repo: 'owner/repo', branch: 'f',
  kind: 'ref.allowed' as GateEventKind, lease_kind: 'story', story_id: '', reason: null,
  detail: { op: 'commit', ref: 'refs/heads/f', old_sha: hex(0), new_sha: hex(n) },
  created_at: new Date().toISOString(), ...o,
});

async function setup(o: { gate?: unknown; adapter: FakeAdapter; withStore?: boolean; recorded?: number[] }) {
  const store = new InMemoryFlowStore();
  const gateStore = new InMemoryGateStore();
  const configs = new InMemoryIntegrationConfigStore();
  configs.seed('t1', '', {
    task_system: { kind: 'in-memory', settings: {} },
    process: { review: { enabled: true, level: 'standard' }, ...(o.gate ? { gate: o.gate } : {}) },
  } as never);
  const provider: PullRequestProvider = { resolve: async () => o.adapter };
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
  await gateStore.insertEvents((o.recorded ?? []).map((n) => allowed(n, { story_id: story.story_id })));
  const logger = { info: vi.fn(), warn: vi.fn() };
  const request = makeRequestCodeReviewTool(
    store, provider, {}, configs, logger, o.withStore === false ? undefined : { store: gateStore },
  );
  const catalog = await Catalog.load(resolve(__dirname, '../../../packages/catalog'));
  const context = makeGetImplementationContextTool(store, catalog, {
    taskSystemProvider: new ConfigBackedTaskSystemProvider({
      configStore: new InMemoryIntegrationConfigStore(), inMemory: new InMemoryTaskSystemAdapter(),
    }),
    integrations: configs,
    pullRequestProvider: provider,
  });
  return { store, gateStore, flow, story, request, context, logger };
}

type Out = { ok: boolean; error?: string; data?: any };
const call = (t: Awaited<ReturnType<typeof setup>>) =>
  t.request.handler({ story_id: t.story.story_id, reviewer_ids: ['bob'] }, qa()) as Promise<Out>;

describe('request_code_review audita los commits del PR (process.gate.audit)', () => {
  it('AC1: todos con ref.allowed -> ok y el review sigue como siempre', async () => {
    const adapter = new FakeAdapter([commit(1), commit(2)]);
    const t = await setup({ adapter, gate: { audit: 'enforce' }, recorded: [1, 2] });
    const out = await call(t);
    expect(out.ok).toBe(true);
    expect(out.data.audit).toBeUndefined();
    expect(adapter.requested).toBe(1);
    const ev = (await t.store.listEvents(t.flow.flow_id)).find((e) => e.type === 'review.requested')!;
    expect(ev.payload['audit']).toBeUndefined();
    expect(t.logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ evt: 'gate.audit', unrecorded_count: 0, mode: 'enforce' }), 'gate.audit',
    );
  });

  it('AC2: enforce con un commit sin ref.allowed -> rechaza con sha, autor, committer, unattended y próximo paso', async () => {
    const adapter = new FakeAdapter([commit(1), commit(2, { author: 'ana', committer: 'beto' })]);
    const t = await setup({ adapter, gate: { audit: 'enforce' }, recorded: [1] });
    await t.gateStore.insertEvents([allowed(2, { kind: 'ref.unattended', story_id: null, lease_kind: null })]);
    const out = await call(t);
    expect(out.ok).toBe(false);
    expect(out.error).toContain(hex(2).slice(0, 12));
    expect(out.error).toContain('autor: `ana`');
    expect(out.error).toContain('committer: `beto`');
    expect(out.error).toContain('ref.unattended');
    expect(out.error).toMatch(/Próximo paso/);
    // No avanzó nada: sin reviewers pedidos ni evento.
    expect(adapter.requested).toBe(0);
    expect((await t.store.listEvents(t.flow.flow_id)).some((e) => e.type === 'review.requested')).toBe(false);
    expect((await t.store.getStory(t.story.story_id))?.status).toBe('qa_passed');
  });

  it('AC3: warn -> acepta y la lista está en review.requested, en el plan y en el comentario del PR', async () => {
    const adapter = new FakeAdapter([commit(1), commit(2, { committer: 'beto' })]);
    const t = await setup({ adapter, gate: { audit: 'warn' }, recorded: [1] });
    const out = await call(t);
    expect(out.ok).toBe(true);
    expect(adapter.requested).toBe(1);
    expect(out.data.audit.unrecorded).toEqual([{ sha: hex(2), author: 'ana', committer: 'beto', unattended: false }]);
    const ev = (await t.store.listEvents(t.flow.flow_id)).find((e) => e.type === 'review.requested')!;
    expect(ev.payload['audit']).toMatchObject({ mode: 'warn', unrecorded: [{ sha: hex(2) }] });
    expect(adapter.annotations).toHaveLength(1);
    expect(adapter.annotations[0]).toContain(hex(2).slice(0, 12));
    const plan = (await t.context.handler({ story_id: t.story.story_id, for: 'review_plan' } as never, qa())) as Out;
    expect(plan.data.review.audit.unrecorded).toEqual([
      { sha: hex(2), author: 'ana', committer: 'beto', unattended: false },
    ]);
  });

  it('AC4: un committer de audit_ignore_committers no cuenta como sin registrar', async () => {
    const adapter = new FakeAdapter([commit(1), commit(2, { committer: 'web-flow', committer_login: 'web-flow', merges_base: true })]);
    const t = await setup({
      adapter, gate: { audit: 'enforce', audit_ignore_committers: ['web-flow'] }, recorded: [1],
    });
    expect((await call(t)).ok).toBe(true);
  });

  it('el aviso del PR lista los ignorados con sha y motivo, y escapa autores y committers', async () => {
    const adapter = new FakeAdapter([
      commit(1, { committer: 'web-flow', committer_login: 'web-flow', merges_base: true }),
      commit(2, { author: '@octocat', committer: 'beto@x.com' }),
    ]);
    const t = await setup({
      adapter, gate: { audit: 'warn', audit_ignore_committers: ['web-flow'] },
    });
    expect((await call(t)).ok).toBe(true);
    const body = adapter.annotations[0]!;
    expect(body).toContain(`${hex(1).slice(0, 12)} (merge de la rama base en la rama del PR (Update branch)`);
    expect(body).toContain('@\u200boctocat');
    expect(body).not.toMatch(/@(?!\u200b)/);
  });

  it('una ronda ok después de una con avisos actualiza el comentario del PR (y sin avisos previos no comenta)', async () => {
    const adapter = new FakeAdapter([commit(1), commit(2)]);
    const t = await setup({ adapter, gate: { audit: 'warn' }, recorded: [1] });
    expect((await call(t)).ok).toBe(true);
    expect(adapter.annotations).toHaveLength(1);
    expect(adapter.annotations[0]).toContain('(aviso)');
    // Ronda 2: el commit 2 ya está registrado.
    await t.gateStore.insertEvents([allowed(2, { story_id: t.story.story_id })]);
    await t.store.updateStory(t.story.story_id, { status: 'qa_passed' });
    const out = await call(t);
    expect(out.ok).toBe(true);
    expect(adapter.annotations).toHaveLength(2);
    expect(adapter.annotations[1]).toContain('<!-- sdlc-annotation:audit');
    expect(adapter.annotations[1]).toMatch(/resuelto.*ya no hay commits/);

    const limpio = new FakeAdapter([commit(1)]);
    const t2 = await setup({ adapter: limpio, gate: { audit: 'warn' }, recorded: [1] });
    expect((await call(t2)).ok).toBe(true);
    expect(limpio.annotations).toHaveLength(0);
  });

  it('commits registrados sólo bajo bypass: lista aparte en el aviso, el payload y el plan; no cambian enforce', async () => {
    const adapter = new FakeAdapter([commit(1), commit(2, { committer: 'beto' })]);
    const t = await setup({ adapter, gate: { audit: 'enforce' }, recorded: [1] });
    await t.gateStore.insertEvents([allowed(2, { story_id: null, lease_kind: 'bypass' })]);
    const out = await call(t);
    expect(out.ok).toBe(true);
    expect(out.data.audit.unrecorded).toEqual([]);
    expect(out.data.audit.bypassed).toEqual([{ sha: hex(2), author: 'ana', committer: 'beto' }]);
    expect(out.data.warnings.join(' ')).toMatch(/sólo bajo bypass/);
    expect(adapter.annotations).toHaveLength(1);
    expect(adapter.annotations[0]).toContain('sólo bajo bypass');
    expect(adapter.annotations[0]).toContain('committer: `beto`');
    const plan = (await t.context.handler({ story_id: t.story.story_id, for: 'review_plan' } as never, qa())) as Out;
    expect(plan.data.review.audit.bypassed).toEqual([{ sha: hex(2), author: 'ana', committer: 'beto' }]);
    expect(plan.data.review.audit.unrecorded).toEqual([]);
  });

  it('con sin registrar y bypass a la vez, el aviso lleva las dos listas por separado', async () => {
    const adapter = new FakeAdapter([commit(1), commit(2, { committer: 'porbypass' }), commit(3, { committer: 'sinregistro' })]);
    const t = await setup({ adapter, gate: { audit: 'warn' }, recorded: [1] });
    await t.gateStore.insertEvents([allowed(2, { story_id: null, lease_kind: 'bypass' })]);
    expect((await call(t)).ok).toBe(true);
    const body = adapter.annotations[0]!;
    expect(body.indexOf('sinregistro')).toBeLessThan(body.indexOf('sólo bajo bypass'));
    expect(body.indexOf('sólo bajo bypass')).toBeLessThan(body.indexOf('porbypass'));
  });

  it('ronda truncada tras un aviso: el comentario dice que la auditoría fue parcial, no "resuelto"', async () => {
    const first = new FakeAdapter([commit(1), commit(2)]);
    const t = await setup({ adapter: first, gate: { audit: 'warn' }, recorded: [1] });
    expect((await call(t)).ok).toBe(true);
    // Ronda 2: más de 250 commits, y los auditados están todos registrados.
    const second = new FakeAdapter([commit(1)], { truncated: true });
    const t2 = await setup({ adapter: second, gate: { audit: 'warn' }, recorded: [1] });
    await t2.store.appendEvent({
      flow_id: t2.flow.flow_id, type: 'review.requested', actor: 'x',
      payload: { story_id: t2.story.story_id, pr_url: PR_URL, audit: { unrecorded: [{ sha: hex(2) }] } },
    } as never);
    expect((await call(t2)).ok).toBe(true);
    expect(second.annotations).toHaveLength(1);
    expect(second.annotations[0]).toMatch(/parcial/);
    expect(second.annotations[0]).not.toContain("(resuelto)");
    // La lista de commits sin registrar del aviso anterior se conserva.
    expect(second.annotations[0]).toContain('Commits sin registrar del aviso anterior');
  });

  it('el aviso previo cuenta sólo si es del mismo PR (pr_url)', async () => {
    const adapter = new FakeAdapter([commit(1)]);
    const t = await setup({ adapter, gate: { audit: 'warn' }, recorded: [1] });
    await t.store.appendEvent({
      flow_id: t.flow.flow_id, type: 'review.requested', actor: 'x',
      payload: { story_id: t.story.story_id, pr_url: 'https://github.com/Owner/Repo/pull/99', audit: { unrecorded: [{ sha: hex(2) }] } },
    } as never);
    expect((await call(t)).ok).toBe(true);
    expect(adapter.annotations).toHaveLength(0);
  });

  it('un ref.allowed de otra historia no habilita el commit', async () => {
    const adapter = new FakeAdapter([commit(1)]);
    const t = await setup({ adapter, gate: { audit: 'enforce' } });
    await t.gateStore.insertEvents([allowed(1, { story_id: 'otra-historia' })]);
    expect((await call(t)).ok).toBe(false);
  });

  it('off no llama al provider', async () => {
    const adapter = new FakeAdapter([commit(1)]);
    const t = await setup({ adapter });
    expect((await call(t)).ok).toBe(true);
    expect(adapter.listed).toBe(0);
  });

  it('enforce falla cerrado si el provider no lista los commits; warn avisa y sigue', async () => {
    const enforce = await setup({ adapter: new FakeAdapter([], { error: new Error('GitHub 502') }), gate: { audit: 'enforce' } });
    const denied = await call(enforce);
    expect(denied.ok).toBe(false);
    expect(denied.error).toMatch(/GitHub 502/);
    expect(enforce.logger.warn).toHaveBeenCalled();

    const warn = await setup({ adapter: new FakeAdapter([], { error: new Error('GitHub 502') }), gate: { audit: 'warn' } });
    const ok = await call(warn);
    expect(ok.ok).toBe(true);
    expect(ok.data.warnings.join(' ')).toMatch(/auditoría de commits no corrió/);
  });

  it('PR con más commits que el tope: enforce rechaza, warn avisa', async () => {
    const enforce = await setup({ adapter: new FakeAdapter([commit(1)], { truncated: true }), gate: { audit: 'enforce' }, recorded: [1] });
    const denied = await call(enforce);
    expect(denied.ok).toBe(false);
    expect(denied.error).toMatch(/más de 250 commits/);

    const warn = await setup({ adapter: new FakeAdapter([commit(1)], { truncated: true }), gate: { audit: 'warn' }, recorded: [1] });
    const ok = await call(warn);
    expect(ok.ok).toBe(true);
    expect(ok.data.audit.truncated).toBe(true);
    expect(ok.data.warnings.join(' ')).toMatch(/más de 250 commits/);
  });

  it('sin gate habilitado en el server: enforce rechaza, warn avisa', async () => {
    const enforce = await setup({ adapter: new FakeAdapter([commit(1)]), gate: { audit: 'enforce' }, withStore: false });
    expect((await call(enforce)).ok).toBe(false);
    const warn = await setup({ adapter: new FakeAdapter([commit(1)]), gate: { audit: 'warn' }, withStore: false });
    expect((await call(warn)).ok).toBe(true);
  });

  it('warn: si el comentario del PR falla, el review igual avanza con un aviso', async () => {
    const adapter = new FakeAdapter([commit(1)], { annotateError: new Error('403') });
    const t = await setup({ adapter, gate: { audit: 'warn' } });
    const out = await call(t);
    expect(out.ok).toBe(true);
    expect(out.data.warnings.join(' ')).toMatch(/comentario de la auditoría/);
  });
});
