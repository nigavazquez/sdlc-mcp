import { AsyncLocalStorage } from 'node:async_hooks';
import { SpanKind, SpanStatusCode, metrics, trace } from '@opentelemetry/api';
import { ExportResultCode } from '@opentelemetry/core';
import type { PushMetricExporter } from '@opentelemetry/sdk-metrics';
import type { Attributes, Span } from '@opentelemetry/api';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { ToolDef, ToolRegistry } from '../mcp/tools/index.js';
import { withCallScope } from '../mcp/call-scope.js';

/**
 * Traces de las llamadas MCP: una span por tool call.
 *
 * **Apagado por default y sin costo cuando lo está.** Lo único que este módulo carga
 * siempre es `@opentelemetry/api`, que sin un provider global registrado es un no-op. El
 * SDK y el exporter (que sí pesan) entran por `import()` dinámico dentro de
 * `startTelemetry`, así que un deploy sin observabilidad no los carga nunca. Y apagado,
 * `instrumentRegistry` devuelve el registry **tal cual**: no hay wrapper, no hay span
 * no-grabadora, no hay armado de atributos.
 *
 * **Qué se instrumenta:** el `ToolRegistry`. Es el punto por donde pasan las dos
 * superficies (HTTP y stdio) y el único que conoce a la vez el nombre de la tool, el
 * input y el `TenantCtx`. Instrumentar la ruta HTTP dejaría stdio afuera; instrumentar
 * cada tool a mano se olvidaría en la próxima.
 *
 * **Qué viaja y qué no.** Viaja lo que sirve para agrupar y comparar: tool, tenant,
 * workspace, flow, story, y si la llamada salió bien. No viaja **nada** del contenido:
 * ni el input, ni el resultado, ni el mensaje de error —un error de validación cita el
 * documento que valida—, ni la identidad de la persona. Un trace se exporta a un
 * colector de terceros: lo que no puede estar ahí no se pone, y los ids ya alcanzan para
 * volver al flow y mirar el evento en la base, que sí es nuestra.
 */

export interface TelemetryConfig {
  /** Traces (`OTEL_TRACES_ENABLED`). */
  enabled: boolean;
  /** Métricas (`OTEL_METRICS_ENABLED`). Independiente de las traces. */
  metricsEnabled: boolean;
  /** Cada cuánto exporta el lector periódico. Default 60 s. */
  metricExportIntervalMs: number;
  /** Base OTLP/HTTP (el exporter le agrega /v1/traces y /v1/metrics). Requerido si hay traces o métricas. */
  endpoint?: string;
  serviceName: string;
}

export interface TelemetryHandle {
  /** Traces prendidas (es lo que decide si se envuelve el registry). */
  enabled: boolean;
  metricsEnabled: boolean;
  /** Flushea y cierra los exporters. Seguro de llamar aunque esté apagado. */
  shutdown: () => Promise<void>;
}

/** Costuras de `startTelemetry`: el logger y, para tests, el exporter de métricas. */
export interface TelemetryDeps {
  /** Recibe `otel.metrics.export_failed`. Default: `console.warn` (stderr). */
  warn?: (fields: Record<string, unknown>, msg: string) => void;
  /** Reemplaza al exporter OTLP de métricas (tests). */
  metricExporter?: PushMetricExporter;
  now?: () => number;
}

const TRACER_NAME = 'sdlc-mcp';
const DEFAULT_METRIC_INTERVAL_MS = 60_000;
/** `otel.metrics.export_failed` sale como máximo una vez por este lapso. */
const EXPORT_FAILED_LOG_EVERY_MS = 60_000;

function flag(raw: string | undefined): boolean {
  const v = raw?.trim().toLowerCase();
  return v === 'true' || v === '1';
}

/**
 * Lee la config del entorno. Apagado por default: la observabilidad se prende a
 * propósito, no por estar desplegado.
 *
 * `OTEL_TRACES_ENABLED=true` u `OTEL_METRICS_ENABLED=true` sin
 * `OTEL_EXPORTER_OTLP_ENDPOINT` **rompen el arranque**: prender la señal y no exportarla
 * a ningún lado es un apagado silencioso, y el operador que la prendió va a creer que
 * está mirando datos.
 */
export function resolveTelemetryConfig(env: Record<string, string | undefined>): TelemetryConfig {
  const enabled = flag(env.OTEL_TRACES_ENABLED);
  const metricsEnabled = flag(env.OTEL_METRICS_ENABLED);
  const serviceName = env.OTEL_SERVICE_NAME?.trim() || 'sdlc-mcp';

  let metricExportIntervalMs = DEFAULT_METRIC_INTERVAL_MS;
  const rawInterval = env.OTEL_METRIC_EXPORT_INTERVAL?.trim();
  if (metricsEnabled && rawInterval) {
    const n = Number(rawInterval);
    if (!Number.isFinite(n) || n <= 0) {
      throw new Error(
        `OTEL_METRIC_EXPORT_INTERVAL inválida ("${rawInterval}"): tiene que ser un número de milisegundos mayor a 0.`,
      );
    }
    metricExportIntervalMs = n;
  }

  if (!enabled && !metricsEnabled) return { enabled, metricsEnabled, metricExportIntervalMs, serviceName };

  const endpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  if (!endpoint) {
    const which = enabled ? 'OTEL_TRACES_ENABLED' : 'OTEL_METRICS_ENABLED';
    throw new Error(
      `${which} está prendido pero falta OTEL_EXPORTER_OTLP_ENDPOINT: ` +
        'telemetría sin destino es peor que telemetría apagada, porque parece que está andando.',
    );
  }
  return { enabled, metricsEnabled, metricExportIntervalMs, endpoint, serviceName };
}

/**
 * Envuelve un exporter para que un collector caído no ensucie los logs: cada fallo se
 * traga y se avisa como warn, a lo sumo una vez por minuto. El lector periódico del SDK
 * ya tolera el rechazo; esto agrega el log y garantiza que nada escape.
 */
function guardExporter(
  inner: PushMetricExporter,
  warn: NonNullable<TelemetryDeps['warn']>,
  now: () => number,
): PushMetricExporter {
  let lastWarn = Number.NEGATIVE_INFINITY;
  const report = (reason: unknown) => {
    const t = now();
    if (t - lastWarn < EXPORT_FAILED_LOG_EVERY_MS) return;
    lastWarn = t;
    // Sólo el tipo del error: el mensaje de una excepción de red puede traer la URL completa.
    warn(
      { error_type: reason instanceof Error ? reason.constructor.name : typeof reason },
      'otel.metrics.export_failed',
    );
  };
  const guarded: PushMetricExporter = {
    export: (metrics, done) => {
      try {
        inner.export(metrics, (result) => {
          if (result.code !== ExportResultCode.SUCCESS) report(result.error);
          done(result);
        });
      } catch (err) {
        report(err);
        done({ code: ExportResultCode.FAILED, error: err instanceof Error ? err : new Error(String(err)) });
      }
    },
    forceFlush: () => inner.forceFlush().catch((err) => report(err)),
    shutdown: () => inner.shutdown().catch((err) => report(err)),
  };
  if (inner.selectAggregationTemporality) {
    guarded.selectAggregationTemporality = inner.selectAggregationTemporality.bind(inner);
  }
  if (inner.selectAggregation) guarded.selectAggregation = inner.selectAggregation.bind(inner);
  return guarded;
}

/**
 * Registra los providers globales de OTEL. Apagado, no importa una sola línea del SDK.
 *
 * Los contadores del código salen de `telemetry/meter.ts`, que los enlaza al provider
 * vigente al primer uso (la API de métricas no tiene proxy: uno creado antes de este
 * registro quedaría en no-op).
 */
export async function startTelemetry(config: TelemetryConfig, deps: TelemetryDeps = {}): Promise<TelemetryHandle> {
  if (!config.enabled && !config.metricsEnabled) {
    return { enabled: false, metricsEnabled: false, shutdown: async () => {} };
  }

  const { resourceFromAttributes } = await import('@opentelemetry/resources');
  const resource = resourceFromAttributes({ 'service.name': config.serviceName });
  const base = config.endpoint?.replace(/\/$/, '');
  const closers: Array<() => Promise<void>> = [];

  if (config.enabled) {
    const [{ BasicTracerProvider, BatchSpanProcessor }, { OTLPTraceExporter }] = await Promise.all([
      import('@opentelemetry/sdk-trace-base'),
      import('@opentelemetry/exporter-trace-otlp-http'),
    ]);
    const exporter = new OTLPTraceExporter({ url: `${base}/v1/traces` });
    const provider = new BasicTracerProvider({
      resource,
      spanProcessors: [new BatchSpanProcessor(exporter)],
    });
    trace.setGlobalTracerProvider(provider);
    closers.push(() => provider.shutdown());
  }

  if (config.metricsEnabled) {
    const [{ MeterProvider, PeriodicExportingMetricReader }, { OTLPMetricExporter }] = await Promise.all([
      import('@opentelemetry/sdk-metrics'),
      import('@opentelemetry/exporter-metrics-otlp-http'),
    ]);
    const warn = deps.warn ?? ((fields, msg) => console.warn(msg, fields));
    const inner = deps.metricExporter ?? new OTLPMetricExporter({ url: `${base}/v1/metrics` });
    const reader = new PeriodicExportingMetricReader({
      exporter: guardExporter(inner, warn, deps.now ?? Date.now),
      exportIntervalMillis: config.metricExportIntervalMs,
      // Un collector colgado no puede trabar el export más que el intervalo.
      exportTimeoutMillis: Math.min(30_000, config.metricExportIntervalMs),
    });
    const meterProvider = new MeterProvider({ resource, readers: [reader] });
    metrics.setGlobalMeterProvider(meterProvider);
    closers.push(() => meterProvider.shutdown());
  }

  return {
    enabled: config.enabled,
    metricsEnabled: config.metricsEnabled,
    shutdown: async () => {
      await Promise.all(closers.map((c) => c().catch(() => {})));
    },
  };
}

/**
 * Atributos de alcance de la llamada. Sólo identificadores — ver el comentario de arriba
 * sobre qué no viaja.
 *
 * El workspace sale del `flow_id` (`tenant:project:slug`, y `project` *es* el
 * workspace_id) y, cuando todavía no hay flow, del campo `project` del input, que es lo
 * que manda `start_flow`.
 */
function scopeAttributes(name: string, input: unknown, ctx: TenantCtx): Attributes {
  const attrs: Attributes = { 'mcp.tool.name': name, 'sdlc.tenant_id': ctx.tenantId };
  const fields = (input ?? {}) as Record<string, unknown>;

  const flowId = typeof fields.flow_id === 'string' ? fields.flow_id : undefined;
  const storyId = typeof fields.story_id === 'string' ? fields.story_id : undefined;
  if (flowId) attrs['sdlc.flow_id'] = flowId;
  if (storyId) attrs['sdlc.story_id'] = storyId;

  const workspace =
    (flowId ? flowId.split(':')[1] : undefined) ||
    (typeof fields.project === 'string' ? fields.project : undefined);
  if (workspace) attrs['sdlc.workspace_id'] = workspace;

  return attrs;
}

/**
 * La llamada MCP en curso, para que el borde MCP (mcp/server.ts) anote en la span de la
 * tool lo que sólo él sabe: cuántos bytes salieron, en qué modo y cuántas piezas de
 * catálogo viajaron como ref o inline (RFC optimizer-tokens, § Observability).
 *
 * La span la abre el wrapper del registry, como siempre; dentro de un slot no la cierra:
 * la cierra `withResponseSpan` después de proyectar. Fuera de un slot (la debug surface
 * REST) el wrapper la cierra él mismo. Con la telemetría apagada no hay wrapper, el slot
 * queda vacío y anotar es un no-op.
 */
const responseSlot = new AsyncLocalStorage<{ span?: Span }>();

/** Corre una llamada MCP; `annotate` agrega atributos a la span de su tool, si hay. */
export async function withResponseSpan<T>(fn: (annotate: (attrs: Attributes) => void) => Promise<T>): Promise<T> {
  const slot: { span?: Span } = {};
  try {
    return await responseSlot.run(slot, () => fn((attrs) => slot.span?.setAttributes(attrs)));
  } finally {
    slot.span?.end();
  }
}

/**
 * Envuelve cada handler del registry en una span. Apagado devuelve el mismo registry:
 * la instrumentación no existe en el camino caliente de un deploy sin observabilidad.
 */
export function instrumentRegistry(registry: ToolRegistry, opts: { enabled: boolean }): ToolRegistry {
  if (!opts.enabled) return registry;

  const wrapped = new Map<string, ToolDef>();
  const wrap = (tool: ToolDef): ToolDef => {
    const already = wrapped.get(tool.name);
    if (already) return already;
    const instrumented: ToolDef = {
      ...tool,
      handler: (input, ctx) => {
        // El tracer se pide por llamada: así un provider registrado después del wrap
        // (o ninguno) funciona igual, sin capturar un no-op para siempre.
        const tracer = trace.getTracer(TRACER_NAME);
        return tracer.startActiveSpan(
          `mcp.tool ${tool.name}`,
          { kind: SpanKind.SERVER, attributes: scopeAttributes(tool.name, input, ctx) },
          async (span) => {
            // Dentro de una llamada MCP, la span la cierra `withResponseSpan` (ver arriba).
            const slot = responseSlot.getStore();
            const deferred = slot !== undefined && slot.span === undefined;
            if (deferred) slot.span = span;
            try {
              // El workspace del flow resuelto manda sobre el del id (un flow movido conserva su id):
              // lo anota la resolución, sólo si pasó las guardas de acceso.
              // Se lee también si el handler lanza: el workspace resuelto se conserva en la traza del error.
              let ws: string | undefined;
              const result = await withCallScope(async (scope) => {
                try {
                  return await tool.handler(input, ctx);
                } finally {
                  ws = scope.workspaceId;
                  if (ws) span.setAttribute('sdlc.workspace_id', ws);
                }
              });
              // Las tools rechazan por negocio devolviendo `{ ok: false, error }`. El
              // hecho se marca; el mensaje no, porque suele citar el artefacto.
              const ok = !(
                result &&
                typeof result === 'object' &&
                'ok' in result &&
                (result as { ok: unknown }).ok === false
              );
              span.setAttribute('mcp.tool.ok', ok);
              span.setStatus({ code: SpanStatusCode.OK });
              return result;
            } catch (err) {
              // Sólo el tipo: el mensaje de una excepción puede traer el contenido que
              // la hizo fallar.
              span.setAttribute(
                'error.type',
                err instanceof Error ? err.constructor.name : typeof err,
              );
              span.setStatus({ code: SpanStatusCode.ERROR });
              throw err;
            } finally {
              if (!deferred) span.end();
            }
          },
        );
      },
    };
    wrapped.set(tool.name, instrumented);
    return instrumented;
  };

  return {
    list: () => registry.list().map(wrap),
    get: (name) => {
      const tool = registry.get(name);
      return tool ? wrap(tool) : undefined;
    },
  };
}
