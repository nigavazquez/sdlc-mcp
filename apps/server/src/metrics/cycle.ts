import type { FlowEvent } from '@sdlc/core';

/**
 * Métricas del ciclo calculadas desde los eventos del flow (RFC playbook-metricas-evals-puertas,
 * "Definición de las fases"). Módulo puro: sin I/O, sin reloj.
 *
 * `spec` se calcula sólo para flows de origen ticket y `total` sólo para flows cerrados
 * (ver `isClosed`).
 *
 * Una fase sin evento de fin no se cuenta. Una fase con fin anterior al inicio tampoco
 * (datos incoherentes, no un tiempo negativo).
 */

export interface CycleFlowInput {
  flow_id: string;
  initiative_type?: string | undefined;
  /** `ticket` agrupa aparte: son los flows que arrancan desde un ticket externo. */
  origin?: string | undefined;
  /** Estado del flow, si el llamador lo tiene: sólo `merged` lo da por cerrado. */
  status?: string | undefined;
  events: FlowEvent[];
}

export type CyclePhase =
  | 'prd'
  | 'rfc'
  | 'shaping'
  | 'change_note'
  | 'spec'
  | 'implementation'
  | 'qa'
  | 'review'
  | 'total';

export interface PhaseStat {
  phase: CyclePhase;
  initiative_type: string;
  n: number;
  p50_s: number;
  p90_s: number;
}

export interface ApprovalStat {
  artifact: string;
  requested: number;
  granted: number;
  invalidated: number;
  /** Esperas de los pedidos emparejados por sha256. Sin pares, 0. */
  waits: number;
  p50_s: number;
  p90_s: number;
}

export interface CycleMetrics {
  phases: PhaseStat[];
  approvals: ApprovalStat[];
  first_pass: {
    qa: { stories: number; passed: number };
    review: { stories: number; approved: number };
  };
  rework: { qa_failed_rounds: number; changes_requested: number; stories_discarded: number };
}

const ms = (e: FlowEvent): number => Date.parse(e.ts);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** Percentil con interpolación lineal sobre valores ya ordenados. */
export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const a = sorted[lo] as number;
  const b = sorted[hi] as number;
  return a + (b - a) * (idx - lo);
}

function stats(values: number[]): { n: number; p50_s: number; p90_s: number } {
  const s = [...values].sort((a, b) => a - b);
  return { n: s.length, p50_s: percentile(s, 0.5), p90_s: percentile(s, 0.9) };
}

/** Etiqueta con la que se agrupa un flow: `ticket` si arrancó desde un ticket. */
export function initiativeLabel(f: Pick<CycleFlowInput, 'initiative_type' | 'origin'>): string {
  if (f.origin === 'ticket') return 'ticket';
  return f.initiative_type ?? 'unknown';
}

function last(events: FlowEvent[], pred: (e: FlowEvent) => boolean): FlowEvent | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i] as FlowEvent;
    if (pred(e)) return e;
  }
  return undefined;
}

const ofType = (t: string) => (e: FlowEvent) => e.type === t;

/** Duraciones en segundos de las fases de un flow y de sus historias. */
function flowPhases(
  events: FlowEvent[],
  opts: { ticket: boolean; closed: boolean },
): Array<[CyclePhase, number, FlowEvent]> {
  const out: Array<[CyclePhase, number, FlowEvent]> = [];
  const add = (
    phase: CyclePhase,
    start: FlowEvent | undefined,
    end: FlowEvent | undefined,
  ): void => {
    if (!start || !end) return;
    const d = ms(end) - ms(start);
    if (Number.isNaN(d) || d < 0) return;
    out.push([phase, d / 1000, end]);
  };

  const started = events.find(ofType('flow.started'));
  const prd = events.find(ofType('prd.submitted'));
  const rfc = events.find(ofType('rfc.submitted'));
  const grantedOf = (artifact: string) =>
    events.find((e) => e.type === 'approval.granted' && e.payload.artifact === artifact);

  add('prd', started, prd);
  add('rfc', grantedOf('prd') ?? prd, rfc);
  add('shaping', grantedOf('rfc') ?? rfc, events.find(ofType('stories.created')));
  add('change_note', started, events.find(ofType('change_note.submitted')));
  // `spec` sólo existe en flows de ticket; en los estándar el mismo evento sale al aprobar criterios.
  if (opts.ticket) add('spec', started, events.find(ofType('backlog.criteria.confirmed')));

  const storyIds = new Set<string>();
  for (const e of events) {
    const id = str(e.payload.story_id);
    if (id) storyIds.add(id);
  }
  for (const id of storyIds) {
    const mine = events.filter((e) => e.payload.story_id === id);
    const claimed = mine.find(ofType('story.claimed'));
    const inReview = mine.find(
      (e) => e.type === 'progress.reported' && e.payload.status === 'in_review',
    );
    add('implementation', claimed, inReview);
    add(
      'qa',
      inReview,
      mine.find((e) => e.type === 'qa.results.submitted' && e.payload.verdict === 'passed'),
    );
    add(
      'review',
      mine.find(ofType('review.requested')),
      mine.find((e) => e.type === 'review.outcome.submitted' && e.payload.outcome === 'approved'),
    );
  }

  if (opts.closed)
    add(
      'total',
      started,
      last(
        events,
        (e) => e.type === 'review.outcome.submitted' && e.payload.outcome === 'approved',
      ),
    );
  return out;
}

/**
 * Si el llamador pasa `status`, el flow está cerrado sólo si es `merged`: un `aborted` o un
 * `impl_in_review` con historias aprobadas a medias no cuenta. Sin `status`, se infiere de los
 * eventos: todas las historias (menos las descartadas) con un review aprobado.
 * `total` sólo cuenta flows cerrados.
 */
function isClosed(flow: CycleFlowInput, events: FlowEvent[]): boolean {
  if (flow.status !== undefined) return flow.status === 'merged';
  const ids = new Set<string>();
  const discarded = new Set<string>();
  const approved = new Set<string>();
  for (const e of events) {
    const id = str(e.payload.story_id);
    if (!id) continue;
    ids.add(id);
    if (e.type === 'story.discarded') discarded.add(id);
    if (e.type === 'review.outcome.submitted' && e.payload.outcome === 'approved') approved.add(id);
  }
  const open = [...ids].filter((id) => !discarded.has(id));
  return open.length > 0 && open.every((id) => approved.has(id));
}

const PHASE_ORDER: CyclePhase[] = [
  'prd',
  'rfc',
  'shaping',
  'change_note',
  'spec',
  'implementation',
  'qa',
  'review',
  'total',
];

export function computeCycleMetrics(flows: CycleFlowInput[]): CycleMetrics {
  const phaseValues = new Map<string, number[]>();
  const approvals = new Map<
    string,
    { requested: number; granted: number; invalidated: number; waits: number[] }
  >();
  const approvalOf = (artifact: string) => {
    let a = approvals.get(artifact);
    if (!a) {
      a = { requested: 0, granted: 0, invalidated: 0, waits: [] };
      approvals.set(artifact, a);
    }
    return a;
  };
  const qaPass = { stories: 0, passed: 0 };
  const reviewPass = { stories: 0, approved: 0 };
  const rework = { qa_failed_rounds: 0, changes_requested: 0, stories_discarded: 0 };

  for (const flow of flows) {
    const events = [...flow.events].sort((a, b) => ms(a) - ms(b));
    const label = initiativeLabel(flow);

    for (const [phase, secs] of flowPhases(events, {
      ticket: flow.origin === 'ticket',
      closed: isClosed(flow, events),
    })) {
      const key = `${phase}\u0000${label}`;
      const arr = phaseValues.get(key) ?? [];
      arr.push(secs);
      phaseValues.set(key, arr);
    }

    // Aprobaciones: cada pedido (artefacto + sha256) se empareja sólo con la firma del mismo sha256.
    const requestedAt = new Map<string, number>();
    const grantedKeys = new Set<string>();
    for (const e of events) {
      const artifact = str(e.payload.artifact);
      const sha = str(e.payload.sha256);
      if (!artifact) continue;
      const key = `${artifact}\u0000${sha ?? ''}`;
      if (e.type === 'approval.requested') {
        if (!requestedAt.has(key)) {
          requestedAt.set(key, ms(e));
          approvalOf(artifact).requested += 1;
        }
      } else if (e.type === 'approval.granted') {
        approvalOf(artifact).granted += 1;
        const req = requestedAt.get(key);
        if (req !== undefined && !grantedKeys.has(key) && ms(e) >= req) {
          grantedKeys.add(key);
          approvalOf(artifact).waits.push((ms(e) - req) / 1000);
        }
      } else if (e.type === 'approval.invalidated') {
        approvalOf(artifact).invalidated += 1;
      }
    }

    // Primera pasada: sólo el primer veredicto de cada historia.
    const qaSeen = new Set<string>();
    const reviewSeen = new Set<string>();
    const discarded = new Set<string>();
    for (const e of events) {
      const id = str(e.payload.story_id);
      if (e.type === 'qa.results.submitted') {
        // El veredicto real es passed|blocked: todo lo que no es passed es una ronda fallida.
        if (e.payload.verdict !== 'passed') rework.qa_failed_rounds += 1;
        if (id && !qaSeen.has(id)) {
          qaSeen.add(id);
          qaPass.stories += 1;
          if (e.payload.verdict === 'passed') qaPass.passed += 1;
        }
      } else if (e.type === 'review.outcome.submitted') {
        if (e.payload.outcome === 'changes_requested') rework.changes_requested += 1;
        if (id && !reviewSeen.has(id)) {
          reviewSeen.add(id);
          reviewPass.stories += 1;
          if (e.payload.outcome === 'approved') reviewPass.approved += 1;
        }
      } else if (e.type === 'story.discarded' && id && !discarded.has(id)) {
        discarded.add(id);
        rework.stories_discarded += 1;
      }
    }
  }

  const phases: PhaseStat[] = [];
  for (const [key, values] of phaseValues) {
    const [phase, initiative_type] = key.split('\u0000') as [CyclePhase, string];
    phases.push({ phase, initiative_type, ...stats(values) });
  }
  phases.sort(
    (a, b) =>
      PHASE_ORDER.indexOf(a.phase) - PHASE_ORDER.indexOf(b.phase) ||
      a.initiative_type.localeCompare(b.initiative_type),
  );

  const approvalStats: ApprovalStat[] = [...approvals.entries()]
    .map(([artifact, a]) => {
      const s = stats(a.waits);
      return {
        artifact,
        requested: a.requested,
        granted: a.granted,
        invalidated: a.invalidated,
        waits: s.n,
        p50_s: s.p50_s,
        p90_s: s.p90_s,
      };
    })
    .sort((a, b) => a.artifact.localeCompare(b.artifact));

  return {
    phases,
    approvals: approvalStats,
    first_pass: { qa: qaPass, review: reviewPass },
    rework,
  };
}

/**
 * Las fases que cierra un evento, con su duración en segundos. Es lo que registran los
 * histogramas `sdlc.phase.duration_seconds`: un valor por fase cerrada, con la misma cuenta
 * que `computeCycleMetrics`. `closing` es el evento recién guardado.
 */
export function phasesClosedBy(
  flow: CycleFlowInput,
  closing: FlowEvent,
): Array<{ phase: CyclePhase; initiative_type: string; seconds: number }> {
  const events = [...flow.events].sort((a, b) => ms(a) - ms(b));
  const label = initiativeLabel(flow);
  return flowPhases(events, { ticket: flow.origin === 'ticket', closed: isClosed(flow, events) })
    .filter(
      ([, , end]) =>
        end.type === closing.type &&
        end.ts === closing.ts &&
        end.payload.story_id === closing.payload.story_id,
    )
    .map(([phase, seconds]) => ({ phase, initiative_type: label, seconds }));
}
