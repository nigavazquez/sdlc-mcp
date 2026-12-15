import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { metrics } from '@opentelemetry/api';
import { InMemoryMetricExporter, AggregationTemporality } from '@opentelemetry/sdk-metrics';
import { resolveTelemetryConfig, startTelemetry } from '../src/telemetry/tracing.js';
import { lazyHistogram } from '../src/telemetry/meter.js';
import { instrumentCycleMetrics } from '../src/metrics/cycle-otel.js';
import { recordEvents } from '../src/gate/check.js';
import { InMemoryGateStore } from '../src/gate/index.js';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import type { FlowStore } from '../src/state/store.js';
import { testCtx } from './helpers/tenant-ctx.js';

/**
 * Historia #421. Seam: el store envuelto por `instrumentCycleMetrics` y el MeterProvider
 * real (con exporter en memoria); más `recordEvents` para el contador del gate.
 */

const ENV_ON = { OTEL_METRICS_ENABLED: 'true', OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318' };
const T0 = Date.parse('2026-12-01T10:00:00Z');
const TITLE = 'Título secreto de la historia';
const EMAIL = 'alice@acme.com';
const STORY = 't1:demo:mi-flow::42';

let exporter: InMemoryMetricExporter;
let shutdown: () => Promise<void>;
let store: FlowStore;
let logged: Array<{ fields: Record<string, unknown>; msg: string }>;
let flowId: string;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const handle = await startTelemetry(resolveTelemetryConfig(ENV_ON), { metricExporter: exporter });
  shutdown = handle.shutdown;
  logged = [];
  const inner = new InMemoryFlowStore();
  const flow = await inner.createFlow({
    tenant_id: 't1',
    project: 'demo',
    slug: 'mi-flow',
    title: TITLE,
    initiative_type: 'feature',
  } as Parameters<InMemoryFlowStore['createFlow']>[0]);
  flowId = flow.flow_id;
  store = instrumentCycleMetrics(inner, (fields, msg) => logged.push({ fields, msg }));
});

afterEach(async () => {
  vi.useRealTimers();
  await shutdown();
  metrics.disable();
});

async function emit(type: string, secs: number, payload: Record<string, unknown> = {}) {
  vi.setSystemTime(T0 + secs * 1000);
  await store.appendEvent({
    flow_id: flowId,
    type: type as never,
    actor: EMAIL,
    payload: { ...payload },
  });
  // El registro es fire-and-forget: dejamos correr las promesas pendientes.
  await new Promise((r) => setImmediate(r));
}

async function points(name: string) {
  await shutdown();
  return exporter
    .getMetrics()
    .flatMap((r) => r.scopeMetrics)
    .flatMap((s) => s.metrics)
    .filter((m) => m.descriptor.name === name)
    .flatMap((m) => m.dataPoints);
}

describe('criterio 1: sdlc.phase.duration_seconds', () => {
  it('rfc.submitted registra la duración de la fase con workspace, phase e initiative_type', async () => {
    await emit('flow.started', 0);
    await emit('prd.submitted', 100);
    await emit('approval.granted', 400, { artifact: 'prd', sha256: 'a' });
    await emit('rfc.submitted', 1000);

    const pts = await points('sdlc.phase.duration_seconds');
    const rfc = pts.find((p) => p.attributes.phase === 'rfc');
    expect(rfc?.attributes).toEqual({ workspace: 'demo', phase: 'rfc', initiative_type: 'feature' });
    // Igual que computeCycleMetrics: del approval.granted del prd al rfc.submitted.
    expect((rfc?.value as { sum: number }).sum).toBe(600);
    expect((rfc?.value as { count: number }).count).toBe(1);
  });

  it('un evento que no cierra fase no lee los eventos', async () => {
    const spy = vi.spyOn(InMemoryFlowStore.prototype, 'listEvents');
    await emit('flow.started', 0);
    await emit('story.claimed', 5, { story_id: STORY });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe('criterio 2: falla la lectura de eventos', () => {
  it('appendEvent responde igual y el error queda en el log', async () => {
    const spy = vi
      .spyOn(InMemoryFlowStore.prototype, 'listEvents')
      .mockRejectedValue(new Error('db caída'));
    vi.setSystemTime(T0);
    const out = await store.appendEvent({
      flow_id: flowId,
      type: 'rfc.submitted',
      actor: 'x',
      payload: {},
    });
    await new Promise((r) => setImmediate(r));
    spy.mockRestore();

    expect(out.type).toBe('rfc.submitted');
    expect(logged).toHaveLength(1);
    expect(logged[0]?.fields).toMatchObject({ event: 'otel.cycle_metrics.failed', error: 'db caída' });
  });
});

describe('criterio 3: sin datos personales en los atributos', () => {
  it('ninguna métrica nueva lleva emails, títulos ni ids de historia', async () => {
    await emit('flow.started', 0);
    await emit('approval.requested', 10, { artifact: 'rfc', sha256: 'b' });
    await emit('approval.granted', 70, { artifact: 'rfc', sha256: 'b', approved_by: EMAIL });
    await emit('story.claimed', 100, { story_id: STORY, title: TITLE });
    await emit('progress.reported', 200, { story_id: STORY, status: 'in_review' });
    await emit('qa.results.submitted', 300, { story_id: STORY, verdict: 'blocked' });
    await emit('qa.results.submitted', 400, { story_id: STORY, verdict: 'passed' });
    await emit('review.requested', 410, { story_id: STORY });
    await emit('review.outcome.submitted', 500, { story_id: STORY, outcome: 'approved' });
    await shutdown();

    const names = ['sdlc.phase.duration_seconds', 'sdlc.approval.wait_seconds', 'sdlc.story.first_pass_total'];
    const all = exporter
      .getMetrics()
      .flatMap((r) => r.scopeMetrics)
      .flatMap((s) => s.metrics)
      .filter((m) => names.includes(m.descriptor.name))
      .flatMap((m) => m.dataPoints.map((p) => p.attributes));
    expect(all.length).toBeGreaterThan(3);
    const blob = JSON.stringify(all);
    for (const secret of [EMAIL, TITLE, STORY, '::42']) expect(blob).not.toContain(secret);
    for (const a of all) {
      expect(Object.keys(a).every((k) => ['workspace', 'phase', 'initiative_type', 'artifact', 'stage', 'result'].includes(k))).toBe(true);
    }
  });
});

describe('otras métricas del RFC', () => {
  it('approval.wait_seconds: espera entre pedido y firma por artifact', async () => {
    await emit('approval.requested', 10, { artifact: 'rfc', sha256: 'b' });
    await emit('approval.granted', 70, { artifact: 'rfc', sha256: 'b' });
    const [p] = await points('sdlc.approval.wait_seconds');
    expect(p?.attributes).toEqual({ workspace: 'demo', artifact: 'rfc' });
    expect((p?.value as { sum: number }).sum).toBe(60);
  });

  it('first_pass_total: first si la primera ronda pasa, retry si pasa tras una fallida', async () => {
    await emit('qa.results.submitted', 10, { story_id: STORY, verdict: 'blocked' });
    await emit('qa.results.submitted', 20, { story_id: STORY, verdict: 'passed' });
    await emit('review.outcome.submitted', 30, { story_id: STORY, outcome: 'approved' });
    const pts = await points('sdlc.story.first_pass_total');
    const by = (stage: string) => pts.find((p) => p.attributes.stage === stage);
    expect(by('qa')?.attributes).toEqual({ workspace: 'demo', stage: 'qa', result: 'retry' });
    expect(by('review')?.attributes).toEqual({ workspace: 'demo', stage: 'review', result: 'first' });
  });
});

describe('revisión ronda 2', () => {
  it('first_pass: passed -> changes_requested -> passed cuenta una sola vez qa/first', async () => {
    await emit('qa.results.submitted', 10, { story_id: STORY, verdict: 'passed' });
    await emit('review.outcome.submitted', 20, { story_id: STORY, outcome: 'changes_requested' });
    await emit('qa.results.submitted', 30, { story_id: STORY, verdict: 'passed' });
    await emit('review.outcome.submitted', 40, { story_id: STORY, outcome: 'approved' });
    const pts = await points('sdlc.story.first_pass_total');
    const qa = pts.filter((p) => p.attributes.stage === 'qa');
    expect(qa).toHaveLength(1);
    expect(qa[0]?.attributes.result).toBe('first');
    expect(qa[0]?.value).toBe(1);
    const review = pts.filter((p) => p.attributes.stage === 'review');
    expect(review[0]?.attributes.result).toBe('retry');
    expect(review[0]?.value).toBe(1);
  });

  it('progress.reported distinto de in_review no lee eventos', async () => {
    const spy = vi.spyOn(InMemoryFlowStore.prototype, 'listEvents');
    await emit('progress.reported', 5, { story_id: STORY, status: 'in_progress' });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  const merge = async () => {
    const out = await store.updateFlowStatus(flowId, { status: 'merged', current_phase: 'done' }, ['aborted']);
    await new Promise((r) => setImmediate(r));
    return out;
  };
  const totals = async () =>
    (await points('sdlc.phase.duration_seconds')).filter((p) => p.attributes.phase === 'total');

  it('phase=total: cierre por último review aprobado, una sola vez aunque se repita la transición', async () => {
    await emit('flow.started', 0);
    await emit('review.outcome.submitted', 100, { story_id: 's1', outcome: 'approved' });
    await merge();
    await merge();
    const total = await totals();
    expect(total).toHaveLength(1);
    expect(total[0]?.value).toMatchObject({ count: 1, sum: 100 });
    expect(total[0]?.attributes).toEqual({ workspace: 'demo', phase: 'total', initiative_type: 'feature' });
  });

  it('phase=total: cierre por descartar la última historia pendiente, una sola vez', async () => {
    await emit('flow.started', 0);
    await emit('story.claimed', 10, { story_id: 's2' });
    await emit('review.outcome.submitted', 100, { story_id: 's1', outcome: 'approved' });
    await emit('story.discarded', 200, { story_id: 's2' });
    await merge();
    const total = await totals();
    expect(total).toHaveLength(1);
    expect(total[0]?.value).toMatchObject({ count: 1, sum: 100 });
  });

  it('phase=total: una transición bloqueada (flow aborted) no registra', async () => {
    await emit('flow.started', 0);
    await emit('review.outcome.submitted', 100, { story_id: 's1', outcome: 'approved' });
    await store.updateFlowStatus(flowId, { status: 'aborted' }, []);
    const out = await store.updateFlowStatus(flowId, { status: 'merged' }, ['aborted']);
    await new Promise((r) => setImmediate(r));
    expect(out.applied).toBe(false);
    expect(await totals()).toHaveLength(0);
  });

  it('si getFlow falla en el Proxy de updateFlowStatus, la transición queda escrita y el error no se propaga', async () => {
    await emit('flow.started', 0);
    await emit('review.outcome.submitted', 100, { story_id: 's1', outcome: 'approved' });
    vi.spyOn(InMemoryFlowStore.prototype, 'getFlow').mockRejectedValueOnce(new Error('db caída'));
    const out = await store.updateFlowStatus(flowId, { status: 'merged', current_phase: 'done' }, ['aborted']);
    await new Promise((r) => setImmediate(r));
    expect(out.applied).toBe(true);
    expect((await store.getFlow(flowId))?.status).toBe('merged');
    expect(logged.some((l) => l.fields.error === 'db caída')).toBe(true);
    expect(await totals()).toHaveLength(0);
    vi.restoreAllMocks();
  });

  it('dos updateFlowStatus a merged en paralelo registran total una sola vez', async () => {
    await emit('flow.started', 0);
    await emit('review.outcome.submitted', 100, { story_id: 's1', outcome: 'approved' });
    const t = { status: 'merged', current_phase: 'done' } as const;
    await Promise.all([
      store.updateFlowStatus(flowId, t, ['aborted']),
      store.updateFlowStatus(flowId, t, ['aborted']),
    ]);
    await new Promise((r) => setImmediate(r));
    const total = await totals();
    expect(total).toHaveLength(1);
    expect(total[0]?.value).toMatchObject({ count: 1, sum: 100 });
  });

  it('el Proxy deja pasar los otros métodos del store', async () => {
    const flow = await store.getFlow(flowId);
    expect(flow?.flow_id).toBe(flowId);
    expect(await store.listEvents(flowId)).toEqual([]);
  });
});

describe('sdlc.gate.events_total', () => {
  it('cuenta con workspace, kind, reason y rule vacío; sin datos de la persona', async () => {
    const ctx = testCtx({ tenantId: 't1', userId: EMAIL, roles: ['developer'], workspaces: ['demo'] });
    const out = await recordEvents({ gateStore: new InMemoryGateStore(), flowStore: new InMemoryFlowStore() }, ctx, {
      workspace: 'demo',
      repo: 'github.com/acme/app',
      events: [
        { kind: 'commit.blocked', reason: 'no_lease', at: '2026-12-01T10:00:00Z' },
        { kind: 'edit.blocked', reason: 'Texto libre con espacios y datos de alice@acme.com', at: '2026-12-01T10:00:00Z' },
      ],
    });
    expect('stored' in out && out.stored).toBe(2);
    const pts = await points('sdlc.gate.events_total');
    const attrs = pts.map((p) => p.attributes);
    expect(attrs).toContainEqual({ workspace: 'demo', kind: 'commit.blocked', reason: 'no_lease', rule: '' });
    expect(attrs).toContainEqual({ workspace: 'demo', kind: 'edit.blocked', reason: 'other', rule: '' });
    expect(JSON.stringify(attrs)).not.toContain(EMAIL);
  });
});

describe('sdlc.gate.events_total: detail.rule', () => {
  it('usa detail.rule como atributo rule; uno con formato inválido va como other', async () => {
    const ctx = testCtx({ tenantId: 't1', userId: EMAIL, roles: ['developer'], workspaces: ['demo'] });
    await recordEvents({ gateStore: new InMemoryGateStore(), flowStore: new InMemoryFlowStore() }, ctx, {
      workspace: 'demo',
      repo: 'github.com/acme/app',
      events: [
        { kind: 'commit.blocked', reason: 'process_gate', detail: { rule: 'rfc-aprobado' }, at: '2026-12-01T10:00:00Z' },
        { kind: 'commit.blocked', reason: 'process_gate', detail: { rule: 'Regla con espacios' }, at: '2026-12-01T10:00:00Z' },
      ],
    } as never);
    const attrs = (await points('sdlc.gate.events_total')).map((p) => p.attributes);
    expect(attrs).toContainEqual({ workspace: 'demo', kind: 'commit.blocked', reason: 'process_gate', rule: 'rfc-aprobado' });
    expect(attrs).toContainEqual({ workspace: 'demo', kind: 'commit.blocked', reason: 'process_gate', rule: 'other' });
  });
});

describe('lazyHistogram', () => {
  it('creado antes del provider, registra en el que se registra después', async () => {
    // Se crea acá, con el provider ya registrado en beforeEach; lo recreamos para probar el cambio.
    const h = lazyHistogram('test.lazy_histogram', { unit: 's' });
    h.record(2, { k: 'a' });
    h.record(4, { k: 'a' });
    const [p] = await points('test.lazy_histogram');
    expect(p?.attributes).toEqual({ k: 'a' });
    expect(p?.value).toMatchObject({ count: 2, sum: 6 });
  });

  it('sin provider registrado es un no-op que no tira', () => {
    metrics.disable();
    const h = lazyHistogram('test.lazy_noop');
    expect(() => h.record(1)).not.toThrow();
  });
});
