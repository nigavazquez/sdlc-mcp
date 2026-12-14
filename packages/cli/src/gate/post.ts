import { branchKeyWarning } from './branch-key.js';
import { extractBranchName, extractGateLease, extractReproFiles, extractStoryId } from './claim-response.js';
import { gitTree, nearestExistingDir } from './git.js';
import { clearSession, readLease, writeLease } from './session-files.js';

export interface PostToolUseEvent {
  tool_name?: unknown;
  tool_input?: unknown;
  tool_response?: unknown;
  cwd?: unknown;
  session_id?: unknown;
}

/**
 * PostToolUse de `claim_story` (historia #11): si el server aceptó el claim y devolvió
 * un `gate_lease`, se guarda en la raíz de la sesión. Un `ok:false` o una respuesta sin
 * lease no escriben nada. Devuelve dónde quedó, o `undefined`.
 */
export function handlePost(event: PostToolUseEvent, projectDir: string): string | undefined {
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
  clearSession(tree.top);
  writeLease(tree.top, {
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
  });
  return tree.top;
}

/**
 * Aviso (no deniega) tras un `claim_story`: si el lease trae `branch_name` y la rama de la
 * sesión no empieza con la clave del ticket. `undefined` si no hay nada que avisar.
 */
export function postWarning(root: string): string | undefined {
  const tree = gitTree(root);
  const lease = readLease(root);
  return tree && lease ? branchKeyWarning(tree.branch, lease.branch_name) : undefined;
}
