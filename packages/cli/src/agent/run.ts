import { spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';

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

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Ruta absoluta del binario: primero el PATH (sólo entradas absolutas), después los directorios de instalación conocidos. */
export function findBinary(
  agent: Launchable,
  pathEnv: string | undefined = process.env.PATH,
  isExecutable: (p: string) => boolean = isExecutableFile,
): string | undefined {
  const dirs = [
    ...(pathEnv ?? '').split(delimiter).filter((d) => d !== '' && isAbsolute(d)),
    ...agent.extraDirs(),
  ];
  for (const dir of dirs) {
    const candidate = join(dir, agent.bin);
    if (isExecutable(candidate)) return candidate;
  }
  return undefined;
}

export interface AgentRunDeps {
  env: Record<string, string | undefined>;
  err: (line: string) => void;
  /** Para los tests. */
  find?: (agent: Launchable) => string | undefined;
  spawnAgent?: (
    file: string,
    args: string[],
    env: Record<string, string | undefined>,
  ) => ChildProcess;
}

export const AGENT_RUN_USAGE = 'Uso: sdlc agent run opencode [-- ARGS...]';

/** Devuelve el código de salida del agente (2 si el uso es inválido, 127 si no se encuentra el binario). */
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
  const file = (deps.find ?? ((a) => findBinary(a, deps.env.PATH)))(agent);
  if (!file) {
    deps.err(
      `sdlc agent run: no encontré ${agent.bin} en el PATH ni en ${agent.extraDirs().join(', ')}. Próximo paso: instalalo (https://opencode.ai) y volvé a correr \`sdlc agent run ${name}\`.`,
    );
    return Promise.resolve(127);
  }
  // El `--` que separa los argumentos del agente no se le pasa.
  const agentArgs = rest[0] === '--' ? rest.slice(1) : rest;
  const spawnAgent =
    deps.spawnAgent ??
    ((f, a, env) => spawn(f, a, { stdio: 'inherit', env: env as NodeJS.ProcessEnv }));
  return new Promise<number>((resolve) => {
    const child = spawnAgent(file, agentArgs, { ...deps.env, SDLC_AGENT: agent.mark });
    // Ctrl+C y señales de terminal llegan a todo el grupo; las que llegan sólo al CLI se reenvían.
    const forward = (sig: NodeJS.Signals) => () => child.kill(sig);
    const handlers = (['SIGTERM', 'SIGHUP'] as const).map((s) => [s, forward(s)] as const);
    for (const [s, h] of handlers) process.on(s, h);
    const done = (code: number) => {
      for (const [s, h] of handlers) process.off(s, h);
      resolve(code);
    };
    child.on('error', (e) => {
      deps.err(`sdlc agent run: no pude lanzar ${file} (${e.message}).`);
      done(126);
    });
    child.on('exit', (code, signal) => done(code ?? (signal ? 128 : 1)));
  });
}
