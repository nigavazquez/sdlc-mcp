import type { Flow, FlowCreation } from '@sdlc/core';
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

/** La épica va al tablero si al menos un componente del flow usa tickets (sin componentes, `existing_repo`). */
export function epicHasTicket(
  process: Pick<ProcessConfig, 'creation'> | undefined,
  flow: Pick<Flow, 'creation' | 'components' | 'existing_repo'>,
): boolean {
  const repos = flow.components?.length ? flow.components.map((c) => c.repo) : [flow.existing_repo];
  return repos.some((repo) => resolveCreation(process, flow, repo) !== 'none');
}

/**
 * Los ids de lo que no tiene ticket. La forma del id manda una vez creado: un cambio de
 * configuración no mueve una épica ni una historia. Sin `:`, para no interferir con
 * `flow_id::external_id`.
 */
const LOCAL_PREFIX = 'local-';
export const isLocalId = (externalId: string): boolean => externalId.startsWith(LOCAL_PREFIX);
export const localEpicId = (slug: string): string => `${LOCAL_PREFIX}${slug}-epic`;
export const localStoryId = (slug: string, n: number): string => `${LOCAL_PREFIX}${slug}-${n}`;
/** Cumple el esquema de URL y el panel no la muestra como link porque no es http. */
export const localUrl = (externalId: string): string => `sdlc:${externalId}`;
