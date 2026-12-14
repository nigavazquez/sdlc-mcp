import { describe, expect, it } from 'vitest';
import {
  CurrentPhase,
  FlowCreation,
  FlowEventType,
  FlowOrigin,
  FlowStatus,
  FunctionalQaMode,
  InitiativeType,
  ReviewLevel,
  RoleId,
  StoryStatus,
} from '@sdlc/core';
import {
  CYCLE_PHASES,
  GATE_EVENTS,
  PROVIDER_KINDS,
  creation,
  cyclePhase,
  describeEvent,
  eventType,
  flowStatus,
  functionalQa,
  gateEvent,
  initiative,
  nextStep,
  origin,
  phase,
  provider,
  reviewLevel,
  role,
  storyStatus,
} from '../src/copy';

const groups: Array<[string, readonly string[], (v: string) => { label: string; hint: string }]> = [
  ['flowStatus', FlowStatus.options, flowStatus],
  ['phase', CurrentPhase.options, phase],
  ['storyStatus', StoryStatus.options, storyStatus],
  ['initiative', InitiativeType.options, initiative],
  ['role', RoleId.options, role],
  ['origin', FlowOrigin.options, origin],
  ['creation', FlowCreation.options, creation],
  ['functionalQa', FunctionalQaMode.options, functionalQa],
  ['reviewLevel', ReviewLevel.options, reviewLevel],
  ['eventType', FlowEventType.options, eventType],
  ['cyclePhase', CYCLE_PHASES, cyclePhase],
  ['gateEvent', GATE_EVENTS, gateEvent],
  ['provider', PROVIDER_KINDS, provider],
];

describe('copy: cobertura de enums', () => {
  for (const [name, values, fn] of groups) {
    it(`${name}: cada valor tiene label y hint en español`, () => {
      expect(values.length).toBeGreaterThan(0);
      for (const v of values) {
        const c = fn(v);
        expect(c.label.trim(), `${name}.${v} label`).not.toBe('');
        expect(c.hint.trim(), `${name}.${v} hint`).not.toBe('');
        expect(c.label, `${name}.${v} no debe ser Otro`).not.toMatch(/^Otro \(/);
        expect(c.label).not.toBe(v);
      }
    });
  }

  it('los enums de core tienen el tamaño esperado', () => {
    expect(FlowStatus.options).toHaveLength(10);
    expect(CurrentPhase.options).toHaveLength(7);
    expect(StoryStatus.options).toHaveLength(8);
    expect(RoleId.options).toHaveLength(7);
  });
});

describe('copy: valores desconocidos', () => {
  it('devuelve "Otro (valor)" sin tirar', () => {
    for (const [, , fn] of groups) {
      expect(fn('algo_nuevo').label).toBe('Otro (algo_nuevo)');
    }
    expect(flowStatus(undefined).label).toBe('Otro (sin valor)');
    expect(flowStatus(null).label).toBe('Otro (sin valor)');
  });
});

describe('nextStep', () => {
  it('devuelve una frase para cada status de flow', () => {
    for (const s of FlowStatus.options) {
      const t = nextStep({ status: s }, []);
      expect(t.length).toBeGreaterThan(10);
      expect(t).not.toMatch(/^Otro/);
    }
  });

  it('impl_in_review cuenta pendientes por estado (2 de 4 mergeadas)', () => {
    const stories = [{ status: 'merged' }, { status: 'merged' }, { status: 'in_progress' }, { status: 'in_review' }];
    expect(nextStep({ status: 'impl_in_review' }, stories)).toBe('Faltan 2 historias: 1 en desarrollo, 1 esperando QA.');
  });

  it('singular, descartadas no cuentan', () => {
    const stories = [{ status: 'merged' }, { status: 'discarded' }, { status: 'blocked' }];
    expect(nextStep({ status: 'impl_in_review' }, stories)).toBe('Falta 1 historia: 1 bloqueada.');
  });

  it('status desconocido no tira', () => {
    expect(nextStep({ status: 'zzz' }, [])).toContain('Otro (zzz)');
  });
});

describe('describeEvent', () => {
  it('arma frases con el actor', () => {
    expect(describeEvent({ type: 'approval.granted', actor: 'ana@x.com', payload: { artifact: 'rfc' } })).toBe('ana@x.com aprobó el RFC');
    expect(describeEvent({ type: 'approval.granted', actor: 'ana@x.com', payload: { artifact: 'rfc' } }, { 'ana@x.com': 'Ana' })).toBe('Ana aprobó el RFC');
    expect(describeEvent({ type: 'prd.submitted', actor: 'a' })).toBe('a envió el PRD');
    expect(describeEvent({ type: 'rfc.submitted', actor: 'a' })).toBe('a envió el RFC');
    expect(describeEvent({ type: 'stories.created', actor: 'a' })).toBe('a creó las historias');
    expect(describeEvent({ type: 'qa.results.submitted', actor: 'q', payload: { verdict: 'blocked' } })).toBe('q bloqueó una historia en QA');
    expect(describeEvent({ type: 'review.outcome.submitted', actor: 'r', payload: { outcome: 'changes_requested' } })).toBe(
      'r pidió cambios en el review de una historia',
    );
  });

  it('un tipo sin frase cae en su label, nunca en el id', () => {
    expect(describeEvent({ type: 'doc.mirror.failed', actor: 'a' })).toBe('Falló la copia del documento');
    expect(describeEvent({ type: 'tipo.nuevo', actor: 'a' })).toBe('Otro (tipo.nuevo)');
  });

  it('ningún evento conocido devuelve el id crudo', () => {
    for (const t of FlowEventType.options) {
      expect(describeEvent({ type: t, actor: 'a', payload: {} })).not.toContain(t);
    }
  });
});

describe('metrics copy', () => {
  it('approvalArtifact nombra cada artefacto y no deja el id crudo', async () => {
    const c = await import('../src/copy');
    expect(c.approvalArtifact('acceptance_criteria').label).toBe('Criterios del backlog');
    expect(c.approvalArtifact('prd').label).toBe('PRD');
    expect(c.approvalArtifact('x').label).toBe('Otro (x)');
  });
  it('metricsInitiative mapea ticket y unknown', async () => {
    const c = await import('../src/copy');
    expect(c.metricsInitiative('ticket').label).toBe('Desde un ticket');
    expect(c.metricsInitiative('unknown').label).toBe('Sin tipo');
    expect(c.metricsInitiative('feature').label).toBe(c.initiative('feature').label);
  });
});
