import { beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import { AuthError, type AuthRequestLike } from '../src/auth/oauth-bearer.js';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { InMemoryGateStore, issueStoryLease, registerGateRoutes } from '../src/gate/index.js';
import type { ConfirmRemote } from '../src/gate/ref-check.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { ProcessConfig } from '../src/integrations/types.js';
import { testCtx } from './helpers/tenant-ctx.js';
import { seedFlowStatus } from './helpers/flow-status.js';

// Historia gate-observe-a-enforce: orden nuevo del ref-check (RFC, Cambios 1, 2 y 7 del lado server).

const TOKENS: Record<string, TenantCtx> = {
  ana: testCtx({ tenantId: 't1', userId: 'ana', roles: ['developer'], workspaces: ['prj'] }),
};
async function authenticate(req: AuthRequestLike): Promise<TenantCtx> {
  const ctx = TOKENS[String(req.headers['authorization'] ?? '').replace(/^Bearer /, '')];
  if (!ctx) throw new AuthError('Invalid access token', 401);
  return ctx;
}

const REPO = 'github.com/acme/app';
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);
const D = 'd'.repeat(40);
const ZERO = '0'.repeat(40);
let app: FastifyInstance;
let gateStore: InMemoryGateStore;
let flows: InMemoryFlowStore;
let now: Date;

async function boot(gate: Record<string, unknown>, confirmRemote?: ConfirmRemote) {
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
    ...(confirmRemote ? { confirmRemote } : {}),
  } as Parameters<typeof registerGateRoutes>[1]);
  await app.ready();
}

async function seedLease(status: 'claimed' | 'merged' = 'claimed') {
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
    { tenantId: 't1', workspaceId: 'prj', storyId: story.story_id, flowId: flow.flow_id, userId: 'ana' },
    now,
  );
  return { story, leaseId: grant.lease_id };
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
const ref = (r: string, new_sha: string, extra: Record<string, unknown> = {}) => ({
  ref: r,
  old_sha: ZERO,
  new_sha,
  op: 'branch',
  ...extra,
});
const GATE = { git_hook: 'enforce', by_repo: { [REPO]: { release: { tag_patterns: ['cli-v*'] } } } };

/** Un commit hecho con historia: queda como ref.allowed con lease_kind story. */
async function commitWithStory(sha: string) {
  const { leaseId, story } = await seedLease();
  const res = await refCheck({ lease_id: leaseId, refs: [{ ref: 'refs/heads/feat/x', old_sha: A, new_sha: sha, op: 'commit' }] });
  expect(res.json().data.decision).toBe('allow');
  return { leaseId, story };
}

describe('criterio 1: tag de release decide sólo la aprobación', () => {
  beforeEach(() => boot(GATE));
  const tag = (sha: string) => ({ ref: 'refs/tags/cli-v0.4.0', old_sha: ZERO, new_sha: sha, op: 'tag' });
  const approve = (sha: string) =>
    flows.recordReleaseApproval({
      tenant_id: 't1', workspace_id: 'prj', repo: 'acme/app', tag: 'cli-v0.4.0', commit_sha: sha,
      approved_by: 'tl@x.com', approver_roles: ['tech-lead'], self_signed: false,
    });

  it('sin lease y aprobado -> allow release_approved, sin story_id ni lease_kind', async () => {
    await approve(B);
    const res = await refCheck({ refs: [tag(B)] });
    expect(res.json().data).toEqual({ decision: 'allow', mode: 'enforce', reason: 'release_approved' });
    expect(gateStore.dumpEvents()[0]).toMatchObject({
      kind: 'ref.allowed', reason: 'release_approved', story_id: null, lease_kind: null,
    });
  });

  it('sin aprobacion -> release_unapproved aunque el lease no exista o el sha sea conocido', async () => {
    await commitWithStory(B);
    const res = await refCheck({ refs: [tag(B)] });
    expect(res.json().data).toMatchObject({ decision: 'deny', reason: 'release_unapproved' });
    const sinLease = await refCheck({ refs: [tag(C)] });
    expect(sinLease.json().data).toMatchObject({ decision: 'deny', reason: 'release_unapproved' });
  });

  it('aprobado para otro sha -> release_unapproved', async () => {
    await approve(C);
    expect((await refCheck({ refs: [tag(B)] })).json().data).toMatchObject({ reason: 'release_unapproved' });
  });

  it('con lease vencido igual decide la aprobacion', async () => {
    const { leaseId } = await seedLease();
    now = new Date('2027-02-01T00:00:00Z');
    await approve(B);
    const res = await refCheck({ lease_id: leaseId, refs: [tag(B)] });
    expect(res.json().data).toMatchObject({ decision: 'allow', reason: 'release_approved' });
  });
});

describe('criterio 2: sha conocido -> no_new_work', () => {
  beforeEach(() => boot(GATE));

  it('rama nueva sobre un sha visto con historia, sin lease -> allow, evento sin historia, lease sin atar', async () => {
    const { leaseId } = await commitWithStory(B);
    const before = gateStore.dump().find((l) => l.kind === 'story')!;
    expect(before.branch).toBe('feat/x');
    const res = await refCheck({ refs: [ref('refs/heads/feat/nueva', B)] });
    expect(res.json().data).toEqual({ decision: 'allow', mode: 'enforce', reason: 'no_new_work' });
    const ev = gateStore.dumpEvents().at(-1)!;
    expect(ev).toMatchObject({ kind: 'ref.allowed', reason: 'no_new_work', story_id: null, lease_kind: null, branch: 'feat/nueva' });

    // Con un lease valido en el pedido tampoco se ata a la rama nueva ni se le atribuye el evento.
    const conLease = await refCheck({ lease_id: leaseId, refs: [ref('refs/heads/feat/otra', B)] });
    expect(conLease.json().data).toMatchObject({ decision: 'allow', reason: 'no_new_work' });
    expect(gateStore.dumpEvents().at(-1)).toMatchObject({ story_id: null, lease_kind: null });
    expect(gateStore.dump().find((l) => l.kind === 'story')!.branch).toBe('feat/x');
  });

  it('tag que no es de release sobre un sha conocido -> no_new_work', async () => {
    await commitWithStory(B);
    const res = await refCheck({ refs: [{ ref: 'refs/tags/v1', old_sha: ZERO, new_sha: B, op: 'tag' }] });
    expect(res.json().data).toMatchObject({ decision: 'allow', reason: 'no_new_work' });
  });

  it('un sha de otra historia tambien cuenta; un sha no visto sigue pidiendo lease', async () => {
    await commitWithStory(B);
    expect((await refCheck({ refs: [ref('refs/heads/feat/n', C)] })).json().data).toMatchObject({
      decision: 'deny', reason: 'no_lease',
    });
  });

  it('un bypass registra un sha conocido', async () => {
    await gateStore.insertEvents([
      {
        tenant_id: 't1', workspace_id: 'prj', user_id: 'ana', repo: REPO, branch: 'feat/x', kind: 'ref.allowed',
        lease_kind: 'bypass', story_id: null, reason: null,
        detail: { op: 'commit', ref: 'refs/heads/feat/x', old_sha: A, new_sha: B }, created_at: now.toISOString(),
      },
    ]);
    expect((await refCheck({ refs: [ref('refs/heads/feat/n', B)] })).json().data).toMatchObject({ reason: 'no_new_work' });
  });

  it('no_new_work no se encadena: sus eventos no hacen conocido otro sha', async () => {
    await commitWithStory(B);
    await refCheck({ refs: [ref('refs/heads/feat/n', B)] }); // allow no_new_work
    // Otro workspace/tenant no cuenta: el sha D nunca se vio con historia.
    expect((await refCheck({ refs: [ref('refs/heads/feat/m', D)] })).json().data).toMatchObject({ reason: 'no_lease' });
    const known = await gateStore.findKnownRefShas('t1', 'prj', [B, D]);
    expect([...known]).toEqual([B]);
    expect([...(await gateStore.findKnownRefShas('t1', 'otro', [B]))]).toEqual([]);
    expect([...(await gateStore.findKnownRefShas('t2', 'prj', [B]))]).toEqual([]);
  });

  it('borrar una rama que no es la default -> no_new_work sin lease; la default sigue negada', async () => {
    const del = (r: string) => ({ ref: r, old_sha: B, new_sha: ZERO, op: 'branch' });
    expect((await refCheck({ refs: [del('refs/heads/feat/x')] })).json().data).toMatchObject({
      decision: 'allow', reason: 'no_new_work',
    });
    expect((await refCheck({ refs: [del('refs/heads/main')] })).json().data).toMatchObject({
      decision: 'deny', reason: 'default_branch',
    });
  });

  it('en una transaccion mixta no hay reason en la respuesta y el lease se ata a la rama con lease', async () => {
    const { leaseId } = await seedLease();
    await commitWithStory(C); // otro lease/historia deja a C conocido
    const res = await refCheck({
      lease_id: leaseId,
      refs: [
        { ref: 'refs/heads/feat/x', old_sha: A, new_sha: B, op: 'commit' },
        ref('refs/heads/feat/n', C),
      ],
    });
    expect(res.json().data).toEqual({ decision: 'allow', mode: 'enforce' });
  });
});

describe('criterio 3: rama default y confirmacion del remoto', () => {
  it('sin proveedor: sha conocido por eventos igual se niega con default_branch', async () => {
    await boot(GATE);
    await commitWithStory(B);
    const res = await refCheck({ refs: [{ ref: 'refs/heads/main', old_sha: A, new_sha: B, op: 'merge' }] });
    expect(res.json().data).toMatchObject({ decision: 'deny', reason: 'default_branch' });
  });

  it('remote_refs sin confirmacion del server no alcanza', async () => {
    await boot(GATE);
    const res = await refCheck({
      refs: [{ ref: 'refs/heads/main', old_sha: A, new_sha: B, op: 'merge', remote_refs: [{ ref: 'refs/remotes/origin/main', sha: B }] }],
    });
    expect(res.json().data).toMatchObject({ decision: 'deny', reason: 'default_branch' });
  });

  it('con confirmRemote (punto de extension) en la rama del mismo nombre -> no_new_work', async () => {
    const calls: Array<{ branch: string; new_sha: string }> = [];
    await boot(GATE, async (i) => {
      calls.push({ branch: i.branch, new_sha: i.new_sha });
      return i.branch === 'main' && i.new_sha === B;
    });
    const ok = await refCheck({
      refs: [{ ref: 'refs/heads/main', old_sha: A, new_sha: B, op: 'merge', remote_refs: [{ ref: 'refs/remotes/origin/main', sha: B }] }],
    });
    expect(ok.json().data).toEqual({ decision: 'allow', mode: 'enforce', reason: 'no_new_work' });
    expect(gateStore.dumpEvents()[0]).toMatchObject({ story_id: null, lease_kind: null, reason: 'no_new_work' });
    const no = await refCheck({ refs: [{ ref: 'refs/heads/main', old_sha: A, new_sha: C, op: 'merge' }] });
    expect(no.json().data).toMatchObject({ decision: 'deny', reason: 'default_branch' });
    expect(calls).toEqual([{ branch: 'main', new_sha: B }, { branch: 'main', new_sha: C }]);
  });

  it('borrar la default no se confirma nunca', async () => {
    await boot(GATE, async () => true);
    const res = await refCheck({ refs: [{ ref: 'refs/heads/main', old_sha: B, new_sha: ZERO, op: 'branch' }] });
    expect(res.json().data).toMatchObject({ decision: 'deny', reason: 'default_branch' });
  });

  it('el pedido valida remote_refs (max 5, sha bien formado) y acepta commits null', async () => {
    await boot(GATE);
    const six = Array.from({ length: 6 }, () => ({ ref: 'refs/remotes/origin/x', sha: B }));
    expect((await refCheck({ refs: [{ ...ref('refs/heads/feat/x', B), remote_refs: six }] })).statusCode).toBe(400);
    expect(
      (await refCheck({ refs: [{ ...ref('refs/heads/feat/x', B), remote_refs: [{ ref: 'r', sha: 'zz' }] }] })).statusCode,
    ).toBe(400);
    const { leaseId } = await seedLease();
    const res = await refCheck({
      lease_id: leaseId,
      refs: [{ ref: 'refs/heads/feat/x', old_sha: A, new_sha: B, op: 'commit', commits: null }],
    });
    expect(res.json().data.decision).toBe('allow');
  });
});

describe('criterio 4: local_mode y contrato con el CLI viejo', () => {
  it('local_mode enforce con el workspace en observe: una regla niega -> deny', async () => {
    await boot({ git_hook: 'observe' });
    const sin = await refCheck({});
    expect(sin.json().data).toMatchObject({ decision: 'allow', mode: 'observe', observed: { reason: 'no_lease' } });
    const con = await refCheck({ local_mode: 'enforce' });
    expect(con.json().data).toMatchObject({ decision: 'deny', mode: 'enforce', reason: 'no_lease' });
  });

  it('el modo del workspace es el piso: local_mode observe no baja un workspace en enforce', async () => {
    await boot({ git_hook: 'enforce' });
    expect((await refCheck({ local_mode: 'observe' })).json().data).toMatchObject({ decision: 'deny', mode: 'enforce' });
    expect((await refCheck({ local_mode: 'off' })).json().data).toMatchObject({ decision: 'deny' });
  });

  it('workspace en off y local_mode off -> allow sin evaluar; local_mode observe registra', async () => {
    await boot({ git_hook: 'off' });
    expect((await refCheck({ local_mode: 'off' })).json().data).toEqual({ decision: 'allow', mode: 'off' });
    expect(gateStore.dumpEvents()).toHaveLength(0);
    expect((await refCheck({ local_mode: 'observe' })).json().data).toMatchObject({ mode: 'observe', observed: { reason: 'no_lease' } });
  });

  it('local_mode invalido -> 400', async () => {
    await boot(GATE);
    expect((await refCheck({ local_mode: 'strict' })).statusCode).toBe(400);
  });

  it('contrato: un pedido sin campos nuevos responde igual que antes (forma exacta, sin reason)', async () => {
    await boot(GATE);
    const { leaseId } = await seedLease();
    expect((await refCheck({ lease_id: leaseId })).json()).toEqual({ ok: true, data: { decision: 'allow', mode: 'enforce' } });
    const fresh = { refs: [{ ref: 'refs/heads/feat/x', old_sha: A, new_sha: 'e'.repeat(40), op: 'commit' }] };
    expect((await refCheck(fresh)).json().data).toEqual({
      decision: 'deny',
      mode: 'enforce',
      reason: 'no_lease',
      next_step: expect.stringContaining('claim_story'),
    });
    expect((await refCheck({ refs: [{ ref: 'refs/heads/main', old_sha: A, new_sha: C, op: 'commit' }] })).json().data).toEqual({
      decision: 'deny',
      mode: 'enforce',
      reason: 'default_branch',
      next_step: expect.stringContaining('creá una branch'),
    });
    const tag = { ref: 'refs/tags/cli-v1.0.0', old_sha: ZERO, new_sha: C, op: 'tag' };
    expect((await refCheck({ lease_id: leaseId, refs: [tag] })).json().data).toMatchObject({
      decision: 'deny', mode: 'enforce', reason: 'release_unapproved',
    });
    // Un tag comun con lease sigue siendo allow sin reason.
    const plain = { ref: 'refs/tags/v1', old_sha: ZERO, new_sha: D, op: 'tag' };
    expect((await refCheck({ lease_id: leaseId, refs: [plain] })).json().data).toEqual({ decision: 'allow', mode: 'enforce' });
  });
});

describe('confirmación del remoto en ramas que no son la default', () => {
  const remote = (branch: string, sha = B) => ({ ref: `refs/remotes/origin/${branch}`, sha });
  const fetchRef = (extra: Record<string, unknown> = {}) =>
    refCheck({ refs: [{ ref: 'refs/heads/feat/x', old_sha: A, new_sha: B, op: 'receive', remote_refs: [remote('feat/x')], ...extra }] });

  it('sha desconocido que el proveedor confirma -> no_new_work sin lease, y consulta cada rama distinta', async () => {
    const asked: string[] = [];
    await boot(GATE, async (i) => {
      asked.push(i.branch);
      return { confirmed: i.branch === 'main', branch: i.branch };
    });
    const res = await fetchRef({ remote_refs: [remote('feat/x'), remote('main'), remote('main')] });
    expect(res.json().data).toEqual({ decision: 'allow', mode: 'enforce', reason: 'no_new_work' });
    expect([...asked].sort()).toEqual(['feat/x', 'main']);
    expect(gateStore.dumpEvents()[0]).toMatchObject({
      story_id: null,
      lease_kind: null,
      reason: 'no_new_work',
      detail: { remote_confirm: { confirmed: true, branch: 'main' } },
    });
  });

  it('sha conocido por eventos no consulta al proveedor', async () => {
    let n = 0;
    await boot(GATE, async () => (n++, true));
    await commitWithStory(B);
    const res = await fetchRef();
    expect(res.json().data).toMatchObject({ decision: 'allow', reason: 'no_new_work' });
    expect(n).toBe(0);
  });

  it('sin confirmar aplican las reglas actuales (no_lease) y la falla queda en el evento', async () => {
    await boot(GATE, async (i) => ({ confirmed: false, branch: i.branch, failure: 'timeout' }));
    const res = await fetchRef();
    expect(res.json().data).toMatchObject({ decision: 'deny', reason: 'no_lease' });
    expect(gateStore.dumpEvents()[0]).toMatchObject({
      reason: 'no_lease',
      detail: { remote_confirm: { confirmed: false, branch: 'feat/x', failure: 'timeout' } },
    });
  });

  it('un confirmRemote que lanza cuenta como no confirmado, con la falla en el evento', async () => {
    await boot(GATE, async () => {
      throw new Error('x');
    });
    const res = await fetchRef();
    expect(res.json().data).toMatchObject({ decision: 'deny', reason: 'no_lease' });
    expect(gateStore.dumpEvents()[0]).toMatchObject({ detail: { remote_confirm: { failure: 'error' } } });
  });

  it('remote_refs de otro sha, HEAD o sin remote_refs no consultan', async () => {
    let n = 0;
    await boot(GATE, async () => (n++, true));
    await fetchRef({ remote_refs: [remote('feat/x', C), { ref: 'refs/remotes/origin/HEAD', sha: B }] });
    await fetchRef({ remote_refs: undefined });
    expect(n).toBe(0);
  });

  it('en la default, una confirmación en otra rama no vale', async () => {
    await boot(GATE, async (i) => ({ confirmed: i.branch !== 'main', branch: i.branch }));
    const res = await refCheck({
      refs: [{ ref: 'refs/heads/main', old_sha: A, new_sha: B, op: 'merge', remote_refs: [remote('feat/x')] }],
    });
    expect(res.json().data).toMatchObject({ decision: 'deny', reason: 'default_branch' });
  });

  it('regresión: remote_refs con `:` o `...` no se consultan (0 llamadas) y rigen las reglas actuales', async () => {
    let n = 0;
    await boot(GATE, async () => (n++, true));
    for (const bad of ['attacker:feat', 'owner:main', 'a...b']) {
      const res = await fetchRef({ remote_refs: [remote(bad)] });
      expect(res.json().data).toMatchObject({ decision: 'deny', reason: 'no_lease' });
    }
    expect(n).toBe(0);
  });

  it('un solo presupuesto por pedido: todas las consultas de todas las refs reciben el mismo objeto', async () => {
    const seen = new Set<unknown>();
    let n = 0;
    await boot(GATE, async (i) => (seen.add(i.budget), n++, false));
    await refCheck({
      refs: [
        { ref: 'refs/heads/feat/x', old_sha: A, new_sha: B, op: 'receive', remote_refs: [remote('feat/x'), remote('main')] },
        { ref: 'refs/heads/feat/y', old_sha: A, new_sha: C, op: 'receive', remote_refs: [remote('feat/y', C)] },
      ],
    });
    expect(n).toBe(3);
    expect(seen.size).toBe(1);
    expect([...seen][0]).toBeDefined();
  });
});
