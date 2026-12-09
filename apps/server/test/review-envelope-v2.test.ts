import { describe, expect, it } from 'vitest';
import {
  REVIEW_ENVELOPE_SCHEMA,
  REVIEW_ENVELOPE_SCHEMA_V2,
  StoryReviewEnvelopeAny,
  type ReviewEnvelopeInputV2,
  type StoryReviewEnvelopeAny as Persisted,
} from '@sdlc/core';
import { validateReviewEnvelope } from '../src/validation/review-envelope.js';

const IMPORTANT = {
  id: 'retry-sin-limite',
  file: 'src/checkout/pay.ts',
  line: 42,
  severity: 'important' as const,
  why: 'El reintento no tiene tope.',
};
const NIT = { ...IMPORTANT, id: 'nombre-feo', severity: 'nit' as const };

const OK: ReviewEnvelopeInputV2 = {
  schema: REVIEW_ENVELOPE_SCHEMA_V2,
  level: 'standard',
  standards: { verdict: 'ok', findings: [] },
  spec: { verdict: 'ok', findings: [] },
  correctness: { verdict: 'ok', findings: [] },
  discarded: [],
  resolved_ids: [],
};

const con = (patch: Partial<ReviewEnvelopeInputV2>): ReviewEnvelopeInputV2 => ({ ...OK, ...patch });
const mensajes = (res: ReturnType<typeof validateReviewEnvelope>) =>
  res.ok ? [] : res.issues.map((i) => i.message);

describe('review v2 — criterio 1: tres ejes', () => {
  it('acepta un envelope coherente', () => {
    expect(validateReviewEnvelope(OK).ok).toBe(true);
  });

  it('rechaza un envelope sin correctness nombrando el eje', () => {
    const sin = { ...OK } as Record<string, unknown>;
    delete sin.correctness;
    const res = validateReviewEnvelope(sin as unknown as ReviewEnvelopeInputV2);
    expect(res.ok).toBe(false);
    expect(mensajes(res).some((m) => m.includes('correctness'))).toBe(true);
  });
});

describe('review v2 — criterio 2: blocking exige important', () => {
  it.each([
    ['nit', NIT],
    ['pre_existing', { ...NIT, severity: 'pre_existing' as const }],
  ])('blocking con sólo %s se rechaza pidiendo un important', (_n, hallazgo) => {
    const res = validateReviewEnvelope(
      con({ correctness: { verdict: 'blocking', findings: [hallazgo] } }),
    );
    expect(res.ok).toBe(false);
    expect(mensajes(res).some((m) => m.includes('important'))).toBe(true);
  });

  it('blocking con un important es válido', () => {
    const res = validateReviewEnvelope(
      con({ correctness: { verdict: 'blocking', findings: [IMPORTANT, NIT] } }),
    );
    expect(res.ok).toBe(true);
  });
});

describe('review v2 — criterio 3: todos los problemas juntos', () => {
  it('lista id repetido y falta de severidad en una sola respuesta', () => {
    const sinSeveridad = { ...NIT, id: 'otro-hallazgo' } as Record<string, unknown>;
    delete sinSeveridad.severity;
    const res = validateReviewEnvelope(
      con({
        standards: { verdict: 'advisory', findings: [NIT] },
        spec: { verdict: 'advisory', findings: [NIT] },
        correctness: {
          verdict: 'advisory',
          findings: [sinSeveridad as unknown as typeof NIT],
        },
      }),
    );
    expect(res.ok).toBe(false);
    const m = mensajes(res);
    expect(m.some((x) => x.includes('"nombre-feo"') && x.includes('2 veces'))).toBe(true);
    expect(m.some((x) => x.includes('severidad'))).toBe(true);
  });

  it('rechaza bajar el nivel', () => {
    const res = validateReviewEnvelope(con({ level: 'quick' }), { expectedLevel: 'deep' });
    expect(mensajes(res).some((m) => m.includes('level'))).toBe(true);
  });
});

describe('review v2 — rondas', () => {
  const previo = (resolved: string[] = []): Persisted => ({
    ...OK,
    schema: REVIEW_ENVELOPE_SCHEMA_V2,
    correctness: { verdict: 'blocking', findings: [IMPORTANT] },
    resolved_ids: resolved,
    submitted_at: '2026-12-09T00:00:00Z',
    round: 1,
    instructions: [],
    stats: { candidates: {}, discarded: {}, published_inline: 0, in_summary: 0, redactions: 0 },
  });

  it('un important abierto debe repetirse o resolverse', () => {
    const res = validateReviewEnvelope(OK, { round: 2, previous: previo() });
    expect(mensajes(res).some((m) => m.includes('retry-sin-limite'))).toBe(true);
    expect(
      validateReviewEnvelope(con({ resolved_ids: ['retry-sin-limite'] }), {
        round: 2,
        previous: previo(),
      }).ok,
    ).toBe(true);
  });

  it('regla 6 no aplica con un envelope anterior v1; resolved_ids no vacío se rechaza', () => {
    const v1: Persisted = {
      schema: REVIEW_ENVELOPE_SCHEMA,
      standards: { verdict: 'ok', findings: [] },
      spec: { verdict: 'ok', findings: [] },
      submitted_at: '2026-12-01T00:00:00Z',
    } as Persisted;
    expect(validateReviewEnvelope(OK, { round: 2, previous: v1 }).ok).toBe(true);
    expect(
      validateReviewEnvelope(con({ resolved_ids: ['algo'] }), { round: 2, previous: v1 }).ok,
    ).toBe(false);
  });

  it('resolved_ids sólo nombra ids abiertos', () => {
    const res = validateReviewEnvelope(con({ resolved_ids: ['inventado'] }), { round: 2 });
    expect(res.ok).toBe(false);
  });
});

describe('review v1 — criterio 4: compatibilidad', () => {
  const V1 = {
    schema: REVIEW_ENVELOPE_SCHEMA,
    standards: { verdict: 'ok' as const, findings: [] },
    spec: { verdict: 'ok' as const, findings: [] },
  };

  it('un v1 válido se acepta igual', () => {
    expect(validateReviewEnvelope(V1).ok).toBe(true);
  });

  it('un v1 persistido se lee con la unión', () => {
    const persistido = { ...V1, submitted_at: '2026-12-01T00:00:00Z' };
    expect(StoryReviewEnvelopeAny.safeParse(persistido).success).toBe(true);
  });
});
