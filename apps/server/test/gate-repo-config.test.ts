import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import { AuthError, type AuthRequestLike } from '../src/auth/oauth-bearer.js';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { InMemoryGateStore, registerGateRoutes } from '../src/gate/index.js';
import { sameRepo } from '../src/repos/identity.js';
import { normalizeRemote } from '../src/repos/remote.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { ProcessConfig } from '../src/integrations/types.js';
import { normalizeRemote as cliNormalizeRemote } from '../../../packages/cli/src/gate/remote.js';
import { testCtx } from './helpers/tenant-ctx.js';

// Historia #276 (épica jira-y-flujo-configurable). Seam: `GET /gate/repo-config`.

const TOKENS: Record<string, TenantCtx> = {
  miembro: testCtx({ tenantId: 't1', userId: 'ana', roles: ['developer'], workspaces: ['prj'] }),
  ajena: testCtx({ tenantId: 't1', userId: 'bob', roles: ['developer'], workspaces: ['otro'] }),
};
async function authenticate(req: AuthRequestLike): Promise<TenantCtx> {
  const ctx = TOKENS[String(req.headers['authorization'] ?? '').replace(/^Bearer /, '')];
  if (!ctx) throw new AuthError('Invalid access token', 401);
  return ctx;
}

const BACKOFFICE = 'github.com/acme/backoffice';
let app: FastifyInstance;
let integrations: InMemoryIntegrationConfigStore;

async function boot(withIntegrations = true) {
  integrations = new InMemoryIntegrationConfigStore();
  await integrations.upsertIntegration({
    tenant_id: 't1',
    project: 'prj',
    config: {
      task_system: {
        kind: 'jira',
        settings: {
          component_map: {
            Backoffice: { repo: 'https://github.com/acme/backoffice', base_branch: 'master' },
            'Backoffice release': { repo: 'acme/backoffice', base_branch: 'release' },
            App: { repo: 'https://github.com/acme/app', base_branch: 'develop' },
          },
        },
      },
      process: {
        flow_origins: ['ticket'],
        default_origin: 'ticket',
        creation: { default: 'external', allow_override: false },
        docs: { allow_override: false },
        functional_qa: 'off',
      },
    },
  });
  app = Fastify({ logger: false });
  registerGateRoutes(app, {
    authenticate,
    gateStore: new InMemoryGateStore(),
    flowStore: new InMemoryFlowStore(),
    ...(withIntegrations ? { integrations } : {}),
  });
  await app.ready();
}
beforeEach(() => boot());
afterEach(() => app.close());

const get = (query: string, token = 'miembro', path = '/gate/repo-config') =>
  app.inject({ method: 'GET', url: `${path}?${query}`, headers: { authorization: `Bearer ${token}` } });

describe('GET /gate/repo-config', () => {
  it('un miembro recibe la default más cada base_branch del component_map que apunta al repo', async () => {
    const res = await get(`workspace=prj&repo=${BACKOFFICE}&default_branch=master`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      ok: true,
      data: {
        protected_branches: ['master', 'release'],
        in_component_map: true,
        origin: 'ticket',
        creation: 'external',
      },
    });
  });

  it('sin default_branch salen sólo las del component_map, sin duplicados; también en /gate/v1', async () => {
    const res = await get(`workspace=prj&repo=${BACKOFFICE}`, 'miembro', '/gate/v1/repo-config');
    expect(res.json().data.protected_branches).toEqual(['master', 'release']);
  });

  it('alguien sin membresía al workspace recibe 403', async () => {
    const res = await get(`workspace=prj&repo=${BACKOFFICE}`, 'ajena');
    expect(res.statusCode).toBe(403);
    expect(res.json().ok).toBe(false);
  });

  it('sin token es 401 y una query inválida es 400', async () => {
    expect((await get(`workspace=prj&repo=${BACKOFFICE}`, 'nadie')).statusCode).toBe(401);
    expect((await get('workspace=prj')).statusCode).toBe(400);
  });

  it('un repo que no figura en el component_map devuelve sólo la default y lo informa', async () => {
    const res = await get('workspace=prj&repo=github.com/acme/otro&default_branch=main');
    expect(res.json().data).toMatchObject({ protected_branches: ['main'], in_component_map: false });
  });

  it('un workspace sin process ni component_map responde como estándar', async () => {
    await app.close();
    await boot();
    await integrations.deleteIntegration('t1', 'prj');
    const res = await get(`workspace=prj&repo=${BACKOFFICE}&default_branch=main`);
    expect(res.json().data).toEqual({
      protected_branches: ['main'],
      in_component_map: false,
      origin: 'standard',
      creation: 'managed',
    });
  });
});

describe('GET /gate/repo-config: creación efectiva del repo (historias-sin-tickets)', () => {
  it('criterio 4: devuelve el valor de by_repo del repo consultado y el default en los demás', async () => {
    await integrations.upsertIntegration({
      tenant_id: 't1',
      project: 'prj',
      config: {
        process: ProcessConfig.parse({ creation: { default: 'managed', by_repo: { 'acme/backoffice': { mode: 'none' } } } }),
      },
    });
    const creation = async (repo: string) => (await get(`workspace=prj&repo=${repo}`)).json().data.creation;
    expect(await creation(BACKOFFICE)).toBe('none');
    expect(await creation('github.com/acme/app')).toBe('managed');
  });
});

describe('GET /gate/repo-config: process.gate (#427)', () => {
  const gate = {
    lock_repro_tests: true,
    by_repo: {
      [BACKOFFICE]: {
        protected_paths: [{ path: 'migrations/**', reason: 'No se editan', exception: 'Migración nueva' }],
        release: { tag_patterns: ['cli-v*'], approver_roles: ['tech-lead'], self_signoff: true },
      },
      'github.com/acme/app': { protected_paths: [{ path: 'infra/**', reason: 'Infra' }] },
    },
  };
  const withGate = async () => {
    await integrations.upsertIntegration({
      tenant_id: 't1',
      project: 'prj',
      config: { process: ProcessConfig.parse({ gate }) },
    });
  };

  it('devuelve las puertas del repo pedido (aunque venga como URL) y sólo tag_patterns de release', async () => {
    await withGate();
    const res = await get(`workspace=prj&repo=${encodeURIComponent('https://github.com/Acme/Backoffice.git')}`);
    expect(res.json().data).toMatchObject({
      protected_paths: [{ path: 'migrations/**', reason: 'No se editan', exception: 'Migración nueva' }],
      lock_repro_tests: true,
    });
    expect(res.json().data.release).toEqual({ tag_patterns: ['cli-v*'] });
  });

  it('sin process.gate la respuesta no trae protected_paths, lock_repro_tests ni release', async () => {
    const res = await get(`workspace=prj&repo=${BACKOFFICE}`);
    const data = res.json().data;
    expect(data).not.toHaveProperty('protected_paths');
    expect(data).not.toHaveProperty('lock_repro_tests');
    expect(data).not.toHaveProperty('release');
  });

  it('un repo sin entrada en by_repo no recibe rutas ni release; lock_repro_tests es del workspace', async () => {
    await withGate();
    const res = await get('workspace=prj&repo=github.com/acme/otro');
    expect(res.json().data.protected_paths).toBeUndefined();
    expect(res.json().data.release).toBeUndefined();
    expect(res.json().data.lock_repro_tests).toBe(true);
  });
});

describe('repos en hosts que no son GitHub ni ADO (scp, puerto)', () => {
  it('el component_map en forma scp se reconoce con la URL ssh con puerto y devuelve su base_branch', async () => {
    await integrations.upsertIntegration({
      tenant_id: 't1',
      project: 'prj',
      config: {
        task_system: {
          kind: 'jira',
          settings: { component_map: { Svc: { repo: 'git@git.corp.io:acme/svc.git', base_branch: 'trunk' } } },
        },
      },
    });
    const res = await get('workspace=prj&repo=ssh://git@git.corp.io:2222/acme/svc&default_branch=main');
    expect(res.json().data).toMatchObject({ protected_branches: ['main', 'trunk'], in_component_map: true });
  });

  it.each([
    ['git@git.corp.io:acme/svc.git', 'git.corp.io/acme/svc', true],
    ['ssh://git@git.corp.io:2222/acme/svc.git', 'https://git.corp.io/acme/svc', true],
    ['git@git.corp.io:acme/svc', 'git@git.corp.io:acme/otro', false],
  ])('sameRepo(%s, %s) -> %s', (a, b, same) => expect(sameRepo(a, b)).toBe(same));

  it('la normalización del server es la del CLI', () => {
    for (const u of [
      'git@git.corp.io:acme/svc.git',
      'ssh://git@git.corp.io:2222/acme/svc.git/',
      'https://user:tok@GitLab.com/acme/svc.git',
      'git+ssh://git@host/o/r',
      'github.com/acme/app',
    ]) {
      expect(normalizeRemote(u)).toBe(cliNormalizeRemote(u));
    }
  });
});

describe('sameRepo', () => {
  it.each([
    ['https://github.com/acme/app', 'github.com/acme/app', true],
    ['git@github.com:acme/app.git', 'https://github.com/Acme/App', true],
    ['acme/app', 'github.com/acme/app', true],
    ['acme/app', 'github.com/acme/app2', false],
    ['dev.azure.com/org/p/_git/r', 'https://dev.azure.com/org/p/_git/r', true],
  ])('%s vs %s -> %s', (a, b, same) => expect(sameRepo(a, b)).toBe(same));
});
