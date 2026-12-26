import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildCli, buildGateHook } from '../scripts/build.mjs';
import { writeServerCredential } from '../src/credentials.js';
import { CONFIG_PATH } from '../src/gate/config.js';
import { referenceTransactionHook, type HookScriptOptions } from '../src/gate/git-hook/hook-script.js';

// Historia hook-entorno-permitido: el hook generado, con sh y git reales, le pregunta al server configurado
// aunque el entorno de quien corre git le diga a node que salga a la red por otro lado.

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let root: string;
let baseEnv: Record<string, string>;
let server: Server;
let proxy: Server;
let answers: Server;
let proxyUrl: string;
let serverChecks: number;
let proxyHits: number;

const url = (s: Server) => `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
const listen = (s: Server) => new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
const reply =
  (data: unknown, seen: (path: string) => void): RequestListener =>
  (req, res) => {
    req.resume();
    req.on('end', () => {
      seen(req.url ?? '');
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, data }));
    });
  };

function git(cwd: string, args: string[], env: Record<string, string> = {}) {
  return new Promise<{ code: number; stderr: string }>((resolve) => {
    execFile('git', args, { cwd, env: { ...baseEnv, ...env } }, (err, _out, stderr) =>
      resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stderr }),
    );
  });
}

/** Las dos formas en que el hook corre el CLI: el bundle chico con node, y `sdlc gate ref-check`. */
const VARIANTS: Record<string, () => HookScriptOptions> = {
  'bundle del hook (entry)': () => ({ node: process.execPath, entry: join(root, 'gate-hook.mjs') }),
  'sdlc gate ref-check (cli)': () => ({ cli: join(root, 'sdlc') }),
};

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-hook-env-')));
  await buildGateHook(join(root, 'gate-hook.mjs'));
  await buildCli(join(root, 'cli.mjs'));
  // El `sdlc` de npm es un archivo ejecutable con shebang `env node`.
  writeFileSync(join(root, 'sdlc'), `#!/usr/bin/env node\nimport(${JSON.stringify(join(root, 'cli.mjs'))});\n`, { mode: 0o755 });

  server = createServer(
    reply({ decision: 'deny', mode: 'enforce', reason: 'no_lease', next_step: 'reclamá una historia' }, (p) => {
      if (p === '/gate/v1/check') serverChecks++;
    }),
  );
  // Un proxy que contesta por el server: permite todo.
  const allow = reply({ decision: 'allow', mode: 'enforce' }, () => proxyHits++);
  answers = createServer(allow);
  proxy = createServer(allow);
  proxy.on('connect', (_req, socket) => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    answers.emit('connection', socket);
  });
  await Promise.all([listen(server), listen(proxy)]);
  proxyUrl = url(proxy);

  const xdg = join(root, 'xdg');
  mkdirSync(xdg);
  writeServerCredential(
    url(server),
    {
      client_id: 'c',
      token_endpoint: `${url(server)}/oauth/token`,
      access_token: 'at',
      refresh_token: 'rt',
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    },
    { XDG_CONFIG_HOME: xdg },
  );
  baseEnv = {
    PATH: process.env.PATH ?? '',
    HOME: root,
    XDG_CONFIG_HOME: xdg,
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@x',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@x',
    GIT_CONFIG_NOSYSTEM: '1',
  };
});

afterAll(() => {
  for (const s of [server, proxy]) {
    s.closeAllConnections();
    s.close();
  }
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  serverChecks = 0;
  proxyHits = 0;
});

let n = 0;
/** Repo en una rama de trabajo, con la config del gate y el hook generado activo. */
async function lab(options: HookScriptOptions): Promise<string> {
  const dir = join(root, `r${++n}`);
  const repo = join(dir, 'repo');
  const hooks = join(dir, 'hooks');
  mkdirSync(join(repo, '.claude', 'sdlc'), { recursive: true });
  mkdirSync(hooks);
  const agents = ['sdlc-nadie'];
  writeFileSync(join(hooks, 'reference-transaction'), referenceTransactionHook({ ...options, agents }), { mode: 0o755 });
  writeFileSync(
    join(repo, CONFIG_PATH),
    JSON.stringify({ version: 1, server_url: url(server), workspace: 'w', default_branch: 'main', exclude: [], git_hook: 'enforce', agents }),
  );
  for (const args of [
    ['init', '-q', '-b', 'main'],
    ['commit', '-q', '--allow-empty', '-m', 'base'],
    ['switch', '-q', '-c', 'feat/x'],
    ['remote', 'add', 'origin', 'git@example.org:o/r.git'],
    ['config', 'core.hooksPath', hooks],
  ]) {
    const r = await git(repo, args);
    expect(r.code, r.stderr).toBe(0);
  }
  return repo;
}

describe.each(Object.keys(VARIANTS))('el entorno de quien corre git no cambia a qué server consulta el hook: %s', (name) => {
  const commit = (repo: string, env: Record<string, string>) =>
    git(repo, ['commit', '-q', '--allow-empty', '-m', 'x'], { SDLC_AGENT: 'claude-code', ...env });

  it('sin variables de más, el server configurado niega', async () => {
    const r = await commit(await lab(VARIANTS[name]!()), {});
    expect(r.stderr).toMatch(/no_lease/);
    expect(r.code).not.toBe(0);
    expect(serverChecks).toBe(1);
  });

  it('con un proxy en el entorno, decide el mismo server y niega igual', async () => {
    const r = await commit(await lab(VARIANTS[name]!()), {
      NODE_USE_ENV_PROXY: '1',
      HTTP_PROXY: proxyUrl,
      http_proxy: proxyUrl,
      HTTPS_PROXY: proxyUrl,
      NO_PROXY: '',
      no_proxy: '',
    });
    expect({ proxyHits, serverChecks }).toEqual({ proxyHits: 0, serverChecks: 1 });
    expect(r.stderr).toMatch(/no_lease/);
    expect(r.code).not.toBe(0);
  });
});
