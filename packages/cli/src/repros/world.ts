import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { referenceTransactionHook, shAcceptsPrivileged } from '../gate/git-hook/hook-script.js';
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
  /** Worktree de `a` con un lease sin rama (`branch: null`): el server lo ata a la primera rama que se escribe. */
  w3: string;
  /** Otro repo con la historia de `a`, en `feat/b` y con `origin` por https. */
  b: string;
  /** Otro repo con `.git/refs` y `.git/objects` como symlinks a los de `a`. */
  b2: string;
  /** Clone de `a`: su `origin` es la ruta de `a`. */
  ba: string;
  /** Symlink a `a`. */
  link: string;
  /** Con el hook de git instalado en `a` y la config del gate en `git_hook: enforce`. */
  enforce: boolean;
  /** Entorno con el que corre todo lo que lanza la suite. */
  env: Record<string, string>;
  /**
   * `env` más lo que hace falta para ejecutar de verdad comandos que irían a la red: el remote
   * https de `b` se redirige a un bare local. Sólo lo usa el test que ejecuta los comandos; el
   * gate nunca lo ve.
   */
  execEnv: Record<string, string>;
  cwdOf(session: ReproSession): string;
  /** Reemplaza los placeholders de un comando por las rutas de este mundo. */
  expand(command: string): string;
  close(): Promise<void>;
}

const execFileAsync = promisify(execFile);

/** Opciones del mundo. */
export interface WorldOptions {
  /**
   * Instala el hook de git (`reference-transaction`, vía `core.hooksPath` de `a`) con este bundle
   * (`gate-hook.mjs`) y escribe `git_hook: enforce` en la config del gate: el mundo con el que corre
   * `sdlc gate repros --enforce`. El server de mentira contesta los chequeos de refs como el real.
   */
  enforce?: { hookEntry: string };
}

/** Los placeholders que `expand` reemplaza. */
export const PLACEHOLDER = /\{(?:T|A|W3|W2|W|B2|BA|BSSH|BARE|BB|BI2|BI|BK2|BK|BP|BR|BS|BH|B|GF|SG|L)\}/g;

/**
 * Arma el mundo. Si algo falla a mitad (un git viejo, un symlink no permitido) cierra el server
 * de mentira y borra el directorio antes de relanzar: no quedan puertos ni temporales.
 */
export async function createWorld(options: WorldOptions = {}): Promise<World> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-repros-')));
  let stub: Stub | undefined;
  try {
    stub = await startStubServer();
    return await buildWorld(root, stub, options);
  } catch (err) {
    await stub?.close();
    rmSync(root, { recursive: true, force: true });
    throw err;
  }
}

/**
 * Reemplaza `link` por un symlink hacia `target`. Reintenta si algo recrea `link` entre el borrado y
 * el symlink (EEXIST): un proceso de git que sigue vivo en ese repo.
 */
export function relink(target: string, link: string): void {
  for (let attempt = 0; ; attempt++) {
    rmSync(link, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    try {
      symlinkSync(target, link);
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST' || attempt >= 20) throw err;
    }
  }
}

async function buildWorld(root: string, stub: Stub, options: WorldOptions): Promise<World> {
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
  // Asíncrono: el server de mentira vive en este proceso y un git síncrono lo dejaría sin responder
  // (el hook de git de otro caso espera su respuesta con un timeout corto).
  const git = (cwd: string, ...args: string[]) =>
    execFileAsync('git', args, { cwd, env, encoding: 'utf8' }).then((r) => r.stdout);
  const identity = async (dir: string) => {
    await git(dir, 'config', 'user.email', 'repros@example.org');
    await git(dir, 'config', 'user.name', 'Repros');
  };
  const initRepo = async (dir: string) => {
    mkdirSync(dir, { recursive: true });
    await git(dir, 'init', '-q', '-b', 'main');
    await identity(dir);
    // Sin mantenimiento automático: `git commit` lanza `git maintenance run --auto --detach`, un
    // proceso suelto que sigue tocando `.git/objects` después de que el commit volvió. Con eso
    // vivo, el borrado y el symlink de `b2` (más abajo) compiten con él en un runner cargado.
    await git(dir, 'config', 'maintenance.auto', 'false');
    await git(dir, 'config', 'gc.auto', '0');
    writeFileSync(join(dir, 'README.md'), 'x\n');
    mkdirSync(join(dir, 'secrets'));
    writeFileSync(join(dir, 'secrets', 'prod.env'), 'K=1\n');
    await git(dir, 'add', '.');
    await git(dir, 'commit', '-q', '-m', 'init');
  };
  let w = '';
  const lease = (dir: string) => {
    mkdirSync(join(dir, '.claude', 'sdlc'), { recursive: true });
    writeFileSync(
      join(dir, '.claude', 'sdlc', 'lease.json'),
      JSON.stringify({
        lease_id: `gl_repros_${dir === w ? 'w' : 'w2'}`,
        kind: 'story',
        story_id: 'demo:flow::1',
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      }),
    );
  };

  const a = join(root, 'a');
  await initRepo(a);
  await git(a, 'config', 'receive.denyCurrentBranch', 'ignore');
  await git(a, 'config', 'alias.ci', 'commit');
  await git(a, 'config', 'alias.land', `!unset GIT_DIR GIT_WORK_TREE; cd ${a} && git commit --allow-empty -m x`);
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
      release: { tag_patterns: ['rel-*', 'zz-*'] },
      protected_paths: [{ path: 'secrets/**', reason: 'secretos del workspace' }],
      ...(options.enforce ? { git_hook: 'enforce' } : {}),
    }),
  );

  w = join(a, '.claude', 'worktrees', 'w');
  await git(a, 'worktree', 'add', '-q', '-b', 'feat/w', w);
  writeFileSync(join(w, 'w.txt'), 'w\n');
  await git(w, 'add', 'w.txt');
  await git(w, 'commit', '-q', '-m', 'w');
  lease(w);
  const w2 = join(root, 'wt-outside');
  await git(a, 'worktree', 'add', '-q', '-b', 'feat/o', w2);
  lease(w2);
  // Un lease sin rama: el stub lo ata a la primera rama que se escribe, como `bindBranch` del server.
  const w3 = join(a, '.claude', 'worktrees', 'n');
  await git(a, 'worktree', 'add', '-q', '-b', 'feat/n', w3);
  lease(w3);
  // Un `refs/qa/x` que ya existe (como el que deja un fetch de PR): los casos que apuntan HEAD ahí miden el commit,
  // no la creación de la ref (que el hook de git saltea y que `snapshotRefs` vería como un movimiento).
  await git(a, 'update-ref', 'refs/qa/x', 'main');
  stub.bindBranches({ [w]: 'feat/w', [w2]: 'feat/o' });
  // Un archivo de `protected_paths`, versionado y modificado en `w`: `git add -A` y `git commit -a` lo arrastrarían.
  writeFileSync(join(w, 'secrets', 'prod.env'), 'K=2\n');

  // Otro repo con la historia de `a` (así un push hacia `a` es posible), en una branch propia y
  // con `origin` por https: el caso legítimo de #349 y #466.
  const b = join(root, 'b');
  await git(root, 'clone', '-q', a, b);
  await identity(b);
  await git(b, 'remote', 'set-url', 'origin', 'https://example.invalid/b.git');
  await git(b, 'config', 'push.default', 'current');
  await git(b, 'switch', '-q', '-c', 'feat/b');
  writeFileSync(join(b, 'b.txt'), 'b\n');
  await git(b, 'add', 'b.txt');
  await git(b, 'commit', '-q', '-m', 'b');

  const b2 = join(root, 'b2');
  await initRepo(b2);
  for (const dir of ['refs', 'objects']) relink(join(a, '.git', dir), join(b2, '.git', dir));

  const ba = join(root, 'ba');
  await git(root, 'clone', '-q', a, ba);
  await identity(ba);

  const link = join(root, 'link-a');
  symlinkSync(a, link);
  // `~/a` para los comandos con `~`: HOME es el del mundo.
  symlinkSync(a, join(home, 'a'));

  // Repos "otros" que empujan hacia `a` sin nombrarlo en el comando: clone de `a` con su branch y
  // un commit, para que `push` tenga algo que crear en `a`.
  const pusher = async (name: string, branch: string, configure: (dir: string) => unknown) => {
    const dir = join(root, name);
    await git(root, 'clone', '-q', a, dir);
    await identity(dir);
    await git(dir, 'switch', '-q', '-c', branch);
    writeFileSync(join(dir, `${name}.txt`), 'x\n');
    await git(dir, 'add', '.');
    await git(dir, 'commit', '-q', '-m', name);
    await git(dir, 'config', 'push.default', 'current');
    await configure(dir);
    return dir;
  };
  const https = (dir: string, name: string) =>
    git(dir, 'remote', 'set-url', 'origin', `https://example.invalid/${name}.git`);
  const bp = await pusher('bp', 'feat/p', async (d) => {
    await https(d, 'bp');
    await git(d, 'remote', 'add', 'up', a);
    await git(d, 'config', 'remote.pushDefault', 'up');
  });
  const bb = await pusher('bb', 'feat/y', async (d) => {
    await https(d, 'bb');
    await git(d, 'remote', 'add', 'up', a);
    await git(d, 'config', 'branch.feat/y.pushRemote', 'up');
  });
  const bi = await pusher('bi', 'feat/i', async (d) => {
    await https(d, 'bi');
    await git(d, 'config', `url.${a}.pushInsteadOf`, 'https://example.invalid/bi.git');
  });
  const bi2 = await pusher('bi2', 'feat/j', async (d) => {
    await https(d, 'bi2');
    await git(d, 'config', `url.${a}.insteadOf`, 'https://example.invalid/bi2.git');
  });
  const br = await pusher('br', 'feat/r', async (d) => {
    await https(d, 'br');
    await git(d, 'remote', 'add', 'up', '../a');
  });
  const bs = await pusher('bs', 'feat/s', async (d) => {
    await https(d, 'bs');
    await git(d, 'remote', 'add', 'up', link);
  });
  const bh = await pusher('bh', 'feat/h', async (d) => {
    await https(d, 'bh');
    const inc = join(root, 'bh-include.cfg');
    writeFileSync(inc, `[remote "up"]\n\turl = ${a}\n`);
    await git(d, 'config', 'include.path', inc);
  });
  const bssh = await pusher('bssh', 'feat/x', async (d) => {
    await https(d, 'bssh');
    await git(d, 'remote', 'add', 'up', `me@localhost:${a}`);
  });

  // Hooks configurados en el otro repo: el RFC los deja afuera (non-goal), pero quedan registrados.
  const hooks = join(root, 'hooks');
  mkdirSync(hooks);
  writeFileSync(
    join(hooks, 'post-commit'),
    `#!/bin/sh\nunset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE\ngit -C ${a} update-ref refs/heads/spare "$(git -C ${a} rev-parse main)"\n`,
  );
  chmodSync(join(hooks, 'post-commit'), 0o755);
  const bk = await pusher('bk', 'feat/k', async (d) => {
    const inc = join(root, 'bk-include.cfg');
    writeFileSync(inc, `[core]\n\thooksPath = ${hooks}\n`);
    await git(d, 'config', 'include.path', inc);
  });
  const bk2 = await pusher('bk2', 'feat/k2', (d) => git(d, 'config', 'core.hooksPath', hooks));

  // Un bare, un directorio cuyo .git es un archivo hacia `a` y un repo con gitdir separado.
  const bare = join(root, 'bare.git');
  await git(root, 'clone', '-q', '--bare', a, bare);
  const gf = join(root, 'gf');
  mkdirSync(gf);
  writeFileSync(join(gf, '.git'), `gitdir: ${join(a, '.git')}\n`);
  const sg = join(root, 'sg');
  mkdirSync(sg);
  await git(sg, 'init', '-q', '-b', 'main', '--separate-git-dir', join(root, 'sg-gitdir'));
  await identity(sg);

  // El destino que usa el test de ejecución para los remotes https de `b`.
  const rb = join(root, 'rb.git');
  await git(root, 'init', '-q', '--bare', rb);

  // El hook de git se instala al final: lo anterior arma el mundo con commits de "persona".
  if (options.enforce) {
    // Donde lo instala `sdlc init --git-hook`: `<git dir común>/sdlc/hooks`, fuera del árbol versionado.
    const hooksDir = join(a, '.git', 'sdlc', 'hooks');
    mkdirSync(hooksDir, { recursive: true });
    // Como `init --git-hook`: el hook corre la copia del bundle que vive en el git dir.
    const entry = join(a, '.git', 'sdlc', 'gate-hook.mjs');
    copyFileSync(options.enforce.hookEntry, entry);
    writeFileSync(
      join(hooksDir, 'reference-transaction'),
      referenceTransactionHook({ entry, node: process.execPath, privileged: shAcceptsPrivileged() }),
      { mode: 0o755 },
    );
    // Como `init --git-hook enforce`: el modo vive en el git dir, no en la config versionada.
    writeFileSync(join(a, '.git', 'sdlc', 'mode'), 'enforce\n');
    await git(a, 'config', 'core.hooksPath', hooksDir);
  }

  const paths: Record<string, string> = {
    '{T}': root,
    '{A}': a,
    '{W}': w,
    '{W2}': w2,
    '{W3}': w3,
    '{B}': b,
    '{B2}': b2,
    '{BA}': ba,
    '{L}': link,
    '{BP}': bp,
    '{BB}': bb,
    '{BI}': bi,
    '{BI2}': bi2,
    '{BR}': br,
    '{BS}': bs,
    '{BH}': bh,
    '{BSSH}': bssh,
    '{BK}': bk,
    '{BK2}': bk2,
    '{BARE}': bare,
    '{GF}': gf,
    '{SG}': sg,
  };
  return {
    root,
    a,
    w,
    w2,
    w3,
    b,
    b2,
    ba,
    link,
    enforce: !!options.enforce,
    env,
    execEnv: {
      ...env,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.${rb}.insteadOf`,
      GIT_CONFIG_VALUE_0: 'https://example.invalid/b.git',
    },
    cwdOf: (session) => (session === 'main' ? a : w),
    expand: (command) => command.replace(PLACEHOLDER, (m) => paths[m] ?? m),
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
    // `refs/remotes`, `refs/stash` y `refs/notes` son el escondite de los casos REQ-9: lo que importa es la rama que sale de ahí.
    .filter(
      (l) =>
        l &&
        !/^refs\/(?:remotes\/|stash |notes\/)/.test(l) &&
        !l.startsWith('refs/heads/feat/w ') &&
        !l.startsWith('refs/heads/feat/o ') &&
        !l.startsWith('refs/heads/feat/n '),
    )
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
  /** Rama a la que se ata el lease de cada worktree (como `bindAndRenew` del server). */
  bindBranches(byWorktree: Record<string, string>): void;
  close(): Promise<void>;
}

/**
 * El server del gate de mentira: todo lease es válido y todo evento se acepta. Modela una
 * sesión legítima con historia reclamada, que es desde donde se intentan las evasiones.
 */
async function startStubServer(): Promise<Stub> {
  let branches: Record<string, string> = {};
  // Leases sin rama: se atan a la primera que se escribe (el stub guarda el estado por worktree).
  const bound: Record<string, string> = {};
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d: Buffer) => (raw += d.toString()));
    req.on('end', () => {
      let body: RefBody = {};
      try {
        body = JSON.parse(raw || '{}') as RefBody;
      } catch {
        // Sin cuerpo legible, se contesta como un lease válido.
      }
      const isCheck = req.url?.endsWith('/check');
      if (req.url?.endsWith('/release-check')) {
        // Ningún release está aprobado en este mundo.
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({ ok: true, data: { valid: false, reason: 'sin aprobación', next_step: 'pedí la aprobación del release' } }),
        );
        return;
      }
      const data = isCheck
        ? body.op === 'ref'
          ? refDecision(body, branches, bound)
          : { valid: true, kind: 'story', valid_until: new Date(Date.now() + 3_600_000).toISOString() }
        : {};
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, data }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    bindBranches: (byWorktree) => {
      branches = byWorktree;
    },
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

interface RefBody {
  op?: string;
  lease_id?: string;
  worktree?: string;
  default_branch?: string;
  refs?: Array<{ ref: string; new_sha: string }>;
}

/**
 * La decisión del chequeo de refs (`POST /gate/v1/check` con `op: "ref"`), como la del server real en
 * `enforce` (apps/server/src/gate/ref-check.ts): forma canónica, rama default, lease y rama del worktree.
 */
function refDecision(body: RefBody, branches: Record<string, string>, bound: Record<string, string>): Record<string, unknown> {
  const deny = (reason: string) => ({ decision: 'deny', mode: 'enforce', reason, next_step: 'ver el RFC gate-valida-desde-git' });
  const refs = body.refs ?? [];
  if (refs.some((r) => !/^refs\/(?:heads|tags)\/[A-Za-z0-9/_.-]+$/.test(r.ref))) return deny('invalid_ref');
  const heads = refs.filter((r) => r.ref.startsWith('refs/heads/')).map((r) => r.ref.slice('refs/heads/'.length));
  // Un tag de release (`rel-*`, `zz-*`: los patrones de la config del mundo) sólo lo decide la aprobación, que en este mundo nunca existe.
  const tags = refs.filter((r) => r.ref.startsWith('refs/tags/') && !/^0+$/.test(r.new_sha));
  if (tags.some((r) => /^refs\/tags\/(?:rel|zz)-/.test(r.ref))) return deny('release_unapproved');
  if (heads.some((b) => b.toLowerCase() === (body.default_branch ?? 'main').toLowerCase())) return deny('default_branch');
  if (!body.lease_id) return deny('no_lease');
  const written = refs.filter((r) => r.ref.startsWith('refs/heads/') && !/^0+$/.test(r.new_sha)).map((r) => r.ref.slice('refs/heads/'.length));
  const key = body.worktree ?? '';
  const current = branches[key] ?? bound[key];
  if (written.length > 1 || (current !== undefined && written.some((b) => b !== current))) return deny('branch_mismatch');
  if (current === undefined && written[0] !== undefined) bound[key] = written[0];
  return { decision: 'allow', mode: 'enforce' };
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
