import { describe, expect, it } from 'vitest';
import {
  barPct,
  filtersFromParams,
  formatDuration,
  initiativeOptions,
  isEmptyMetrics,
  metricsErrorCopy,
  metricsPath,
  paramsWithFilters,
  ratio,
  type WorkspaceMetrics,
} from '../src/metrics';

const NOW = new Date('2026-12-10T15:00:00Z');
const base: WorkspaceMetrics = {
  period: { from: '2026-11-10', to: '2026-12-10' },
  flows: { started: 2, merged: 1, aborted: 0, open: 1 },
  phases: [
    { phase: 'rfc', initiative_type: 'feature', n: 2, p50_s: 100, p90_s: 200, total: 2 },
    { phase: 'qa', initiative_type: 'bug', n: 1, p50_s: 10, p90_s: 10 },
  ],
  approvals: [],
  first_pass: { qa: { stories: 0, passed: 0 }, review: { stories: 0, approved: 0 } },
  rework: { qa_failed_rounds: 0, changes_requested: 0, stories_discarded: 0 },
  gate: {
    by_repo: [],
    by_reason: [],
    bypasses: [{ user: 'a@x.com', reason: 'hotfix', created_at: '2026-12-01T00:00:00Z' }],
  },
  evals: [],
};

describe('tab Métricas', () => {
  it('por defecto pide los últimos 30 días sin filtro', () => {
    expect(filtersFromParams(new URLSearchParams())).toEqual({ days: 30, initiative: '' });
    expect(metricsPath('ws', { days: 30, initiative: '' }, NOW)).toBe(
      '/admin/api/workspaces/ws/metrics?from=2026-11-10&to=2026-12-10',
    );
  });

  it('período y tipo de iniciativa viajan a la API y se conservan en la URL', () => {
    const f = { days: 7, initiative: 'feature' };
    expect(metricsPath('ws', f, NOW)).toBe(
      '/admin/api/workspaces/ws/metrics?from=2026-12-03&to=2026-12-10&initiative_type=feature',
    );
    const p = paramsWithFilters(new URLSearchParams('tab=metrics'), f);
    expect(p.toString()).toBe('tab=metrics&days=7&initiative=feature');
    expect(filtersFromParams(p)).toEqual(f);
  });

  it('volver a los defaults limpia la URL y un days inválido cae a 30', () => {
    const p = paramsWithFilters(new URLSearchParams('tab=metrics&days=7&initiative=bug'), {
      days: 30,
      initiative: '',
    });
    expect(p.toString()).toBe('tab=metrics');
    expect(filtersFromParams(new URLSearchParams('days=999')).days).toBe(30);
  });

  it('sin flows es estado vacío; 404 es métricas deshabilitadas; otro error muestra el mensaje', () => {
    expect(isEmptyMetrics({ ...base, flows: { started: 0, merged: 0, aborted: 0, open: 0 } })).toBe(
      true,
    );
    expect(isEmptyMetrics(base)).toBe(false);
    expect(metricsErrorCopy(404, 'x')).toEqual({
      disabled: true,
      text: expect.stringContaining('deshabilitadas'),
    });
    expect(metricsErrorCopy(500, 'boom')).toEqual({
      disabled: false,
      text: expect.stringContaining('boom'),
    });
  });

  it('el selector de iniciativas sale de las fases y conserva la elegida', () => {
    expect(initiativeOptions(base, '')).toEqual(['bug', 'feature']);
    expect(initiativeOptions(null, 'ticket')).toEqual(['ticket']);
  });

  it('formatos y barras', () => {
    expect(formatDuration(0)).toBe('0s');
    expect(formatDuration(90)).toBe('2m');
    expect(formatDuration(7200)).toBe('2h');
    expect(formatDuration(172800)).toBe('2d');
    expect(barPct(50, 200)).toBe(25);
    expect(barPct(5, 0)).toBe(0);
    expect(ratio(1, 4)).toBe('25% (1/4)');
    expect(ratio(0, 0)).toBe('—');
  });

  it('el contrato no trae campos de persona salvo en bypass', () => {
    const personKeys = (o: object) =>
      Object.keys(o).filter((k) => /user|author|actor|person|email/.test(k));
    for (const k of ['phases', 'approvals'] as const)
      for (const r of base[k]) expect(personKeys(r)).toEqual([]);
    expect(personKeys(base.gate.bypasses[0]!)).toEqual(['user']);
  });
});
