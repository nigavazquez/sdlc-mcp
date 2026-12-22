import { describe, expect, it } from 'vitest';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { ProcessConfig, type IntegrationConfig } from '../src/integrations/types.js';
import { remoteBranch } from '../src/gate/ref-check.js';
import { MAX_QUERIES_PER_REQUEST, createRemoteConfirm } from '../src/gate/remote-confirm.js';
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

const TIP = 'e'.repeat(40);
/**
 * Doble del proveedor: `branches/{rama}` devuelve el tip (404 para lo que no es una rama real) y
 * `compare/{sha}...{tip}` responde `cmp`. Un número o un Error se aplica a todas las llamadas.
 */
function fakeFetch(
  cmp: string | number | Error,
  calls: Array<{ url: string; auth: string }> = [],
  opts: { notBranches?: string[] } = {},
) {
  return (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), auth: String((init.headers as Record<string, string>)['Authorization']) });
    if (cmp instanceof Error) throw cmp;
    if (typeof cmp === 'number') return new Response('{}', { status: cmp });
    const m = /\/branches\/(.+)$/.exec(String(url));
    if (m) {
      const name = m[1]!.split('/').map(decodeURIComponent).join('/');
      return (opts.notBranches ?? []).includes(name)
        ? new Response('{}', { status: 404 })
        : new Response(JSON.stringify({ commit: { sha: TIP } }));
    }
    return new Response(JSON.stringify({ status: cmp }), { status: 200 });
  }) as unknown as typeof fetch;
}
const ask = (c: ReturnType<typeof createRemoteConfirm>, over: Record<string, unknown> = {}) =>
  c({ ctx, workspace: 'prj', repo: REPO, branch: 'main', new_sha: SHA, remote_refs: refs(), ...over } as never);

describe('createRemoteConfirm', () => {
  it('confirma con branches/{rama} y compare sha...tip (ahead o identical) usando el token del pr_provider', async () => {
    for (const status of ['ahead', 'identical']) {
      const calls: Array<{ url: string; auth: string }> = [];
      const c = await setup(REGISTERED, fakeFetch(status, calls));
      expect(await ask(c)).toEqual({ confirmed: true, branch: 'main' });
      expect(calls).toEqual([
        { url: 'https://api.github.com/repos/acme/app/branches/main', auth: 'Bearer tok-for-gh' },
        { url: `https://api.github.com/repos/acme/app/compare/${SHA}...${TIP}?per_page=1`, auth: 'Bearer tok-for-gh' },
      ]);
    }
  });

  it('behind, diverged y 404 no confirman (sin falla); la rama con / se codifica', async () => {
    for (const s of ['behind', 'diverged'] as const) {
      const c = await setup(REGISTERED, fakeFetch(s));
      expect(await ask(c)).toEqual({ confirmed: false, branch: 'main' });
    }
    const calls: Array<{ url: string; auth: string }> = [];
    const c = await setup(REGISTERED, fakeFetch('ahead', calls));
    await ask(c, { branch: 'feat/x', remote_refs: refs('feat/x') });
    expect(calls[0]!.url).toBe('https://api.github.com/repos/acme/app/branches/feat/x');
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

  it('cache: tip por rama y confirmación por (sha, tip); la repetición no vuelve al proveedor y vence', async () => {
    const calls: Array<{ url: string; auth: string }> = [];
    let t = 1_000;
    const c = await setup(REGISTERED, fakeFetch('ahead', calls), { now: () => t });
    await ask(c);
    await ask(c);
    expect(calls).toHaveLength(2); // tip + compare, una vez
    await ask(c, { new_sha: 'c'.repeat(40), remote_refs: refs('main', 'c'.repeat(40)) });
    expect(calls).toHaveLength(3); // el tip se reusa, sólo cambia el compare
    await ask(c, { branch: 'otra', remote_refs: refs('otra') });
    expect(calls).toHaveLength(4); // otra rama, mismo tip y mismo sha: sólo cambia el tip
    t += 61_000;
    await ask(c);
    expect(calls).toHaveLength(6);
  });

  it('una falla no se cachea', async () => {
    const calls: Array<{ url: string; auth: string }> = [];
    const c = await setup(REGISTERED, fakeFetch(500, calls));
    await ask(c);
    await ask(c);
    expect(calls).toHaveLength(2);
  });

  it('regresión: ramas con `:` o `...` (compare de un fork) no llegan al proveedor', async () => {
    for (const bad of ['attacker:feat', 'owner:main', 'a...b', SHA, 'F'.repeat(64)]) {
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
      `refs/remotes/origin/${SHA}`,
      `refs/remotes/origin/${'a'.repeat(64)}`,
      'refs/remotes/origin/HEAD',
      'refs/heads/main',
      'origin/main',
    ])
      expect(remoteBranch(bad), bad).toBeUndefined();
  });

  it('anclado a una rama real: tags, heads/x y ramas inexistentes dan not_a_branch y no llegan al compare', async () => {
    for (const name of ['v1.0', 'tags/x', 'heads/main', 'fantasma']) {
      const calls: Array<{ url: string; auth: string }> = [];
      const c = await setup(REGISTERED, fakeFetch('ahead', calls, { notBranches: [name] }));
      expect(await ask(c, { branch: name, remote_refs: refs(name) })).toEqual({
        confirmed: false,
        branch: name,
        failure: 'not_a_branch',
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toContain('/branches/');
    }
  });

  it('un tip que no contiene el sha (behind o diverged) no confirma', async () => {
    for (const s of ['behind', 'diverged']) {
      expect(await ask(await setup(REGISTERED, fakeFetch(s)))).toEqual({ confirmed: false, branch: 'main' });
    }
  });

  it('presupuesto: 2 s en total por pedido para todas las consultas; lo que no entra queda budget_exhausted', async () => {
    const slow = ((_u: string, init: RequestInit) =>
      new Promise((_res, rej) => init.signal!.addEventListener('abort', () => rej(init.signal!.reason)))) as unknown as typeof fetch;
    const c = await setup(REGISTERED, slow, { timeoutMs: 150 });
    const budget = { used: 0 };
    const started = Date.now();
    const out = [];
    for (const b of ['a', 'b', 'c']) out.push(await ask(c, { branch: b, remote_refs: refs(b), budget }));
    expect(Date.now() - started).toBeLessThan(400); // 3 refs lentas: no 3 x timeout
    expect(out.map((o) => o.failure)).toEqual(['timeout', 'budget_exhausted', 'budget_exhausted']);
    expect(out.every((o) => !o.confirmed)).toBe(true);
  });

  it('tope de consultas por pedido', async () => {
    const calls: Array<{ url: string; auth: string }> = [];
    const c = await setup(REGISTERED, fakeFetch('behind', calls));
    const budget = { used: 0 };
    const res = [];
    for (let i = 0; i < 8; i++) {
      const sha = i.toString(16).repeat(40).slice(0, 40);
      res.push(await ask(c, { branch: `b${i}`, new_sha: sha, remote_refs: refs(`b${i}`, sha), budget }));
    }
    expect(calls).toHaveLength(MAX_QUERIES_PER_REQUEST);
    expect(res.at(-1)!.failure).toBe('budget_exhausted');
  });

  it('muchas refs con un store de registro lento: una sola consulta de registro y dentro del presupuesto', async () => {
    const integrations = new InMemoryIntegrationConfigStore();
    await integrations.upsertIntegration({ tenant_id: 't1', project: 'prj', config: REGISTERED as IntegrationConfig });
    let reads = 0;
    const slowStore = {
      getProcessConfig: async (...a: Parameters<typeof integrations.getProcessConfig>) => {
        reads++;
        await new Promise((r) => setTimeout(r, 30));
        return integrations.getProcessConfig(...a);
      },
      getTaskSystemConfig: async (...a: Parameters<typeof integrations.getTaskSystemConfig>) => {
        reads++;
        await new Promise((r) => setTimeout(r, 30));
        return integrations.getTaskSystemConfig(...a);
      },
      getPrProviderConfig: (...a: Parameters<typeof integrations.getPrProviderConfig>) => integrations.getPrProviderConfig(...a),
    };
    const c = createRemoteConfirm({ integrations: slowStore, fetch: fakeFetch('ahead'), timeoutMs: 500 });
    const budget = { used: 0 };
    const started = Date.now();
    for (let i = 0; i < 30; i++) await ask(c, { branch: `b${i}`, remote_refs: refs(`b${i}`), budget });
    expect(reads).toBeLessThanOrEqual(2); // process + task system, una vez por pedido
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('el presupuesto agotado corta antes de consultar el registro', async () => {
    let reads = 0;
    const integrations = {
      getProcessConfig: async () => (reads++, undefined),
      getTaskSystemConfig: async () => (reads++, undefined),
      getPrProviderConfig: async () => undefined,
    };
    const c = createRemoteConfirm({ integrations: integrations as never, fetch: fakeFetch('ahead') });
    const out = await ask(c, { budget: { used: MAX_QUERIES_PER_REQUEST } });
    expect(out.failure).toBe('budget_exhausted');
    expect(reads).toBe(0);
  });

  it('el tiempo restante se calcula justo antes del fetch (después del proveedor y el secreto)', async () => {
    let t = 0;
    let signal: AbortSignal | undefined;
    const f = (async (_u: string, init: RequestInit) => {
      signal = init.signal!;
      return new Response(JSON.stringify({ commit: { sha: TIP }, status: 'ahead' }));
    }) as unknown as typeof fetch;
    const integrations = new InMemoryIntegrationConfigStore();
    await integrations.upsertIntegration({ tenant_id: 't1', project: 'prj', config: REGISTERED as IntegrationConfig });
    const slowSecret: TenantCtx = testCtx({
      tenantId: 't1',
      workspaces: ['prj'],
      resolveSecret: async () => ((t += 1990), 'tok'),
    });
    const c = createRemoteConfirm({ integrations, fetch: f, now: () => t });
    const out = await c({ ctx: slowSecret, workspace: 'prj', repo: REPO, branch: 'main', new_sha: SHA, remote_refs: refs() } as never);
    expect(out.confirmed).toBe(true);
    expect(signal).toBeDefined(); // quedaban 10 ms, no 2000
  });

  it('un 301 es failure redirect y no se sigue (un solo fetch, redirect manual)', async () => {
    const seen: Array<string | undefined> = [];
    let n = 0;
    const f = (async (_u: string, init: RequestInit) => {
      n++;
      seen.push(init.redirect);
      return new Response(null, { status: 301, headers: { location: 'https://evil.example/x' } });
    }) as unknown as typeof fetch;
    const out = await ask(await setup(REGISTERED, f));
    expect(out).toEqual({ confirmed: false, branch: 'main', failure: 'redirect' });
    expect(n).toBe(1);
    expect(seen).toEqual(['manual']);
  });

  it('404 y 500 cancelan el body', async () => {
    for (const status of [404, 500]) {
      let cancelled = 0;
      const f = (async () => {
        const body = new ReadableStream({ cancel: () => void cancelled++ });
        return new Response(body, { status });
      }) as unknown as typeof fetch;
      await ask(await setup(REGISTERED, f));
      expect(cancelled, String(status)).toBe(1);
    }
  });

  it('un store de registro más lento que el presupuesto no estira el pedido (ramas en paralelo, una consulta)', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    try {
      let reads = 0;
      const calls: Array<{ url: string; auth: string }> = [];
      const integrations = {
        getProcessConfig: async () => {
          reads++;
          await new Promise((r) => setTimeout(r, 1000));
          throw new Error('tarde');
        },
        getTaskSystemConfig: async () => undefined,
        getPrProviderConfig: async () => undefined,
      };
      const c = createRemoteConfirm({ integrations: integrations as never, fetch: fakeFetch('ahead', calls), timeoutMs: 100 });
      const budget = { used: 0 };
      const started = Date.now();
      const out = await Promise.all(['a', 'b'].map((b) => ask(c, { branch: b, remote_refs: refs(b), budget })));
      expect(Date.now() - started).toBeLessThan(500);
      expect(out.map((o) => o.confirmed)).toEqual([false, false]);
      expect(out.map((o) => o.failure)).toEqual(['budget_exhausted', 'budget_exhausted']);
      expect(reads).toBe(1);
      expect(calls).toEqual([]);
      await new Promise((r) => setTimeout(r, 1100)); // la promesa del registro termina (rechaza) después
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
