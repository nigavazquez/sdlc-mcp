import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { GitTree } from '../git.js';
import { normalizeRemote, repoId } from '../remote.js';

/** El árbol real donde corre el hook, más el gitdir propio (de un worktree si es uno). */
export interface HookTree extends GitTree {
  gitDir: string;
  /**
   * El toplevel es el checkout principal o un worktree registrado en `<commonDir>/worktrees/*`. Quien corre
   * git lo puede apuntar a otro lado (`--work-tree`, `GIT_WORK_TREE`, `core.worktree`): ese árbol no es de fiar.
   */
  registered: boolean;
}

/** Worktrees enlazados del repo, por `<commonDir>/worktrees/<n>/gitdir` (apunta a `<worktree>/.git`). */
function registeredWorktrees(commonDir: string): string[] {
  const out: string[] = [];
  try {
    for (const name of readdirSync(join(commonDir, 'worktrees'))) {
      try {
        const file = readFileSync(join(commonDir, 'worktrees', name, 'gitdir'), 'utf8').trim();
        out.push(realpathSync(dirname(file)));
      } catch {
        // Un worktree borrado a mano: no cuenta.
      }
    }
  } catch {
    // Sin worktrees enlazados.
  }
  return out;
}

function isRegistered(commonDir: string, top: string): boolean {
  return top === dirname(commonDir) || registeredWorktrees(commonDir).includes(top);
}

/**
 * Variables que mueven el repo, el árbol o la config que lee git. El job en segundo plano (`--record`) y las
 * consultas del hook no las heredan: el repo sale del cwd del hook, no del entorno de quien corrió git.
 */
export function scrubGitEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    if (/^GIT_(DIR|COMMON_DIR|WORK_TREE|NAMESPACE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM|CONFIG.*)$/.test(k)) continue;
    out[k] = v;
  }
  return out;
}

/** Lo que las consultas de git necesitan del árbol: el cwd y el gitdir ya resuelto. */
export type GitQueryTree = Pick<HookTree, 'top' | 'gitDir'>;

/**
 * Corre git contra el gitdir ya resuelto. Del lado que recibe un push local git deja `GIT_DIR=.` en el entorno
 * del hook: con el cwd en el checkout ese `.` no es un repo y git sale con 128.
 */
function gitIn(tree: GitQueryTree, args: string[]): string {
  return execFileSync('git', ['--git-dir', tree.gitDir, ...args], {
    cwd: tree.top,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: scrubGitEnv(process.env) as NodeJS.ProcessEnv,
  });
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

/**
 * Worktree real de la transacción (`git rev-parse` dentro del hook), sin importar `cd`, `-C` o
 * `GIT_DIR` del comando original. `undefined` si no hay worktree (repo bare, del lado que recibe un push).
 */
export function hookTree(cwd: string): HookTree | undefined {
  let out: string;
  try {
    out = git(cwd, ['rev-parse', '--show-toplevel', '--git-common-dir', '--absolute-git-dir']);
  } catch (err) {
    if ((err as { status?: number }).status === 128) return receiveSideTree(cwd);
    throw err;
  }
  const [top, common, gitDir] = out.trim().split('\n');
  if (!top || !common || !gitDir) throw new Error('git rev-parse devolvió una salida inesperada');
  const commonDir = realpathSync(isAbsolute(common) ? common : resolve(cwd, common));
  const realGitDir = realpathSync(gitDir);
  // Del lado que recibe un push, `--show-toplevel` devuelve el propio gitdir (git corre el hook con cwd en `.git`).
  if (realpathSync(top) === realGitDir || realpathSync(top) === commonDir)
    return receiveSideTree(cwd);
  const realTop = realpathSync(top);
  return {
    top: realTop,
    commonDir,
    mainRoot: dirname(commonDir),
    branch: currentBranch(realGitDir),
    gitDir: realGitDir,
    registered: isRegistered(commonDir, realTop),
  };
}

/**
 * Del lado que recibe un push local, git corre el hook con el cwd dentro de `.git` (`GIT_DIR=.`): no hay
 * worktree. Si el repo no es bare, la ref se escribe en el repo del checkout principal, y ése es el
 * worktree contra el que se decide (su lease, su rama actual). Un repo bare queda sin árbol.
 */
function receiveSideTree(cwd: string): HookTree | undefined {
  let out: string;
  try {
    out = git(cwd, ['rev-parse', '--git-common-dir', '--absolute-git-dir', '--is-bare-repository']);
  } catch (err) {
    if ((err as { status?: number }).status === 128) return undefined;
    throw err;
  }
  const [common, gitDir, bare] = out.trim().split('\n');
  if (!common || !gitDir || bare !== 'false') return undefined;
  const commonDir = realpathSync(isAbsolute(common) ? common : resolve(cwd, common));
  const mainRoot = dirname(commonDir);
  const realGitDir = realpathSync(gitDir);
  return {
    top: mainRoot,
    commonDir,
    mainRoot,
    branch: currentBranch(realGitDir),
    gitDir: realGitDir,
    registered: true,
  };
}

/** Rama de HEAD leyendo `<gitdir>/HEAD` (sin lanzar git); `HEAD` si está detached. */
function currentBranch(gitDir: string): string {
  try {
    const head = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim();
    const m = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    return m ? m[1]! : 'HEAD';
  } catch {
    throw new Error('no se pudo leer HEAD del repo');
  }
}

/**
 * Repo normalizado para el server, leyendo la URL de `origin` del config del repo sin lanzar git
 * (ahorra ~15 ms); si no la encuentra cae a `repoId` (que también cubre repos sin remote).
 */
export function fastRepoId(commonDir: string, mainRoot: string): string {
  return rawOriginId(commonDir) ?? repoId(mainRoot);
}

/**
 * Identidad (`host/owner/repo`) de la URL cruda de `remote.origin.url` en `<commonDir>/config`, sin expandir
 * `url.<base>.insteadOf` ni mirar `pushurl`. La usan el hook y `sdlc init`/`status`/`doctor`: comparan la
 * misma lectura. `undefined` si no hay origin o el config no se lee.
 */
export function rawOriginId(commonDir: string): string | undefined {
  try {
    const text = readFileSync(join(commonDir, 'config'), 'utf8');
    const m = /\[remote "origin"\][^\[]*?^\s*url\s*=\s*(\S+)\s*$/m.exec(text);
    if (m) return normalizeRemote(m[1]!);
  } catch {
    // Sin config legible.
  }
  return undefined;
}

/** Operaciones de varios pasos en curso, por los archivos de estado de git. */
export function sequencerState(gitDir: string): { rebasing: boolean; merging: boolean } {
  return {
    rebasing: existsSync(join(gitDir, 'rebase-merge')) || existsSync(join(gitDir, 'rebase-apply')),
    merging: existsSync(join(gitDir, 'MERGE_HEAD')) || existsSync(join(gitDir, 'CHERRY_PICK_HEAD')),
  };
}

/** Commit al que apunta un sha (un tag anotado se pela): la puerta de release compara contra el commit. */
export function peelCommit(tree: GitQueryTree, sha: string): string {
  try {
    return gitIn(tree, ['rev-parse', '--verify', '-q', `${sha}^{commit}`]).trim() || sha;
  } catch {
    // No es un commit (tag de un árbol o un blob): se manda tal cual y la puerta no lo va a encontrar.
    return sha;
  }
}

/** Tope de commits por ref que el hook manda para registrar (`commits` del pedido). */
export const MAX_COMMITS_PER_REF = 200;

/**
 * Commits que esta actualización de rama hace alcanzables: `old..new` (en un rebase, todos los
 * rehechos; en un commit, uno), sin lo que ya alcanza otra rama, tag o remote. La auditoría busca cada commit del PR por sha: sin esto, los intermedios de un rebase o un
 * cherry-pick (que mueven HEAD desacoplado y la rama una sola vez al final) quedarían "sin registrar".
 * Con más de `MAX_COMMITS_PER_REF` se mandan los más nuevos y el resto queda sin registrar (la auditoría lo avisa).
 * `null` si git falla: el pedido lo manda así, para que la auditoría no confunda "falló" con "sin commits".
 */
export function newCommits(tree: GitQueryTree, oldSha: string, newSha: string): string[] | null {
  // Sin lo que ya alcanzan otras refs: un rebase sobre origin/main no re-registra los commits de main.
  const base = [
    '--not',
    ...(/^0+$/.test(oldSha) ? [] : [oldSha]),
    '--branches',
    '--tags',
    '--remotes',
  ];
  try {
    const out = gitIn(tree, ['rev-list', `--max-count=${MAX_COMMITS_PER_REF + 1}`, newSha, ...base]);
    return out
      .split('\n')
      .filter((l) => /^[0-9a-f]{40}$/.test(l))
      .slice(0, MAX_COMMITS_PER_REF);
  } catch {
    return null;
  }
}

/** Tope de `remote_refs` por ref (el del server). */
export const MAX_REMOTE_REFS = 5;
const REMOTE_REF_MAX_LEN = 300;

/**
 * `refs/remotes/*` que contienen `sha` (`for-each-ref --contains`), hasta `MAX_REMOTE_REFS`: primero la rama
 * del mismo nombre que la escrita y la default, después el resto en orden alfabético. Es evidencia para que el
 * server la confirme con el remoto: no se confía en ella. `[]` si git falla (sin evidencia no se confirma nada).
 */
export function remoteRefsContaining(
  tree: GitQueryTree,
  sha: string,
  branch: string | undefined,
  defaultBranch: string | undefined,
): Array<{ ref: string; sha: string }> {
  let out: string;
  try {
    out = gitIn(tree, ['for-each-ref', '--format=%(refname)', '--contains', sha, 'refs/remotes/']);
  } catch {
    return [];
  }
  const rank = (ref: string): number => {
    const name = /^refs\/remotes\/[^/]+\/(.+)$/.exec(ref)?.[1];
    if (name !== undefined && name === branch) return 0;
    if (name !== undefined && name === defaultBranch) return 1;
    return 2;
  };
  return out
    .split('\n')
    .filter((ref) => ref.length > 0 && ref.length <= REMOTE_REF_MAX_LEN && !/\/HEAD$/.test(ref))
    .map((ref, i) => ({ ref, i }))
    .sort((a, b) => rank(a.ref) - rank(b.ref) || a.i - b.i)
    .slice(0, MAX_REMOTE_REFS)
    .map(({ ref }) => ({ ref, sha }));
}

/**
 * ¿Es un commit recién creado? A diferencia de un `git switch --detach <commit>`, un commit nuevo todavía
 * no lo alcanza ninguna rama, tag ni remote. Distingue "commitear con HEAD detached" de "mirar un commit".
 */
export function isNewCommit(tree: GitQueryTree, sha: string): boolean {
  try {
    return (
      gitIn(tree, [
        'rev-list',
        '-n',
        '1',
        sha,
        '--not',
        '--branches',
        '--tags',
        '--remotes',
      ]).trim() !== ''
    );
  } catch {
    // Si no se puede saber, se trata como commit nuevo (falla cerrado).
    return true;
  }
}
