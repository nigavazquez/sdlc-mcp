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
