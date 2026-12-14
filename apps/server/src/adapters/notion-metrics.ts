import { lazyCounter, lazyHistogram } from '../telemetry/meter.js';

/** Métricas del adapter Notion (RFC task-system-clickup-notion, Observability). */
export interface NotionMetrics {
  request(attrs: { op: string; status: string }, ms: number): void;
}

const requests = lazyCounter('sdlc_notion_requests_total', {
  description: 'Requests a la API de Notion, por operación y status',
});
const duration = lazyHistogram('sdlc_notion_request_duration_ms', {
  description: 'Duración de cada request a la API de Notion, por operación',
  unit: 'ms',
});

export const otelNotionMetrics: NotionMetrics = {
  request: (attrs, ms) => {
    requests.add(1, attrs);
    duration.record(ms, { op: attrs.op });
  },
};
