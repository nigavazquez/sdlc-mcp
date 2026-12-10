import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { metrics } from '@opentelemetry/api';
import { InMemoryMetricExporter, AggregationTemporality } from '@opentelemetry/sdk-metrics';
import { resolveTelemetryConfig, startTelemetry } from '../src/telemetry/tracing.js';
import { createOAuthBearerAuth } from '../src/auth/oauth-bearer.js';
import { InMemoryEvalStore, newEvalToken, registerEvalRoutes } from '../src/evals/index.js';

// Historia #424 (advisory del review): métricas sdlc.evals.* y log evals.run.reported.

const ENV_ON = { OTEL_METRICS_ENABLED: 'true', OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318' };
let exporter: InMemoryMetricExporter;
let shutdown: () => Promise<void>;
let app: FastifyInstance;
let token: string;
const logged: Array<Record<string, unknown>> = [];

const body = (over: Record<string, unknown> = {}) => ({
  workspace: 'ws-a',
  catalog_version: '0.23.0',
  catalog_digest: 'sha256:abc',
  trigger: 'pr',
  threshold: 0.9,
  pass_rate: 0.5,
  target: 'claude',
  agent: 'claude-code',
  cases: [],
  ...over,
});

beforeEach(async () => {
  exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  shutdown = (await startTelemetry(resolveTelemetryConfig(ENV_ON), { metricExporter: exporter })).shutdown;
  const store = new InMemoryEvalStore();
  const t = newEvalToken({ tenant_id: 't1', workspace_id: 'ws-a', created_by: 'x' });
  await store.insertToken(t.row);
  token = t.token;
  logged.length = 0;
  app = Fastify({ logger: false });
  registerEvalRoutes(app, {
    evalStore: store,
    authenticate: createOAuthBearerAuth({ signingSecret: 's', publicUrl: 'https://x' }, { resolve: async () => 'x' }),
    logger: { info: (f: Record<string, unknown>) => logged.push(f) } as never,
  });
  await app.ready();
});

afterEach(async () => {
  await app.close();
  metrics.disable();
});

async function points(name: string) {
  await shutdown();
  return exporter
    .getMetrics()
    .flatMap((r) => r.scopeMetrics)
    .flatMap((s) => s.metrics)
    .filter((m) => m.descriptor.name === name)
    .flatMap((m) => m.dataPoints);
}

const post = (b: unknown) =>
  app.inject({ method: 'POST', url: '/evals/v1/runs', headers: { authorization: `Bearer ${token}` }, payload: b as object });

describe('métricas y log del reporte de evals', () => {
  it('cuenta la corrida con workspace, trigger y result, y registra la tasa por versión del catálogo', async () => {
    expect((await post(body({ pass_rate: 0.5 }))).statusCode).toBe(200);
    expect((await post(body({ pass_rate: 1, trigger: 'schedule' }))).statusCode).toBe(200);
    const total = await points('sdlc.evals.runs_total');
    const attrs = total.map((p) => p.attributes).sort((a, b) => String(a.result).localeCompare(String(b.result)));
    expect(attrs).toEqual([
      { workspace: 'ws-a', trigger: 'pr', result: 'fail' },
      { workspace: 'ws-a', trigger: 'schedule', result: 'pass' },
    ]);
    const rate = await points('sdlc.evals.pass_rate');
    expect(rate).toHaveLength(1);
    expect(rate[0]!.attributes).toEqual({ workspace: 'ws-a', catalog_version: '0.23.0' });
    expect((rate[0]!.value as { count: number }).count).toBe(2);
  });

  it('el log es evals.run.reported y trae catalog_version', async () => {
    await post(body());
    expect(logged[0]).toMatchObject({ evt: 'evals.run.reported', catalog_version: '0.23.0', workspace_id: 'ws-a' });
  });
});
