import type { FlowStatus } from '@sdlc/core';
import type { GateAggregates, GateStore } from '../gate/types.js';
import type { FlowStore } from '../state/store.js';
import { computeCycleMetrics, initiativeLabel, type CycleMetrics } from './cycle.js';

/** Rango pedido, en días (YYYY-MM-DD, UTC); `to` inclusive. */
export interface MetricsQuery {
  from: string;
  to: string;
  initiative_type?: string;
}

/** Rango semiabierto [from, to) en ISO, para las consultas. */
export interface MetricsRange {
  from: string;
  to: string;
}

/** Corridas de evals por versión del catálogo y destino (historia #424). */
export interface EvalSummary {
  catalog_version: string;
  target: string;
  runs: number;
  last_pass_rate: number;
  last_run_at: string;
}

export const MAX_RANGE_DAYS = 180;
const DEFAULT_DAYS = 30;
const DAY_MS = 86_400_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

function parseDay(v: string): number | undefined {
  if (!DATE_RE.test(v)) return undefined;
  const ms = Date.parse(`${v}T00:00:00.000Z`);
  // Date.parse normaliza algunas fechas inexistentes (2026-02-31): se rechazan comparando.
  return Number.isNaN(ms) || day(ms) !== v ? undefined : ms;
}

export function parseMetricsQuery(
  raw: Record<string, unknown>,
  now: Date,
): { ok: true; query: MetricsQuery } | { ok: false; error: string } {
  const str = (k: string): string | undefined =>
    typeof raw[k] === 'string' ? (raw[k] as string) : undefined;
  const toStr = str('to') ?? day(now.getTime());
  const to = parseDay(toStr);
  if (to === undefined) {
    return { ok: false, error: `"to" must be a valid date YYYY-MM-DD, got "${toStr}"` };
  }
  const fromStr = str('from') ?? day(to - DEFAULT_DAYS * DAY_MS);
  const from = parseDay(fromStr);
  if (from === undefined) {
    return { ok: false, error: `"from" must be a valid date YYYY-MM-DD, got "${fromStr}"` };
  }
  if (from > to) return { ok: false, error: '"from" must be on or before "to"' };
  if ((to - from) / DAY_MS > MAX_RANGE_DAYS) {
    return {
      ok: false,
      error: `range too large: at most ${MAX_RANGE_DAYS} days between "from" and "to"`,
    };
  }
  const it = str('initiative_type');
  return { ok: true, query: { from: fromStr, to: toStr, ...(it ? { initiative_type: it } : {}) } };
}

export interface WorkspaceMetrics extends CycleMetrics {
  period: { from: string; to: string };
  flows: { started: number; merged: number; aborted: number; open: number };
  gate: GateAggregates;
  evals: EvalSummary[];
}

const EMPTY_GATE: GateAggregates = { by_repo: [], by_reason: [], bypasses: [] };

export async function buildWorkspaceMetrics(args: {
  flowStore: FlowStore;
  gateStore: GateStore | undefined;
  /** Corridas de evals (`eval_runs`, historia #424). Sin él, `[]`. */
  evalsSummary:
    | ((tenantId: string, workspaceId: string, range: MetricsRange) => Promise<EvalSummary[]>)
    | undefined;
  tenantId: string;
  workspaceId: string;
  query: MetricsQuery;
}): Promise<{ metrics: WorkspaceMetrics; events: number }> {
  const { query } = args;
  const range: MetricsRange = {
    from: `${query.from}T00:00:00.000Z`,
    to: new Date(Date.parse(`${query.to}T00:00:00.000Z`) + DAY_MS).toISOString(),
  };
  const [rows, gate, evals] = await Promise.all([
    args.flowStore.listFlowsWithEvents(args.tenantId, args.workspaceId, range),
    args.gateStore?.aggregateEvents(args.tenantId, args.workspaceId, range) ??
      Promise.resolve(EMPTY_GATE),
    args.evalsSummary?.(args.tenantId, args.workspaceId, range) ??
      Promise.resolve([] as EvalSummary[]),
  ]);

  const selected = query.initiative_type
    ? rows.filter((r) => initiativeLabel(r.flow) === query.initiative_type)
    : rows;
  const count = (s: FlowStatus): number => selected.filter((r) => r.flow.status === s).length;
  const merged = count('merged');
  const aborted = count('aborted');
  const cycle = computeCycleMetrics(
    selected.map((r) => ({
      flow_id: r.flow.flow_id,
      initiative_type: r.flow.initiative_type,
      origin: r.flow.origin,
      status: r.flow.status,
      events: r.events,
    })),
  );
  return {
    events: selected.reduce((n, r) => n + r.events.length, 0),
    metrics: {
      period: { from: query.from, to: query.to },
      flows: { started: selected.length, merged, aborted, open: selected.length - merged - aborted },
      phases: cycle.phases,
      approvals: cycle.approvals,
      first_pass: cycle.first_pass,
      rework: cycle.rework,
      gate,
      evals,
    },
  };
}
