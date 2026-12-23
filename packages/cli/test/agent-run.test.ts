import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  chmodSync,
  existsSync,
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
import {
  LAUNCHABLE_AGENTS,
  findBinary,
  isUntrustedDir,
  locateBinary,
  repoRootOf,
  runAgent,
} from '../src/agent/run.js';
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
    expect(result!.stderr).toMatch(/Próximo paso: reclamá la historia con claim_story pasando branch/);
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

// --- seguimientos de #561 (historia #571): binarios plantados, señales y entorno ----------------------------

describe('lanzador: binario plantado (#571)', () => {
  const repo = '/work/repo';
  const exec = (set: string[]) => (p: string) => set.includes(p);
  const noExtra = { ...oc, extraDirs: () => [] as string[] };

  it('con un opencode plantado en node_modules/.bin antepuesto al PATH y otro afuera, usa el de afuera', () => {
    const located = locateBinary(
      noExtra,
      `${repo}/node_modules/.bin:/opt/real`,
      exec([`${repo}/node_modules/.bin/opencode`, '/opt/real/opencode']),
      repo,
    );
    expect(located).toEqual({
      file: '/opt/real/opencode',
      planted: [`${repo}/node_modules/.bin/opencode`],
    });
  });

  it('descarta entradas dentro del repo y node_modules/.bin de cualquier lado, y prefiere ~/.opencode/bin', () => {
    const extra = oc.extraDirs()[0]!;
    const both = [
      `${repo}/tools/opencode`,
      '/otro/node_modules/.bin/opencode',
      '/opt/real/opencode',
    ];
    expect(
      findBinary(noExtra, `${repo}/tools:/otro/node_modules/.bin:/opt/real`, exec(both), repo),
    ).toBe('/opt/real/opencode');
    expect(findBinary(oc, '/opt/real', exec([...both, join(extra, 'opencode')]), repo)).toBe(
      join(extra, 'opencode'),
    );
  });

  it('si el único opencode está plantado, falla con el próximo paso y no lo ejecuta', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-agent-planted-')));
    const noHome = mkdtempSync(join(tmpdir(), 'sdlc-agent-home-'));
    const prevHome = process.env.HOME;
    try {
      const nm = join(dir, 'node_modules', '.bin');
      mkdirSync(nm, { recursive: true });
      const marker = join(dir, 'ejecutado');
      writeFileSync(join(nm, 'opencode'), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
      const errs: string[] = [];
      process.env.HOME = noHome; // sin ~/.opencode/bin real
      const code = await runAgent(['run', 'opencode'], {
        env: { PATH: nm },
        err: (l) => errs.push(l),
        repoRoot: dir,
      });
      expect(code).toBe(127);
      expect(errs.join('\n')).toMatch(/no lo ejecuto\. Próximo paso: instalá/);
      expect(existsSync(marker)).toBe(false);
    } finally {
      process.env.HOME = prevHome;
      rmSync(noHome, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('imprime en stderr la ruta usada', async () => {
    const errs: string[] = [];
    await runAgent(['run', 'opencode'], {
      env: {},
      err: (l) => errs.push(l),
      find: () => '/bin/true',
    });
    expect(errs.join('\n')).toMatch(/uso \/bin\/true/);
  });
});

describe('lanzador: señales, 126 y entorno (#571)', () => {
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-agent-sig-')));
  const script = (dir: string, body: string) => {
    const f = join(dir, 'hijo');
    writeFileSync(f, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return f;
  };
  const spawnStdio =
    (onChild?: (c: ChildProcess) => void) =>
    (f: string, a: string[], env: Record<string, string | undefined>) => {
      const c = spawn(f, a, { stdio: 'ignore', env: env as NodeJS.ProcessEnv });
      onChild?.(c);
      return c;
    };
  const ev = (name: NodeJS.Signals) => process.emit(name, name);

  it('SIGINT al grupo: el lanzador espera la salida del hijo y no deja procesos vivos', async () => {
    const dir = tmp();
    try {
      const ready = join(dir, 'ready');
      const f = script(
        dir,
        `trap 'sleep 0.3; echo limpio > "${dir}/limpio"; exit 5' INT\ntouch '${ready}'\nwhile :; do sleep 0.05; done`,
      );
      let pid = 0;
      let resolved = false;
      const p = runAgent(['run', 'opencode'], {
        env: {},
        err: () => undefined,
        find: () => f,
        spawnAgent: spawnStdio((c) => (pid = c.pid!)),
      }).then((c) => {
        resolved = true;
        return c;
      });
      await waitFor(() => existsSync(ready));
      process.kill(pid, 'SIGINT'); // lo que hace la terminal con el grupo
      ev('SIGINT'); // y el lanzador también la recibe
      await new Promise((r) => setTimeout(r, 100));
      expect(resolved).toBe(false); // sigue esperando al hijo
      expect(await p).toBe(5);
      expect(existsSync(join(dir, 'limpio'))).toBe(true);
      expect(alive(pid)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('SIGTERM sólo al lanzador: se reenvía y, si mata al hijo, sale con 143', async () => {
    const dir = tmp();
    try {
      const ready = join(dir, 'ready');
      const f = script(dir, `touch '${ready}'\nwhile :; do sleep 0.05; done`);
      let pid = 0;
      const p = runAgent(['run', 'opencode'], {
        env: {},
        err: () => undefined,
        find: () => f,
        spawnAgent: spawnStdio((c) => (pid = c.pid!)),
      });
      await waitFor(() => existsSync(ready));
      ev('SIGTERM');
      expect(await p).toBe(143);
      expect(alive(pid)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('un binario no ejecutable sale con 126', async () => {
    const dir = tmp();
    try {
      const f = join(dir, 'opencode');
      writeFileSync(f, '#!/bin/sh\nexit 0\n', { mode: 0o644 });
      const errs: string[] = [];
      const code = await runAgent(['run', 'opencode'], {
        env: {},
        err: (l) => errs.push(l),
        find: () => f,
      });
      expect(code).toBe(126);
      expect(errs.join('\n')).toMatch(/no pude lanzar/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('el hijo no recibe variables npm_* ni el PATH que antepuso npx', async () => {
    const dir = tmp();
    try {
      const out = join(dir, 'env.txt');
      const f = script(dir, `env > '${out}'`);
      const repo = join(dir, 'repo');
      const code = await runAgent(['run', 'opencode'], {
        env: {
          PATH: `${repo}/node_modules/.bin:/usr/bin:/bin`,
          npm_config_user_agent: 'npm',
          npm_lifecycle_event: 'x',
          NPM_CONFIG_PREFIX: '/x', // npm en mayúsculas (Windows): también se filtra
          npmrc_no: 'se-queda', // no es npm_
          HOLA: 'si',
        },
        err: () => undefined,
        find: () => f,
        repoRoot: repo,
        spawnAgent: spawnStdio(),
      });
      expect(code).toBe(0);
      const env = readFileSync(out, 'utf8');
      expect(env).not.toMatch(/^npm_/im);
      expect(env).toMatch(/^npmrc_no=se-queda$/m);
      expect(env).toMatch(/^HOLA=si$/m);
      expect(env).toMatch(/^SDLC_AGENT=opencode$/m);
      expect(env).toMatch(/^PATH=\/usr\/bin:\/bin$/m);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('lanzador: repo por git y realpath (#571, review r1)', () => {
  const sh = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, stdio: 'ignore' });
  const mk = () => realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-agent-repo-')));
  const plant = (dir: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'opencode'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  };
  const scratch = mk();
  const homeless = { ...oc, extraDirs: () => [] as string[] };

  it('desde un subdirectorio del repo descarta `<repo>/bin` del PATH', () => {
    const repo = mk();
    try {
      sh(repo, 'init', '-q');
      plant(join(repo, 'bin'));
      mkdirSync(join(repo, 'sub'));
      const root = repoRootOf(join(repo, 'sub'));
      expect(root).toBe(repo);
      const located = locateBinary(homeless, join(repo, 'bin'), undefined, root);
      expect(located.file).toBeUndefined();
      expect(located.planted).toEqual([join(repo, 'bin', 'opencode')]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('con el repo abierto por un symlink compara por realpath', () => {
    const repo = mk();
    const link = join(scratch, 'enlace');
    try {
      sh(repo, 'init', '-q');
      plant(join(repo, 'bin'));
      symlinkSync(repo, link);
      const root = repoRootOf(link);
      expect(root).toBe(repo);
      expect(locateBinary(homeless, join(link, 'bin'), undefined, root).file).toBeUndefined();
      // un symlink hacia un binario del repo, puesto en un dir de afuera, tampoco vale
      const out = join(scratch, 'afuera');
      mkdirSync(out, { recursive: true });
      symlinkSync(join(repo, 'bin', 'opencode'), join(out, 'opencode'));
      expect(locateBinary(homeless, out, undefined, root).file).toBeUndefined();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('sin repo (cwd=/ o fuera de git) no marca nada por repo; ~/.opencode/bin legítimo sirve con cwd=$HOME', async () => {
    const home = mk();
    const prev = process.env.HOME;
    try {
      process.env.HOME = home;
      plant(join(home, '.opencode', 'bin'));
      expect(repoRootOf('/')).toBeUndefined();
      expect(repoRootOf(home)).toBeUndefined();
      expect(locateBinary(oc, '/usr/bin', undefined, repoRootOf('/')).file).toBe(
        join(home, '.opencode', 'bin', 'opencode'),
      );
      const code = await runAgent(['run', 'opencode'], {
        env: { PATH: '/usr/bin:/bin' },
        err: () => undefined,
        cwd: home,
        spawnAgent: (f, a, env) => spawn(f, a, { stdio: 'ignore', env: env as NodeJS.ProcessEnv }),
      });
      expect(code).toBe(0);
    } finally {
      process.env.HOME = prev;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('~/.opencode/bin cuyo realpath cae dentro del repo (HOME es un repo) cuenta como plantado', () => {
    const home = mk();
    const prev = process.env.HOME;
    try {
      process.env.HOME = home;
      sh(home, 'init', '-q');
      plant(join(home, '.opencode', 'bin'));
      expect(locateBinary(oc, '', undefined, repoRootOf(home)).file).toBeUndefined();
    } finally {
      process.env.HOME = prev;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('node_modules/.bin se descarta sin distinguir mayúsculas', () => {
    expect(isUntrustedDir('/x/Node_Modules/.BIN', undefined)).toBe(true);
    expect(isUntrustedDir('/x/node_modules/.bin', undefined)).toBe(true);
    expect(isUntrustedDir('/x/bin', undefined)).toBe(false);
  });

  it('un opencode sin bit de ejecución en ~/.opencode/bin sale con 126 y un mensaje claro', async () => {
    const home = mk();
    const prev = process.env.HOME;
    const errs: string[] = [];
    try {
      process.env.HOME = home;
      mkdirSync(join(home, '.opencode', 'bin'), { recursive: true });
      writeFileSync(join(home, '.opencode', 'bin', 'opencode'), '#!/bin/sh\n', { mode: 0o644 });
      const code = await runAgent(['run', 'opencode'], {
        env: { PATH: '/usr/bin:/bin' },
        err: (l) => errs.push(l),
        cwd: home,
      });
      expect(code).toBe(126);
      expect(errs.join('\n')).toMatch(/no tiene permiso de ejecución.*chmod \+x/);
      expect(errs.join('\n')).not.toMatch(/no encontré/);
    } finally {
      process.env.HOME = prev;
      rmSync(home, { recursive: true, force: true });
    }
  });

  afterAll(() => rmSync(scratch, { recursive: true, force: true }));
});
