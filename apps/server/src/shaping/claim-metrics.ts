import { metrics } from '@opentelemetry/api';

export const CLAIM_REJECT_REASONS = ['pending_marker', 'blocked_by', 'spec_changed'] as const;
export type ClaimRejectReason = (typeof CLAIM_REJECT_REASONS)[number];

const claimRejected = metrics.getMeter('sdlc-mcp').createCounter('claim_rejected_total', {
  description: 'Rechazos de claim_story en flows ticket, por motivo',
});
export const countClaimRejection = (reason: ClaimRejectReason): void => claimRejected.add(1, { reason });
