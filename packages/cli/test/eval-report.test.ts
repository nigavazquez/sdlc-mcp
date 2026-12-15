import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeCodeAdapter, claudeLiveUsage } from '../src/eval/adapters.js';
import { runEvalCommand } from '../src/eval/command.js';
import { buildRunBodies, reportRuns } from '../src/eval/report.js';
import { runAgent, type EvalReport } from '../src/eval/runner.js';
import { runServerEvalToken } from '../src/server/eval-token.js';
import type { DockerOps } from '../src/server/types.js';

// Historia #424: `sdlc eval --report`, `sdlc server eval-token` y los nits del review de la 7.

const dirs: string[] = [];
const mk = () => {
  const d = mkdtempSync(join(tmpdir(), 'sdlc-evalreport-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const report: EvalReport = {
  threshold: 0.9,
  exit_code: 1,
  targets: [
    {
      target: 'claude', agent: 'claude-code', required: true, threshold: 0.9, pass_rate: 0.5, passed: 1, total: 2, infra_errors: 0,
      cases: [
        { id: 'a', version: 1, target: 'claude', agent: 'claude-code', model: 'm1', outcome: 'passed', attempts: 1, duration_ms: 1500.4, input_tokens: 10, output_tokens: 5, cost_usd: 0.01, results: [] },
        { id: 'b', version: 1, target: 'claude', agent: 'claude-code', model: 'm2', outcome: 'failed', attempts: 2, duration_ms: 20, input_tokens: 1, output_tokens: 1, cost_usd: null, results: [{ check: 'x', passed: false, reason: 'texto libre que no viaja' }] as never, detail: 'detalle' },
      ],
    },
    { target: 'gpt', agent: 'opencode', required: false, threshold: 0.9, pass_rate: 1, passed: 0, total: 0, infra_errors: 0, cases: [] },
  ],
};

describe('buildRunBodies', () => {
  it('una corrida por destino con casos; sólo resultados por caso (sin detalle ni checks)', () => {
    const bodies = buildRunBodies(report, { workspace: 'ws', trigger: 'pr', catalog: { version: '0.23.0', digest: 'sha256:x' }, gitSha: 'abc1234' });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({
      workspace: 'ws', catalog_version: '0.23.0', catalog_digest: 'sha256:x', git_sha: 'abc1234', trigger: 'pr',
      threshold: 0.9, pass_rate: 0.5, target: 'claude', agent: 'claude-code', model: null,
    });
    expect(bodies[0]!.cases[0]).toEqual({
      id: 'a', version: 1, verdict: 'passed', attempts: 1, duration_ms: 1500, cost_usd: 0.01, input_tokens: 10, output_tokens: 5, model: 'm1',
    });
    expect(JSON.stringify(bodies)).not.toContain('texto libre');
  });
});

describe('reportRuns', () => {
  const memory = { url: 'http://127.0.0.1:1', token: 'mem' };
  const fakeFetch = (log: Array<{ url: string; auth: string | null; body: unknown }>, status = 200) =>
    (async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      log.push({ url: u, auth: headers.authorization ?? null, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (u.includes('/mcp/tools/whoami')) {
        return new Response(JSON.stringify({ ok: true, data: { catalog_version: '0.23.0', catalog_digest: 'sha256:x' } }), { status: 200 });
      }
      return new Response(JSON.stringify(status === 200 ? { ok: true, data: { id: 'evr_1' } } : { ok: false }), { status });
    }) as typeof fetch;

  it('usa SDLC_EVAL_TOKEN y SDLC_SERVER_URL y postea con la versión del catálogo del server en memoria', async () => {
    const calls: Array<{ url: string; auth: string | null; body: unknown }> = [];
    const lines: string[] = [];
    const err = await reportRuns({
      cwd: mk(), report, trigger: 'schedule', workspace: 'ws', memory, log: (l) => lines.push(l),
      env: { SDLC_EVAL_TOKEN: 'sdlc_eval_t', SDLC_SERVER_URL: 'https://sdlc.test/' },
      fetch: fakeFetch(calls),
    });
    expect(err).toBeUndefined();
    const post = calls.find((c) => c.url === 'https://sdlc.test/evals/v1/runs')!;
    expect(post.auth).toBe('Bearer sdlc_eval_t');
    expect(post.body).toMatchObject({ workspace: 'ws', trigger: 'schedule', catalog_version: '0.23.0', target: 'claude' });
  });

  it('sin token usa la sesión de sdlc login', async () => {
    const calls: Array<{ url: string; auth: string | null; body: unknown }> = [];
    const err = await reportRuns({
      cwd: mk(), report, trigger: 'manual', workspace: 'ws', memory, log: () => {},
      env: {}, server: 'https://s.test', fetch: fakeFetch(calls), getToken: async () => 'jwt-de-sesion',
    });
    expect(err).toBeUndefined();
    expect(calls.find((c) => c.url.endsWith('/evals/v1/runs'))!.auth).toBe('Bearer jwt-de-sesion');
  });

  it('devuelve el error si el server rechaza (no tira)', async () => {
    const err = await reportRuns({
      cwd: mk(), report, trigger: 'pr', workspace: 'ws', memory, log: () => {},
      env: { SDLC_EVAL_TOKEN: 't' }, server: 'https://s.test', fetch: fakeFetch([], 403),
    });
    expect(err).toMatch(/rechazó.*403/);
  });

  it('sin workspace ni repo habilitado, error claro', async () => {
    const err = await reportRuns({ cwd: mk(), report, trigger: 'pr', memory, log: () => {}, env: {}, fetch: fakeFetch([]) });
    expect(err).toMatch(/--workspace/);
  });
});

describe('sdlc eval --report (flags)', () => {
  const run = (args: string[]) => {
    const errs: string[] = [];
    return runEvalCommand({ cwd: mk(), args, log: () => {}, err: (l) => errs.push(l) }).then((code) => ({ code, errs }));
  };
  it('--trigger inválido o sin --report es error de uso (2)', async () => {
    expect((await run(['--report', '--trigger', 'cron'])).code).toBe(2);
    const r = await run(['--trigger', 'pr']);
    expect(r.code).toBe(2);
    expect(r.errs.join()).toMatch(/--report/);
  });
});

describe('sdlc server eval-token', () => {
  const docker = (calls: string[][], out = { code: 0, output: 'sdlc_eval_xyz\n' }): DockerOps =>
    ({ compose: async (_d: string, a: string[]) => (calls.push(a), out) }) as unknown as DockerOps;
  const base = { home: '/h', name: 'sdlc', exists: () => true };

  it('create corre el script del contenedor y muestra su salida', async () => {
    const calls: string[][] = [];
    const lines: string[] = [];
    const code = await runServerEvalToken({ ...base, sub: 'create', workspace: 'ws-a', docker: docker(calls), log: (l) => lines.push(l) });
    expect(code).toBe(0);
    expect(calls[0]).toEqual(['exec', '-T', 'server', 'node', 'dist/scripts/eval-token.js', 'create', '--workspace', 'ws-a']);
    expect(lines).toContain('sdlc_eval_xyz');
  });

  it('revoke con --id y --tenant', async () => {
    const calls: string[][] = [];
    await runServerEvalToken({ ...base, sub: 'revoke', workspace: 'ws-a', id: 'evt_1', tenant: 't', docker: docker(calls), log: () => {} });
    expect(calls[0]!.slice(5)).toEqual(['revoke', '--workspace', 'ws-a', '--tenant', 't', '--id', 'evt_1']);
  });

  it('revoke: --id sin valor es error y no llama al contenedor', async () => {
    const calls: string[][] = [];
    const lines: string[] = [];
    const code = await runServerEvalToken({ ...base, sub: 'revoke', workspace: 'ws-a', idFlag: true, docker: docker(calls), log: (l) => lines.push(l) });
    expect(code).toBe(1);
    expect(lines.join('\n')).toMatch(/--id necesita un valor/);
    expect(calls).toEqual([]);
  });

  it('revoke --all: sin --yes y sin TTY falla; con confirmación o --yes pasa --all --yes al script', async () => {
    const calls: string[][] = [];
    const d = docker(calls);
    expect(await runServerEvalToken({ ...base, sub: 'revoke', workspace: 'w', all: true, docker: d, log: () => {} })).toBe(1);
    expect(await runServerEvalToken({ ...base, sub: 'revoke', workspace: 'w', all: true, confirm: async () => false, docker: d, log: () => {} })).toBe(1);
    expect(calls).toEqual([]);
    expect(await runServerEvalToken({ ...base, sub: 'revoke', workspace: 'w', all: true, confirm: async () => true, docker: d, log: () => {} })).toBe(0);
    expect(await runServerEvalToken({ ...base, sub: 'revoke', workspace: 'w', all: true, yes: true, docker: d, log: () => {} })).toBe(0);
    expect(calls.map((c) => c.slice(5))).toEqual([
      ['revoke', '--workspace', 'w', '--all', '--yes'],
      ['revoke', '--workspace', 'w', '--all', '--yes'],
    ]);
  });

  it('revoke sin --id ni --all es error', async () => {
    const calls: string[][] = [];
    expect(await runServerEvalToken({ ...base, sub: 'revoke', workspace: 'w', docker: docker(calls), log: () => {} })).toBe(1);
    expect(calls).toEqual([]);
  });

  it('exige subcomando válido, --workspace e instancia existente', async () => {
    const calls: string[][] = [];
    const d = docker(calls);
    expect(await runServerEvalToken({ ...base, sub: 'nope', workspace: 'w', docker: d, log: () => {} })).toBe(1);
    expect(await runServerEvalToken({ ...base, sub: 'create', docker: d, log: () => {} })).toBe(1);
    expect(await runServerEvalToken({ ...base, sub: 'create', workspace: 'w', exists: () => false, docker: d, log: () => {} })).toBe(1);
    expect(calls).toEqual([]);
  });

  it('propaga un fallo del script (exit != 0)', async () => {
    expect(await runServerEvalToken({ ...base, sub: 'revoke', workspace: 'w', docker: docker([], { code: 1, output: 'No hay tokens vigentes' }), log: () => {} })).toBe(1);
  });
});

describe('nits del review de la historia 7 (adapters.ts)', () => {
  const assistant = (id: string, usage: Record<string, number>) =>
    JSON.stringify({ type: 'assistant', message: { id, content: [], usage } });

  it('claudeLiveUsage: un message.id repetido con uso creciente suma sólo la diferencia', () => {
    const live = claudeLiveUsage();
    const a = live(assistant('m1', { input_tokens: 10, output_tokens: 2 }));
    const b = live(assistant('m1', { input_tokens: 10, output_tokens: 30 }));
    const c = live(assistant('m1', { input_tokens: 10, output_tokens: 30 }));
    const d = live(assistant('m2', { input_tokens: 4, output_tokens: 1 }));
    expect(a).toMatchObject({ input_tokens: 10, output_tokens: 2 });
    expect(b).toMatchObject({ input_tokens: 0, output_tokens: 28 });
    expect(c).toBeUndefined();
    expect(d).toMatchObject({ input_tokens: 4, output_tokens: 1 });
    const total = [a, b, d].reduce((n, u) => n + (u?.input_tokens ?? 0) + (u?.output_tokens ?? 0), 0);
    expect(total).toBe(10 + 30 + 4 + 1);
  });

  it('claudeLiveUsage: un uso que baja no resta', () => {
    const live = claudeLiveUsage();
    live(assistant('m1', { input_tokens: 10, output_tokens: 30 }));
    expect(live(assistant('m1', { input_tokens: 10, output_tokens: 5 }))).toBeUndefined();
    expect(live(assistant('m1', { input_tokens: 10, output_tokens: 31 }))).toMatchObject({ output_tokens: 1 });
  });

  it('procesa la última línea aunque no termine en salto de línea', async () => {
    const bin = mk();
    const result = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 0, output_tokens: 0 } });
    const lines = [assistant('m1', { input_tokens: 10, output_tokens: 10 }), result, assistant('m2', { input_tokens: 20, output_tokens: 20 })];
    // printf sin \n final: la última línea queda en `pending` al cerrarse stdout.
    writeFileSync(join(bin, 'claude'), `#!/bin/sh\nprintf '%s\\n%s\\n%s' '${lines[0]}' '${lines[1]}' '${lines[2]}'\n`);
    chmodSync(join(bin, 'claude'), 0o755);
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath}`;
    try {
      const r = await runAgent(
        claudeCodeAdapter(),
        { caseDir: mk(), prompt: 'hola', model: 'claude-sonnet', limits: { timeout_s: 60, max_tokens: 1000 } },
        {},
      );
      expect(r.input_tokens + r.output_tokens).toBe(60);
    } finally {
      process.env.PATH = oldPath;
    }
  });
});
