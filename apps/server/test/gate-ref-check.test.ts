import { beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import { AuthError, type AuthRequestLike } from '../src/auth/oauth-bearer.js';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { InMemoryGateStore, hashLeaseId, issueStoryLease, registerGateRoutes } from '../src/gate/index.js';
import { GATE_EVENT_KINDS } from '../src/gate/types.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { ProcessConfig } from '../src/integrations/types.js';
import { foldRef } from '../src/approvals/release.js';
import { testCtx } from './helpers/tenant-ctx.js';
import { seedFlowStatus } from './helpers/flow-status.js';

// Historia #545 (RFC gate-valida-desde-git). Seam: `POST /gate/v1/check` con `op: "ref"`.

const TOKENS: Record<string, TenantCtx> = {
  ana: testCtx({ tenantId: 't1', userId: 'ana', roles: ['developer'], workspaces: ['prj'] }),
  ajena: testCtx({ tenantId: 't1', userId: 'bob', roles: ['developer'], workspaces: ['otro'] }),
};
async function authenticate(req: AuthRequestLike): Promise<TenantCtx> {
  const ctx = TOKENS[String(req.headers['authorization'] ?? '').replace(/^Bearer /, '')];
  if (!ctx) throw new AuthError('Invalid access token', 401);
  return ctx;
}

const REPO = 'github.com/acme/app';
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const ZERO = '0'.repeat(40);
let app: FastifyInstance;
let gateStore: InMemoryGateStore;
let flows: InMemoryFlowStore;
let now: Date;

async function boot(gate: Record<string, unknown> | undefined) {
  const integrations = new InMemoryIntegrationConfigStore();
  if (gate)
    await integrations.upsertIntegration({
      tenant_id: 't1',
      project: 'prj',
      config: { process: ProcessConfig.parse({ gate }) },
    });
  now = new Date('2026-12-15T12:00:00Z');
  gateStore = new InMemoryGateStore();
  flows = new InMemoryFlowStore();
  app = Fastify({ logger: false });
  registerGateRoutes(app, { authenticate, gateStore, flowStore: flows, integrations, now: () => now });
  await app.ready();
}

async function seedLease(status: 'claimed' | 'merged' = 'claimed', branch?: string) {
  const flow = await flows.createFlow({ tenant_id: 't1', project: 'prj', slug: `f${Math.random()}`, title: 'F' });
  await seedFlowStatus(flows, flow.flow_id, { status: 'backlog_ready', current_phase: 'implementation' });
  const story = await flows.createStory({
    flow_id: flow.flow_id,
    external_id: '1',
    external_url: 'https://example.org/1',
    title: 'S',
    acceptance_criteria: ['a'],
  });
  await flows.updateStory(story.story_id, { status, assignee: 'ana' });
  const grant = await issueStoryLease(
    gateStore,
    { tenantId: 't1', workspaceId: 'prj', storyId: story.story_id, flowId: flow.flow_id, userId: 'ana', ...(branch ? { branch } : {}) },
    now,
  );
  return { story, leaseId: grant.lease_id };
}

const refCheck = (body: Record<string, unknown>, token = 'ana') =>
  app.inject({
    method: 'POST',
    url: '/gate/v1/check',
    headers: { authorization: `Bearer ${token}` },
    payload: {
      op: 'ref',
      workspace: 'prj',
      repo: REPO,
      worktree_branch: 'feat/x',
      worktree: '/repo/.claude/worktrees/x',
      default_branch: 'main',
      refs: [{ ref: 'refs/heads/feat/x', old_sha: A, new_sha: B, op: 'commit' }],
      agent: 'claude-code',
      agent_source: 'env',
      ...body,
    },
  });
const kinds = () => gateStore.dumpEvents().map((e) => e.kind);

describe('POST /gate/v1/check op:ref', () => {
  beforeEach(() => boot({ git_hook: 'enforce', by_repo: { [REPO]: { release: { tag_patterns: ['cli-v*'] } } } }));

  it('criterio 1: lease atado a feat/x y ref feat/x -> allow y ref.allowed con el detalle', async () => {
    const { leaseId, story } = await seedLease();
    const res = await refCheck({ lease_id: leaseId });
    expect(res.json()).toEqual({ ok: true, data: { decision: 'allow', mode: 'enforce' } });
    expect(gateStore.dumpEvents()).toHaveLength(1);
    expect(gateStore.dumpEvents()[0]).toMatchObject({
      kind: 'ref.allowed',
      story_id: story.story_id,
      lease_kind: 'story',
      branch: 'feat/x',
      repo: REPO,
      detail: {
        op: 'commit',
        ref: 'refs/heads/feat/x',
        old_sha: A,
        new_sha: B,
        worktree: '/repo/.claude/worktrees/x',
        agent: 'claude-code',
        agent_source: 'env',
      },
    });
    expect(gateStore.dump()[0]).toMatchObject({ repo: REPO, branch: 'feat/x' });
  });

  it('commits: cada commit de old..new queda como ref.allowed junto con el tip (rebase, cherry-pick)', async () => {
    const { leaseId } = await seedLease();
    const C = 'c'.repeat(40);
    const D = 'd'.repeat(40);
    const res = await refCheck({
      lease_id: leaseId,
      refs: [{ ref: 'refs/heads/feat/x', old_sha: A, new_sha: B, op: 'rebase', commits: [B, C, D, C] }],
    });
    expect(res.json().data.decision).toBe('allow');
    const rows = gateStore.dumpEvents();
    expect(rows.map((r) => r.kind)).toEqual(['ref.allowed', 'ref.allowed', 'ref.allowed']);
    expect(rows.map((r) => (r.detail as { new_sha: string }).new_sha)).toEqual([B, C, D]);
    expect(rows[1]!.detail).toMatchObject({ ref: 'refs/heads/feat/x', old_sha: A, tip: B, op: 'rebase' });
    expect((rows[0]!.detail as { tip?: string }).tip).toBeUndefined();
  });

  it('commits: si la transaccion se niega no se registra ninguno, y un tag no registra commits', async () => {
    const C = 'c'.repeat(40);
    const denied = await refCheck({
      refs: [{ ref: 'refs/heads/feat/x', old_sha: A, new_sha: B, op: 'commit', commits: [B, C] }],
    });
    expect(denied.json().data.decision).toBe('deny');
    expect(kinds()).toEqual(['ref.blocked']);

    const { leaseId } = await seedLease();
    await refCheck({
      lease_id: leaseId,
      refs: [{ ref: 'refs/tags/v1', old_sha: ZERO, new_sha: B, op: 'tag', commits: [C] }],
    });
    expect(kinds()).toEqual(['ref.blocked', 'ref.allowed']);
  });

  it('commits: mas de 200 o un sha mal formado -> 400', async () => {
    const many = Array.from({ length: 201 }, (_, i) => i.toString(16).padStart(40, '0'));
    expect(
      (await refCheck({ refs: [{ ref: 'refs/heads/feat/x', old_sha: A, new_sha: B, op: 'commit', commits: many }] })).statusCode,
    ).toBe(400);
    expect(
      (await refCheck({ refs: [{ ref: 'refs/heads/feat/x', old_sha: A, new_sha: B, op: 'commit', commits: ['xyz'] }] }))
        .statusCode,
    ).toBe(400);
  });

  it('criterio 2: rama default o protegida -> deny default_branch con next_step y ref.blocked', async () => {
    const { leaseId } = await seedLease();
    const res = await refCheck({
      lease_id: leaseId,
      refs: [{ ref: 'refs/heads/main', old_sha: A, new_sha: B, op: 'commit' }],
    });
    expect(res.json().data).toMatchObject({ decision: 'deny', reason: 'default_branch' });
    expect(res.json().data.next_step).toMatch(/rama default/);
    expect(kinds()).toEqual(['ref.blocked']);
    expect(gateStore.dumpEvents()[0]).toMatchObject({ reason: 'default_branch' });
  });

  it('criterio 2: otra rama que la del lease -> branch_mismatch', async () => {
    const { leaseId } = await seedLease();
    await refCheck({ lease_id: leaseId });
    const res = await refCheck({
      lease_id: leaseId,
      // Trabajo nuevo (sha no visto): con un sha ya conocido sería no_new_work y no pasaría por el lease.
      refs: [{ ref: 'refs/heads/feat/otra', old_sha: A, new_sha: 'd'.repeat(40), op: 'commit' }],
    });
    expect(res.json().data).toMatchObject({ decision: 'deny', reason: 'branch_mismatch' });
    expect(kinds()).toEqual(['ref.allowed', 'ref.blocked']);
  });

  it('un lease emitido con branch niega otra rama en el primer check y permite la suya', async () => {
    const { leaseId } = await seedLease('claimed', 'feat/x');
    const other = await refCheck({
      lease_id: leaseId,
      refs: [{ ref: 'refs/heads/feat/otra', old_sha: A, new_sha: B, op: 'commit' }],
    });
    expect(other.json().data).toMatchObject({ decision: 'deny', reason: 'branch_mismatch' });
    const own = await refCheck({ lease_id: leaseId });
    expect(own.json().data).toMatchObject({ decision: 'allow' });
    expect(gateStore.dump()[0]).toMatchObject({ branch: 'feat/x', repo: REPO });
  });

  it('crear una branch nueva desde el checkout sobre main esta permitido (git switch -c)', async () => {
    const { leaseId } = await seedLease();
    const res = await refCheck({
      lease_id: leaseId,
      worktree_branch: 'main',
      refs: [{ ref: 'refs/heads/feat/nueva', old_sha: ZERO, new_sha: B, op: 'branch' }],
    });
    expect(res.json().data.decision).toBe('allow');
  });

  it('criterio 2: sin lease, vencido, inventado o con la historia inactiva', async () => {
    expect((await refCheck({})).json().data).toMatchObject({ decision: 'deny', reason: 'no_lease' });
    expect((await refCheck({ lease_id: 'gl_inventado' })).json().data.reason).toBe('no_lease');

    const { leaseId } = await seedLease();
    gateStore.patch(hashLeaseId(leaseId), { expires_at: '2026-12-15T11:00:00.000Z' });
    expect((await refCheck({ lease_id: leaseId })).json().data.reason).toBe('expired');

    await boot({ git_hook: 'enforce' });
    const merged = await seedLease('merged');
    const res = await refCheck({ lease_id: merged.leaseId });
    expect(res.json().data).toMatchObject({ decision: 'deny', reason: 'story_inactive' });
    expect(res.json().data.next_step).toMatch(/claim_story/);
    expect(kinds()).toEqual(['ref.blocked']);
  });

  it('criterio 3: un tag de tag_patterns sin aprobacion -> release_unapproved; con aprobacion -> allow', async () => {
    const { leaseId } = await seedLease();
    const tag = { ref: 'refs/tags/cli-v0.4.0', old_sha: ZERO, new_sha: B, op: 'tag' };
    const denied = (await refCheck({ lease_id: leaseId, refs: [tag] })).json().data;
    expect(denied).toMatchObject({ decision: 'deny', reason: 'release_unapproved' });
    expect(denied.next_step).toContain('request_release_approval');

    await flows.recordReleaseApproval({
      tenant_id: 't1', workspace_id: 'prj', repo: 'acme/app', tag: 'cli-v0.4.0', commit_sha: B,
      approved_by: 'tl@x.com', approver_roles: ['tech-lead'], self_signed: false,
    });
    expect((await refCheck({ lease_id: leaseId, refs: [tag] })).json().data.decision).toBe('allow');
    // Un tag que no coincide con los patrones no pasa por la puerta.
    const other = { ref: 'refs/tags/v1', old_sha: ZERO, new_sha: B, op: 'tag' };
    expect((await refCheck({ lease_id: leaseId, refs: [other] })).json().data.decision).toBe('allow');
  });

  it('una transaccion con una ref negada no registra las otras como permitidas', async () => {
    const { leaseId } = await seedLease();
    const res = await refCheck({
      lease_id: leaseId,
      refs: [
        { ref: 'refs/heads/feat/x', old_sha: A, new_sha: B, op: 'commit' },
        { ref: 'refs/heads/main', old_sha: A, new_sha: B, op: 'merge' },
      ],
    });
    expect(res.json().data.reason).toBe('default_branch');
    expect(kinds()).toEqual(['ref.blocked']);
  });

  it.each(['MAIN', 'Main'])('la rama default se compara sin distinguir mayusculas (%s)', async (name) => {
    const { leaseId } = await seedLease();
    const res = await refCheck({
      lease_id: leaseId,
      refs: [{ ref: `refs/heads/${name}`, old_sha: A, new_sha: B, op: 'branch' }],
    });
    expect(res.json().data).toMatchObject({ decision: 'deny', reason: 'default_branch' });
    expect(gateStore.dump()[0]!.branch).toBeNull();
  });

  it('un intento negado no ata el lease, y el orden de las refs no cambia el resultado', async () => {
    const { leaseId } = await seedLease();
    const x = { ref: 'refs/heads/feat/x', old_sha: A, new_sha: B, op: 'commit' };
    const main = { ref: 'refs/heads/main', old_sha: A, new_sha: B, op: 'merge' };
    for (const refs of [[x, main], [main, x]]) {
      const res = await refCheck({ lease_id: leaseId, refs });
      expect(res.json().data).toMatchObject({ decision: 'deny', reason: 'default_branch' });
      expect(gateStore.dump()[0]!.branch).toBeNull();
    }
    // Dos ramas distintas en una transaccion: nada se ata.
    const y = { ref: 'refs/heads/feat/y', old_sha: A, new_sha: B, op: 'commit' };
    for (const refs of [[x, y], [y, x]]) {
      expect((await refCheck({ lease_id: leaseId, refs })).json().data.reason).toBe('branch_mismatch');
      expect(gateStore.dump()[0]!.branch).toBeNull();
    }
  });

  it('borrar una rama no ata el lease', async () => {
    const { leaseId } = await seedLease();
    const res = await refCheck({
      lease_id: leaseId,
      refs: [{ ref: 'refs/heads/feat/vieja', old_sha: A, new_sha: ZERO, op: 'branch' }],
    });
    expect(res.json().data.decision).toBe('allow');
    expect(gateStore.dump()[0]!.branch).toBeNull();
  });

  it('la rama del lease se reconoce sin distinguir mayusculas', async () => {
    const { leaseId } = await seedLease();
    await refCheck({ lease_id: leaseId, refs: [{ ref: 'refs/heads/feat/Foo', old_sha: A, new_sha: B, op: 'commit' }] });
    const again = await refCheck({
      lease_id: leaseId,
      refs: [{ ref: 'refs/heads/feat/foo', old_sha: A, new_sha: B, op: 'commit' }],
    });
    expect(again.json().data.decision).toBe('allow');
    expect(gateStore.dump()[0]!.branch).toBe('feat/Foo');
  });

  it.each(['refs/HEADS/main', 'Refs/Heads/MAIN'])('un prefijo que no es exactamente refs/heads/ se niega (%s)', async (ref) => {
    const { leaseId } = await seedLease();
    const res = await refCheck({ lease_id: leaseId, refs: [{ ref, old_sha: A, new_sha: B, op: 'commit' }] });
    expect(res.json().data).toMatchObject({ decision: 'deny', reason: 'invalid_ref' });
  });

  it.each([
    'refs/headſ/main',
    'refs/tagſ/cli-v0.4.0',
    'refs/heads/maſter',
    'refs/notes/commits',
    'refs/HEADS/feat/x',
  ])('default-deny: forma no canonica o plegable a una protegida (%s)', async (ref) => {
    const { leaseId } = await seedLease();
    const res = await refCheck({
      lease_id: leaseId,
      default_branch: 'master',
      refs: [{ ref, old_sha: A, new_sha: B, op: 'commit' }],
    });
    expect(res.json().data.decision).toBe('deny');
    expect(['invalid_ref', 'default_branch']).toContain(res.json().data.reason);
    expect(gateStore.dump()[0]!.branch).toBeNull();
  });

  it('una rama en ancho completo se pliega a main y se niega', async () => {
    const { leaseId } = await seedLease();
    const res = await refCheck({
      lease_id: leaseId,
      refs: [{ ref: 'refs/heads/\uFF4D\uFF41\uFF49\uFF4E', old_sha: A, new_sha: B, op: 'commit' }],
    });
    expect(res.json().data).toMatchObject({ decision: 'deny', reason: 'default_branch' });
  });

  it('una protegida con k (Kelvin) y ß se pliega como el FS', async () => {
    await boot({ git_hook: 'enforce' });
    const { leaseId } = await seedLease();
    const res = await refCheck({
      lease_id: leaseId,
      default_branch: 'kaß',
      refs: [{ ref: 'refs/heads/\u212Aass', old_sha: A, new_sha: B, op: 'commit' }],
    });
    expect(res.json().data).toMatchObject({ decision: 'deny', reason: 'default_branch' });
  });

  it.each(['refs/TAGS/cli-v0.4.0', 'refs/tags/CLI-V0.4.0'])('la puerta de release no distingue mayusculas (%s)', async (ref) => {
    const { leaseId } = await seedLease();
    const res = await refCheck({ lease_id: leaseId, refs: [{ ref, old_sha: ZERO, new_sha: B, op: 'tag' }] });
    expect(res.json().data).toMatchObject({
      decision: 'deny',
      reason: ref.startsWith('refs/tags/') ? 'release_unapproved' : 'invalid_ref',
    });
  });

  it.each(['refs/heads//main', 'refs/heads/./main', 'refs/heads/a/../main', 'refs/heads/main.lock', 'refs/heads/ma in', 'refs/heads/main/', 'refs/heads/main./x'])(
    'una ref con formato invalido se rechaza (%s)',
    async (ref) => {
      const { leaseId } = await seedLease();
      const res = await refCheck({ lease_id: leaseId, refs: [{ ref, old_sha: A, new_sha: B, op: 'commit' }] });
      expect(res.statusCode).toBe(400);
      expect(gateStore.dumpEvents()).toHaveLength(0);
    },
  );

  it('borrar una rama con el lease ya atado a otra la permite y no cambia la rama atada', async () => {
    const { leaseId } = await seedLease();
    await refCheck({ lease_id: leaseId });
    const res = await refCheck({
      lease_id: leaseId,
      refs: [{ ref: 'refs/heads/feat/vieja', old_sha: A, new_sha: ZERO, op: 'branch' }],
    });
    expect(res.json().data.decision).toBe('allow');
    expect(gateStore.dump()[0]!.branch).toBe('feat/x');
  });

  it('exige Bearer, membresia y refs bien formadas', async () => {
    expect((await refCheck({}, 'nadie')).statusCode).toBe(401);
    expect((await refCheck({}, 'ajena')).statusCode).toBe(403);
    expect((await refCheck({ refs: [] })).statusCode).toBe(400);
    expect((await refCheck({ refs: [{ ref: 'refs/heads/x', old_sha: 'abc', new_sha: B, op: 'commit' }] })).statusCode).toBe(400);
    expect(gateStore.dumpEvents()).toHaveLength(0);
  });
});

describe('modo process.gate.git_hook', () => {
  it('sin la clave rige off: allow sin evaluar ni registrar', async () => {
    await boot(undefined);
    const res = await refCheck({ refs: [{ ref: 'refs/heads/main', old_sha: A, new_sha: B, op: 'commit' }] });
    expect(res.json().data).toEqual({ decision: 'allow', mode: 'off' });
    expect(gateStore.dumpEvents()).toHaveLength(0);
  });

  it('observe registra lo que habria negado pero responde allow', async () => {
    await boot({ git_hook: 'observe' });
    const res = await refCheck({});
    expect(res.json().data).toMatchObject({ decision: 'allow', mode: 'observe', observed: { reason: 'no_lease' } });
    expect(gateStore.dumpEvents()[0]).toMatchObject({ kind: 'ref.blocked', reason: 'no_lease', detail: { mode: 'observe' } });
  });
});

describe('body sin op (regresion)', () => {
  beforeEach(() => boot({ git_hook: 'enforce' }));
  it('criterio 5: responde y registra como antes', async () => {
    const { leaseId, story } = await seedLease();
    const res = await app.inject({
      method: 'POST',
      url: '/gate/v1/check',
      headers: { authorization: 'Bearer ana' },
      payload: { workspace: 'prj', repo: REPO, branch: 'feat/x', worktree: '/repo', lease_id: leaseId },
    });
    expect(res.json()).toEqual({
      ok: true,
      data: { valid: true, kind: 'story', story_id: story.story_id, valid_until: '2026-12-22T12:00:00.000Z' },
    });
    expect(gateStore.dumpEvents()).toHaveLength(0);
    const bad = await app.inject({
      method: 'POST',
      url: '/gate/v1/check',
      headers: { authorization: 'Bearer ana' },
      payload: { workspace: 'prj' },
    });
    expect(bad.statusCode).toBe(400);
  });
});

describe('kinds y migracion', () => {
  it('/events acepta ref.unattended y rechaza los kinds del server;  la migracion 0023 los lista en el CHECK', async () => {
    await boot(undefined);
    const res = await app.inject({
      method: 'POST',
      url: '/gate/v1/events',
      headers: { authorization: 'Bearer ana' },
      payload: {
        workspace: 'prj',
        repo: REPO,
        events: ['ref.unattended'].map((kind) => ({
          kind,
          at: now.toISOString(),
        })),
      },
    });
    expect(res.json().data).toEqual({ stored: 1 });
    // Los kinds que decide el server no los acepta el cliente.
    for (const kind of ['ref.allowed', 'ref.blocked', 'audit.unrecorded']) {
      const bad = await app.inject({
        method: 'POST',
        url: '/gate/v1/events',
        headers: { authorization: 'Bearer ana' },
        payload: { workspace: 'prj', repo: REPO, events: [{ kind, at: now.toISOString() }] },
      });
      expect(bad.statusCode).toBe(400);
    }
    const sql = readFileSync(join(__dirname, '../migrations/0023_gate_ref_kinds.sql'), 'utf8');
    for (const k of GATE_EVENT_KINDS) expect(sql).toContain(`'${k}'`);
  });
});

describe('foldRef', () => {
  it('es idempotente en todo el rango Unicode y pliega ẞ, ß y las ligaduras como el FS', () => {
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const f = foldRef(`a${String.fromCodePoint(cp)}b`);
      if (foldRef(f) !== f) throw new Error(`no idempotente en U+${cp.toString(16)}`);
    }
    expect(foldRef('maẞ')).toBe('mass');
    expect(foldRef('maß')).toBe('mass');
    expect(foldRef('ﬀﬁﬂﬅﬆ')).toBe('fffiflstst');
  });
});

describe('plegado de ẞ y ligaduras en el chequeo', () => {
  beforeEach(() =>
    boot({ git_hook: 'enforce', by_repo: { [REPO]: { release: { tag_patterns: ['class-v*'] } } } }),
  );
  it.each(['release/maẞ', 'release/maß'])('protegida release/mass vs %s', async (name) => {
    const { leaseId } = await seedLease();
    const res = await refCheck({
      lease_id: leaseId,
      default_branch: 'release/mass',
      refs: [{ ref: `refs/heads/${name}`, old_sha: A, new_sha: B, op: 'commit' }],
    });
    expect(res.json().data).toMatchObject({ decision: 'deny', reason: 'default_branch' });
  });
  it.each([
    ['ff', 'ﬀ'],
    ['fi', 'ﬁ'],
    ['fl', 'ﬂ'],
    ['st', 'ﬅ'],
    ['st', 'ﬆ'],
  ])('protegida %s vs ligadura', async (plain, lig) => {
    const { leaseId } = await seedLease();
    const res = await refCheck({
      lease_id: leaseId,
      default_branch: `x${plain}`,
      refs: [{ ref: `refs/heads/x${lig}`, old_sha: A, new_sha: B, op: 'commit' }],
    });
    expect(res.json().data).toMatchObject({ decision: 'deny', reason: 'default_branch' });
  });
  it('tag_pattern class-v* vs claẞ-v1 exige aprobacion', async () => {
    const { leaseId } = await seedLease();
    const res = await refCheck({
      lease_id: leaseId,
      refs: [{ ref: 'refs/tags/claẞ-v1', old_sha: ZERO, new_sha: B, op: 'tag' }],
    });
    expect(res.json().data).toMatchObject({ decision: 'deny', reason: 'release_unapproved' });
  });
});

describe('invisibles que HFS+ ignora', () => {
  beforeEach(() =>
    boot({ git_hook: 'enforce', by_repo: { [REPO]: { release: { tag_patterns: ['cli-v*'] } } } }),
  );
  const ignorable = [
    ...Array.from({ length: 4 }, (_, i) => 0x200c + i),
    ...Array.from({ length: 5 }, (_, i) => 0x202a + i),
    ...Array.from({ length: 6 }, (_, i) => 0x206a + i),
    0xfeff,
  ];
  it('la lista de git para HFS+ tiene 16 code points', () => expect(ignorable).toHaveLength(16));
  it.each(ignorable.map((cp) => [cp.toString(16), String.fromCodePoint(cp)] as const))(
    'U+%s en una rama o un tag se rechaza (400)',
    async (_hex, ch) => {
      const { leaseId } = await seedLease();
      for (const ref of [`refs/heads/ma${ch}in`, `refs/tags/cl${ch}i-v1`]) {
        const res = await refCheck({ lease_id: leaseId, refs: [{ ref, old_sha: A, new_sha: B, op: 'commit' }] });
        expect(res.statusCode).toBe(400);
      }
      expect(gateStore.dumpEvents()).toHaveLength(0);
      expect(gateStore.dump()[0]!.branch).toBeNull();
    },
  );
});
