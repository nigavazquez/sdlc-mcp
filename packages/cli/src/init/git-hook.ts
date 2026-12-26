import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { versionLess } from './agents.js';
import { referenceTransactionHook, shAcceptsPrivileged, shQuote } from '../gate/git-hook/hook-script.js';
import { writeModeFiles, type GitHookMode } from '../gate/git-hook/mode-file.js';

/**
 * Instalación del hook `reference-transaction` de git (historia #547, RFC gate-valida-desde-git).
 *
 * - El hook vive en `<gitdir común>/sdlc/hooks` (fuera del árbol versionado) y se activa con el
 *   `core.hooksPath` LOCAL del repo. El valor previo (husky, lefthook…) queda en `sdlc.previousHooksPath`.
 * - Los demás hooks del directorio previo se enlazan como wrappers que delegan (así pre-commit de husky
 *   sigue corriendo), y su `reference-transaction` lo encadena el propio hook.
 * - El sh del hook recibe rutas ABSOLUTAS de `node` y del bundle `gate-hook.mjs`: un `sdlc` o `node` por
 *   PATH lo puede falsear un agente.
 */

export const MIN_GIT_VERSION = '2.28.0';
export const HOOK_NAME = 'reference-transaction';
export const PREVIOUS_KEY = 'sdlc.previousHooksPath';
/** `true` si el valor previo venía de la config global/del sistema (al apagar, se deja sin definir en el local). */
export const PREVIOUS_INHERITED_KEY = 'sdlc.previousHooksPathInherited';
const HOOKS_KEY = 'core.hooksPath';

/**
 * Límite conocido: `git` se resuelve por PATH. `init` lo corre una persona desde su terminal (no un agente),
 * así que el PATH es el suyo; el hook instalado, en cambio, no usa PATH para `node` ni para el bundle.
 */
function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: sanitizedEnv(),
  }).trim();
}

/** `git config` sin que el entorno redirija a otro repo. */
function sanitizedEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^GIT_(DIR|COMMON_DIR|WORK_TREE|NAMESPACE)$/.test(k)) delete env[k];
  }
  return env;
}

function configGet(cwd: string, key: string, scope: '--local' | '--global-effective'): string | undefined {
  try {
    const out =
      scope === '--local'
        ? git(cwd, ['config', '--local', '--get', key])
        : git(cwd, ['config', '--get', key]);
    return out === '' ? undefined : out;
  } catch {
    return undefined;
  }
}

export function gitVersion(): string | undefined {
  try {
    return /(\d+\.\d+(?:\.\d+)?)/.exec(execFileSync('git', ['--version'], { encoding: 'utf8' }))?.[1];
  } catch {
    return undefined;
  }
}

/** `git` menor a 2.28 no tiene `reference-transaction`. */
export function gitTooOld(version: string | undefined): boolean {
  if (!version) return true;
  const full = version.split('.').length < 3 ? `${version}.0` : version;
  return versionLess(full, MIN_GIT_VERSION);
}

/** Directorio del hook: `<gitdir común>/sdlc/hooks`, absoluto y real. */
export function hooksDirOf(root: string): string {
  const common = git(root, ['rev-parse', '--git-common-dir']);
  return join(realpathSync(resolve(root, common)), 'sdlc', 'hooks');
}

/** Git dir común del repo (donde viven `sdlc/hooks`, `sdlc/mode` y `sdlc/repo`), absoluto y real. */
export function commonDirOf(root: string): string {
  return dirname(dirname(hooksDirOf(root)));
}

function expand(p: string): string {
  return p === '~' || p.startsWith('~/') ? join(homedir(), p.slice(1)) : p;
}

/** Un `core.hooksPath` relativo se resuelve contra el checkout principal. */
export function resolveHooksPath(root: string, value: string): string {
  const e = expand(value);
  return isAbsolute(e) ? e : resolve(root, e);
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  return norm(a) === norm(b);
}

export interface GitHookState {
  /** `core.hooksPath` local (tal cual está escrito). */
  hooksPath: string | undefined;
  /** `core.hooksPath` efectivo (local, global o del sistema). */
  effectiveHooksPath: string | undefined;
  previous: string | undefined;
  previousInherited: boolean;
  hooksDir: string;
  /** `core.hooksPath` apunta al hook del gate. */
  active: boolean;
  hookFile: string;
  hookPresent: boolean;
}

export function readGitHookState(root: string): GitHookState {
  const hooksDir = hooksDirOf(root);
  const hooksPath = configGet(root, HOOKS_KEY, '--local');
  const effective = configGet(root, HOOKS_KEY, '--global-effective');
  const hookFile = join(hooksDir, HOOK_NAME);
  return {
    hooksPath,
    effectiveHooksPath: effective,
    previous: configGet(root, PREVIOUS_KEY, '--local'),
    previousInherited: configGet(root, PREVIOUS_INHERITED_KEY, '--local') === 'true',
    hooksDir,
    active: hooksPath !== undefined && samePath(resolveHooksPath(root, hooksPath), hooksDir),
    hookFile,
    hookPresent: existsSync(hookFile),
  };
}

export interface InstallOptions {
  root: string;
  /** Ruta absoluta de `node` (`process.execPath`). */
  node: string;
  /** Ruta absoluta de `dist/gate-hook.mjs`. */
  entry: string;
  agents?: readonly string[];
  /** Modo (`observe` o `enforce`) y repo (`host/owner/repo`) que se fijan en `<git dir común>/sdlc/{mode,repo}`. */
  mode?: GitHookMode;
  repo?: string;
}

export interface InstallResult {
  hooksDir: string;
  previous: string | undefined;
  wrappers: string[];
}

/** Hooks del directorio previo que se enlazan (ejecutables, sin el `reference-transaction`, que se encadena). */
function wrapperTargets(prevAbs: string): string[] {
  const out: string[] = [];
  try {
    for (const name of readdirSync(prevAbs)) {
      if (name === HOOK_NAME || name.endsWith('.sample') || !/^[A-Za-z0-9._-]+$/.test(name)) continue;
      const st = statSync(join(prevAbs, name), { throwIfNoEntry: false });
      if (st?.isFile() && (st.mode & 0o111) !== 0) out.push(name);
    }
  } catch {
    // Sin directorio previo: nada que enlazar.
  }
  return out.sort();
}

/**
 * Directorio cuyos hooks siguen corriendo: el `core.hooksPath` previo, o `.git/hooks` si no había (lefthook
 * y los hooks sueltos viven ahí, y con otro hooks path git dejaría de mirarlos). Es siempre el mismo valor
 * para un estado dado: `doctor` regenera el hook con él y compara el sha.
 */
export function chainDirOf(_root: string, state: GitHookState): string {
  // Un previo relativo (`.husky`) se deja relativo: git lo resuelve contra el árbol de trabajo donde corre el
  // hook, así un worktree enlazado encadena SUS hooks y no los del checkout principal.
  if (state.previous !== undefined) return expand(state.previous);
  return join(dirname(dirname(state.hooksDir)), 'hooks');
}

/** Para recorrer el directorio encadenado al instalar (los relativos, contra el checkout principal). */
export function chainDirAbs(root: string, state: GitHookState): string {
  return resolveHooksPath(root, chainDirOf(root, state));
}

export function wrapperScript(prevDir: string, name: string): string {
  const target = shQuote(`${prevDir.replace(/\/+$/, '')}/${name}`);
  // Si el hook destino no existe (husky v9 en un worktree nuevo sin `husky install`, o se borró después) no se
  // rompe el commit de nadie: sin hook, sigue. Igual que `chain()` en hook-script.ts.
  return `#!/bin/sh\n# sdlc gate: delega en el hook que había antes de \`sdlc init --git-hook\`. No se edita a mano.\nh=${target}\n[ -x "$h" ] || exit 0\nexec "$h" "$@"\n`;
}

/** Wrappers instalados cuyo hook destino ya no existe (o no es ejecutable), resueltos como git: contra la raíz. */
export function brokenWrappers(root: string, state: GitHookState): string[] {
  const out: string[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(state.hooksDir);
  } catch {
    return out;
  }
  for (const name of names) {
    if (name === HOOK_NAME) continue;
    const text = readHookFile(join(state.hooksDir, name));
    const m = text ? /^h='((?:[^']|'\\'')*)'$/m.exec(text) : null;
    if (!m) continue;
    const target = resolve(root, unquote(m[1]!));
    const st = statSync(target, { throwIfNoEntry: false });
    if (!st?.isFile() || (st.mode & 0o111) === 0) out.push(name);
  }
  return out;
}

/** Hooks del directorio previo a los que les falta el wrapper (lo usa doctor). */
export function missingWrappers(root: string, state: GitHookState): string[] {
  return wrapperTargets(chainDirAbs(root, state)).filter((n) => !existsSync(join(state.hooksDir, n)));
}

export function installGitHook(opts: InstallOptions): InstallResult {
  const { root } = opts;
  const state = readGitHookState(root);
  let previous: string | undefined;
  let inherited = false;
  if (state.active) {
    previous = state.previous;
    inherited = state.previousInherited;
  } else if (state.hooksPath !== undefined) {
    previous = state.hooksPath;
  } else if (state.effectiveHooksPath !== undefined) {
    previous = state.effectiveHooksPath;
    inherited = true;
  }

  // Un previo que ya es el del gate (instalación a medias) no se encadena a sí mismo.
  if (previous !== undefined && samePath(resolveHooksPath(root, previous), state.hooksDir)) previous = undefined;
  const chained = chainDirOf(root, { ...state, previous });
  const chainAbs = chainDirAbs(root, { ...state, previous });

  // Todo se arma en un directorio hermano y se intercambia al final: si algo falla (un agente inválido, disco
  // lleno) lo instalado antes queda intacto y el hooks path nunca apunta a un directorio vacío.
  const bundle = stageBundle(opts.entry, state.hooksDir);
  const entry = bundle.dest;
  const hook = referenceTransactionHook({
    node: opts.node,
    entry,
    ...(opts.agents ? { agents: opts.agents } : {}),
    previousHooksDir: chained,
    privileged: shAcceptsPrivileged(),
  });
  const staging = `${state.hooksDir}.new-${process.pid}`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  const wrappers: string[] = [];
  try {
    writeFileSync(join(staging, HOOK_NAME), hook, { mode: 0o755 });
    chmodSync(join(staging, HOOK_NAME), 0o755);
    for (const name of wrapperTargets(chainAbs)) {
      const f = join(staging, name);
      writeFileSync(f, wrapperScript(chained, name), { mode: 0o755 });
      chmodSync(f, 0o755);
      wrappers.push(name);
    }
    const old = `${state.hooksDir}.old-${process.pid}`;
    rmSync(old, { recursive: true, force: true });
    if (existsSync(state.hooksDir)) renameSync(state.hooksDir, old);
    try {
      renameSync(staging, state.hooksDir);
    } catch (err) {
      if (existsSync(old)) renameSync(old, state.hooksDir);
      throw err;
    }
    rmSync(old, { recursive: true, force: true });
    renameSync(bundle.tmp, bundle.dest);
  } catch (err) {
    rmSync(staging, { recursive: true, force: true });
    rmSync(bundle.tmp, { force: true });
    throw err;
  }

  if (previous !== undefined) {
    git(root, ['config', '--local', PREVIOUS_KEY, previous]);
    if (inherited) git(root, ['config', '--local', PREVIOUS_INHERITED_KEY, 'true']);
    else unset(root, PREVIOUS_INHERITED_KEY);
  } else {
    unset(root, PREVIOUS_KEY);
    unset(root, PREVIOUS_INHERITED_KEY);
  }
  // El modo se fija antes de activar el hook: un hook activo sin archivo de modo aplica enforce.
  if (opts.mode) writeModeFiles(dirname(dirname(state.hooksDir)), opts.mode, opts.repo);
  git(root, ['config', '--local', HOOKS_KEY, state.hooksDir]);
  return { hooksDir: state.hooksDir, previous, wrappers };
}

/**
 * Copia el bundle del hook a `<gitdir>/sdlc/gate-hook.mjs`: un directorio de nvm, el Cellar de Homebrew o la
 * caché de npx se pueden borrar al actualizar Node o el CLI, y el hook se rompería. `doctor` compara el sha
 * de la copia con el bundle del CLI instalado.
 */
function stageBundle(src: string, hooksDir: string): { tmp: string; dest: string } {
  const dest = join(dirname(hooksDir), 'gate-hook.mjs');
  const tmp = `${dest}.${process.pid}.tmp`;
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(src, tmp);
  chmodSync(tmp, 0o644);
  return { tmp, dest };
}

function unset(root: string, key: string): void {
  try {
    git(root, ['config', '--local', '--unset-all', key]);
  } catch {
    // Ya no estaba.
  }
}

export interface UninstallResult {
  /** Lo que quedó en `core.hooksPath` local (`undefined` = sin definir). */
  restored: string | undefined;
  removed: boolean;
}

/**
 * `sdlc init --git-hook off`: restaura el `core.hooksPath` previo (o lo deja sin definir) y borra el
 * hook. Si el `core.hooksPath` local ya no es el del gate (lo cambió una persona) no lo pisa.
 */
export function uninstallGitHook(root: string): UninstallResult {
  const state = readGitHookState(root);
  let restored = state.hooksPath;
  let removed = false;
  if (state.active) {
    if (state.previous !== undefined && !state.previousInherited) {
      git(root, ['config', '--local', HOOKS_KEY, state.previous]);
      restored = state.previous;
    } else {
      unset(root, HOOKS_KEY);
      restored = undefined;
    }
    removed = true;
  }
  unset(root, PREVIOUS_KEY);
  unset(root, PREVIOUS_INHERITED_KEY);
  if (existsSync(state.hooksDir)) {
    rmSync(state.hooksDir, { recursive: true, force: true });
    removed = true;
  }
  rmSync(join(dirname(state.hooksDir), 'gate-hook.mjs'), { force: true });
  // Sin gate no hay modo ni identidad: un `init` posterior arranca de la config versionada, como en la migración.
  const sdlcDir = join(commonDirOf(root), 'sdlc');
  rmSync(join(sdlcDir, 'mode'), { force: true });
  rmSync(join(sdlcDir, 'repo'), { force: true });
  return { restored, removed };
}

/** Quita las comillas de sh que puso `shQuote`. */
function unquote(q: string): string {
  return q.replace(/'\\''/g, "'");
}

/**
 * `node` y `entry` que el hook instalado tiene escritos, o `undefined` si no tiene el formato del gate. Lee también los
 * formatos anteriores (sin `env`, y con `env -u …`): doctor compara el sha y pide reinstalar.
 */
export function parseHookPaths(script: string): { node: string; entry: string } | undefined {
  const m = /^(?:\/usr\/bin\/env (?:(?:-u \w+ )+|-i (?:\$\{\w+\+"\w+=\$\w+"\} )+))?'((?:[^']|'\\'')*)' '((?:[^']|'\\'')*)' --stdin(?: <|$)/m.exec(script);
  return m ? { node: unquote(m[1]!), entry: unquote(m[2]!) } : undefined;
}

export function readHookFile(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}
