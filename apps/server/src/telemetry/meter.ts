import { metrics } from '@opentelemetry/api';
import type { Attributes, Counter, Histogram, MetricOptions } from '@opentelemetry/api';

/**
 * Instrumentos que se enlazan al MeterProvider **vigente al usarlos**.
 *
 * A diferencia de las traces, la API de métricas no tiene proxy: un instrumento creado
 * con `metrics.getMeter(...)` antes de que `startTelemetry` registre el provider queda
 * atado al no-op para siempre. Los módulos del server crean sus contadores al cargarse,
 * o sea antes de `main()`, así que sin esto `OTEL_METRICS_ENABLED=true` no exportaría
 * ninguno. Acá el instrumento real se pide en el primer uso (y de nuevo si el provider
 * global cambió). Sin provider registrado el costo es el de un no-op.
 */
const METER_NAME = 'sdlc-mcp';

function lazy<T>(create: () => T): () => T {
  let provider: unknown;
  let instrument: T | undefined;
  return () => {
    const current = metrics.getMeterProvider();
    if (instrument === undefined || provider !== current) {
      provider = current;
      instrument = create();
    }
    return instrument;
  };
}

export function lazyCounter(name: string, options?: MetricOptions): Pick<Counter, 'add'> {
  const get = lazy(() => metrics.getMeter(METER_NAME).createCounter(name, options));
  return { add: (value: number, attributes?: Attributes) => get().add(value, attributes) };
}

export function lazyHistogram(name: string, options?: MetricOptions): Pick<Histogram, 'record'> {
  const get = lazy(() => metrics.getMeter(METER_NAME).createHistogram(name, options));
  return { record: (value: number, attributes?: Attributes) => get().record(value, attributes) };
}
