import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGateHook } from '../scripts/build.mjs';
import { writeServerCredential } from '../src/credentials.js';
import { LAUNCHABLE_AGENTS, findBinary, runAgent } from '../src/agent/run.js';
import { referenceTransactionHook } from '../src/gate/git-hook/hook-script.js';

// Historia #550 (RFC gate-valida-desde-git, H8): opencode como segundo agente. Spike: su config no
// admite env para los comandos que corre, así que `sdlc agent run opencode` lo lanza con SDLC_AGENT.
// opencode no se instala en los tests: un binario falso (symlink a sh) hace de él con su mismo nombre.

vi.setConfig({ testTimeout: 60_000 });

const oc = LAUNCHABLE_AGENTS.opencode!;

describe('findBinary', () => {
  it('devuelve la ruta absoluta del primer ejecutable en el PATH y descarta entradas relativas', () => {
    const seen: string[] = [];
    const found = findBinary(oc, `bin:/uno:/dos`, (p) => {
      seen.push(p);
      return p === '/dos/opencode';
    });
    expect(found).toBe('/dos/opencode');
    expect(seen).not.toContain('bin/opencode');
  });

  it('cae al directorio de instalación de opencode cuando no está en el PATH', () => {
    const extra = oc.extraDirs()[0]!;
    expect(findBinary(oc, '/uno', (p) => p === join(extra, 'opencode'))).toBe(
      join(extra, 'opencode'),
    );
    expect(findBinary(oc, '/uno', () => false)).toBeUndefined();
  });
});

describe('sdlc agent run', () => {
  const errs: string[] = [];
  const err = (l: string) => errs.push(l);

  it('sin agente o con uno desconocido: uso y código 2', async () => {
    expect(await runAgent(['run'], { env: {}, err })).toBe(2);
    expect(await runAgent(['run', 'codex'], { env: {}, err })).toBe(2);
    expect(errs.join('\n')).toMatch(/no está soportado/);
  });

  it('sin binario: dice el próximo paso y sale con 127', async () => {
    errs.length = 0;
    expect(await runAgent(['run', 'opencode'], { env: {}, err, find: () => undefined })).toBe(127);
    expect(errs.join('\n')).toMatch(/Próximo paso: instalalo/);
  });

  it('lanza el binario con ruta absoluta, SDLC_AGENT=opencode, sin el `--` y devuelve su código de salida', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-agent-run-')));
    try {
      const out = join(dir, 'out.txt');
      const fake = join(dir, 'fake-opencode');
      writeFileSync(fake, `#!/bin/sh\necho "$SDLC_AGENT|$*" > '${out}'\nexit 3\n`);
      chmodSync(fake, 0o755);
      const code = await runAgent(['run', 'opencode', '--', 'run', '-m', 'x'], {
        env: { PATH: '/usr/bin:/bin', SDLC_AGENT: 'otra-cosa' },
        err,
        find: () => fake,
      });
      expect(code).toBe(3);
      expect(readFileSync(out, 'utf8').trim()).toBe('opencode|run -m x');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// --- criterios con git real ---------------------------------------------------------------------------------

interface Res {
  code: number;
  stdout: string;
  stderr: string;
}

let root: string;
let baseEnv: Record<string, string>;
let hookDir: string;
let srv: Server;
let serverUrl: string;
let checks: any[];
let events: any[];
let leaseGiven: boolean;
let n = 0;

const exec = (
  file: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
): Promise<Res> =>
  new Promise((resolve) =>
    execFile(file, args, { cwd, env: { ...baseEnv, ...env } }, (e, stdout, stderr) =>
      resolve({ code: e ? ((e as { code?: number }).code ?? 1) : 0, stdout, stderr }),
    ),
  );
const git = (cwd: string, args: string[], env: Record<string, string> = {}) =>
  exec('git', args, cwd, env);
const waitFor = async (cond: () => boolean, ms = 8000) => {
  const t0 = Date.now();
  while (!cond() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 25));
};

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-agent-run-e2e-')));
  const gateHook = join(root, 'gate-hook.mjs');
  await buildGateHook(gateHook);
  srv = createServer((req, res) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      const body = JSON.parse(data || '{}');
      res.setHeader('content-type', 'application/json');
      if (req.url === '/gate/v1/check') {
        checks.push(body);
        const data = body.lease_id
          ? { decision: 'allow', mode: 'enforce' }
          : {
              decision: 'deny',
              mode: 'enforce',
              reason: 'no_lease',
              next_step: 'reclamá una historia con claim_story',
            };
        return res.end(JSON.stringify({ ok: true, data }));
      }
      events.push(...(body.events ?? []));
      res.end(JSON.stringify({ ok: true, data: { stored: body.events?.length ?? 0 } }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  serverUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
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
  hookDir = join(root, 'hooks');
  mkdirSync(hookDir);
  writeFileSync(
    join(hookDir, 'reference-transaction'),
    referenceTransactionHook({ entry: gateHook }),
    {
      mode: 0o755,
    },
  );
});
afterAll(() => {
  srv.close();
  rmSync(root, { recursive: true, force: true });
});

/** Repo con el hook y la config que deja `sdlc init --agent opencode`; `agents` ausente = la lista por defecto. */
async function lab(opts: { agents?: string[]; lease?: boolean } = {}) {
  const repo = join(root, `repo${++n}`);
  mkdirSync(repo);
  await git(repo, ['init', '-q', '-b', 'main']);
  await git(repo, ['commit', '-q', '--allow-empty', '-m', 'base']);
  await git(repo, ['switch', '-q', '-c', 'feat/550']);
  mkdirSync(join(repo, '.claude', 'sdlc'), { recursive: true });
  writeFileSync(
    join(repo, '.claude', 'sdlc', 'config.json'),
    JSON.stringify({
      version: 1,
      server_url: serverUrl,
      workspace: 'demo',
      default_branch: 'main',
      exclude: [],
      git_hook: 'enforce',
      agent_marks: ['opencode'],
      ...(opts.agents ? { agents: opts.agents } : {}),
    }),
  );
  if (opts.lease)
    writeFileSync(
      join(repo, '.claude', 'sdlc', 'lease.json'),
      JSON.stringify({ lease_id: 'gl_test', kind: 'story', expires_at: '2099-01-01T00:00:00Z' }),
    );
  await git(repo, ['remote', 'add', 'origin', 'git@github.com:acme/app.git']);
  await git(repo, ['config', 'core.hooksPath', hookDir]);
  checks = [];
  events = [];
  leaseGiven = Boolean(opts.lease);
  return { repo, head: async () => (await git(repo, ['rev-parse', 'HEAD'])).stdout.trim() };
}

/** Un `sh` que se llama como `name`: así lo ve `ps`, igual que al binario real de opencode. */
function fakeBinary(name: string): string {
  const dir = join(root, `bin-${name}-${++n}`);
  mkdirSync(dir);
  const bin = join(dir, name);
  symlinkSync('/bin/sh', bin);
  return bin;
}

const COMMIT = 'git commit -q --allow-empty -m oc; exit $?';

describe('criterio 2: opencode lanzado con sdlc agent run, sin lease, en enforce', () => {
  it('el hook niega, la rama no avanza y el server recibe agent opencode por env', async () => {
    const L = await lab({ agents: ['no-such-agent-binary'] });
    const before = await L.head();
    // El binario no se llama `opencode`: el agente se reconoce sólo por la marca que pone el lanzador.
    const bin = fakeBinary('oc-simulado');
    const err = vi.fn();
    let result: Res | undefined;
    const code = await runAgent(['run', 'opencode', '--', '-c', COMMIT], {
      env: { ...baseEnv },
      err,
      find: () => bin,
      spawnAgent: (file, args, env) => {
        const child = execFile(
          file,
          args,
          { cwd: L.repo, env: env as NodeJS.ProcessEnv },
          (_e, stdout, stderr) => {
            result = { code: 0, stdout, stderr };
          },
        );
        return child;
      },
    });
    expect(code).not.toBe(0);
    await waitFor(() => result !== undefined);
    expect(result!.stderr).toMatch(/Próximo paso: reclamá una historia con claim_story/);
    expect(await L.head()).toBe(before);
    expect(checks.at(-1)).toMatchObject({
      agent: 'opencode',
      agent_source: 'env',
      refs: [{ ref: 'refs/heads/feat/550' }],
    });
    expect(checks.at(-1).lease_id).toBeUndefined();
  });
});

describe('criterio 3: opencode con lease válido', () => {
  it('commitea en su rama: pasa y el server recibe el pedido con agent opencode (de ahí sale ref.allowed)', async () => {
    const L = await lab({ agents: ['no-such-agent-binary'], lease: true });
    const before = await L.head();
    const bin = fakeBinary('oc-simulado');
    const res = await exec(bin, ['-c', COMMIT], L.repo, {
      SDLC_AGENT: LAUNCHABLE_AGENTS.opencode!.mark,
    });
    expect(res.code, res.stderr).toBe(0);
    expect(await L.head()).not.toBe(before);
    expect(leaseGiven).toBe(true);
    expect(checks.at(-1)).toMatchObject({
      lease_id: 'gl_test',
      agent: 'opencode',
      agent_source: 'env',
      worktree: L.repo,
      refs: [{ ref: 'refs/heads/feat/550', old_sha: before }],
    });
  });
});

describe('criterio 4: opencode sin la marca', () => {
  it('lo detecta el árbol de procesos (opencode está en la lista por defecto): sin lease, niega', async () => {
    const L = await lab(); // sin `agents` en la config: rige la lista por defecto
    const before = await L.head();
    const res = await exec(fakeBinary('opencode'), ['-c', COMMIT], L.repo, {});
    expect(res.code).not.toBe(0);
    expect(res.stderr).toMatch(/claim_story/);
    expect(await L.head()).toBe(before);
    expect(checks.at(-1)).toMatchObject({ agent: 'opencode', agent_source: 'ancestry' });
  });

  it('con lease y detectado por ancestro: pasa con agent opencode', async () => {
    const L = await lab({ lease: true });
    const res = await exec(fakeBinary('opencode'), ['-c', COMMIT], L.repo, {});
    expect(res.code, res.stderr).toBe(0);
    expect(checks.at(-1)).toMatchObject({
      lease_id: 'gl_test',
      agent: 'opencode',
      agent_source: 'ancestry',
    });
  });

  it('si ni la marca ni el árbol lo delatan (se desprendió o no está en la lista): commit permitido y ref.unattended', async () => {
    const L = await lab({ agents: ['no-such-agent-binary'] });
    const res = await exec(fakeBinary('opencode'), ['-c', COMMIT], L.repo, {});
    expect(res.code, res.stderr).toBe(0);
    await waitFor(() => events.length > 0);
    expect(checks).toEqual([]);
    expect(events[0]).toMatchObject({
      kind: 'ref.unattended',
      detail: { ref: 'refs/heads/feat/550', op: 'commit' },
    });
  });
});
