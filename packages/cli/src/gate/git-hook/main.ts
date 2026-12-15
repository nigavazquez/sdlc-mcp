import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { CONFIG_PATH, readConfig } from '../config.js';
import { readLease } from '../session-files.js';
import { httpGateServer } from '../server.js';
import { DEFAULT_AGENTS, detectAgent, fileVerdictCache, lookupProc } from './agent.js';
import {
  EXIT_ALLOW,
  EXIT_DENY,
  runRefCheck,
  type BackgroundJob,
  type RefCheckDeps,
} from './ref-check.js';
import { runBackgroundJob, type RecordDeps } from './record.js';
import {
  fastRepoId,
  hookTree,
  isNewCommit,
  newCommits,
  peelCommit,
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
 * El config que decide el modo, la rama default y los agentes sale del checkout principal del repo que
 * git está modificando (`commonDir`), nunca del toplevel que llegó: quien corre git lo elige con
 * `--work-tree`, `GIT_WORK_TREE` o `core.worktree`. Sin árbol (repo sin worktree), de la raíz de confianza.
 */
function loadConfig(tree: HookTree | undefined, cwd: string) {
  const root = tree?.mainRoot ?? trustedRoot(cwd, process.env);
  try {
    return { config: readConfig(root) };
  } catch (err) {
    return { error: err instanceof Error ? err.message : `no se pudo leer ${CONFIG_PATH}` };
  }
}

/**
 * Directorio común (`.git`) del repo que git está modificando, sin lanzar git y con un solo resolver
 * para todo lo que se lee de ahí (config, agentes, caché): `GIT_COMMON_DIR` del entorno, si no el
 * `commondir` de `GIT_DIR` (git lo exporta en worktrees enlazados y con `--work-tree`), si no el
 * `<cwd>/.git` que git descubrió. Siempre con realpath: un gitdir falso fuera del repo con un
 * `commondir` que apunta al repo real da el directorio real, y la caché no se lee del falso.
 */
function trustedCommonDir(
  cwd: string,
  env: Record<string, string | undefined>,
): string | undefined {
  try {
    if (env.GIT_COMMON_DIR) return realpathSync(resolve(cwd, env.GIT_COMMON_DIR));
    if (!env.GIT_DIR) return realpathSync(join(cwd, '.git'));
    const gitDir = realpathSync(resolve(cwd, env.GIT_DIR));
    try {
      return realpathSync(resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf8').trim()));
    } catch {
      return gitDir;
    }
  } catch {
    return undefined;
  }
}

/** Raíz del repo (el checkout principal) desde el mismo directorio común. */
function trustedRoot(cwd: string, env: Record<string, string | undefined>): string {
  const common = trustedCommonDir(cwd, env);
  return common ? dirname(common) : cwd;
}

/** Binarios que cuentan como agente: los del config del repo (de la raíz de confianza) o los de siempre. */
function agentsHint(cwd: string): readonly string[] {
  try {
    const raw = JSON.parse(
      readFileSync(join(trustedRoot(cwd, process.env), CONFIG_PATH), 'utf8'),
    ) as { agents?: unknown };
    if (Array.isArray(raw.agents) && raw.agents.every((a) => typeof a === 'string')) {
      return raw.agents as string[];
    }
  } catch {
    // Sin config legible rige la lista de siempre.
  }
  return DEFAULT_AGENTS;
}

function spawnSelf(args: string[], payload: unknown): Promise<void> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [process.argv[1]!, ...args], {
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
    loadConfig,
    repoId: (t) => fastRepoId(t.commonDir, t.mainRoot),
    makeServer: (url) => httpGateServer(url),
    logDir,
    isNewCommit,
  };
}

function realDeps(): RefCheckDeps {
  return {
    cwd: process.cwd(),
    env: process.env,
    now: () => new Date(),
    loadConfig,
    agentsHint,
    detect: (agents) =>
      detectAgent({
        env: process.env,
        pid: process.ppid,
        agents,
        lookup: lookupProc,
        cache: fileVerdictCache(trustedCommonDir(process.cwd(), process.env), agents),
      }),
    tree: hookTree,
    sequencer: sequencerState,
    repoId: (t) => fastRepoId(t.commonDir, t.mainRoot),
    peel: peelCommit,
    commits: newCommits,
    isNewCommit,
    readLease,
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
