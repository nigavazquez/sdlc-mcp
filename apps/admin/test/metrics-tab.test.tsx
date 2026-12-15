import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MetricsTables } from '../src/pages/Metrics';
import { needsOptionsQuery, type WorkspaceMetrics } from '../src/metrics';

const empty: WorkspaceMetrics = {
  period: { from: '2026-11-10', to: '2026-12-10' },
  flows: { started: 0, merged: 0, aborted: 0, open: 0 },
  phases: [],
  approvals: [],
  first_pass: { qa: { stories: 0, passed: 0 }, review: { stories: 0, approved: 0 } },
  rework: { qa_failed_rounds: 0, changes_requested: 0, stories_discarded: 0 },
  gate: {
    by_repo: [{ repo: 'org/repo', commit_allowed: 3, commit_blocked: 1, edit_blocked: 0, protected_blocked: 0, release_allowed: 0, release_blocked: 0, ref_allowed: 2, ref_blocked: 1, ref_unattended: 4, audit_unrecorded: 0 }],
    by_reason: [{ reason: 'no_lease', n: 1 }],
    bypasses: [{ user: 'a@x.com', reason: 'hotfix', created_at: '2026-12-01T00:00:00Z' }],
  },
  evals: [{ catalog_version: '0.23.0', target: 'claude', runs: 2, last_pass_rate: 0.9, last_run_at: '2026-12-02T00:00:00Z' }],
};

describe('MetricsTables', () => {
  it('con 0 flows iniciados avisa en Flows/Fases/Aprobaciones/Primera pasada y muestra gate, motivos, bypass y evals', () => {
    const html = renderToStaticMarkup(<MetricsTables m={empty} empty wsLabel="workspace" />);
    expect(html.match(/Sin flows en el período/g)?.length).toBe(4);
    expect(html).toContain('org/repo');
    expect(html).toContain('no_lease');
    expect(html).toContain('hotfix');
    expect(html).toContain('0.23.0');
    expect(html).toContain('no se filtran por tipo de iniciativa');
  });

  it('muestra los eventos del hook de git (permitidas / frenadas / sin marca) y los commits sin registrar', () => {
    const html = renderToStaticMarkup(<MetricsTables m={empty} empty wsLabel="workspace" />);
    expect(html).toContain('Ref de git permitida');
    expect(html).toContain('Ref de git frenada');
    expect(html).toContain('Ref de git sin marca de agente');
    expect(html).toContain('Commits sin registrar');
    expect(html).toContain('2 / 1 / 4');
  });

  it('la barra de una fase real no se escala contra la fila total', () => {
    const m: WorkspaceMetrics = {
      ...empty,
      flows: { started: 1, merged: 1, aborted: 0, open: 0 },
      phases: [
        { phase: 'qa', initiative_type: 'feature', n: 1, p50_s: 100, p90_s: 100 },
        { phase: 'total', initiative_type: 'feature', n: 1, p50_s: 10000, p90_s: 10000 },
      ],
    };
    const html = renderToStaticMarkup(<MetricsTables m={m} empty={false} wsLabel="workspace" />);
    expect(html).toContain('width:100%');
    expect(html).not.toContain('width:1%');
  });

  it('la fila total de fases no muestra barra', () => {
    const m: WorkspaceMetrics = {
      ...empty,
      flows: { started: 1, merged: 1, aborted: 0, open: 0 },
      phases: [{ phase: 'total', initiative_type: 'feature', n: 1, p50_s: 10000, p90_s: 10000 }],
    };
    const html = renderToStaticMarkup(<MetricsTables m={m} empty={false} wsLabel="workspace" />);
    expect(html).toContain('mediana');
    expect(html).not.toContain('phase-track');
    expect(html).not.toContain('class="bar');
  });

  it('un workspace sin fases consulta las opciones una sola vez', () => {
    // Primera entrada con ?initiative=: se pide. Después de pedirla, no se repite aunque no haya opciones.
    expect(needsOptionsQuery('feature', false)).toBe(true);
    expect(needsOptionsQuery('feature', true)).toBe(false);
    expect(needsOptionsQuery('', false)).toBe(false);
  });

  it('los textos usan la etiqueta del workspace', () => {
    const html = renderToStaticMarkup(<MetricsTables m={empty} empty wsLabel="proyecto" />);
    expect(html).toContain('de todo el proyecto');
    expect(html).not.toContain('todo el workspace');
  });

  it('el estado vacío dice qué pasó y el próximo paso', () => {
    const html = renderToStaticMarkup(<MetricsTables m={empty} empty wsLabel="workspace" />);
    expect(html).toContain('Todavía no hay flows en este período');
    expect(html).toContain('Probá con un período más largo');
  });

  it('usa nombres legibles y deja el motivo del gate tal cual', () => {
    const m: WorkspaceMetrics = {
      ...empty,
      flows: { started: 2, merged: 1, aborted: 0, open: 1 },
      phases: [{ phase: 'change_note', initiative_type: 'feature', n: 2, p50_s: 60, p90_s: 120 }],
    };
    const html = renderToStaticMarkup(<MetricsTables m={m} empty={false} wsLabel="workspace" />);
    expect(html).toContain('Nota de cambio');
    expect(html).not.toContain('change_note');
    expect(html).toContain('Commit frenado por el gate');
    expect(html).toContain('Motivo');
    expect(html).toContain('no_lease');
    expect(html).toContain('class="phase-track"');
  });

  it('nombra artefactos e iniciativas ticket/unknown y no deja ids crudos', () => {
    const m: WorkspaceMetrics = {
      ...empty,
      flows: { started: 2, merged: 1, aborted: 0, open: 1 },
      phases: [
        { phase: 'total', initiative_type: 'ticket', n: 1, p50_s: 60, p90_s: 60 },
        { phase: 'qa', initiative_type: 'unknown', n: 1, p50_s: 60, p90_s: 60 },
      ],
      approvals: [
        { artifact: 'acceptance_criteria', requested: 1, granted: 1, invalidated: 0, waits: 1, p50_s: 5, p90_s: 5 },
      ],
    };
    const html = renderToStaticMarkup(<MetricsTables m={m} empty={false} wsLabel="workspace" />);
    expect(html).toContain('Criterios del backlog');
    expect(html).not.toContain('acceptance_criteria');
    expect(html).toContain('Desde un ticket');
    expect(html).toContain('Sin tipo');
    expect(html).not.toContain('Otro (');
  });

  it('con más de un total por tipo no elige uno', () => {
    const m: WorkspaceMetrics = {
      ...empty,
      flows: { started: 2, merged: 2, aborted: 0, open: 0 },
      phases: [
        { phase: 'total', initiative_type: 'feature', n: 1, p50_s: 60, p90_s: 120 },
        { phase: 'total', initiative_type: 'bug', n: 1, p50_s: 120, p90_s: 120 },
      ],
    };
    const html = renderToStaticMarkup(<MetricsTables m={m} empty={false} wsLabel="workspace" />);
    expect(html).toContain('con más de un tipo de iniciativa');
  });
});
