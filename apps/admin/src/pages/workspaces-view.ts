import type { FlowSummary, WorkspaceSummary } from '../api';

export type MissingKey = WorkspaceSummary['missing_config'][number];

/** Nombres legibles de lo que puede faltar configurar (texto local: copy.ts no los tiene). */
export const MISSING_LABEL: Record<MissingKey, string> = {
  task_system: 'tareas',
  doc_store: 'documentos',
  pr_provider: 'pull requests',
};

export function missingNames(missing: MissingKey[]): string[] {
  return missing.map((k) => MISSING_LABEL[k] ?? k);
}

export type ConfigState =
  | { kind: 'complete' }
  | { kind: 'partial'; text: string }
  | { kind: 'none' };

export function configState(missing: MissingKey[]): ConfigState {
  if (missing.length === 0) return { kind: 'complete' };
  if (missing.length >= 3) return { kind: 'none' };
  return { kind: 'partial', text: `Falta ${missingNames(missing).join(', ')}` };
}

export type FlowFilter = 'active' | 'done' | 'aborted';

export const FILTERS: Array<{ id: FlowFilter; label: string }> = [
  { id: 'active', label: 'Activos' },
  { id: 'done', label: 'Terminados' },
  { id: 'aborted', label: 'Cancelados' },
];

export const isActive = (f: { status: string }): boolean =>
  f.status !== 'merged' && f.status !== 'aborted';

export function matchesFilter(f: { status: string }, filter: FlowFilter): boolean {
  if (filter === 'active') return isActive(f);
  if (filter === 'done') return f.status === 'merged';
  return f.status === 'aborted';
}

/** Activos primero; dentro de cada grupo, el más reciente arriba. */
export function sortFlows(flows: FlowSummary[]): FlowSummary[] {
  return [...flows].sort(
    (a, b) => Number(isActive(b)) - Number(isActive(a)) || b.updated_at.localeCompare(a.updated_at),
  );
}

export interface CreateErrors {
  id?: string;
  name?: string;
  general?: string;
}

/** Errores del alta de workspace: 409 e issues van junto al campo; el resto, un mensaje general. */
export function createErrors(
  err: { status: number; message: string; issues?: unknown } | null,
  singular = 'workspace',
): CreateErrors {
  if (!err) return { general: 'No se pudo crear. Revisá la conexión y probá de nuevo.' };
  if (err.status === 409)
    return { id: `Ya existe un ${singular} con ese identificador. Probá con otro.` };
  const out: CreateErrors = {};
  if (Array.isArray(err.issues)) {
    for (const i of err.issues as Array<{ path?: unknown[]; message?: string }>) {
      const key = i.path?.[0];
      if (key === 'workspace_id') out.id ??= i.message ?? 'Identificador no válido.';
      else if (key === 'name') out.name ??= i.message ?? 'Nombre no válido.';
    }
  }
  if (!out.id && !out.name) out.general = err.message;
  return out;
}

export const DETAIL_STATUSES = ['backlog_ready', 'impl_in_review'];

export const FLOW_DETAIL_CAP = 20;

/**
 * De qué flows pedir el detalle (para contar historias en revisión): sólo los activos en
 * backlog_ready o impl_in_review (backlog_ready ya puede tener historias en revisión), los `cap` más recientes. `truncated` avisa si quedaron flows afuera.
 */
export function flowsToDetail(
  flows: FlowSummary[],
  cap = FLOW_DETAIL_CAP,
): { ids: string[]; truncated: boolean } {
  const impl = flows
    .filter((f) => DETAIL_STATUSES.includes(f.status))
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  return { ids: impl.slice(0, cap).map((f) => f.flow_id), truncated: impl.length > cap };
}
