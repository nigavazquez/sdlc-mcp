import { readFileSync } from 'node:fs';
import type { FlowEvent } from '@sdlc/core';
import { describe, expect, it } from 'vitest';
import { computeCycleMetrics, percentile, type CycleFlowInput } from '../src/metrics/cycle.js';

/**
 * Historia #418: cálculo de las métricas del ciclo desde los eventos. Módulo puro:
 * el seam es `computeCycleMetrics(flows)`, sin store ni reloj.
 */

const T0 = Date.parse('2026-12-01T10:00:00Z');
const at = (secs: number): string => new Date(T0 + secs * 1000).toISOString();

function ev(type: string, secs: number, payload: Record<string, unknown> = {}): FlowEvent {
  return { flow_id: 'f', type: type as FlowEvent['type'], actor: 'x', payload, ts: at(secs) };
}

function flow(
  id: string,
  events: FlowEvent[],
  extra: Partial<CycleFlowInput> = {},
): CycleFlowInput {
  return { flow_id: id, events, ...extra };
}

const phase = (m: ReturnType<typeof computeCycleMetrics>, p: string, t: string) =>
  m.phases.find((x) => x.phase === p && x.initiative_type === t);

describe('fases: inicio y fin de la tabla del RFC', () => {
  const feature = flow(
    'feat',
    [
      ev('flow.started', 0),
      ev('prd.submitted', 100),
      ev('prd.submitted', 150), // reenvío: el fin de prd es el primero
      ev('approval.granted', 400, { artifact: 'prd', sha256: 'a' }),
      ev('rfc.submitted', 1000),
      ev('approval.granted', 1600, { artifact: 'rfc', sha256: 'b' }),
      ev('stories.created', 2000),
      ev('story.claimed', 2100, { story_id: 's1' }),
      ev('progress.reported', 2200, { story_id: 's1', status: 'in_progress' }),
      ev('progress.reported', 2400, { story_id: 's1', status: 'in_review' }),
      ev('review.requested', 2450, { story_id: 's1' }),
      ev('qa.results.submitted', 2700, { story_id: 's1', verdict: 'passed' }),
      ev('review.outcome.submitted', 2800, { story_id: 's1', outcome: 'approved' }),
    ],
    { initiative_type: 'feature' },
  );
  const fix = flow(
    'fix',
    [
      ev('flow.started', 0),
      ev('change_note.submitted', 60),
      ev('story.claimed', 70, { story_id: 's1' }),
      ev('progress.reported', 170, { story_id: 's1', status: 'in_review' }),
      ev('qa.results.submitted', 230, { story_id: 's1', verdict: 'passed' }),
      ev('review.requested', 240, { story_id: 's1' }),
      ev('review.outcome.submitted', 300, { story_id: 's1', outcome: 'approved' }),
    ],
    { initiative_type: 'fix' },
  );
  const improvement = flow('imp', [ev('flow.started', 0), ev('change_note.submitted', 90)], {
    initiative_type: 'improvement',
  });
  const ticket = flow('tk', [ev('flow.started', 0), ev('backlog.criteria.confirmed', 500)], {
    initiative_type: 'feature',
    origin: 'ticket',
  });
  const m = computeCycleMetrics([feature, fix, improvement, ticket]);

  it('flow feature: prd, rfc, shaping, implementación, qa, review y total', () => {
    expect(phase(m, 'prd', 'feature')).toMatchObject({ n: 1, p50_s: 100 });
    expect(phase(m, 'rfc', 'feature')).toMatchObject({ n: 1, p50_s: 600 }); // 400 -> 1000
    expect(phase(m, 'shaping', 'feature')).toMatchObject({ n: 1, p50_s: 400 }); // 1600 -> 2000
    expect(phase(m, 'implementation', 'feature')).toMatchObject({ n: 1, p50_s: 300 }); // 2100 -> 2400
    expect(phase(m, 'qa', 'feature')).toMatchObject({ n: 1, p50_s: 300 }); // 2400 -> 2700
    expect(phase(m, 'review', 'feature')).toMatchObject({ n: 1, p50_s: 350 }); // 2450 -> 2800
    expect(phase(m, 'total', 'feature')).toMatchObject({ n: 1, p50_s: 2800 });
  });

  it('flow fix: usa la nota de cambio y no tiene prd/rfc/shaping', () => {
    expect(phase(m, 'change_note', 'fix')).toMatchObject({ n: 1, p50_s: 60 });
    expect(phase(m, 'prd', 'fix')).toBeUndefined();
    expect(phase(m, 'rfc', 'fix')).toBeUndefined();
    expect(phase(m, 'total', 'fix')).toMatchObject({ n: 1, p50_s: 300 });
    expect(phase(m, 'qa', 'fix')).toMatchObject({ p50_s: 60 });
    expect(phase(m, 'review', 'fix')).toMatchObject({ p50_s: 60 });
  });

  it('flow improvement y de ticket: change_note y spec, agrupados por tipo', () => {
    expect(phase(m, 'change_note', 'improvement')).toMatchObject({ n: 1, p50_s: 90 });
    expect(phase(m, 'spec', 'ticket')).toMatchObject({ n: 1, p50_s: 500 });
    expect(phase(m, 'spec', 'feature')).toBeUndefined();
  });

  it('spec no sale en flows estándar aunque tengan backlog.criteria.confirmed', () => {
    const feat = computeCycleMetrics([
      flow('f2', [ev('flow.started', 0), ev('backlog.criteria.confirmed', 300)], {
        initiative_type: 'feature',
      }),
    ]);
    expect(feat.phases.filter((p) => p.phase === 'spec')).toEqual([]);
  });

  it('total sólo cuenta flows cerrados', () => {
    const evs = [
      ev('flow.started', 0),
      ev('story.claimed', 10, { story_id: 's1' }),
      ev('story.claimed', 11, { story_id: 's2' }),
      ev('review.outcome.submitted', 100, { story_id: 's1', outcome: 'approved' }),
    ];
    const abierto = computeCycleMetrics([flow('a', evs, { initiative_type: 'fix' })]);
    expect(phase(abierto, 'total', 'fix')).toBeUndefined();
    const merged = computeCycleMetrics([
      flow('a', evs, { initiative_type: 'fix', status: 'merged' }),
    ]);
    expect(phase(merged, 'total', 'fix')).toMatchObject({ n: 1, p50_s: 100 });
    const todas = computeCycleMetrics([
      flow(
        'b',
        [...evs, ev('review.outcome.submitted', 200, { story_id: 's2', outcome: 'approved' })],
        {
          initiative_type: 'fix',
        },
      ),
    ]);
    expect(phase(todas, 'total', 'fix')).toMatchObject({ n: 1, p50_s: 200 });
  });

  it('con status, sólo merged cierra: 1 de 3 historias aprobadas en impl_in_review o aborted no cuenta total', () => {
    const evs = [
      ev('flow.started', 0),
      ev('story.claimed', 10, { story_id: 's1' }),
      ev('story.claimed', 11, { story_id: 's2' }),
      ev('story.claimed', 12, { story_id: 's3' }),
      ev('review.outcome.submitted', 100, { story_id: 's1', outcome: 'approved' }),
    ];
    for (const status of ['impl_in_review', 'aborted']) {
      const m = computeCycleMetrics([flow('a', evs, { initiative_type: 'fix', status })]);
      expect(phase(m, 'total', 'fix')).toBeUndefined();
    }
    // Con status que no es merged no se infiere de los eventos, aunque todas estén aprobadas.
    const todas = [
      ...evs,
      ev('review.outcome.submitted', 200, { story_id: 's2', outcome: 'approved' }),
      ev('review.outcome.submitted', 300, { story_id: 's3', outcome: 'approved' }),
    ];
    const enRevision = computeCycleMetrics([
      flow('b', todas, { initiative_type: 'fix', status: 'impl_in_review' }),
    ]);
    expect(phase(enRevision, 'total', 'fix')).toBeUndefined();
    const sinStatus = computeCycleMetrics([flow('c', todas, { initiative_type: 'fix' })]);
    expect(phase(sinStatus, 'total', 'fix')).toMatchObject({ n: 1, p50_s: 300 });
  });

  it('una fase sin evento de fin no se cuenta', () => {
    expect(phase(m, 'total', 'improvement')).toBeUndefined(); // sin review aprobado
    expect(phase(m, 'total', 'ticket')).toBeUndefined();
    const sinFin = computeCycleMetrics([
      flow(
        'x',
        [
          ev('flow.started', 0),
          ev('story.claimed', 5, { story_id: 's1' }),
          ev('progress.reported', 9, { story_id: 's1', status: 'in_progress' }),
          ev('review.requested', 20, { story_id: 's1' }),
          ev('review.outcome.submitted', 30, { story_id: 's1', outcome: 'changes_requested' }),
        ],
        { initiative_type: 'fix' },
      ),
    ]);
    expect(sinFin.phases).toEqual([]);
  });

  it('rfc sin aprobación del PRD arranca en el primer prd.submitted', () => {
    const r = computeCycleMetrics([
      flow('x', [ev('flow.started', 0), ev('prd.submitted', 50), ev('rfc.submitted', 80)], {
        initiative_type: 'feature',
      }),
    ]);
    expect(phase(r, 'rfc', 'feature')).toMatchObject({ p50_s: 30 });
  });

  it('p50 y p90 con interpolación lineal', () => {
    expect(percentile([10, 20, 30, 40], 0.5)).toBe(25);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9)).toBeCloseTo(9.1);
    expect(percentile([], 0.5)).toBe(0);
  });
});

describe('esperas de aprobación', () => {
  it('empareja cada pedido sólo con la firma del mismo sha256 y cuenta las invalidadas', () => {
    const m = computeCycleMetrics([
      flow('a', [
        ev('approval.requested', 0, { artifact: 'rfc', sha256: 'v1' }),
        ev('approval.invalidated', 50, { artifact: 'rfc', sha256: 'v1' }),
        ev('approval.requested', 100, { artifact: 'rfc', sha256: 'v2' }),
        ev('approval.granted', 700, { artifact: 'rfc', sha256: 'v2' }),
        // una firma de otro sha256 no cierra el pedido de v3
        ev('approval.requested', 800, { artifact: 'rfc', sha256: 'v3' }),
        ev('approval.granted', 900, { artifact: 'rfc', sha256: 'otro' }),
      ]),
    ]);
    const rfc = m.approvals.find((a) => a.artifact === 'rfc');
    expect(rfc).toMatchObject({ requested: 3, granted: 2, invalidated: 1, waits: 1, p50_s: 600 });
  });

  it('un pedido reenviado con el mismo sha cuenta una vez y espera desde el primero', () => {
    const m = computeCycleMetrics([
      flow('a', [
        ev('approval.requested', 0, { artifact: 'prd', sha256: 'v1' }),
        ev('approval.requested', 60, { artifact: 'prd', sha256: 'v1' }),
        ev('approval.granted', 300, { artifact: 'prd', sha256: 'v1' }),
      ]),
    ]);
    expect(m.approvals[0]).toMatchObject({ artifact: 'prd', requested: 1, granted: 1, p50_s: 300 });
  });

  it('no mezcla artefactos ni flows con el mismo sha256', () => {
    const m = computeCycleMetrics([
      flow('a', [ev('approval.requested', 0, { artifact: 'prd', sha256: 's' })]),
      flow('b', [ev('approval.granted', 100, { artifact: 'prd', sha256: 's' })]),
    ]);
    expect(m.approvals[0]).toMatchObject({ requested: 1, granted: 1, waits: 0, p50_s: 0 });
  });
});

describe('primera pasada y retrabajo', () => {
  const m = computeCycleMetrics([
    flow('a', [
      // s1: QA falla y después pasa; review pide cambios y después aprueba
      ev('qa.results.submitted', 10, { story_id: 's1', verdict: 'blocked' }),
      ev('qa.results.submitted', 20, { story_id: 's1', verdict: 'passed' }),
      ev('review.outcome.submitted', 30, { story_id: 's1', outcome: 'changes_requested' }),
      ev('review.outcome.submitted', 40, { story_id: 's1', outcome: 'approved' }),
      // s2: todo a la primera
      ev('qa.results.submitted', 50, { story_id: 's2', verdict: 'passed' }),
      ev('review.outcome.submitted', 60, { story_id: 's2', outcome: 'approved' }),
      // s3: se descarta
      ev('story.discarded', 70, { story_id: 's3' }),
      ev('story.discarded', 71, { story_id: 's3' }),
    ]),
    // mismo story_id en otro flow: es otra historia
    flow('b', [
      ev('qa.results.submitted', 5, { story_id: 's1', verdict: 'passed' }),
      ev('review.outcome.submitted', 6, { story_id: 's1', outcome: 'approved' }),
    ]),
  ]);

  it('la primera pasada cuenta sólo el primer veredicto de cada historia', () => {
    expect(m.first_pass.qa).toEqual({ stories: 3, passed: 2 });
    expect(m.first_pass.review).toEqual({ stories: 3, approved: 2 });
  });

  it('el retrabajo suma QA fallido, changes_requested e historias descartadas', () => {
    expect(m.rework).toEqual({ qa_failed_rounds: 1, changes_requested: 1, stories_discarded: 1 });
  });
});

describe('baselines con los eventos anonimizados del workspace sdlc-mcp al 2026-12-09', () => {
  const flows = JSON.parse(
    readFileSync(new URL('./fixtures/metrics-cycle-baseline.json', import.meta.url), 'utf8'),
  ) as Array<{
    flow_id: string;
    initiative_type?: string;
    origin?: string;
    events: Array<Omit<FlowEvent, 'flow_id' | 'actor'>>;
  }>;
  const m = computeCycleMetrics(
    flows.map((f) => ({
      ...f,
      events: f.events.map((e) => ({ ...e, flow_id: f.flow_id, actor: 'anon' })) as FlowEvent[],
    })),
  );

  it('espera mediana de RFC: 23,7 min como en el PRD', () => {
    const rfc = m.approvals.find((a) => a.artifact === 'rfc');
    expect(rfc).toBeDefined();
    expect(Math.abs((rfc as { p50_s: number }).p50_s / 60 - 23.7) / 23.7).toBeLessThanOrEqual(0.01);
  });

  // El PRD midió QA 157/162 y review 143/160 con corte 2026-12-09 15:00 UTC sobre todos los
  // workspaces. Con ese mismo corte este módulo da 158/163 y 143/160, igual que el SQL y dentro
  // del 1 % del PRD; este fixture trae sólo sdlc-mcp y fija lo que el cálculo da ahí.
  it('primera pasada sobre sdlc-mcp', () => {
    expect(m.first_pass.qa).toEqual({ stories: 150, passed: 144 });
    expect(m.first_pass.review).toEqual({ stories: 150, approved: 132 });
  });

  it('retrabajo sobre sdlc-mcp', () => {
    expect(m.rework).toEqual({ qa_failed_rounds: 13, changes_requested: 20, stories_discarded: 2 });
  });
});
