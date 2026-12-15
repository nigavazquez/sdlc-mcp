import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { metrics } from '@opentelemetry/api';
import { InMemoryMetricExporter, AggregationTemporality } from '@opentelemetry/sdk-metrics';
import { resolveTelemetryConfig, startTelemetry } from '../src/telemetry/tracing.js';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { InMemoryGateStore, registerGateRoutes } from '../src/gate/index.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { ProcessConfig } from '../src/integrations/types.js';
import { testCtx } from './helpers/tenant-ctx.js';

// Historia #431 (advisory del review): contador sdlc.release.checks_total por workspace y resultado.

const ENV_ON = { OTEL_METRICS_ENABLED: 'true', OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318' };
const REPO = 'github.com/acme/app';
let exporter: InMemoryMetricExporter;
let shutdown: () => Promise<void>;
let app: FastifyInstance;
let flows: InMemoryFlowStore;

beforeEach(async () => {
  exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  shutdown = (await startTelemetry(resolveTelemetryConfig(ENV_ON), { metricExporter: exporter })).shutdown;
  const integrations = new InMemoryIntegrationConfigStore();
  await integrations.upsertIntegration({
    tenant_id: 't1',
    project: 'prj',
    config: { process: ProcessConfig.parse({ gate: { by_repo: { [REPO]: { release: { tag_patterns: ['cli-v*'] } } } } }) },
  });
  flows = new InMemoryFlowStore();
  app = Fastify({ logger: false });
  registerGateRoutes(app, {
    authenticate: async () => testCtx({ tenantId: 't1', userId: 'ana', roles: ['developer'], workspaces: ['prj'] }),
    gateStore: new InMemoryGateStore(),
    flowStore: flows,
    integrations,
  });
  await app.ready();
});

afterEach(async () => {
  await app.close();
  metrics.disable();
});

const check = () =>
  app.inject({
    method: 'POST',
    url: '/gate/v1/release-check',
    headers: { authorization: 'Bearer x' },
    payload: { workspace: 'prj', repo: REPO, tag: 'cli-v0.2.0', commit_sha: 'a'.repeat(40) },
  });

describe('sdlc.release.checks_total', () => {
  it('cuenta cada chequeo con workspace y resultado', async () => {
    await check(); // sin aprobación: invalid
    await flows.recordReleaseApproval({
      tenant_id: 't1', workspace_id: 'prj', repo: 'acme/app', tag: 'cli-v0.2.0', commit_sha: 'a'.repeat(40),
      approved_by: 'tl@x.com', approver_roles: ['tech-lead'], self_signed: false,
    });
    await check(); // valid
    await shutdown();
    const pts = exporter
      .getMetrics()
      .flatMap((r) => r.scopeMetrics)
      .flatMap((s) => s.metrics)
      .filter((m) => m.descriptor.name === 'sdlc.release.checks_total')
      .flatMap((m) => m.dataPoints);
    const got = pts.map((p) => `${String(p.attributes.workspace)}:${String(p.attributes.result)}:${String(p.value)}`).sort();
    expect(got).toEqual(['prj:invalid:1', 'prj:valid:1']);
  });
});
