import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGateHook } from '../scripts/build.mjs';
import { writeServerCredential } from '../src/credentials.js';
import { referenceTransactionHook } from '../src/gate/git-hook/hook-script.js';

// Benchmark del hook de git (RFC gate-observe-a-enforce, NFR de rendimiento; issue #365): un `git commit`
// de agente en enforce, con el hook real (sh + bundle + ref-check contra un server de test), contra el mismo
// commit sin hook. Se mide el costo del hook (la diferencia de a pares, intercalados: el ruido de la máquina
// pega por igual a las dos) y se compara su p95 con el baseline medido ANTES de los cambios de la historia
// "remote_refs y local_mode".
//
// BASELINE_P95_MS: p95 del costo del hook medido en la rama main (ac262bc), 2026-12-23 (M4 Max, 50 corridas).
// El tope es baseline + 50 ms sobre el p95, y se exige con SDLC_BENCH=1 en una máquina quieta (es como se midió).
// En la suite normal (turbo y tests en paralelo, runners de CI lentos: la mediana llegó a 700 ms) un tope en
// milisegundos absolutos no es estable: por defecto sólo se corre el recorrido completo y se verifica que el hook
// no se haya colgado (mediana bajo 5 s, el HARD_TIMEOUT_MS del hook es 3,5 s).

vi.setConfig({ testTimeout: 120_000 });

const BASELINE_P95_MS = 118;
const RUNS = 50;

let root: string;
let srv: Server;
let env: Record<string, string>;
let repo: string;

const sorted = (t: number[]) => [...t].sort((a, b) => a - b);
const p95 = (t: number[]) => sorted(t)[Math.floor(t.length * 0.95)]!;
const median = (t: number[]) => sorted(t)[Math.floor(t.length / 2)]!;

// Asíncrono: el server de test vive en este mismo proceso y un spawn sincrónico lo dejaría sin contestar.
const git = (args: string[], extra: Record<string, string> = {}) =>
  new Promise<void>((resolve, reject) =>
    execFile('git', args, { cwd: repo, env: { ...env, ...extra } }, (err, _o, stderr) =>
      err ? reject(new Error(`${args.join(' ')}: ${stderr}`)) : resolve(),
    ),
  );

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-hook-bench-')));
  const gateHook = join(root, 'gate-hook.mjs');
  await buildGateHook(gateHook);
  srv = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, data: { decision: 'allow', mode: 'enforce' } }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const serverUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const xdg = join(root, 'xdg');
  mkdirSync(xdg);
  writeServerCredential(
    serverUrl,
    {
      client_id: 'c',
      token_endpoint: `${serverUrl}/oauth/token`,
      access_token: 'at',
      refresh_token: 'rt',
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    },
    { XDG_CONFIG_HOME: xdg },
  );
  env = {
    PATH: process.env.PATH ?? '',
    HOME: root,
    XDG_CONFIG_HOME: xdg,
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@x',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@x',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const hookDir = join(root, 'hooks');
  mkdirSync(hookDir);
  writeFileSync(join(hookDir, 'reference-transaction'), referenceTransactionHook({ entry: gateHook }), {
    mode: 0o755,
  });
  repo = join(root, 'repo');
  mkdirSync(repo);
  await git(['init', '-q', '-b', 'main']);
  await git(['commit', '-q', '--allow-empty', '-m', 'base']);
  await git(['switch', '-q', '-c', 'feat/x']);
  mkdirSync(join(repo, '.claude', 'sdlc'), { recursive: true });
  writeFileSync(
    join(repo, '.claude', 'sdlc', 'config.json'),
    JSON.stringify({
      version: 1,
      server_url: serverUrl,
      workspace: 'demo',
      default_branch: 'main',
      exclude: [],
      agents: ['no-such-agent-binary'],
    }),
  );
  writeFileSync(
    join(repo, '.claude', 'sdlc', 'lease.json'),
    JSON.stringify({ lease_id: 'gl_test', kind: 'story', expires_at: '2099-01-01T00:00:00Z' }),
  );
  mkdirSync(join(repo, '.git', 'sdlc'), { recursive: true });
  writeFileSync(join(repo, '.git', 'sdlc', 'mode'), 'enforce\n');
  await git(['remote', 'add', 'origin', 'git@github.com:acme/app.git']);
  await git(['config', 'core.hooksPath', hookDir]);
});

afterAll(() => {
  srv.close();
  rmSync(root, { recursive: true, force: true });
});

// Dos caminos: commit en una rama normal (refs/heads, no lee HEAD) y con HEAD en refs/qa/x (la línea de la
// transacción cae en un prefijo salteado, así que el hook lee el archivo HEAD del gitdir y la manda al server).
const CASES: Array<{ name: string; head: string }> = [
  { name: 'refs/heads (feat/x)', head: 'refs/heads/feat/x' },
  { name: 'refs/qa/x (lee HEAD)', head: 'refs/qa/x' },
];

describe('benchmark del hook de git (sh + bundle + ref-check)', () => {
  it.each(CASES)(
    `commit con HEAD en $name: el costo del hook no pasa baseline (${BASELINE_P95_MS} ms) + 50 ms`,
    async ({ name, head }) => {
      const hooksPath = join(root, 'hooks');
      const cost: number[] = [];
      const agent = { SDLC_AGENT: 'claude-code' };
      await git(['config', 'core.hooksPath', join(root, 'sin-hooks')]);
      await git(['update-ref', 'refs/qa/x', 'refs/heads/feat/x']);
      await git(['symbolic-ref', 'HEAD', head]);
      const time = async (extra: Record<string, string>) => {
        const s = performance.now();
        await git(['commit', '-q', '--allow-empty', '-m', 'x'], extra);
        return performance.now() - s;
      };
      for (let i = 0; i < RUNS + 3; i++) {
        await git(['config', 'core.hooksPath', hooksPath]);
        const withHook = await time(agent);
        await git(['config', 'core.hooksPath', join(root, 'sin-hooks')]);
        const without = await time(agent);
        if (i >= 3) cost.push(withHook - without); // las 3 primeras calientan el disco
      }
      await git(['config', 'core.hooksPath', hooksPath]);
      await git(['symbolic-ref', 'HEAD', 'refs/heads/feat/x']);
      if (process.env.SDLC_BENCH_PRINT === '1') {
        console.log(`bench hook [${name}]: p95=${p95(cost).toFixed(1)} ms mediana=${median(cost).toFixed(1)} ms`);
      }
      if (process.env.SDLC_BENCH === '1') expect(p95(cost)).toBeLessThan(BASELINE_P95_MS + 50);
      else expect(median(cost)).toBeLessThan(5000);
    },
  );
});
