import { gitTree } from './git.js';
import { readConfig } from './config.js';
import { DEFAULT_AGENTS, detectAgent, lookupProc } from './git-hook/agent.js';
import { readGitHookState } from '../init/git-hook.js';
import { modeReport } from './git-hook/mode-report.js';
import { outdatedHookHint } from './hook-installed.js';
import { readIndex, resolveSessionLease } from './lease-index.js';

export interface GateStatusDeps {
  cwd: string;
  log: (line: string) => void;
  now?: () => Date;
  /** Para los tests: el entorno de la sesión (default `process.env`) y el pid desde el que se recorre el árbol de procesos. */
  env?: Record<string, string | undefined>;
  pid?: number;
}

/** Estado del hook de git y marca de agente de esta sesión (historia #547). */
function hookStatus(deps: GateStatusDeps, root: string, commonDir: string): void {
  let mode: string = 'sin configurar';
  let agents: readonly string[] = DEFAULT_AGENTS;
  let config;
  try {
    config = readConfig(root);
    mode = config.git_hook ?? 'off';
    agents = config.agents ?? DEFAULT_AGENTS;
  } catch {
    // Sin config: el hook de git tampoco está.
  }
  deps.log(`Hook de git: ${mode}`);
  for (const line of modeReport(root, config).lines) deps.log(line);
  try {
    const st = readGitHookState(root);
    deps.log(
      `  hooks path local: ${st.hooksPath ?? '(sin definir)'}${st.active ? ' (el del gate)' : mode !== 'off' && mode !== 'sin configurar' ? ' (NO es el del gate: corré `sdlc init --git-hook ' + mode + '`)' : ''}`,
    );
    if (st.previous !== undefined) deps.log(`  hook encadenado (sdlc.previousHooksPath): ${st.previous}`);
  } catch {
    deps.log('  hooks path: no se pudo leer');
  }
  try {
    const hint = outdatedHookHint(root, commonDir);
    if (hint) deps.log(`  Aviso: ${hint}.`);
  } catch {
    // Sin hook legible no hay nada que avisar.
  }
  const session = detectAgent({
    env: deps.env ?? process.env,
    pid: deps.pid ?? process.pid,
    agents,
    lookup: lookupProc,
  });
  deps.log(
    session
      ? `Marca de agente en esta sesión: ${session.agent} (${session.source === 'env' ? 'SDLC_AGENT' : 'proceso ancestro'})`
      : 'Marca de agente en esta sesión: ninguna (el hook la trata como sesión de persona)',
  );
}

/**
 * `sdlc gate status` (#467, #380): el lease vigente de la sesión sin que el agente lea
 * `.claude/sdlc/lease.json`, que el gate protege. Lee el archivo local: no consulta al server
 * (un lease revocado allá se entera en el próximo commit). Sale 0 con lease vigente y 1 si no
 * hay uno utilizable, para poder usarlo en un script.
 */
export function runGateStatus(deps: GateStatusDeps): number {
  const tree = gitTree(deps.cwd);
  if (!tree) {
    deps.log('No es un repo git: no hay lease para mostrar.');
    return 1;
  }

  hookStatus(deps, tree.mainRoot, tree.commonDir);

  let lease;
  try {
    lease = resolveSessionLease(tree);
  } catch (err) {
    deps.log(`Lease ilegible (${err instanceof Error ? err.message : String(err)}).`);
    deps.log('Próximo paso: reclamá la historia de nuevo con claim_story.');
    return 1;
  }

  const now0 = (deps.now ?? (() => new Date()))();
  const entries = readIndex(tree.commonDir);
  if (entries.length > 0) {
    deps.log(`Índice de leases (${entries.length}):`);
    for (const e of entries) {
      const live = Date.parse(e.expires_at) > now0.getTime();
      deps.log(
        `  - ${e.story_id ?? '(sin id)'} · rama ${e.branch ?? '(ninguna)'} · vence ${e.expires_at}${live ? '' : ' (vencido)'}` +
          (lease && e.lease_id === lease.lease_id ? ' ← el de este worktree' : ''),
      );
    }
  }

  if (!lease) {
    deps.log(`Sin lease en ${tree.top} (rama ${tree.branch}).`);
    deps.log(
      'Próximo paso: reclamá una historia con claim_story (story_id = flow_id::external_id; ' +
        'los ids salen de get_flow_state, campo stories).',
    );
    return 1;
  }

  const now = (deps.now ?? (() => new Date()))();
  const expires = Date.parse(lease.expires_at);
  const expired = Number.isNaN(expires) || expires <= now.getTime();

  deps.log(
    lease.kind === 'bypass' ? 'Lease: bypass (sin historia)' : `Historia: ${lease.story_id ?? '(sin id)'}`,
  );
  deps.log(`Rama actual: ${tree.branch}`);
  if (lease.branch_name) deps.log(`Rama sugerida por el claim: ${lease.branch_name}`);
  deps.log(`Árbol: ${tree.top}`);
  deps.log(`Vence: ${lease.expires_at}`);
  deps.log(`Estado: ${expired ? 'vencido' : 'vigente'}`);

  if (expired) {
    deps.log(
      lease.kind === 'bypass'
        ? 'Próximo paso: un bypass nuevo lo pide una persona desde su terminal.'
        : 'Próximo paso: llamá claim_story con la misma historia: el mismo assignee recupera el lease.',
    );
    return 1;
  }
  return 0;
}
