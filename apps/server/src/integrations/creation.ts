import type { FlowCreation } from '@sdlc/core';
import { sameRepo } from '../repos/identity.js';
import type { ProcessConfig } from './types.js';

/**
 * Quién crea la tarea de una historia de `repo` (RFC historias-sin-tickets). Un flow `external`
 * gana siempre; si no, la entrada del repo en `process.creation.by_repo`; si no, el valor que el
 * flow fijó al abrirse (`managed` si no fijó ninguno).
 */
export function resolveCreation(
  process: Pick<ProcessConfig, 'creation'> | undefined,
  flow: { creation?: FlowCreation | undefined },
  repo: string | undefined,
): FlowCreation {
  if (flow.creation === 'external') return 'external';
  const entry = repo ? Object.entries(process?.creation.by_repo ?? {}).find(([key]) => sameRepo(key, repo)) : undefined;
  return entry?.[1].mode ?? flow.creation ?? 'managed';
}
