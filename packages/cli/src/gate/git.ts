import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';

/** El árbol de trabajo de git que contiene un directorio. */
export interface GitTree {
  /** Raíz del árbol (checkout principal o worktree). */
  top: string;
  /** `.git` del repo, compartido por el checkout principal y sus worktrees. */
  commonDir: string;
  /** Raíz del checkout principal: el padre de `commonDir`. */
  mainRoot: string;
  /** Branch actual; `HEAD` si está detached. */
  branch: string;
}

/**
 * Memo de `gitTree` por directorio, sólo dentro de una corrida del hook del harness (`memoizeGitTree`): el gate
 * lo pedía 2 a 4 veces por chequeo (decide, lease, run), cada una con 2-3 procesos git. Fuera del hook no hay
 * memo: un comando que cambia de rama a mitad de camino tiene que ver la rama nueva.
 */
let treeMemo: Map<string, GitTree | undefined> | undefined;

export function memoizeGitTree(): void {
  treeMemo = new Map();
}

/** `undefined` si `dir` no está dentro de un repo git. */
export function gitTree(dir: string): GitTree | undefined {
  if (!treeMemo) return computeGitTree(dir);
  if (!treeMemo.has(dir)) treeMemo.set(dir, computeGitTree(dir));
  return treeMemo.get(dir);
}

function computeGitTree(dir: string): GitTree | undefined {
  let out: string;
  try {
    out = git(dir, ['rev-parse', '--show-toplevel', '--git-common-dir']);
  } catch (err) {
    // Fuera de un repo git sale con 128. Cualquier otra falla (git ausente) se propaga: deny.
    if ((err as { status?: number }).status === 128) return undefined;
    throw err;
  }
  const [top, common] = out.trim().split('\n');
  if (!top || !common) throw new Error('git rev-parse devolvió una salida inesperada');
  const commonDir = realpathSync(isAbsolute(common) ? common : resolve(dir, common));
  return {
    top: realpathSync(top),
    commonDir,
    mainRoot: dirname(commonDir),
    branch: currentBranch(dir),
  };
}

/** `symbolic-ref` y no `rev-parse --abbrev-ref`: funciona también en una branch sin commits. */
function currentBranch(dir: string): string {
  try {
    return git(dir, ['symbolic-ref', '--short', '-q', 'HEAD']).trim() || 'HEAD';
  } catch (err) {
    // Detached: sale con 1 y sin salida.
    if ((err as { status?: number }).status === 1) return 'HEAD';
    throw err;
  }
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

/** El directorio existente más cercano a `path`: un Write puede crear archivos y carpetas nuevas. */
export function nearestExistingDir(path: string): string {
  let p = path;
  while (!existsSync(p)) {
    const parent = dirname(p);
    if (parent === p) return p;
    p = parent;
  }
  return statSync(p).isDirectory() ? p : dirname(p);
}

/** Una ref que git resuelve a un commit. */
function resolves(cwd: string, ref: string): boolean {
  try {
    git(cwd, ['rev-parse', '--verify', '-q', `${ref}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

/**
 * ¿`path` ya tiene commits en la branch de trabajo? `git log <default>..HEAD -- <path>` no vacío;
 * sin la default local usa `origin/<default>`, y sin ninguna de las dos, cualquier commit que lo
 * toque. Un archivo todavía sin commitear (o sin cambios en la branch) da `false`.
 */
export function committedOnBranch(top: string, defaultBranch: string, path: string): boolean {
  const base = [defaultBranch, `origin/${defaultBranch}`].find((r) => resolves(top, r));
  const range = base ? [`${base}..HEAD`] : ['HEAD'];
  return git(top, ['log', '-n1', '--format=%H', ...range, '--', path]).trim() !== '';
}
