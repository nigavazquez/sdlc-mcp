import { metrics } from '@opentelemetry/api';

/**
 * Métricas de la aprobación de fases (RFC aprobacion-de-fases, historia A6).
 *
 * - `approvals.granted`: aprobaciones registradas, por artefacto y por si son propias.
 * - `approvals.time_to_approve_seconds`: del envío del documento a su aprobación. Es la
 *   métrica del PRD ("tiempo entre envío y aprobación").
 * - `transitions.rejected_missing_approval`: transiciones rechazadas por falta de
 *   aprobación, por tool y artefacto. Si en un workspace con la exigencia prendida esto
 *   sube sin que suba `approvals.granted`, los links no le están llegando a nadie.
 *
 * Sin un MeterProvider registrado, la API de OTel es un no-op.
 */
export interface ApprovalMetrics {
  granted(attrs: { artifact: string; self_signed: boolean; workspace: string }): void;
  timeToApprove(seconds: number, attrs: { artifact: string; workspace: string }): void;
  rejectedMissingApproval(attrs: { tool: string; artifact: string; workspace: string }): void;
}

const meter = metrics.getMeter('sdlc-mcp');
const grantedCounter = meter.createCounter('approvals.granted', {
  description: 'Aprobaciones de fase registradas, por artefacto y firma propia',
});
const timeHistogram = meter.createHistogram('approvals.time_to_approve_seconds', {
  description: 'Segundos entre el envío del documento y su aprobación',
  unit: 's',
});
const rejectedCounter = meter.createCounter('transitions.rejected_missing_approval', {
  description: 'Transiciones rechazadas por falta de una aprobación vigente, por tool y artefacto',
});

export const otelApprovalMetrics: ApprovalMetrics = {
  granted: (attrs) => grantedCounter.add(1, attrs),
  timeToApprove: (seconds, attrs) => timeHistogram.record(seconds, attrs),
  rejectedMissingApproval: (attrs) => rejectedCounter.add(1, attrs),
};
