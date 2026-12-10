import { afterEach, describe, expect, it, vi } from 'vitest';
import { metrics } from '@opentelemetry/api';
import { ExportResultCode } from '@opentelemetry/core';
import { InMemoryMetricExporter, AggregationTemporality } from '@opentelemetry/sdk-metrics';
import type { PushMetricExporter } from '@opentelemetry/sdk-metrics';
import { resolveTelemetryConfig, startTelemetry } from '../src/telemetry/tracing.js';
import { checkLease } from '../src/gate/check.js';
import { InMemoryGateStore } from '../src/gate/index.js';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { testCtx } from './helpers/tenant-ctx.js';

/**
 * Historia #417. Seam: `resolveTelemetryConfig` + `startTelemetry` y el MeterProvider
 * global; el contador es el real de `gate.check` (creado al cargar el módulo, antes de
 * que exista el provider, como en producción).
 */

const ENV_ON = { OTEL_METRICS_ENABLED: 'true', OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318' };

let shutdown: (() => Promise<void>) | undefined;
afterEach(async () => {
  await shutdown?.();
  shutdown = undefined;
  metrics.disable();
});

async function gateCheck() {
  const ctx = testCtx({ tenantId: 't1', userId: 'alice', roles: ['developer'], workspaces: ['demo'] });
  return checkLease(
    { gateStore: new InMemoryGateStore(), flowStore: new InMemoryFlowStore() },
    ctx,
    { workspace: 'demo', lease_id: 'no-existe', repo: 'github.com/acme/app', branch: 'b', worktree: '/r' },
  );
}

describe('OTEL_METRICS_ENABLED=true', () => {
  it('un contador existente (gate.check) llega al exportador con sus atributos', async () => {
    const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const handle = await startTelemetry(resolveTelemetryConfig(ENV_ON), { metricExporter: exporter });
    expect(handle.metricsEnabled).toBe(true);

    await gateCheck();
    await handle.shutdown(); // flushea el lector periódico

    const points = exporter
      .getMetrics()
      .flatMap((r) => r.scopeMetrics)
      .flatMap((s) => s.metrics)
      .filter((m) => m.descriptor.name === 'gate.check')
      .flatMap((m) => m.dataPoints);
    expect(points).toHaveLength(1);
    expect(points[0]!.value).toBe(1);
    expect(points[0]!.attributes).toMatchObject({ valid: false });
    expect(points[0]!.attributes.reason).toBeDefined();
  });

  it('el intervalo sale de OTEL_METRIC_EXPORT_INTERVAL (default 60 s) y se valida', () => {
    expect(resolveTelemetryConfig(ENV_ON).metricExportIntervalMs).toBe(60_000);
    expect(
      resolveTelemetryConfig({ ...ENV_ON, OTEL_METRIC_EXPORT_INTERVAL: '5000' }).metricExportIntervalMs,
    ).toBe(5000);
    expect(() => resolveTelemetryConfig({ ...ENV_ON, OTEL_METRIC_EXPORT_INTERVAL: 'abc' })).toThrow(
      /OTEL_METRIC_EXPORT_INTERVAL/,
    );
  });

  it('sin OTEL_EXPORTER_OTLP_ENDPOINT falla nombrando la variable', () => {
    expect(() => resolveTelemetryConfig({ OTEL_METRICS_ENABLED: 'true' })).toThrow(
      /OTEL_METRICS_ENABLED.*OTEL_EXPORTER_OTLP_ENDPOINT/,
    );
  });
});

describe('OTEL_METRICS_ENABLED sin setear', () => {
  it('no registra MeterProvider y el contador sigue siendo no-op', async () => {
    const config = resolveTelemetryConfig({});
    expect(config.metricsEnabled).toBe(false);
    const before = metrics.getMeterProvider();

    const handle = await startTelemetry(config);
    expect(handle.metricsEnabled).toBe(false);
    expect(metrics.getMeterProvider()).toBe(before);

    // Mismo resultado que siempre: el check responde igual y no tira.
    const out = await gateCheck();
    expect('result' in out && out.result.valid).toBe(false);
    await handle.shutdown();
  });
});

describe('collector caído', () => {
  function failingExporter(): PushMetricExporter {
    return {
      export: (_m, done) => done({ code: ExportResultCode.FAILED, error: new Error('ECONNREFUSED http://x') }),
      forceFlush: async () => {},
      shutdown: async () => {},
    };
  }

  it('las tools siguen y otel.metrics.export_failed sale como máximo una vez por minuto', async () => {
    const warn = vi.fn();
    let t = 1_000_000;
    const handle = await startTelemetry(
      resolveTelemetryConfig({ ...ENV_ON, OTEL_METRIC_EXPORT_INTERVAL: '20' }),
      { metricExporter: failingExporter(), warn, now: () => t },
    );
    shutdown = handle.shutdown;

    await gateCheck();
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 120)); // varios ciclos más de export, mismo minuto
    expect(warn).toHaveBeenCalledTimes(1);
    const [fields, msg] = warn.mock.calls[0]!;
    expect(msg).toBe('otel.metrics.export_failed');
    expect(JSON.stringify(fields)).not.toContain('ECONNREFUSED'); // el mensaje no viaja al log

    t += 61_000; // pasó el minuto: vuelve a avisar
    await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(2));

    const out = await gateCheck(); // la tool responde igual
    expect('result' in out).toBe(true);
  });
});
