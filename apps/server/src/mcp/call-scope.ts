import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Datos que la resolución de un flow deja para el borde de la llamada (trazas, logs), sin
 * que las tools los pasen a mano: `resolveFlowForCtx` / `resolveStoryForCtx` los anotan y
 * los wrappers del registry los leen al terminar el handler.
 *
 * Sólo se anota después de pasar las guardas de acceso: un acceso denegado no deja nada,
 * así que ni la traza ni el log pueden revelar el destino a quien no es miembro.
 */
export interface CallScope {
  /** Workspace del flow resuelto (`flow.project`), no el que dice el id. */
  workspaceId?: string;
  /** Flow archivado cuya escritura se rechazó. */
  archivedWriteRejected?: string;
}

const storage = new AsyncLocalStorage<CallScope>();

/** Corre `fn` dentro de un scope; si ya hay uno (wrapper exterior), lo reutiliza. */
export function withCallScope<T>(fn: (scope: CallScope) => Promise<T>): Promise<T> {
  const existing = storage.getStore();
  return existing ? fn(existing) : storage.run({}, () => fn(storage.getStore()!));
}

/** Anota en el scope de la llamada en curso; fuera de un scope no hace nada. */
export function noteCallScope(patch: CallScope): void {
  const s = storage.getStore();
  if (s) Object.assign(s, patch);
}
