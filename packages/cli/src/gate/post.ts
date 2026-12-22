import { branchKeyWarning } from './branch-key.js';
import {
  extractBranchName,
  extractGateLease,
  extractLeaseBranch,
  extractReproFiles,
  extractStoryId,
} from './claim-response.js';
import { gitTree, nearestExistingDir } from './git.js';
import { entryBranch, pruneExpired, readIndex, removeIndexEntry, writeIndexEntry } from './lease-index.js';
import { clearSession } from './session-files.js';

export interface PostToolUseEvent {
  tool_name?: unknown;
  tool_input?: unknown;
  tool_response?: unknown;
  cwd?: unknown;
  session_id?: unknown;
}

/**
 * PostToolUse de `claim_story` (historia #11): si el server aceptó el claim y devolvió un
 * `gate_lease`, se guarda en el índice de leases del repo (`<git-common-dir>/sdlc/leases/`, ver
 * `lease-index.ts`), visible desde el checkout principal y todos sus worktrees. Un `ok:false` o una
 * respuesta sin lease no escriben nada. Devuelve la raíz de la sesión que reclamó, o `undefined`.
 * `config` (default y ramas protegidas) decide si la rama del árbol sirve de `branch`.
 */
export function handlePost(
  event: PostToolUseEvent,
  projectDir: string,
  config?: { default_branch?: string; protected_branches?: string[] },
  now: Date = new Date(),
): string | undefined {
  if (typeof event.tool_name !== 'string' || !/(?:^|__)claim_story$/.test(event.tool_name))
    return undefined;
  const lease = extractGateLease(event.tool_response);
  if (!lease) return undefined;

  const cwd = typeof event.cwd === 'string' && event.cwd ? event.cwd : projectDir;
  const tree = gitTree(nearestExistingDir(cwd));
  const project = gitTree(projectDir);
  if (!tree || !project || tree.commonDir !== project.commonDir) {
    throw new Error(
      'claim_story corrió fuera del repo del proyecto: no hay dónde guardar el lease',
    );
  }
  const input = (event.tool_input ?? {}) as Record<string, unknown>;
  // El id completo que devolvió el server; con una clave sola en el input (KAN-5) el input no sirve.
  const storyId = extractStoryId(event.tool_response) ?? (typeof input.story_id === 'string' ? input.story_id : undefined);
  const branchName = extractBranchName(event.tool_response);
  const reproFiles = extractReproFiles(event.tool_response);
  // `branch` sale de la respuesta del server; si no vino, de la rama del árbol (salvo default o protegida).
  const branch = entryBranch(extractLeaseBranch(event.tool_response), tree.branch, config);
  pruneExpired(tree.commonDir, now);
  // Un re-claim de la misma historia en la misma rama reemplaza al anterior; los de otras ramas quedan.
  for (const e of readIndex(tree.commonDir)) {
    if (storyId && e.story_id === storyId && e.branch === branch) removeIndexEntry(tree.commonDir, e.lease_id);
  }
  // El `lease.json` de la versión anterior ya no se escribe; el que haya se retira para que no haga de fallback viejo.
  clearSession(tree.top);
  writeIndexEntry(tree.commonDir, {
    lease_id: lease.lease_id,
    kind: 'story',
    ...(storyId ? { story_id: storyId } : {}),
    ...(branchName ? { branch_name: branchName } : {}),
    ...(reproFiles ? { repro_files: reproFiles } : {}),
    expires_at: lease.expires_at,
    tree: tree.top,
    ...(typeof event.session_id === 'string' && event.session_id
      ? { session_id: event.session_id }
      : {}),
    branch,
    claimed_at: now.toISOString(),
  });
  return tree.top;
}

/**
 * Aviso (no deniega) tras un `claim_story`: si el lease trae `branch_name` y la rama de la
 * sesión no empieza con la clave del ticket. `undefined` si no hay nada que avisar.
 */
export function postWarning(root: string): string | undefined {
  const tree = gitTree(root);
  const lease = tree
    ? readIndex(tree.commonDir)
        .filter((e) => e.tree === tree.top)
        .sort((a, b) => (a.claimed_at < b.claimed_at ? 1 : -1))[0]
    : undefined;
  return tree && lease ? branchKeyWarning(tree.branch, lease.branch_name) : undefined;
}
