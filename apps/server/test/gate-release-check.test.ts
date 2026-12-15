import { beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import { AuthError, type AuthRequestLike } from '../src/auth/oauth-bearer.js';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { InMemoryGateStore, registerGateRoutes } from '../src/gate/index.js';
import { GATE_EVENT_KINDS } from '../src/gate/types.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { ProcessConfig } from '../src/integrations/types.js';
import { testCtx } from './helpers/tenant-ctx.js';

// Historia #431. Seam: `POST /gate/v1/release-check` y `POST /gate/v1/events` con los kinds de release.

const TOKENS: Record<string, TenantCtx> = {
  miembro: testCtx({ tenantId: 't1', userId: 'ana', roles: ['developer'], workspaces: ['prj'] }),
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
let app: FastifyInstance;
let flows: InMemoryFlowStore;

async function boot(release: boolean) {
  const integrations = new InMemoryIntegrationConfigStore();
  if (release)
    await integrations.upsertIntegration({
      tenant_id: 't1',
      project: 'prj',
      config: {
        process: ProcessConfig.parse({ gate: { by_repo: { [REPO]: { release: { tag_patterns: ['cli-v*'] } } } } }),
      },
    });
  flows = new InMemoryFlowStore();
  app = Fastify({ logger: false });
  registerGateRoutes(app, { authenticate, gateStore: new InMemoryGateStore(), flowStore: flows, integrations });
  await app.ready();
}
const check = (body: Record<string, unknown>, token = 'miembro') =>
  app.inject({
    method: 'POST',
    url: '/gate/v1/release-check',
    headers: { authorization: `Bearer ${token}` },
    payload: { workspace: 'prj', repo: REPO, tag: 'cli-v0.2.0', commit_sha: A, ...body },
  });

describe('POST /gate/v1/release-check', () => {
  beforeEach(() => boot(true));

  it('GIVEN un tag sin aprobación THEN release_not_approved con el próximo paso', async () => {
    const d = (await check({})).json().data;
    expect(d).toMatchObject({ valid: false, reason: 'release_not_approved' });
    expect(d.next_step).toContain('request_release_approval');
    expect(d.next_step).toContain('skill-release-approval');
  });

  it('GIVEN una aprobación para ese commit THEN valid; para otro commit THEN release_sha_mismatch', async () => {
    await flows.recordReleaseApproval({
      tenant_id: 't1', workspace_id: 'prj', repo: 'acme/app', tag: 'cli-v0.2.0', commit_sha: A,
      approved_by: 'tl@x.com', approver_roles: ['tech-lead'], self_signed: false,
    });
    expect((await check({})).json().data).toEqual({ valid: true, approved_by: 'tl@x.com', self_signed: false });
    const bad = (await check({ commit_sha: B })).json().data;
    expect(bad).toMatchObject({ valid: false, reason: 'release_sha_mismatch' });
    // El mensaje explica cómo pedir de nuevo (advisory historia 14).
    expect(bad.next_step).toContain('pedí de nuevo con request_release_approval');
  });

  it('GIVEN el repo sin release, o un tag que no coincide THEN release_gate_off valid', async () => {
    expect((await check({ tag: 'otro-1' })).json().data).toEqual({ valid: true, reason: 'release_gate_off' });
    await boot(false);
    expect((await check({})).json().data).toEqual({ valid: true, reason: 'release_gate_off' });
  });

  it('exige Bearer, membresía y un sha de 40 hex', async () => {
    expect((await check({}, 'nadie')).statusCode).toBe(401);
    expect((await check({}, 'ajena')).statusCode).toBe(403);
    expect((await check({ commit_sha: 'abc' })).statusCode).toBe(400);
  });
});

describe('eventos de release', () => {
  beforeEach(() => boot(true));
  it('acepta release.allowed y release.blocked, y la migración 0023 deja el CHECK con todos los kinds', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/gate/v1/events',
      headers: { authorization: 'Bearer miembro' },
      payload: {
        workspace: 'prj',
        repo: REPO,
        events: ['release.allowed', 'release.blocked'].map((kind) => ({ kind, at: new Date().toISOString() })),
      },
    });
    expect(res.json().data).toEqual({ stored: 2 });
    const sql = readFileSync(join(__dirname, '../migrations/0023_gate_ref_kinds.sql'), 'utf8');
    for (const k of GATE_EVENT_KINDS) expect(sql).toContain(`'${k}'`);
  });
});
