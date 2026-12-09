import { z } from 'zod';
import { FindingSeverity, ReviewAxis } from '@sdlc/core';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { FlowStore } from '../../state/index.js';
import type { IntegrationConfigStore, ReviewLevel } from '../../integrations/types.js';
import { REVIEW_PLANS, reviewConfigOf } from '../../review/plan.js';
import { resolveStoryForCtx } from './flow-access.js';
import { assertFlowNotAborted } from './abort-flow.js';
import { assertRole } from './role-guard.js';
import { assertReviewRequested } from './submit-review-outcome.js';

export const CandidateFinding = z.object({
  file: z.string().min(1),
  line: z.number().int().positive().optional(),
  line_end: z.number().int().positive().optional(),
  severity: FindingSeverity,
  why: z.string().min(1).max(2000),
});
export type CandidateFinding = z.infer<typeof CandidateFinding>;

export const SubmitReviewCandidatesInput = z.object({
  story_id: z.string().min(1),
  axis: ReviewAxis,
  /** Una pasada del plan del nivel, ej. "logic". */
  pass: z.string().min(1),
  findings: z.array(CandidateFinding).max(30),
});
export type SubmitReviewCandidatesInput = z.infer<typeof SubmitReviewCandidatesInput>;

interface CandidatesEvent {
  type: string;
  payload: Record<string, unknown>;
}

/**
 * Candidatos de la ronda: el último envío de cada (eje, pasada) y nada de rondas anteriores.
 * Salen en el orden del plan (eje y pasada) para que el consolidador los lea agrupados.
 */
export function currentCandidates(
  events: readonly CandidatesEvent[],
  storyId: string,
  round: number,
  plan: readonly { axis: string; pass: string }[],
): { axis: string; pass: string; findings: CandidateFinding[] }[] {
  const last = new Map<string, { axis: string; pass: string; findings: CandidateFinding[] }>();
  for (const e of events) {
    if (e.type !== 'review.candidates.submitted') continue;
    const p = e.payload as {
      story_id?: unknown;
      round?: unknown;
      axis?: string;
      pass?: string;
      findings?: CandidateFinding[];
    };
    if (p.story_id !== storyId || p.round !== round || !p.axis || !p.pass) continue;
    last.set(`${p.axis}/${p.pass}`, { axis: p.axis, pass: p.pass, findings: p.findings ?? [] });
  }
  const order = (c: { axis: string; pass: string }) => plan.findIndex((s) => s.axis === c.axis && s.pass === c.pass);
  return [...last.values()].sort((a, b) => order(a) - order(b));
}

export function makeSubmitReviewCandidatesTool(
  store: FlowStore,
  integrations?: Pick<IntegrationConfigStore, 'getProcessConfig'>,
) {
  return {
    name: 'submit_review_candidates',
    description:
      'Sends the candidate findings of one review pass (axis + pass of the level plan) for a qa_passed story ' +
      'with a pending review. Requires role reviewer or tech-lead and process.review.enabled. Sending the same ' +
      'pass again in the same round replaces the previous one. Read them back with ' +
      'get_implementation_context({for:"review"}).',
    inputSchema: SubmitReviewCandidatesInput,
    handler: async (input: SubmitReviewCandidatesInput, ctx: TenantCtx) => {
      const resolved = await resolveStoryForCtx(store, ctx, input.story_id);
      if (!resolved.ok) return { ok: false, error: resolved.error };
      const { story, flow } = resolved;

      const roleDenied = assertRole(ctx, ['reviewer', 'tech-lead'], 'submit_review_candidates', flow.project);
      if (roleDenied) return { ok: false, error: roleDenied };
      const abortedDenied = assertFlowNotAborted(flow, 'submit_review_candidates');
      if (abortedDenied) return { ok: false, error: abortedDenied };

      const config = reviewConfigOf(await integrations?.getProcessConfig(ctx.tenantId, flow.project));
      if (!config.enabled) {
        return {
          ok: false,
          error:
            'submit_review_candidates: el workspace no tiene process.review.enabled. ' +
            'Con el review en v1 no hay candidatos: firmá con submit_review_outcome.',
        };
      }
      if (story.status !== 'qa_passed') {
        return {
          ok: false,
          error:
            `submit_review_candidates: la historia tiene que estar en qa_passed (status=${story.status}). ` +
            'Los candidatos se mandan mientras el review está pedido.',
        };
      }
      const events = await store.listEvents(flow.flow_id);
      const denied = story.pr_url
        ? assertReviewRequested(events, story.story_id, story.pr_url)
        : 'la historia no tiene pr_url';
      if (denied) {
        return {
          ok: false,
          error: `submit_review_candidates: no hay un review pedido y vigente (${denied}). Pedilo con request_code_review.`,
        };
      }
      const requested = [...events]
        .reverse()
        .find((e) => e.type === 'review.requested' && e.payload['story_id'] === story.story_id)!;
      const rp = requested.payload as { round?: number; level?: ReviewLevel };
      const round = rp.round ?? 1;
      const level: ReviewLevel = rp.level ?? config.level;
      const plan = REVIEW_PLANS[level];
      if (!plan.some((s) => s.axis === input.axis && s.pass === input.pass)) {
        const valid = plan.map((s) => `${s.axis}/${s.pass}`).join(', ');
        return {
          ok: false,
          error:
            `submit_review_candidates: la pasada ${input.axis}/${input.pass} no está en el plan del nivel ${level}. ` +
            `Pasadas válidas: ${valid}.`,
        };
      }

      const payload = {
        story_id: story.story_id,
        round,
        axis: input.axis,
        pass: input.pass,
        findings: input.findings,
      };
      await store.appendEvent({
        flow_id: flow.flow_id,
        type: 'review.candidates.submitted',
        actor: ctx.userId,
        payload,
      });

      // Reemplazo por (historia, ronda, eje, pasada): el total sale de lo vigente, no de lo enviado.
      const current = currentCandidates(
        [...events, { type: 'review.candidates.submitted', payload }],
        story.story_id,
        round,
        plan,
      );
      const total = current.reduce((n, c) => n + c.findings.length, 0);
      return { ok: true, data: { received: input.findings.length, pass_total: total } };
    },
  };
}
