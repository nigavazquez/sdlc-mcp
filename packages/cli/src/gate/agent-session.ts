import { gitTree } from './git.js';
import { readConfig } from './config.js';
import { DEFAULT_AGENTS, detectAgent, lookupProc } from './git-hook/agent.js';

/**
 * Nombre del agente si el CLI corre dentro de una sesión de agente (`SDLC_AGENT` o un ancestro de la lista `agents`
 * de la config), `undefined` si es una persona. Lo usan `init` y `uninstall` para negar bajar el modo del hook de git.
 */
export function cliAgentSession(
  cwd: string,
  env: Record<string, string | undefined> = process.env,
  pid: number = process.pid,
): string | undefined {
  let agents: readonly string[] = DEFAULT_AGENTS;
  try {
    const tree = gitTree(cwd);
    if (tree) agents = readConfig(tree.mainRoot).agents ?? DEFAULT_AGENTS;
  } catch {
    // Sin config legible rige la lista de siempre.
  }
  return detectAgent({ env, pid, agents, lookup: lookupProc })?.agent;
}

export const FROM_TERMINAL =
  'se corre desde una terminal fuera de la sesión del agente (fuera de Claude Code, sin `!`), no desde el agente';
