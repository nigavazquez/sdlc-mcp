import { describe, expect, it } from 'vitest';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { ProcessConfig, type IntegrationConfig } from '../src/integrations/types.js';
import { remoteBranch } from '../src/gate/ref-check.js';
import { createRemoteConfirm } from '../src/gate/remote-confirm.js';
import { testCtx } from './helpers/tenant-ctx.js';

// Historia gate-observe-a-enforce: confirmación en el proveedor. Sin llamadas reales: fetch es un doble.

const REPO = 'github.com/acme/app';
const SHA = 'b'.repeat(40);
const ctx: TenantCtx = testCtx({ tenantId: 't1', workspaces: ['prj'], resolveSecret: async (r) => `tok-for-${r}` });
const refs = (branch = 'main', sha = SHA) => [{ ref: `refs/remotes/origin/${branch}`, sha }];

async function setup(config: Partial<IntegrationConfig>, fetchImpl: typeof fetch, extra: { now?: () => number; timeoutMs?: number } = {}) {
  const integrations = new InMemoryIntegrationConfigStore();
  await integrations.upsertIntegration({ tenant_id: 't1', project: 'prj', config: config as IntegrationConfig });
  return createRemoteConfirm({ integrations, fetch: fetchImpl, ...extra });
}
const REGISTERED = {
  process: ProcessConfig.parse({ gate: { git_hook: 'enforce', by_repo: { [REPO]: {} } } }),
  pr_provider: { kind: 'github', secret_ref: 'gh', settings: {} },
} as Partial<IntegrationConfig>;

function fakeFetch(status: string | number | Error, calls: Array<{ url: string; auth: string }> = []) {
  return (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), auth: String((init.headers as Record<string, string>)['Authorization']) });
    if (status instanceof Error) throw status;
    if (typeof status === 'number') return new Response('{}', { status });
    return new Response(JSON.stringify({ status }), { status: 200 });
  }) as unknown as typeof fetch;
}
const ask = (c: ReturnType<typeof createRemoteConfirm>, over: Record<string, unknown> = {}) =>
  c({ ctx, workspace: 'prj', repo: REPO, branch: 'main', new_sha: SHA, remote_refs: refs(), ...over } as never);

describe('createRemoteConfirm', () => {
  it('confirma con compare sha...rama (ahead o identical) usando el token del pr_provider', async () => {
    for (const status of ['ahead', 'identical']) {
      const calls: Array<{ url: string; auth: string }> = [];
      const c = await setup(REGISTERED, fakeFetch(status, calls));
      expect(await ask(c)).toEqual({ confirmed: true, branch: 'main' });
      expect(calls).toEqual([
        { url: `https://api.github.com/repos/acme/app/compare/${SHA}...main?per_page=1`, auth: 'Bearer tok-for-gh' },
      ]);
    }
  });

  it('behind, diverged y 404 no confirman (sin falla); la rama con / se codifica', async () => {
    for (const s of ['behind', 'diverged', 404] as const) {
      const c = await setup(REGISTERED, fakeFetch(s));
      expect(await ask(c)).toEqual({ confirmed: false, branch: 'main' });
    }
    const calls: Array<{ url: string; auth: string }> = [];
    const c = await setup(REGISTERED, fakeFetch('ahead', calls));
    await ask(c, { branch: 'feat/x', remote_refs: refs('feat/x') });
    expect(calls[0]!.url).toContain(`...feat%2Fx?per_page=1`);
  });

  it('repo no registrado: no consulta (ni by_repo, ni component_map, ni task system)', async () => {
    const calls: Array<{ url: string; auth: string }> = [];
    const c = await setup(
      { process: ProcessConfig.parse({ gate: { git_hook: 'enforce' } }), pr_provider: REGISTERED.pr_provider! },
      fakeFetch('ahead', calls),
    );
    expect(await ask(c)).toEqual({ confirmed: false, branch: 'main' });
    expect(calls).toEqual([]);
  });

  it('repo registrado por component_map o por el task system github', async () => {
    const pr_provider = REGISTERED.pr_provider!;
    const viaMap = await setup(
      { pr_provider, task_system: { kind: 'jira', settings: { component_map: { api: { repo: REPO, base_branch: 'main' } } } } },
      fakeFetch('ahead'),
    );
    expect((await ask(viaMap)).confirmed).toBe(true);
    const viaTask = await setup(
      { pr_provider, task_system: { kind: 'github', secret_ref: 't', settings: { owner: 'Acme', repo: 'app' } } },
      fakeFetch('ahead'),
    );
    expect((await ask(viaTask)).confirmed).toBe(true);
  });

  it('sin remote_refs que respalden la rama y el sha no consulta', async () => {
    const calls: Array<{ url: string; auth: string }> = [];
    const c = await setup(REGISTERED, fakeFetch('ahead', calls));
    expect((await ask(c, { remote_refs: [] })).confirmed).toBe(false);
    expect((await ask(c, { remote_refs: refs('otra') })).confirmed).toBe(false);
    expect((await ask(c, { remote_refs: refs('main', 'c'.repeat(40)) })).confirmed).toBe(false);
    expect(calls).toEqual([]);
  });

  it('falla cerrado y deja el motivo: sin proveedor, proveedor que no es github, http, red y timeout', async () => {
    const noProvider = await setup({ process: REGISTERED.process! }, fakeFetch('ahead'));
    expect(await ask(noProvider)).toEqual({ confirmed: false, branch: 'main', failure: 'no_provider' });
    const ado = await setup(
      { ...REGISTERED, pr_provider: { kind: 'azure-devops-repos', secret_ref: 'x', settings: {} } },
      fakeFetch('ahead'),
    );
    expect((await ask(ado)).failure).toBe('no_provider');
    expect((await ask(await setup(REGISTERED, fakeFetch(500)))).failure).toBe('http_500');
    expect((await ask(await setup(REGISTERED, fakeFetch(403)))).failure).toBe('http_403');
    expect((await ask(await setup(REGISTERED, fakeFetch(new Error('boom'))))).failure).toBe('error');
    const hang = ((_u: string, init: RequestInit) =>
      new Promise((_res, rej) => init.signal!.addEventListener('abort', () => rej(init.signal!.reason)))) as unknown as typeof fetch;
    const slow = await setup(REGISTERED, hang, { timeoutMs: 20 });
    expect(await ask(slow)).toEqual({ confirmed: false, branch: 'main', failure: 'timeout' });
  });

  it('el default de timeout es 2 s', async () => {
    let signal: AbortSignal | undefined;
    const f = (async (_u: string, init: RequestInit) => {
      signal = init.signal!;
      return new Response(JSON.stringify({ status: 'ahead' }));
    }) as unknown as typeof fetch;
    await ask(await setup(REGISTERED, f));
    expect(signal).toBeDefined();
    const { REMOTE_CONFIRM_TIMEOUT_MS } = await import('../src/gate/remote-confirm.js');
    expect(REMOTE_CONFIRM_TIMEOUT_MS).toBe(2000);
  });

  it('cache corta por (repo, rama, sha): la repetición no vuelve al proveedor y vence', async () => {
    const calls: Array<{ url: string; auth: string }> = [];
    let t = 1_000;
    const c = await setup(REGISTERED, fakeFetch('ahead', calls), { now: () => t });
    await ask(c);
    await ask(c);
    expect(calls).toHaveLength(1);
    await ask(c, { branch: 'otra', remote_refs: refs('otra') });
    expect(calls).toHaveLength(2);
    t += 61_000;
    await ask(c);
    expect(calls).toHaveLength(3);
  });

  it('una falla no se cachea', async () => {
    const calls: Array<{ url: string; auth: string }> = [];
    const c = await setup(REGISTERED, fakeFetch(500, calls));
    await ask(c);
    await ask(c);
    expect(calls).toHaveLength(2);
  });

  it('regresión: ramas con `:` o `...` (compare de un fork) no llegan al proveedor', async () => {
    for (const bad of ['attacker:feat', 'owner:main', 'a...b']) {
      const calls: Array<{ url: string; auth: string }> = [];
      const c = await setup(REGISTERED, fakeFetch('ahead', calls));
      // Aunque el cliente las respalde en remote_refs, y aunque se llame directo con esa rama.
      expect((await ask(c, { branch: bad, remote_refs: refs(bad) })).confirmed).toBe(false);
      expect((await ask(c, { branch: bad, remote_refs: refs(bad) })).failure).toBe('invalid_branch');
      expect(calls).toEqual([]);
    }
  });

  it('remoteBranch ignora refs inválidos o sin prefijo refs/remotes/<remoto>/', () => {
    expect(remoteBranch('refs/remotes/origin/feat/x')).toBe('feat/x');
    for (const bad of [
      'refs/remotes/origin/attacker:feat',
      'refs/remotes/origin/owner:main',
      'refs/remotes/origin/a...b',
      'refs/remotes/origin/a..b',
      'refs/remotes/origin/a~1',
      'refs/remotes/origin/a^',
      'refs/remotes/origin/a?',
      'refs/remotes/origin/a*',
      'refs/remotes/origin/a[b',
      'refs/remotes/origin/a\\b',
      'refs/remotes/origin/a b',
      'refs/remotes/origin/a@{1}',
      'refs/remotes/origin/HEAD',
      'refs/heads/main',
      'origin/main',
    ])
      expect(remoteBranch(bad), bad).toBeUndefined();
  });
});
