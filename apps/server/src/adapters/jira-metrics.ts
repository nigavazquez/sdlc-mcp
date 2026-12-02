import { metrics } from '@opentelemetry/api';

/** Métricas del adapter Jira (RFC jira-y-flujo-configurable, Observability). */
export interface JiraMetrics {
  request(attrs: { op: string; status: string }, ms: number): void;
}

const meter = metrics.getMeter('sdlc-mcp');
const requests = meter.createCounter('jira_requests_total', {
  description: 'Requests a Jira Cloud, por operación y status',
});
const duration = meter.createHistogram('jira_request_duration_ms', {
  description: 'Duración de cada request a Jira Cloud, por operación',
  unit: 'ms',
});

export const otelJiraMetrics: JiraMetrics = {
  request: (attrs, ms) => {
    requests.add(1, attrs);
    duration.record(ms, { op: attrs.op });
  },
};
