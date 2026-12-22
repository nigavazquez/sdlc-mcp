import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import { AuthError, type AuthRequestLike } from '../src/auth/oauth-bearer.js';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { InMemoryGateStore, issueStoryLease, registerGateRoutes } from '../src/gate/index.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { ProcessConfig } from '../src/integrations/types.js';
import { testCtx } from './helpers/tenant-ctx.js';
import { seedFlowStatus } from './helpers/flow-status.js';

// Historia gate-observe-a-enforce: reporte del gate por repo y motivo (RFC, Cambio 8).

const TOKENS: Record<string, TenantCtx> = {
  ana: testCtx({ tenantId: 't1', userId: 'ana', roles: ['developer'], workspaces: ['prj'] }),
};
async function authenticate(req: AuthRequestLike): Promise<TenantCtx> {
  const ctx = TOKENS[String(req.headers['authorization'] ?? '').replace(/^Bearer /, '')];
  if (!ctx) throw new AuthError('Invalid access token', 401);
  return ctx;
}

const REPO = 'github.com/acme/app';
const OTRO = 'github.com/acme/otro';
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const ZERO = '0'.repeat(40);
let app: FastifyInstance;
let gateStore: InMemoryGateStore;
let flows: InMemoryFlowStore;
let now: Date;

async function boot(gate: Record<string, unknown>) {
  const integrations = new InMemoryIntegrationConfigStore();
  await integrations.upsertIntegration({
    tenant_id: 't1',
    project: 'prj',
    config: { process: ProcessConfig.parse({ gate }) },
  });
  now = new Date('2026-12-15T12:00:00Z');
  gateStore = new InMemoryGateStore();
  flows = new InMemoryFlowStore();
  app = Fastify({ logger: false });
  registerGateRoutes(app, {
    authenticate,
    gateStore,
    flowStore: flows,
    integrations,
    now: () => now,
  } as Parameters<typeof registerGateRoutes>[1]);
  await app.ready();
}
afterEach(() => app.close());

async function seedLease() {
  const flow = await flows.createFlow({ tenant_id: 't1', project: 'prj', slug: `f${Math.random()}`, title: 'F' });
  await seedFlowStatus(flows, flow.flow_id, { status: 'backlog_ready', current_phase: 'implementation' });
  const story = await flows.createStory({
    flow_id: flow.flow_id,
    external_id: '1',
    external_url: 'https://example.org/1',
    title: 'S',
    acceptance_criteria: ['a'],
  });
  await flows.updateStory(story.story_id, { status: 'claimed', assignee: 'ana' });
  const grant = await issueStoryLease(
    gateStore,
    { tenantId: 't1', workspaceId: 'prj', storyId: story.story_id, flowId: flow.flow_id, userId: 'ana' },
    now,
  );
  return grant.lease_id;
}

const refCheck = (body: Record<string, unknown>) =>
  app.inject({
    method: 'POST',
    url: '/gate/v1/check',
    headers: { authorization: 'Bearer ana' },
    payload: {
      op: 'ref',
      workspace: 'prj',
      repo: REPO,
      worktree_branch: 'feat/x',
      worktree: '/repo/.claude/worktrees/x',
      default_branch: 'main',
      refs: [{ ref: 'refs/heads/feat/x', old_sha: A, new_sha: B, op: 'commit' }],
      ...body,
    },
  });
const onMain = { refs: [{ ref: 'refs/heads/main', old_sha: A, new_sha: B, op: 'commit' }] };
const summary = (qs = '') =>
  app.inject({
    method: 'GET',
    url: `/gate/v1/workspaces/prj/summary${qs}`,
    headers: { authorization: 'Bearer ana' },
  });

describe('reporte de refs por repo, motivo y modo', () => {
  beforeEach(() => boot({ git_hook: 'observe' }));

  it('separa permitidas, no_new_work, would-deny (observe) y denegadas (enforce)', async () => {
    const lease = await seedLease();
    await refCheck({ lease_id: lease }); // allow por lease
    await refCheck({ refs: [{ ref: 'refs/heads/feat/n', old_sha: ZERO, new_sha: B, op: 'branch' }] }); // no_new_work
    await refCheck(onMain); // observe: se habría negado
    await refCheck({ ...onMain, local_mode: 'enforce' }); // enforce: negada

    const res = await summary();
    expect(res.statusCode).toBe(200);
    const data = res.json().data;
    expect(data.north_star_pct).toBe(100);
    expect(data.ref_report).toEqual([
      { repo: REPO, reason: '', mode: 'observe', allowed: 1, would_deny: 0, denied: 0 },
      { repo: REPO, reason: 'default_branch', mode: 'enforce', allowed: 0, would_deny: 0, denied: 1 },
      { repo: REPO, reason: 'default_branch', mode: 'observe', allowed: 0, would_deny: 1, denied: 0 },
      { repo: REPO, reason: 'no_new_work', mode: 'observe', allowed: 1, would_deny: 0, denied: 0 },
    ]);
  });

  it('since relativo (14d) y repo acotan el reporte', async () => {
    await refCheck(onMain);
    await refCheck({ ...onMain, repo: OTRO });
    expect((await summary('?repo=' + encodeURIComponent(OTRO))).json().data.ref_report).toHaveLength(1);
    expect((await summary('?since=14d')).json().data.ref_report).toHaveLength(2);
    gateStore.backdateEvents('2026-11-01T00:00:00Z');
    expect((await summary('?since=14d')).json().data.ref_report).toEqual([]);
    expect((await summary('?since=60d')).json().data.ref_report).toHaveLength(2);
    expect((await summary('?since=ayer')).statusCode).toBe(400);
  });

  it('el evento guarda local_mode y el motivo del allow', async () => {
    await refCheck({ refs: [{ ref: 'refs/heads/feat/n', old_sha: ZERO, new_sha: B, op: 'branch' }], local_mode: 'observe' });
    await refCheck({ ...onMain, local_mode: 'observe' });
    const ev = gateStore.dumpEvents();
    expect(ev.find((e) => e.kind === 'ref.blocked')!.detail).toMatchObject({ mode: 'observe', local_mode: 'observe' });
  });
});

describe('allow_reason en el detail', () => {
  beforeEach(() => boot({ git_hook: 'enforce' }));
  it('no_new_work queda en detail.allow_reason', async () => {
    const lease = await seedLease();
    await refCheck({ lease_id: lease });
    await refCheck({ refs: [{ ref: 'refs/heads/feat/n', old_sha: ZERO, new_sha: B, op: 'branch' }] });
    const last = gateStore.dumpEvents().at(-1)!;
    expect(last.reason).toBe('no_new_work');
    expect(last.detail).toMatchObject({ allow_reason: 'no_new_work', mode: 'enforce' });
  });
});

describe('observe local del hook y commits intermedios', () => {
  beforeEach(() => boot({ git_hook: 'observe' }));
  const ev = (kind: 'ref.unattended' | 'ref.allowed', reason: string | null, detail: Record<string, unknown>) => ({
    tenant_id: 't1', workspace_id: 'prj', user_id: 'ana', repo: REPO, branch: 'feat/x', kind,
    lease_kind: null, story_id: null, reason,
    detail: { op: 'commit', ref: 'refs/heads/feat/x', old_sha: A, new_sha: B, ...detail },
    created_at: now.toISOString(),
  });

  it('ref.unattended con observed cuenta como would_deny con su motivo; sin observed no entra', async () => {
    await gateStore.insertEvents([
      ev('ref.unattended', 'no_lease', { mode: 'observe', observed: true }),
      ev('ref.unattended', 'no_lease', { mode: 'observe', observed: true }),
      ev('ref.unattended', null, {}), // sesión de persona: no es un bloqueo
    ]);
    expect((await summary()).json().data.ref_report).toEqual([
      { repo: REPO, reason: 'no_lease', mode: 'observe', allowed: 0, would_deny: 2, denied: 0 },
    ]);
  });

  it('los commits intermedios (detail.tip) no inflan allowed', async () => {
    await gateStore.insertEvents([
      ev('ref.allowed', null, { mode: 'observe' }),
      ev('ref.allowed', null, { mode: 'observe', tip: B }),
      ev('ref.allowed', null, { mode: 'observe', tip: B }),
    ]);
    expect((await summary()).json().data.ref_report).toEqual([
      { repo: REPO, reason: '', mode: 'observe', allowed: 1, would_deny: 0, denied: 0 },
    ]);
  });
});
