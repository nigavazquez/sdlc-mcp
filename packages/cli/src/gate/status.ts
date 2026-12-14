import { gitTree } from './git.js';
import { readLease } from './session-files.js';

export interface GateStatusDeps {
  cwd: string;
  log: (line: string) => void;
  now?: () => Date;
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

  let lease;
  try {
    lease = readLease(tree.top);
  } catch (err) {
    deps.log(`Lease ilegible (${err instanceof Error ? err.message : String(err)}).`);
    deps.log('Próximo paso: reclamá la historia de nuevo con claim_story.');
    return 1;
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
