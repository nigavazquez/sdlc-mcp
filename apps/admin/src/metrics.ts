/** Lógica pura de la tab Métricas: contrato de la API, filtros en la URL y formato. */

export interface PhaseStat {
  phase: string;
  initiative_type: string;
  n: number;
  p50_s: number;
  p90_s: number;
  total?: number;
}

export interface ApprovalStat {
  artifact: string;
  requested: number;
  granted: number;
  invalidated: number;
  waits?: number;
  p50_s: number;
  p90_s: number;
}

export interface GateRepoRow {
  repo: string;
  commit_allowed: number;
  commit_blocked: number;
  edit_blocked: number;
  protected_blocked: number;
  release_allowed: number;
  release_blocked: number;
  ref_allowed: number;
  ref_blocked: number;
  ref_unattended: number;
  audit_unrecorded: number;
}

export interface WorkspaceMetrics {
  period: { from: string; to: string };
  flows: { started: number; merged: number; aborted: number; open: number };
  phases: PhaseStat[];
  approvals: ApprovalStat[];
  first_pass: { qa: { stories: number; passed: number }; review: { stories: number; approved: number } };
  rework: { qa_failed_rounds: number; changes_requested: number; stories_discarded: number };
  gate: {
    by_repo: GateRepoRow[];
    by_reason: Array<{ reason: string; n: number }>;
    bypasses: Array<{ user: string; reason: string; created_at: string }>;
  };
  evals: Array<{ catalog_version: string; target: string; runs: number; last_pass_rate: number; last_run_at: string }>;
}

export const PERIOD_DAYS = [7, 30, 90] as const;
export const DEFAULT_DAYS = 30;
const DAY_MS = 86_400_000;

export interface MetricsFilters {
  days: number;
  initiative: string;
}

/** Lee los filtros del query del hash; lo inválido cae al default. */
export function filtersFromParams(p: URLSearchParams): MetricsFilters {
  const d = Number(p.get('days'));
  return {
    days: (PERIOD_DAYS as readonly number[]).includes(d) ? d : DEFAULT_DAYS,
    initiative: p.get('initiative') ?? '',
  };
}

/** Pone los filtros en los params sin tocar los demás (p. ej. `tab`). Los defaults no ensucian la URL. */
export function paramsWithFilters(p: URLSearchParams, f: MetricsFilters): URLSearchParams {
  const next = new URLSearchParams(p);
  if (f.days === DEFAULT_DAYS) next.delete('days');
  else next.set('days', String(f.days));
  if (f.initiative) next.set('initiative', f.initiative);
  else next.delete('initiative');
  return next;
}

/** Path de la API: `to` es hoy (UTC), `from` hace `days` días. */
export function metricsPath(workspaceId: string, f: MetricsFilters, now: Date = new Date()): string {
  const to = now.toISOString().slice(0, 10);
  const from = new Date(Date.parse(`${to}T00:00:00.000Z`) - f.days * DAY_MS).toISOString().slice(0, 10);
  const q = new URLSearchParams({ from, to });
  if (f.initiative) q.set('initiative_type', f.initiative);
  return `/admin/api/workspaces/${workspaceId}/metrics?${q.toString()}`;
}

export function formatDuration(s: number): string {
  if (!Number.isFinite(s) || s <= 0) return '0s';
  if (s < 60) return `${Math.round(s)}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86_400) return `${Math.round((s / 3600) * 10) / 10}h`;
  return `${Math.round((s / 86_400) * 10) / 10}d`;
}

/** Ancho (0-100) de una barra respecto del máximo de la tabla. */
export function barPct(value: number, max: number): number {
  if (!(max > 0) || !(value > 0)) return 0;
  return Math.min(100, Math.round((value / max) * 100));
}

export function ratio(part: number, whole: number): string {
  return whole > 0 ? `${Math.round((part / whole) * 100)}% (${part}/${whole})` : '—';
}

export function isEmptyMetrics(m: WorkspaceMetrics): boolean {
  return m.flows.started === 0;
}

/** Tipos de iniciativa presentes en las fases, para el selector. */
export function initiativeOptions(m: WorkspaceMetrics | null, selected: string): string[] {
  const set = new Set(m?.phases.map((p) => p.initiative_type) ?? []);
  if (selected) set.add(selected);
  return [...set].sort();
}

/** Con ?initiative= las opciones salen de una consulta sin filtro, y sólo la primera vez. */
export function needsOptionsQuery(initiative: string, alreadyRequested: boolean): boolean {
  return initiative !== '' && !alreadyRequested;
}

/** Mensaje para el error de la API; 404 es el flag ADMIN_METRICS_ENABLED=false. */
export function metricsErrorCopy(status: number | undefined, message: string): { disabled: boolean; text: string } {
  if (status === 404) return { disabled: true, text: 'Métricas deshabilitadas en este servidor.' };
  return { disabled: false, text: `No se pudieron cargar las métricas: ${message}` };
}
