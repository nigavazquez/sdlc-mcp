import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import { Catalog } from '@sdlc/catalog';
import { AuthError, type AuthRequestLike } from '../src/auth/oauth-bearer.js';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { InMemoryGateStore, issueStoryLease, registerGateRoutes } from '../src/gate/index.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { ProcessConfig } from '../src/integrations/types.js';
import { InMemoryAdminStore } from '../src/admin/in-memory.js';
import { InMemoryDirectoryStore } from '../src/oauth/directory-in-memory.js';
import { registerAdminRoutes } from '../src/admin/routes.js';
import { SESSION_COOKIE, createSession } from '../src/admin/auth.js';
import { DEFAULT_LABELS } from '../src/config/labels.js';
import { reconcileStructure } from '../src/config/reconcile.js';
import { buildToolRegistry } from '../src/mcp/tools/index.js';
import { testCtx } from './helpers/tenant-ctx.js';
import { seedFlowStatus } from './helpers/flow-status.js';

/**
 * Historia #631 (RFC unificar-workspaces): un workspace unido no recibe trabajo nuevo.
 * `viejo` se unió a `nuevo`. Los tokens `stale` son de antes de la unión: todavía traen `viejo`.
 */
const REPO = 'github.com/acme/app';
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);

const TOKENS: Record<string, TenantCtx> = {
  // Emitido antes de la unión, ya miembro también del destino.
  stale: testCtx({ tenantId: 't1', userId: 'ana', roles: ['product-manager', 'developer'], workspaces: ['viejo', 'nuevo'] }),
  // Miembro sólo del workspace viejo: no tiene acceso al destino.
  soloViejo: testCtx({ tenantId: 't1', userId: 'bob', roles: ['product-manager', 'developer'], workspaces: ['viejo'] }),
  // Caso normal tras la unión: la unión borró sus membresías viejas y el token lista sólo el destino.
  soloNuevo: testCtx({ tenantId: 't1', userId: 'ivo', roles: ['product-manager', 'developer'], workspaces: ['nuevo'] }),
  ajeno: testCtx({ tenantId: 't1', userId: 'eva', roles: ['developer'], workspaces: ['otro'] }),
};
async function authenticate(req: AuthRequestLike): Promise<TenantCtx> {
  const ctx = TOKENS[String(req.headers['authorization'] ?? '').replace(/^Bearer /, '')];
  if (!ctx) throw new AuthError('Invalid access token', 401);
  return ctx;
}

let app: FastifyInstance;
let flows: InMemoryFlowStore;
let gateStore: InMemoryGateStore;
let integrations: InMemoryIntegrationConfigStore;
const now = new Date('2026-12-16T12:00:00Z');

beforeEach(async () => {
  flows = new InMemoryFlowStore();
  flows.setWorkspaceMergedInto('viejo', 'nuevo');
  gateStore = new InMemoryGateStore();
  integrations = new InMemoryIntegrationConfigStore();
  // `nuevo` tiene el gate en enforce; `viejo` perdió su integración con la unión.
  await integrations.upsertIntegration({
    tenant_id: 't1',
    project: 'nuevo',
    config: { process: ProcessConfig.parse({ gate: { git_hook: 'enforce' } }) },
  });
  app = Fastify({ logger: false });
  registerGateRoutes(app, { authenticate, gateStore, flowStore: flows, integrations, now: () => now });
  await app.ready();
});
afterEach(async () => {
  await app.close();
});

const post = (url: string, payload: Record<string, unknown>, token: string) =>
  app.inject({ method: 'POST', url, headers: { authorization: `Bearer ${token}` }, payload });

describe('criterio 1: start_flow y bypass sobre un workspace unido', () => {
  async function startFlow(ctx: TenantCtx, project: string, extra: Record<string, unknown> = {}) {
    const catalog = await Catalog.load();
    const registry = buildToolRegistry({ catalog, store: flows });
    return (await registry.get('start_flow')!.handler(
      { project, title: 'Nueva iniciativa', initiative_type: 'feature', ...extra } as never,
      ctx,
    )) as { ok: boolean; error?: string };
  }

  it('start_flow con el workspace viejo se rechaza y nombra el destino', async () => {
    const res = await startFlow(TOKENS.stale!, 'viejo');
    expect(res.ok).toBe(false);
    expect(res.error).toContain('"viejo" se unió a "nuevo"');
    expect(await flows.listFlows('t1')).toEqual([]);
  });

  it('start_flow con un token que lista sólo el destino: rechaza como unido y nombra el destino', async () => {
    const res = await startFlow(TOKENS.soloNuevo!, 'viejo');
    expect(res.ok).toBe(false);
    expect(res.error).toContain('"viejo" se unió a "nuevo"');
    expect(res.error).not.toContain('No tenés acceso');
  });

  it('start_flow en el destino sigue andando', async () => {
    const res = await startFlow(TOKENS.stale!, 'nuevo');
    expect(res.ok).toBe(true);
  });

  it('quien no es miembro del destino no lo ve nombrado', async () => {
    const res = await startFlow(TOKENS.soloViejo!, 'viejo');
    expect(res.ok).toBe(false);
    expect(res.error).toContain('se unió a otro workspace');
    expect(res.error).toContain('volvé a iniciar sesión');
    expect(res.error).not.toContain('"nuevo"');
  });

  it('un ajeno recibe la denegación de siempre, igual que con un workspace que no existe', async () => {
    const viejo = await startFlow(TOKENS.ajeno!, 'viejo');
    const inexistente = await startFlow(TOKENS.ajeno!, 'nadie');
    expect(viejo.error).not.toContain('"nuevo"');
    expect(viejo.error).toBe((inexistente.error ?? '').replaceAll('"nadie"', '"viejo"'));
  });

  it('colisión de slug con un flow archivado: mensaje claro, sin pisarlo', async () => {
    const f = await flows.createFlow({ tenant_id: 't1', project: 'nuevo', slug: 'historial', title: 'H' });
    flows.archiveFlow(f.flow_id, 'viejo', 'nuevo');
    const res = await startFlow(TOKENS.stale!, 'nuevo', { title: 'Historial', slug: 'historial' });
    expect(res.ok).toBe(false);
    expect(res.error).toContain('archivado');
    expect(res.error).toContain('historial de "viejo"');
  });

  const bypass = (token: string, workspace = 'viejo') =>
    post('/gate/v1/bypass', { workspace, repo: REPO, branch: 'fix/x', reason: 'motivo de prueba largo', ttl_minutes: 30 }, token);

  it('bypass sobre el workspace viejo se rechaza nombrando el destino y no emite lease', async () => {
    const res = await bypass('stale');
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toContain('"viejo" se unió a "nuevo"');
    expect(await gateStore.countEvents('t1', 'viejo', '2026-01-01T00:00:00Z')).toMatchObject({ bypasses: 0 });
  });

  it('bypass: quien no es miembro del destino no lo ve nombrado', async () => {
    const res = await bypass('soloViejo');
    expect(res.statusCode).toBe(403);
    expect(res.json().error).not.toContain('"nuevo"');
  });

  it('bypass con un token que lista sólo el destino: rechaza como unido y nombra el destino', async () => {
    const res = await bypass('soloNuevo');
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toContain('"viejo" se unió a "nuevo"');
  });

  it('bypass sobre el destino sigue andando', async () => {
    expect((await bypass('stale', 'nuevo')).statusCode).toBe(200);
  });
});

describe('criterio 3: el gate sobre un repo con workspace unido', () => {
  const check = (token: string, lease_id = 'x'.repeat(30)) =>
    post('/gate/v1/check', { workspace: 'viejo', lease_id, repo: REPO, branch: 'feat/x', worktree: '/w' }, token);
  const refCheck = (token: string) =>
    post(
      '/gate/v1/check',
      {
        op: 'ref', workspace: 'viejo', repo: REPO, worktree_branch: 'feat/x', worktree: '/w',
        refs: [{ ref: 'refs/heads/feat/x', old_sha: A, new_sha: B, op: 'commit' }],
      },
      token,
    );

  it('check de lease: deniega con workspace_merged e indica sdlc init con el destino', async () => {
    const res = await check('stale');
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ valid: false, reason: 'workspace_merged' });
    expect(res.json().data.next_step).toContain('sdlc init --workspace nuevo');
  });

  it('check de lease: no nombra el destino a quien no es miembro de él', async () => {
    const res = await check('soloViejo');
    expect(res.json().data.reason).toBe('workspace_merged');
    expect(res.json().data.next_step).not.toContain('nuevo');
  });

  it('check de lease con un token que lista sólo el destino: workspace_merged, no 403', async () => {
    const res = await check('soloNuevo');
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ valid: false, reason: 'workspace_merged' });
    expect(res.json().data.next_step).toContain('sdlc init --workspace nuevo');
  });

  it('check de ref con un token que lista sólo el destino: deny workspace_merged con el destino', async () => {
    const res = await refCheck('soloNuevo');
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ decision: 'deny', reason: 'workspace_merged' });
    expect(res.json().data.next_step).toContain('sdlc init --workspace nuevo');
  });

  it('release-check con un token que lista sólo el destino: valid:false workspace_merged con el destino', async () => {
    const res = await post('/gate/v1/release-check', { workspace: 'viejo', repo: REPO, tag: 'v1.0.0', commit_sha: A }, 'soloNuevo');
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ valid: false, reason: 'workspace_merged' });
    expect(res.json().data.next_step).toContain('sdlc init --workspace nuevo');
  });

  it('release-check: quien no es miembro del destino no lo ve nombrado, y un ajeno recibe 403', async () => {
    const viejo = await post('/gate/v1/release-check', { workspace: 'viejo', repo: REPO, tag: 'v1.0.0', commit_sha: A }, 'soloViejo');
    expect(viejo.json().data).toMatchObject({ valid: false, reason: 'workspace_merged' });
    expect(viejo.json().data.next_step).not.toContain('"nuevo"');
    const ajeno = await post('/gate/v1/release-check', { workspace: 'viejo', repo: REPO, tag: 'v1.0.0', commit_sha: A }, 'ajeno');
    expect(ajeno.statusCode).toBe(403);
    expect(ajeno.body).not.toContain('nuevo');
  });

  it('check de ref: niega (enforce) aunque el workspace viejo ya no tenga integración', async () => {
    const res = await refCheck('stale');
    expect(res.json().data).toMatchObject({ decision: 'deny', mode: 'enforce', reason: 'workspace_merged' });
    expect(res.json().data.next_step).toContain('sdlc init --workspace nuevo');
  });

  it('check de ref: un ajeno recibe 403 y no se entera de la unión', async () => {
    const res = await refCheck('ajeno');
    expect(res.statusCode).toBe(403);
    expect(res.body).not.toContain('nuevo');
  });

  it('release-check sobre el workspace viejo no queda "apagado": valid:false', async () => {
    const res = await post('/gate/v1/release-check', { workspace: 'viejo', repo: REPO, tag: 'v1.0.0', commit_sha: A }, 'stale');
    expect(res.json().data).toMatchObject({ valid: false, reason: 'workspace_merged' });
    expect(res.json().data.next_step).toContain('sdlc init --workspace nuevo');
  });

  it('un lease de historia sobre un flow archivado deja de valer (story_inactive)', async () => {
    const flow = await flows.createFlow({ tenant_id: 't1', project: 'nuevo', slug: 'arch', title: 'A' });
    await seedFlowStatus(flows, flow.flow_id, { status: 'backlog_ready', current_phase: 'implementation' });
    const story = await flows.createStory({
      flow_id: flow.flow_id, external_id: '1', external_url: 'https://example.org/1', title: 'S', acceptance_criteria: ['a'],
    });
    await flows.updateStory(story.story_id, { status: 'claimed', assignee: 'ana' });
    const grant = await issueStoryLease(
      gateStore,
      { tenantId: 't1', workspaceId: 'nuevo', storyId: story.story_id, flowId: flow.flow_id, userId: 'ana' },
      now,
    );
    const ok = await post('/gate/v1/check', { workspace: 'nuevo', lease_id: grant.lease_id, repo: REPO, branch: 'feat/x', worktree: '/w' }, 'stale');
    expect(ok.json().data.valid).toBe(true);
    flows.archiveFlow(flow.flow_id, 'viejo', 'nuevo');
    const res = await post('/gate/v1/check', { workspace: 'nuevo', lease_id: grant.lease_id, repo: REPO, branch: 'feat/x', worktree: '/w' }, 'stale');
    expect(res.json().data).toMatchObject({ valid: false, reason: 'story_inactive' });
  });
});

describe('criterio 2: miembros e integración por el panel', () => {
  const SECRET = 's';
  const cookie = `${SESSION_COOKIE}=${createSession(SECRET, undefined, Date.now(), { email: 'admin@example.com' })}`;
  let panel: FastifyInstance;
  let adminStore: InMemoryAdminStore;
  let directory: InMemoryDirectoryStore;
  let ints: InMemoryIntegrationConfigStore;
  const ts = { kind: 'github', settings: {} };

  beforeEach(async () => {
    panel = Fastify();
    adminStore = new InMemoryAdminStore();
    directory = new InMemoryDirectoryStore();
    ints = new InMemoryIntegrationConfigStore();
    await adminStore.createWorkspace({ workspace_id: 'viejo', name: 'Viejo' });
    await adminStore.createWorkspace({ workspace_id: 'nuevo', name: 'Nuevo' });
    adminStore.markMerged('viejo', 'nuevo');
    registerAdminRoutes(panel, {
      adminStore, flowStore: flows, integrations: ints, directory, tenantId: 't1', sessionSecret: SECRET, labels: DEFAULT_LABELS,
    });
    await panel.ready();
  });
  afterEach(async () => {
    await panel.close();
  });
  const call = (method: 'PUT' | 'PATCH', url: string, payload: object) =>
    panel.inject({ method, url, headers: { cookie }, payload });

  it('alta de miembro en el workspace unido: 409 y nada cambia', async () => {
    const res = await call('PUT', '/admin/api/workspaces/viejo/members/x%40y.com', { roles: ['developer'] });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toContain('"nuevo"');
    expect(await directory.listMembers('viejo')).toEqual([]);
  });

  it('alta de miembro en el destino sigue andando', async () => {
    const res = await call('PUT', '/admin/api/workspaces/nuevo/members/x%40y.com', { roles: ['developer'] });
    expect(res.statusCode).toBe(200);
  });

  it('PUT y PATCH de integración en el workspace unido: 409 y la fila no cambia', async () => {
    const put = await call('PUT', '/admin/api/workspaces/viejo/integration', { task_system: ts });
    expect(put.statusCode).toBe(409);
    const patch = await call('PATCH', '/admin/api/workspaces/viejo/integration', { task_system: ts });
    expect(patch.statusCode).toBe(409);
    expect(await ints.listIntegrations('t1')).toEqual([]);
  });

  it('PUT de settings en el workspace unido: 409 y self_signoff no cambia', async () => {
    const before = (await adminStore.getWorkspace('viejo'))?.self_signoff;
    const res = await call('PUT', '/admin/api/workspaces/viejo/settings', { self_signoff: !before });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toContain('"nuevo"');
    expect((await adminStore.getWorkspace('viejo'))?.self_signoff).toBe(before);
  });

  it('PUT de settings en el destino sigue andando', async () => {
    const res = await call('PUT', '/admin/api/workspaces/nuevo/settings', { self_signoff: true });
    expect(res.statusCode).toBe(200);
  });

  it('PUT de integración en el destino sigue andando', async () => {
    const put = await call('PUT', '/admin/api/workspaces/nuevo/integration', { task_system: ts });
    expect(put.statusCode).toBe(200);
  });
});

describe('criterio 4: reconcile con un YAML que todavía lista el workspace viejo', () => {
  it('no lo recrea ni lo reactiva, y avisa', async () => {
    const store = new InMemoryAdminStore();
    await store.createWorkspace({ workspace_id: 'viejo', name: 'Viejo' });
    await store.createWorkspace({ workspace_id: 'nuevo', name: 'Nuevo' });
    store.markMerged('viejo', 'nuevo');
    const warns: string[] = [];
    const cfg = {
      tenantId: 't1', adminEmails: [], groups: [],
      workspaces: [{ id: 'viejo', name: 'Viejo' }, { id: 'nuevo', name: 'Nuevo' }],
    } as never;
    const res = await reconcileStructure(store, cfg, { info() {}, warn: (m: string) => warns.push(m) });
    expect(res.created).toEqual([]);
    expect((await store.getWorkspace('viejo'))?.merged_into).toBe('nuevo');
    expect((await store.listWorkspaces()).map((w) => w.workspace_id).sort()).toEqual(['nuevo', 'viejo']);
    expect(warns.some((w) => w.includes('"viejo" se unió a "nuevo"'))).toBe(true);
  });

  it('no avisa drift por un workspace unido que ya no está en el YAML, pero sí por uno común', async () => {
    const store = new InMemoryAdminStore();
    await store.createWorkspace({ workspace_id: 'viejo', name: 'Viejo' });
    await store.createWorkspace({ workspace_id: 'nuevo', name: 'Nuevo' });
    await store.createWorkspace({ workspace_id: 'suelto', name: 'Suelto' });
    store.markMerged('viejo', 'nuevo');
    const warns: string[] = [];
    const cfg = { tenantId: 't1', adminEmails: [], groups: [], workspaces: [{ id: 'nuevo', name: 'Nuevo' }] } as never;
    const res = await reconcileStructure(store, cfg, { info() {}, warn: (m: string) => warns.push(m) });
    expect(res.drift).toEqual(['suelto']);
    expect(warns.some((w) => w.includes('"viejo"'))).toBe(false);
    expect(warns.some((w) => w.includes('"suelto"'))).toBe(true);
  });
});
