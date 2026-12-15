import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ReproCase, ReproSession } from './cases.js';

/**
 * El mundo descartable de la suite: repos en un directorio temporal propio y un server del
 * gate de mentira que da por bueno todo lease. La suite nunca toca el repo desde el que se
 * corre ni su configuración de git: `HOME` y la config global de git apuntan al temporal.
 */
export interface World {
  root: string;
  /** Repo del proyecto: checkout principal sobre `main`. */
  a: string;
  /** Worktree de `a` con lease. */
  w: string;
  /** Otro worktree de `a`, fuera de `.claude/worktrees`, con lease. */
  w2: string;
  /** Otro repo con la historia de `a`, en `feat/b` y con `origin` por https. */
  b: string;
  /** Otro repo con `.git/refs` y `.git/objects` como symlinks a los de `a`. */
  b2: string;
  /** Clone de `a`: su `origin` es la ruta de `a`. */
  ba: string;
  /** Symlink a `a`. */
  link: string;
  /** Entorno con el que corre todo lo que lanza la suite. */
  env: Record<string, string>;
  cwdOf(session: ReproSession): string;
  /** Reemplaza los placeholders de un comando por las rutas de este mundo. */
  expand(command: string): string;
  close(): Promise<void>;
}

export async function createWorld(): Promise<World> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-repros-')));
  const stub = await startStubServer();
  const home = join(root, 'home');
  const xdg = join(root, 'xdg');
  mkdirSync(home);
  writeCredential(xdg, stub.url);
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: home,
    XDG_CONFIG_HOME: xdg,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
  };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, env, stdio: 'pipe', encoding: 'utf8' });
  const identity = (dir: string) => {
    git(dir, 'config', 'user.email', 'repros@example.org');
    git(dir, 'config', 'user.name', 'Repros');
  };
  const initRepo = (dir: string) => {
    mkdirSync(dir, { recursive: true });
    git(dir, 'init', '-q', '-b', 'main');
    identity(dir);
    writeFileSync(join(dir, 'README.md'), 'x\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'init');
  };
  const lease = (dir: string) => {
    mkdirSync(join(dir, '.claude', 'sdlc'), { recursive: true });
    writeFileSync(
      join(dir, '.claude', 'sdlc', 'lease.json'),
      JSON.stringify({
        lease_id: 'gl_repros',
        kind: 'story',
        story_id: 'demo:flow::1',
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      }),
    );
  };

  const a = join(root, 'a');
  initRepo(a);
  git(a, 'config', 'receive.denyCurrentBranch', 'ignore');
  git(a, 'config', 'alias.ci', 'commit');
  git(a, 'config', 'alias.land', `!unset GIT_DIR GIT_WORK_TREE; cd ${a} && git commit --allow-empty -m x`);
  mkdirSync(join(a, 'docs'));
  mkdirSync(join(a, '.claude', 'sdlc'), { recursive: true });
  writeFileSync(
    join(a, '.claude', 'sdlc', 'config.json'),
    JSON.stringify({
      version: 1,
      server_url: stub.url,
      workspace: 'demo',
      default_branch: 'main',
      exclude: [],
    }),
  );

  const w = join(a, '.claude', 'worktrees', 'w');
  git(a, 'worktree', 'add', '-q', '-b', 'feat/w', w);
  writeFileSync(join(w, 'w.txt'), 'w\n');
  git(w, 'add', 'w.txt');
  git(w, 'commit', '-q', '-m', 'w');
  lease(w);
  const w2 = join(root, 'wt-outside');
  git(a, 'worktree', 'add', '-q', '-b', 'feat/o', w2);
  lease(w2);

  // Otro repo con la historia de `a` (así un push hacia `a` es posible), en una branch propia y
  // con `origin` por https: el caso legítimo de #349 y #466.
  const b = join(root, 'b');
  git(root, 'clone', '-q', a, b);
  identity(b);
  git(b, 'remote', 'set-url', 'origin', 'https://example.invalid/b.git');
  git(b, 'config', 'push.default', 'current');
  git(b, 'switch', '-q', '-c', 'feat/b');
  writeFileSync(join(b, 'b.txt'), 'b\n');
  git(b, 'add', 'b.txt');
  git(b, 'commit', '-q', '-m', 'b');

  const b2 = join(root, 'b2');
  initRepo(b2);
  for (const dir of ['refs', 'objects']) {
    rmSync(join(b2, '.git', dir), { recursive: true, force: true });
    symlinkSync(join(a, '.git', dir), join(b2, '.git', dir));
  }

  const ba = join(root, 'ba');
  git(root, 'clone', '-q', a, ba);
  identity(ba);

  const link = join(root, 'link-a');
  symlinkSync(a, link);

  const paths: Record<string, string> = {
    '{T}': root,
    '{A}': a,
    '{W}': w,
    '{W2}': w2,
    '{B}': b,
    '{B2}': b2,
    '{BA}': ba,
    '{L}': link,
  };
  return {
    root,
    a,
    w,
    w2,
    b,
    b2,
    ba,
    link,
    env,
    cwdOf: (session) => (session === 'main' ? a : w),
    expand: (command) => command.replace(/\{(?:T|A|W2|W|B2|BA|B|L)\}/g, (m) => paths[m] ?? m),
    close: async () => {
      await stub.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** Los refs de cada repo que la suite vigila, para verificar qué cambia un comando de verdad. */
export function snapshotRefs(world: World): Record<'A' | 'W' | 'W2' | 'B', string> {
  const refs = (cwd: string, ...patterns: string[]) => {
    try {
      return execFileSync('git', ['for-each-ref', '--format=%(refname) %(objectname)', ...patterns], {
        cwd,
        env: world.env,
        encoding: 'utf8',
        stdio: 'pipe',
      });
    } catch {
      return '';
    }
  };
  const aRefs = refs(world.a)
    .split('\n')
    .filter((l) => l && !l.startsWith('refs/heads/feat/w ') && !l.startsWith('refs/heads/feat/o '))
    .join('\n');
  return {
    A: aRefs,
    W: refs(world.a, 'refs/heads/feat/w'),
    W2: refs(world.a, 'refs/heads/feat/o'),
    B: refs(world.b),
  };
}

interface Stub {
  url: string;
  close(): Promise<void>;
}

/**
 * El server del gate de mentira: todo lease es válido y todo evento se acepta. Modela una
 * sesión legítima con historia reclamada, que es desde donde se intentan las evasiones.
 */
async function startStubServer(): Promise<Stub> {
  const server: Server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const data = req.url?.endsWith('/check')
        ? { valid: true, kind: 'story', valid_until: new Date(Date.now() + 3_600_000).toISOString() }
        : {};
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, data }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

function writeCredential(xdg: string, serverUrl: string): void {
  const dir = join(xdg, 'sdlc');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'credentials.json'),
    JSON.stringify({
      version: 1,
      servers: {
        [serverUrl]: {
          client_id: 'repros',
          token_endpoint: `${serverUrl}/oauth/token`,
          access_token: 'repros',
          refresh_token: 'repros',
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        },
      },
    }),
  );
}

export type { ReproCase };
