import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { constants as osConstants, homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';

/**
 * `sdlc agent run <agente> [-- args]` (historia #550, RFC gate-valida-desde-git): lanza un agente cuya
 * config no admite variables de entorno para los comandos que corre, con `SDLC_AGENT` exportada. Hoy sólo
 * opencode: su `opencode.json` tiene `env` para MCP locales, formatters, LSP y providers, pero no para su
 * tool de shell (spike del 2026-12-15, ver INSTALL.md), así que la marca se pasa por el entorno del proceso
 * y la heredan los comandos que corre.
 */

export interface Launchable {
  /** Nombre del ejecutable (también el que ve `ps`). */
  bin: string;
  /** Valor de `SDLC_AGENT`. */
  mark: string;
  /** Dónde instala el binario cuando no queda en el PATH. */
  extraDirs: () => string[];
}

export const LAUNCHABLE_AGENTS: Record<string, Launchable> = {
  opencode: {
    bin: 'opencode',
    mark: 'opencode',
    extraDirs: () => [join(homedir(), '.opencode', 'bin')],
  },
};

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/** Raíz real del repo que contiene `cwd` (`git rev-parse --show-toplevel` + realpath); undefined si no hay git o no es un repo. */
export function repoRootOf(cwd: string = process.cwd()): string | undefined {
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return top === '' ? undefined : realpathSync(top);
  } catch {
    return undefined;
  }
}

function insideRoot(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * Entrada del PATH que no se confía: un `node_modules/.bin` (npx antepone el del repo con ruta absoluta; sin
 * distinguir mayúsculas, por macOS) o un directorio cuyo realpath cae dentro del repo. Sin repo (`undefined`)
 * no se marca nada por repo.
 */
export function isUntrustedDir(dir: string, repoRoot: string | undefined): boolean {
  const d = real(dir);
  if (d.split(sep).slice(-2).join('/').toLowerCase() === 'node_modules/.bin') return true;
  return repoRoot !== undefined && insideRoot(d, repoRoot);
}

export interface Located {
  file?: string | undefined;
  /** Ejecutables con el nombre del agente que se saltearon por estar plantados (repo o node_modules/.bin). */
  planted: string[];
  /** Un archivo con el nombre del agente en un directorio de confianza, sin bit de ejecución. */
  notExecutable?: string | undefined;
}

/**
 * Busca el binario: primero los directorios de instalación conocidos (`~/.opencode/bin`), después el PATH
 * (sólo entradas absolutas). Se descartan las entradas dentro del repo (por realpath, también si el binario es
 * un symlink hacia el repo) y las `node_modules/.bin`.
 */
export function locateBinary(
  agent: Launchable,
  pathEnv: string | undefined = process.env.PATH,
  isExecutable: (p: string) => boolean = isExecutableFile,
  repoRoot: string | undefined = repoRootOf(),
): Located {
  const planted: string[] = [];
  let notExecutable: string | undefined;
  const dirs = [
    ...agent.extraDirs(),
    ...(pathEnv ?? '').split(delimiter).filter((d) => d !== '' && isAbsolute(d)),
  ];
  for (const dir of dirs) {
    const candidate = join(dir, agent.bin);
    if (!isExecutable(candidate)) {
      if (notExecutable === undefined && isFile(candidate) && !isUntrustedDir(dir, repoRoot))
        notExecutable = candidate;
      continue;
    }
    if (isUntrustedDir(dir, repoRoot) || isUntrustedDir(dirname(real(candidate)), repoRoot)) {
      planted.push(candidate);
      continue;
    }
    return { file: candidate, planted };
  }
  return { planted, notExecutable };
}

/** Ruta absoluta del binario de confianza, o undefined (ver `locateBinary`). */
export function findBinary(
  agent: Launchable,
  pathEnv: string | undefined = process.env.PATH,
  isExecutable: (p: string) => boolean = isExecutableFile,
  repoRoot: string | undefined = repoRootOf(),
): string | undefined {
  return locateBinary(agent, pathEnv, isExecutable, repoRoot).file;
}

/** Entorno del hijo: sin `npm_*` (en cualquier caso) y con el PATH sin lo que antepuso npx (entradas del repo y `node_modules/.bin`). */
export function childEnv(
  env: Record<string, string | undefined>,
  repoRoot: string | undefined,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) if (!/^npm_/i.test(k)) out[k] = v;
  if (out.PATH !== undefined)
    out.PATH = out.PATH.split(delimiter)
      .filter((d) => d === '' || !isAbsolute(d) || !isUntrustedDir(d, repoRoot))
      .join(delimiter);
  return out;
}

export interface AgentRunDeps {
  env: Record<string, string | undefined>;
  err: (line: string) => void;
  /** Para los tests. */
  find?: (agent: Launchable) => string | undefined;
  /** Directorio desde el que se busca el repo (por defecto el cwd). */
  cwd?: string;
  /** Para los tests: raíz del repo ya resuelta (`undefined` = sin repo). Por defecto sale de `git rev-parse` en `cwd`. */
  repoRoot?: string | undefined;
  spawnAgent?: (
    file: string,
    args: string[],
    env: Record<string, string | undefined>,
  ) => ChildProcess;
}

export const AGENT_RUN_USAGE = 'Uso: sdlc agent run opencode [-- ARGS...]';

/**
 * Devuelve el código de salida del agente (2 si el uso es inválido, 127 si no se encuentra el binario, 126 si no
 * se puede ejecutar, 128 + señal si lo mató una señal).
 */
export function runAgent(args: string[], deps: AgentRunDeps): Promise<number> {
  const [sub, name, ...rest] = args;
  if (sub !== 'run' || name === undefined) {
    deps.err(AGENT_RUN_USAGE);
    return Promise.resolve(2);
  }
  const agent = LAUNCHABLE_AGENTS[name];
  if (!agent) {
    deps.err(
      `sdlc agent run: "${name}" no está soportado (sólo ${Object.keys(LAUNCHABLE_AGENTS).join(', ')}). ${AGENT_RUN_USAGE}`,
    );
    return Promise.resolve(2);
  }
  const repoRoot = 'repoRoot' in deps ? deps.repoRoot : repoRootOf(deps.cwd ?? process.cwd());
  const located: Located = deps.find
    ? { file: deps.find(agent), planted: [] }
    : locateBinary(agent, deps.env.PATH, isExecutableFile, repoRoot);
  const file = located.file;
  if (!file) {
    if (located.notExecutable) {
      deps.err(
        `sdlc agent run: ${located.notExecutable} existe pero no tiene permiso de ejecución. Próximo paso: \`chmod +x ${located.notExecutable}\` (o reinstalá opencode) y volvé a correr \`sdlc agent run ${name}\`.`,
      );
      return Promise.resolve(126);
    }
    if (located.planted.length > 0) {
      deps.err(
        `sdlc agent run: el único ${agent.bin} que encontré está dentro del repo o en node_modules/.bin (${located.planted.join(', ')}); no lo ejecuto. Próximo paso: instalá el verdadero (https://opencode.ai, queda en ${agent.extraDirs().join(', ')}) y volvé a correr \`sdlc agent run ${name}\`.`,
      );
      return Promise.resolve(127);
    }
    deps.err(
      `sdlc agent run: no encontré ${agent.bin} en el PATH ni en ${agent.extraDirs().join(', ')}. Próximo paso: instalalo (https://opencode.ai) y volvé a correr \`sdlc agent run ${name}\`.`,
    );
    return Promise.resolve(127);
  }
  deps.err(`sdlc agent run: uso ${file}`);
  // El `--` que separa los argumentos del agente no se le pasa.
  const agentArgs = rest[0] === '--' ? rest.slice(1) : rest;
  const spawnAgent =
    deps.spawnAgent ??
    ((f, a, env) => spawn(f, a, { stdio: 'inherit', env: env as NodeJS.ProcessEnv }));
  return new Promise<number>((resolveCode) => {
    const child = spawnAgent(file, agentArgs, {
      ...childEnv(deps.env, repoRoot),
      SDLC_AGENT: agent.mark,
    });
    // Ctrl+C y las señales de terminal llegan a todo el grupo (el hijo ya las recibe): SIGINT se ignora acá y se
    // espera el `exit` del hijo. No se reenvía a propósito: el hijo sigue en el grupo de foreground (la TUI lo
    // necesita) y reenviarlo duplicaría el Ctrl+C. Para cortarlo a mano, SIGTERM al lanzador. SIGTERM y SIGHUP pueden llegar sólo al lanzador y se reenvían. En ningún caso
    // se sale antes que el hijo.
    const forward = (sig: NodeJS.Signals) => () => {
      child.kill(sig);
    };
    const handlers: Array<readonly [NodeJS.Signals, () => void]> = [
      ['SIGINT', () => undefined],
      ['SIGTERM', forward('SIGTERM')],
      ['SIGHUP', forward('SIGHUP')],
    ];
    for (const [s, h] of handlers) process.on(s, h);
    let finished = false;
    const done = (code: number) => {
      if (finished) return;
      finished = true;
      for (const [s, h] of handlers) process.off(s, h);
      resolveCode(code);
    };
    child.on('error', (e) => {
      deps.err(`sdlc agent run: no pude lanzar ${file} (${e.message}).`);
      done(126);
    });
    child.on('exit', (code, signal) =>
      done(code ?? (signal ? 128 + (osConstants.signals[signal] ?? 0) : 1)),
    );
  });
}
