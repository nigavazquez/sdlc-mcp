import { execFileSync, spawn } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { CONFIG_PATH, readConfig } from '../config.js';
import { removeIndexEntry, resolveSessionLease } from '../lease-index.js';
import { clearSession, readLease } from '../session-files.js';
import { httpGateServer } from '../server.js';
import { DEFAULT_AGENTS, detectAgent, fileVerdictCache, lookupProc } from './agent.js';
import {
  EXIT_ALLOW,
  EXIT_DENY,
  runRefCheck,
  type BackgroundJob,
  type RefCheckDeps,
} from './ref-check.js';
import { readModeFile, readRepoFile } from './mode-file.js';
import { runBackgroundJob, type RecordDeps } from './record.js';
import {
  fastRepoId,
  hookTree,
  isNewCommit,
  newCommits,
  peelCommit,
  remoteRefsContaining,
  sequencerState,
  type HookTree,
} from './tree.js';

/**
 * Entry de `sdlc gate ref-check`:
 * - `--stdin`: lo que corre el hook de git; lee la transacción de stdin.
 * - `--record`: interno, el trabajo en segundo plano (lee el job en JSON de stdin).
 *
 * Tope de tiempo del proceso: pasado `HARD_TIMEOUT_MS` contesta solo (agente: niega; persona: permite),
 * así que el hook siempre termina en menos de 5 s aunque el server o git se cuelguen.
 */

export const HARD_TIMEOUT_MS = 3500;

/**
 * Repo que git está modificando, derivado del cwd del hook y no del entorno: `GIT_DIR` y `GIT_COMMON_DIR`
 * los elige quien corre git (un repo falso con su config y su caché), y git puede escribir en el real.
 * `<cwd>/.git` (carpeta, o archivo `gitdir:` de un worktree enlazado) o el propio cwd si es un gitdir (push
 * local, del lado que recibe), con `commondir` y realpath. `undefined` si el cwd no es un repo.
 */
export interface DerivedRepo {
  gitDir: string;
  commonDir: string;
}

export function deriveRepo(cwd: string): DerivedRepo | undefined {
  try {
    const dotGit = join(cwd, '.git');
    const st = statSync(dotGit, { throwIfNoEntry: false });
    let gitDir: string;
    if (st?.isDirectory()) gitDir = dotGit;
    else if (st?.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'));
      if (!m) return undefined;
      gitDir = resolve(cwd, m[1]!.trim());
    } else if (existsSync(join(cwd, 'HEAD')) && existsSync(join(cwd, 'refs'))) gitDir = cwd;
    else return undefined;
    gitDir = realpathSync(gitDir);
    let commonDir = gitDir;
    try {
      commonDir = realpathSync(
        resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf8').trim()),
      );
    } catch {
      // Sin `commondir` es el checkout principal (o un gitdir suelto).
    }
    return { gitDir, commonDir };
  } catch {
    return undefined;
  }
}

/**
 * Variables que cambian dónde escribe git. Default-deny para el agente: si `GIT_DIR` o `GIT_COMMON_DIR`
 * no son exactamente el repo que se derivó del cwd, o hay `GIT_NAMESPACE` (cambia la ref real que se
 * escribe), el hook no confía en nada de lo que lea. `GIT_OBJECT_DIRECTORY` y `GIT_INDEX_FILE` no mueven refs.
 */
export function redirectedRepo(
  cwd: string,
  env: Record<string, string | undefined>,
  repo: DerivedRepo | undefined = deriveRepo(cwd),
): string | undefined {
  const real = (v: string): string | undefined => {
    try {
      return realpathSync(resolve(cwd, v));
    } catch {
      return undefined;
    }
  };
  if (env.GIT_NAMESPACE) return 'GIT_NAMESPACE';
  if (env.GIT_DIR && (!repo || real(env.GIT_DIR) !== repo.gitDir)) return 'GIT_DIR';
  if (env.GIT_COMMON_DIR && (!repo || real(env.GIT_COMMON_DIR) !== repo.commonDir)) {
    return 'GIT_COMMON_DIR';
  }
  return undefined;
}

/**
 * El config que decide el modo, la rama default y los agentes sale del checkout principal del repo que
 * git está modificando, nunca del toplevel que llegó (`--work-tree`, `GIT_WORK_TREE`, `core.worktree`) ni
 * de un directorio que diga el entorno. Sin árbol (repo sin worktree), del repo derivado del cwd.
 */
function loadConfig(tree: HookTree | undefined, cwd: string) {
  const repo = deriveRepo(cwd);
  const root = tree?.mainRoot ?? (repo ? dirname(repo.commonDir) : cwd);
  try {
    return { config: readConfig(root) };
  } catch (err) {
    return { error: err instanceof Error ? err.message : `no se pudo leer ${CONFIG_PATH}` };
  }
}

/**
 * Binarios que cuentan como agente: los del config del repo derivado del cwd o los de siempre. Con el
 * repo redirigido por el entorno no se lee ningún config (podría ser el de un repo falso): rige la lista de siempre.
 */
function agentsHint(cwd: string): readonly string[] {
  const repo = deriveRepo(cwd);
  if (!repo || redirectedRepo(cwd, process.env, repo)) return DEFAULT_AGENTS;
  try {
    const raw = JSON.parse(readFileSync(join(dirname(repo.commonDir), CONFIG_PATH), 'utf8')) as {
      agents?: unknown;
    };
    if (Array.isArray(raw.agents) && raw.agents.every((a) => typeof a === 'string')) {
      return raw.agents as string[];
    }
  } catch {
    // Sin config legible rige la lista de siempre.
  }
  return DEFAULT_AGENTS;
}

/** El repo derivado del cwd, sólo si el entorno no lo redirige (la caché no se lee de otro lado). */
function redirectFree(cwd: string): DerivedRepo | undefined {
  const repo = deriveRepo(cwd);
  return repo && !redirectedRepo(cwd, process.env, repo) ? repo : undefined;
}

/**
 * Variables que mueven el repo, el árbol o la config que lee git. El job en segundo plano (`--record`) no las
 * hereda: resuelve el repo desde el cwd del hook con `deriveRepo`, así que un `GIT_DIR` o `GIT_COMMON_DIR`
 * falsos del entorno de quien corrió git no le hacen leer la config ni el árbol de otro repo.
 */
export function scrubGitEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    if (/^GIT_(DIR|COMMON_DIR|WORK_TREE|NAMESPACE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM|CONFIG.*)$/.test(k)) continue;
    out[k] = v;
  }
  return out;
}

/** Config del job en segundo plano: del repo derivado del cwd del hook, nunca del entorno. */
function loadConfigDerived(tree: HookTree | undefined, cwd: string) {
  const repo = deriveRepo(cwd);
  const root = repo ? dirname(repo.commonDir) : (tree?.mainRoot ?? cwd);
  try {
    return { config: readConfig(root) };
  } catch (err) {
    return { error: err instanceof Error ? err.message : `no se pudo leer ${CONFIG_PATH}` };
  }
}

function spawnSelf(args: string[], payload: unknown): Promise<void> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [process.argv[1]!, ...args], {
      env: scrubGitEnv(process.env) as NodeJS.ProcessEnv,
      detached: true,
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    child.on('error', () => resolve());
    child.unref();
    child.stdin.on('error', () => resolve());
    child.stdin.end(JSON.stringify(payload), () => resolve());
  });
}

function logDir(cwd: string): string | undefined {
  try {
    const common = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return join(cwd, common, 'sdlc');
  } catch {
    return undefined;
  }
}

function recordDeps(): RecordDeps {
  return {
    now: () => new Date(),
    env: process.env,
    tree: hookTree,
    loadConfig: loadConfigDerived,
    repoId: (t) => fastRepoId(t.commonDir, t.mainRoot),
    makeServer: (url) => httpGateServer(url),
    logDir,
    isNewCommit,
  };
}

/**
 * Refs a las que apunta el HEAD del worktree, sin lanzar git: el archivo `HEAD` del gitdir del worktree
 * (`.git` puede ser un archivo `gitdir:`) y, si esa ref es una symref suelta, la cadena hasta el final
 * (git actualiza la ref de destino, que es la que llega en la transacción). HEAD detached: vacío.
 * `undefined` si no se sabe (el hook falla hacia juzgar): el cwd no es un repo (`--git-dir=… commit` desde otro
 * directorio), HEAD ilegible o con reftable (`refs/heads/.invalid`).
 *
 * Residuo: los refs compartidos de la cadena se leen primero de `gitDir` y después de `commonDir`; una symref
 * suelta con el mismo nombre en el gitdir del worktree puede ocultar la del común (hace falta escribir dentro
 * de `.git`, que el gate ya protege).
 */
export function headRefs(cwd: string): ReadonlySet<string> | undefined {
  const out = new Set<string>();
  const repo = deriveRepo(cwd);
  if (!repo) return undefined;
  // Contenido de una ref como texto: `ref: <destino>` o un sha. Un symlink (`core.preferSymlinkRefs`, que git
  // todavía respeta: 2.54) cuyo destino es `refs/…` vale `ref: <destino>`; otro destino no se entiende.
  // `null` = no existe (rama sin nacer); `undefined` = existe pero no se pudo leer.
  const readRef = (ref: string): string | null | undefined => {
    for (const dir of [repo.gitDir, repo.commonDir]) {
      const path = join(dir, ref);
      try {
        if (lstatSync(path).isSymbolicLink()) {
          const target = readlinkSync(path);
          return target.startsWith('refs/') ? `ref: ${target}` : undefined;
        }
        return readFileSync(path, 'utf8');
      } catch (err) {
        // Probá el otro dir (refs por worktree viven en gitDir, el resto en commonDir); otro error no se entiende.
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
      }
    }
    return null;
  };
  let content = readRef('HEAD');
  // Sólo un sha válido (40 o 64 hex) es un HEAD detached; cualquier otro contenido que no se entienda es desconocido.
  const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})\s*$/;
  for (let i = 0; ; i++) {
    if (content === null) return i === 0 ? undefined : out; // HEAD sin archivo no se entiende; una rama sin nacer termina la cadena
    if (content === undefined || i >= 5) return undefined;
    if (SHA_RE.test(content)) return out;
    const m = /^ref:[ \t]*(refs\/\S+)[ \t]*\r?\n?$/.exec(content);
    if (!m || m[1] === 'refs/heads/.invalid') return undefined;
    out.add(m[1]!);
    content = readRef(m[1]!);
  }
}

function realDeps(): RefCheckDeps {
  return {
    cwd: process.cwd(),
    env: process.env,
    now: () => new Date(),
    loadConfig,
    redirect: () => redirectedRepo(process.cwd(), process.env),
    agentsHint,
    headRefs,
    detect: (agents) =>
      detectAgent({
        env: process.env,
        pid: process.ppid,
        agents,
        lookup: lookupProc,
        cache: fileVerdictCache(redirectFree(process.cwd())?.commonDir, agents),
      }),
    tree: hookTree,
    sequencer: sequencerState,
    repoId: (t) => fastRepoId(t.commonDir, t.mainRoot),
    readMode: readModeFile,
    readRepo: readRepoFile,
    peel: peelCommit,
    commits: newCommits,
    remoteRefs: remoteRefsContaining,
    dropLease: (tree, leaseId) => {
      removeIndexEntry(tree.commonDir, leaseId);
      // El `lease.json` legado, si es el mismo (como hace el gate del harness).
      if (readLease(tree.top)?.lease_id === leaseId) clearSession(tree.top);
    },
    isNewCommit,
    readLease: resolveSessionLease,
    makeServer: (url) => httpGateServer(url),
    background: (job: BackgroundJob) => spawnSelf(['gate', 'ref-check', '--record'], job),
  };
}

function readStdin(): string {
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

/** Devuelve el exit code; escribe stderr. */
export async function runRefCheckCommand(args: string[]): Promise<number> {
  if (args.includes('--record')) {
    // Defensa en profundidad: aunque lo haya lanzado otro, el job no usa el entorno de git de quien corrió el comando.
    const kept = scrubGitEnv(process.env);
    for (const k of Object.keys(process.env)) if (!(k in kept)) delete process.env[k];
    try {
      const job = JSON.parse(readStdin()) as BackgroundJob;
      await runBackgroundJob(job, recordDeps(), process.cwd());
    } catch {
      // Es best-effort: nadie espera este proceso.
    }
    return 0;
  }
  if (!args.includes('--stdin')) {
    process.stderr.write(
      'Uso: sdlc gate ref-check --stdin   (lo llama el hook reference-transaction de git; no se corre a mano)\n',
    );
    return 2;
  }

  let isAgent = false;
  const deps = realDeps();
  const base = deps.detect;
  deps.detect = (agents) => {
    const s = base(agents);
    if (s) isAgent = true;
    return s;
  };

  let timer: NodeJS.Timeout | undefined;
  const watchdog = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), HARD_TIMEOUT_MS);
    timer.unref();
  });
  try {
    const result = await Promise.race([
      runRefCheck(readStdin(), deps, () => (isAgent = true)),
      watchdog,
    ]);
    if (result === 'timeout') {
      if (!isAgent) return EXIT_ALLOW;
      process.stderr.write(
        'sdlc: el hook de git tardó demasiado (más de 3,5 s): en una sesión de agente se niega.\n' +
          'Próximo paso: reintentá; si el server no responde, una persona resuelve desde su terminal (`sdlc doctor`).\n',
      );
      return EXIT_DENY;
    }
    for (const line of result.stderr) process.stderr.write(`${line}\n`);
    return result.exit;
  } catch (err) {
    // Nunca se rompe hacia afuera: una persona no se queda sin git y un agente no pasa.
    if (!isAgent) return EXIT_ALLOW;
    process.stderr.write(
      `sdlc: error en el hook de git (${err instanceof Error ? err.message : String(err)}): se niega.\n`,
    );
    return EXIT_DENY;
  } finally {
    clearTimeout(timer);
  }
}
