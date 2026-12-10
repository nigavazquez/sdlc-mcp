import { join, resolve } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { beforeEach, describe, expect, it } from 'vitest';
import { Catalog } from '@sdlc/catalog';
import { RoleId } from '@sdlc/core';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { InMemoryDirectoryStore } from '../src/oauth/directory-in-memory.js';
import { InMemoryAdminStore } from '../src/admin/in-memory.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { ProcessConfig } from '../src/integrations/types.js';
import { registerApprovalRoutes } from '../src/approvals/routes.js';
import { hashApprovalToken } from '../src/approvals/links.js';
import { tagMatches } from '../src/approvals/release.js';
import { APPROVER_COOKIE, createApproverSession, csrfToken } from '../src/approvals/session.js';
import { buildToolRegistry } from '../src/mcp/tools/index.js';
import { InMemoryTaskSystemAdapter, ConfigBackedTaskSystemProvider } from '../src/adapters/index.js';
import { approvalPolicyFrom } from '../src/approvals/policy.js';
import { testCtx } from './helpers/tenant-ctx.js';

/**
 * Historia #430: aprobación de release. Seam: la tool `request_release_approval` y la página
 * `/approve/{token}` (rama release), con stores en memoria.
 */

const SECRET = 's'.repeat(64);
const SHA = 'a'.repeat(40);
const REPO = 'acme/app';
const PEDIDOR = 'dev@example.com';
const TL = 'tl@example.com';
const RM = 'rm@example.com';

let catalog: Catalog;
interface Ctx {
  app: FastifyInstance;
  store: InMemoryFlowStore;
  integrations: InMemoryIntegrationConfigStore;
  admin: InMemoryAdminStore;
  directory: InMemoryDirectoryStore;
  call: (input: Record<string, unknown>, user?: string) => Promise<any>;
}

async function setup(release: Record<string, unknown> | null): Promise<Ctx> {
  catalog = catalog ?? (await Catalog.load(resolve(__dirname, '../../../packages/catalog')));
  const store = new InMemoryFlowStore();
  const directory = new InMemoryDirectoryStore();
  const admin = new InMemoryAdminStore();
  await admin.createWorkspace({ workspace_id: 'p1', name: 'P1' });
  await directory.upsertMember({ email: PEDIDOR, workspace_id: 'p1', roles: ['developer', 'tech-lead'] });
  await directory.upsertMember({ email: TL, workspace_id: 'p1', roles: ['tech-lead'] });
  await directory.upsertMember({ email: RM, workspace_id: 'p1', roles: ['developer', 'release-manager'] });
  await directory.upsertMember({ email: 'qa@example.com', workspace_id: 'p1', roles: ['qa'] });

  const integrations = new InMemoryIntegrationConfigStore();
  if (release) {
    await integrations.upsertIntegration({
      tenant_id: 't1',
      project: 'p1',
      config: { process: ProcessConfig.parse({ gate: { by_repo: { [REPO]: { release } } } }) },
    });
  }
  const registry = buildToolRegistry({
    catalog,
    store,
    taskSystemProvider: new ConfigBackedTaskSystemProvider({ configStore: integrations, inMemory: new InMemoryTaskSystemAdapter() }),
    integrationConfig: integrations,
    approvals: approvalPolicyFrom([], { publicUrl: 'https://sdlc.example.com' }),
  });
  const call = async (input: Record<string, unknown>, user = PEDIDOR) => {
    const tool = registry.get('request_release_approval')!;
    const ctx = testCtx({ tenantId: 't1', userId: user, roles: ['developer'], workspaces: ['p1'] });
    return tool.handler(tool.inputSchema.parse(input), ctx) as Promise<any>;
  };
  const app = Fastify();
  registerApprovalRoutes(app, { flowStore: store, directory, adminStore: admin, integrations, sessionSecret: SECRET });
  await app.ready();
  return { app, store, integrations, admin, directory, call };
}

const base = { workspace: 'p1', repo: REPO, tag: 'cli-v1.2.0', commit_sha: SHA };
const tokenOf = (res: any): string => res.data.approval.url.split('/approve/')[1];
const cookieFor = (email: string) => `${APPROVER_COOKIE}=${createApproverSession(SECRET, email)}`;

async function post(c: Ctx, token: string, email: string, body: Record<string, string>) {
  return c.app.inject({
    method: 'POST',
    url: `/approve/${token}`,
    headers: { cookie: cookieFor(email), 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams(body).toString(),
  });
}
const approve = (c: Ctx, token: string, email: string, tag = 'cli-v1.2.0') =>
  post(c, token, email, { csrf: csrfToken(SECRET, hashApprovalToken(token), email), tag });

describe('request_release_approval', () => {
  let c: Ctx;
  beforeEach(async () => {
    c = await setup({ tag_patterns: ['cli-v*'] });
  });

  it('GIVEN un tag que coincide WHEN un miembro lo pide THEN recibe un link de un solo uso que vence a los 7 días', async () => {
    const before = Date.now();
    const res = await c.call(base);
    expect(res.ok).toBe(true);
    const a = res.data.approval;
    expect(a).toMatchObject({ status: 'pending', repo: REPO, tag: 'cli-v1.2.0', commit_sha: SHA, approver_roles: ['tech-lead'] });
    expect(a.url).toMatch(/^https:\/\/sdlc\.example\.com\/approve\/[A-Za-z0-9_-]{43}$/);
    const ttl = Date.parse(a.expires_at) - before;
    expect(ttl).toBeGreaterThan(7 * 24 * 3600_000 - 5_000);
    expect(ttl).toBeLessThan(7 * 24 * 3600_000 + 5_000);
    // Sólo se guarda el hash.
    const stored = await c.store.getReleaseApprovalRequest(hashApprovalToken(tokenOf(res)));
    expect(stored).toMatchObject({ workspace_id: 'p1', repo: REPO, tag: 'cli-v1.2.0', commit_sha: SHA, requested_by: PEDIDOR });
  });

  it('GIVEN un tag que no coincide THEN se rechaza diciendo por qué', async () => {
    const res = await c.call({ ...base, tag: 'server-v1.0.0' });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/no coincide con los tag_patterns.*cli-v\*/);
  });

  it('GIVEN un repo sin release THEN se rechaza diciendo por qué', async () => {
    const sin = await setup(null);
    const res = await sin.call(base);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/no tiene release configurado/);
    const otro = await c.call({ ...base, repo: 'acme/otro' });
    expect(otro.ok).toBe(false);
  });

  it('rechaza un commit_sha que no es de 40 hex y un workspace ajeno', async () => {
    expect((await c.call({ ...base, commit_sha: 'abc123' })).error).toMatch(/40 caracteres/);
    const tool = buildToolRegistry({
      catalog,
      store: c.store,
      taskSystemProvider: new ConfigBackedTaskSystemProvider({ configStore: c.integrations, inMemory: new InMemoryTaskSystemAdapter() }),
      integrationConfig: c.integrations,
    }).get('request_release_approval')!;
    const ajeno = (await tool.handler(
      tool.inputSchema.parse(base),
      testCtx({ tenantId: 't1', userId: 'x', workspaces: ['otro'] }),
    )) as any;
    expect(ajeno.ok).toBe(false);
  });

  it('acepta el repo como URL y lo guarda normalizado', async () => {
    const res = await c.call({ ...base, repo: 'https://github.com/Acme/App.git' });
    expect(res.ok).toBe(true);
    expect(res.data.approval.repo).toBe(REPO);
  });

  it('no pide de nuevo un tag ya aprobado para ese commit, pero sí si se movió a otro', async () => {
    const res = await c.call(base);
    expect((await approve(c, tokenOf(res), TL)).statusCode).toBe(200);
    expect((await c.call(base)).error).toMatch(/ya está aprobado/);
    expect((await c.call({ ...base, commit_sha: 'b'.repeat(40) })).ok).toBe(true);
  });
});

describe('/approve/{token} rama release', () => {
  it('GIVEN el link WHEN lo abre alguien sin approver_roles THEN no puede aprobar', async () => {
    const c = await setup({ tag_patterns: ['cli-v*'] });
    const token = tokenOf(await c.call(base));
    const get = await c.app.inject({ method: 'GET', url: `/approve/${token}`, headers: { cookie: cookieFor('qa@example.com') } });
    expect(get.statusCode).toBe(403);
    const res = await approve(c, token, 'qa@example.com');
    expect(res.statusCode).toBe(403);
    expect(await c.store.getReleaseApproval('t1', 'p1', REPO, 'cli-v1.2.0')).toBeUndefined();
    // El rol release-manager no alcanza si el repo no lo lista.
    expect((await approve(c, token, RM)).statusCode).toBe(403);
  });

  it('GIVEN alguien con el rol WHEN abre el link y tipea el tag THEN queda la aprobación con repo, tag, commit, quién y firma propia', async () => {
    const c = await setup({ tag_patterns: ['cli-v*'] });
    const token = tokenOf(await c.call({ ...base, notes: 'abc fix: <b>algo</b>' }));
    const get = await c.app.inject({ method: 'GET', url: `/approve/${token}`, headers: { cookie: cookieFor(TL) } });
    expect(get.statusCode).toBe(200);
    expect(get.body).toContain(REPO);
    expect(get.body).toContain('cli-v1.2.0');
    expect(get.body).toContain(SHA);
    expect(get.body).toContain('abc fix: &lt;b&gt;algo&lt;/b&gt;');

    const mal = await approve(c, token, TL, 'otro-tag');
    expect(mal.statusCode).toBe(400);
    expect(await c.store.getReleaseApproval('t1', 'p1', REPO, 'cli-v1.2.0')).toBeUndefined();

    const ok = await approve(c, token, TL);
    expect(ok.statusCode).toBe(200);
    expect(await c.store.getReleaseApproval('t1', 'p1', REPO, 'cli-v1.2.0')).toMatchObject({
      repo: REPO,
      tag: 'cli-v1.2.0',
      commit_sha: SHA,
      approved_by: TL,
      approver_roles: ['tech-lead'],
      self_signed: false,
    });
    // Un solo uso.
    expect((await approve(c, token, TL)).statusCode).toBe(410);
  });

  it('marca la firma propia cuando quien pidió es quien aprueba y el workspace la permite', async () => {
    const c = await setup({ tag_patterns: ['cli-v*'] });
    const token = tokenOf(await c.call(base, PEDIDOR));
    expect((await approve(c, token, PEDIDOR)).statusCode).toBe(200);
    expect((await c.store.getReleaseApproval('t1', 'p1', REPO, 'cli-v1.2.0'))?.self_signed).toBe(true);
  });

  it('GIVEN release.self_signoff=false WHEN quien pidió intenta firmar THEN se rechaza aunque el workspace permita firma propia', async () => {
    const c = await setup({ tag_patterns: ['cli-v*'], self_signoff: false });
    const token = tokenOf(await c.call(base, PEDIDOR));
    const res = await approve(c, token, PEDIDOR);
    expect(res.statusCode).toBe(403);
    expect(await c.store.getReleaseApproval('t1', 'p1', REPO, 'cli-v1.2.0')).toBeUndefined();
    expect((await approve(c, token, TL)).statusCode).toBe(200);
  });

  it('sin release.self_signoff rige el del workspace', async () => {
    const c = await setup({ tag_patterns: ['cli-v*'] });
    await c.admin.setSelfSignoff('p1', false, 'admin');
    const token = tokenOf(await c.call(base, PEDIDOR));
    expect((await approve(c, token, PEDIDOR)).statusCode).toBe(403);
  });

  it('GIVEN el rol release-manager en approver_roles THEN puede aprobar', async () => {
    const c = await setup({ tag_patterns: ['cli-v*'], approver_roles: ['release-manager'] });
    const token = tokenOf(await c.call(base));
    expect((await approve(c, token, TL)).statusCode).toBe(403);
    expect((await approve(c, token, RM)).statusCode).toBe(200);
    expect((await c.store.getReleaseApproval('t1', 'p1', REPO, 'cli-v1.2.0'))?.approver_roles).toEqual(['developer', 'release-manager']);
  });

  it('un link vencido da 410 y sin sesión redirige al login', async () => {
    const c = await setup({ tag_patterns: ['cli-v*'] });
    const token = tokenOf(await c.call(base));
    const sin = await c.app.inject({ method: 'GET', url: `/approve/${token}` });
    expect(sin.statusCode).toBe(302);
    const req = (await c.store.getReleaseApprovalRequest(hashApprovalToken(token)))!;
    expect(await c.store.consumeReleaseApprovalRequest(hashApprovalToken(token), new Date(Date.parse(req.expires_at) + 1))).toBe(false);
  });
});

describe('rol release-manager', () => {
  it('GIVEN el rol WHEN se asigna THEN el modelo lo acepta y el catálogo lo conoce sin fases', async () => {
    expect(RoleId.safeParse('release-manager').success).toBe(true);
    const c = await setup({ tag_patterns: ['cli-v*'] });
    await c.directory.upsertMember({ email: 'nuevo@example.com', workspace_id: 'p1', roles: ['release-manager'] });
    const m = (await c.directory.listMemberships('nuevo@example.com'))[0];
    expect(m?.roles).toEqual(['release-manager']);
    const cat = await Catalog.load(resolve(__dirname, '../../../packages/catalog'));
    const rm = cat.listRoles().find((r) => (r.role as string) === 'release-manager');
    expect(rm?.phases).toEqual([]);
  });

  it('ningún flujo existente lo exige: no figura en los roles de las tools de flujo', async () => {
    const { readdirSync, readFileSync } = await import('node:fs');
    const dir = join(__dirname, '../src/mcp/tools');
    const usan = readdirSync(dir).filter((f) => f.endsWith('.ts') && readFileSync(join(dir, f), 'utf8').includes("'release-manager'"));
    expect(usan).toEqual([]);
  });
});

describe('tagMatches', () => {
  it('globs de tag', () => {
    expect(tagMatches('cli-v*', 'cli-v1.2.0')).toBe(true);
    expect(tagMatches('cli-v*', 'xcli-v1')).toBe(false);
    expect(tagMatches('v1.?', 'v1.2')).toBe(true);
    expect(tagMatches('v1.0', 'v1x0')).toBe(false);
  });
});

describe('link pendiente de un commit viejo (advisory historia 14)', () => {
  it('GIVEN un link para el commit A y una aprobación más nueva para B WHEN se aprueba el link de A THEN se rechaza y la de B sigue', async () => {
    const c = await setup({ tag_patterns: ['cli-v*'] });
    const B = 'b'.repeat(40);
    const linkA = tokenOf(await c.call(base));
    const linkB = tokenOf(await c.call({ ...base, commit_sha: B }));
    expect((await approve(c, linkB, TL)).statusCode).toBe(200);

    const res = await approve(c, linkA, TL);
    expect(res.statusCode).toBe(409);
    expect(res.body).toContain('request_release_approval');
    expect(await c.store.getReleaseApproval('t1', 'p1', REPO, 'cli-v1.2.0')).toMatchObject({ commit_sha: B });
    // El link no se consumió.
    expect((await c.store.getReleaseApprovalRequest(hashApprovalToken(linkA)))?.used_at).toBeUndefined();
  });

  it('GIVEN una aprobación de B anterior al pedido del link de A THEN aprobar A está permitido (usa la fecha real del pedido)', async () => {
    const c = await setup({ tag_patterns: ['cli-v*'] });
    const B = 'b'.repeat(40);
    const linkB = tokenOf(await c.call({ ...base, commit_sha: B }));
    expect((await approve(c, linkB, TL)).statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 10));
    const linkA = tokenOf(await c.call(base));
    const stored = await c.store.getReleaseApprovalRequest(hashApprovalToken(linkA));
    expect(stored?.requested_at).toBeDefined();
    expect((await approve(c, linkA, TL)).statusCode).toBe(200);
    expect(await c.store.getReleaseApproval('t1', 'p1', REPO, 'cli-v1.2.0')).toMatchObject({ commit_sha: SHA });
  });

  it('el consumo es atómico: el store no consume un link que pisaría una aprobación más nueva', async () => {
    const c = await setup({ tag_patterns: ['cli-v*'] });
    const linkA = tokenOf(await c.call(base));
    await c.store.recordReleaseApproval({
      tenant_id: 't1', workspace_id: 'p1', repo: REPO, tag: 'cli-v1.2.0', commit_sha: 'b'.repeat(40),
      approved_by: TL, approver_roles: ['tech-lead'], self_signed: false,
    });
    expect(await c.store.consumeReleaseApprovalRequest(hashApprovalToken(linkA), new Date())).toBe(false);
    expect((await c.store.getReleaseApprovalRequest(hashApprovalToken(linkA)))?.used_at).toBeUndefined();
  });

  it('recordReleaseApproval con requested_at no pisa la aprobación de otro commit hecha después del pedido', async () => {
    const c = await setup({ tag_patterns: ['cli-v*'] });
    const pedido = new Date(Date.now() - 1000).toISOString();
    const base2 = { tenant_id: 't1', workspace_id: 'p1', repo: REPO, tag: 'cli-v1.2.0', approved_by: TL, approver_roles: ['tech-lead'], self_signed: false };
    await c.store.recordReleaseApproval({ ...base2, commit_sha: 'b'.repeat(40) });
    await expect(
      c.store.recordReleaseApproval({ ...base2, commit_sha: 'a'.repeat(40), requested_at: pedido }),
    ).rejects.toThrow(/aprobación más nueva/);
    expect(await c.store.getReleaseApproval('t1', 'p1', REPO, 'cli-v1.2.0')).toMatchObject({ commit_sha: 'b'.repeat(40) });
    // Mismo commit: se puede re-aprobar.
    await c.store.recordReleaseApproval({ ...base2, commit_sha: 'b'.repeat(40), requested_at: pedido });
  });

  it('un pedido anterior a la migración (sin requested_at) cae a expires_at - TTL', async () => {
    const c = await setup({ tag_patterns: ['cli-v*'] });
    const linkA = tokenOf(await c.call(base));
    const h = hashApprovalToken(linkA);
    const req = (await c.store.getReleaseApprovalRequest(h))!;
    delete (req as { requested_at?: string }).requested_at;
    await c.store.createReleaseApprovalRequest({ ...req, token_hash: 'legacy', requested_at: undefined });
    await c.store.recordReleaseApproval({
      tenant_id: 't1', workspace_id: 'p1', repo: REPO, tag: 'cli-v1.2.0', commit_sha: 'b'.repeat(40),
      approved_by: TL, approver_roles: ['tech-lead'], self_signed: false,
    });
    expect(await c.store.consumeReleaseApprovalRequest('legacy', new Date())).toBe(false);
  });
});
