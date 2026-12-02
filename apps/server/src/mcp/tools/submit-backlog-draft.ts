import { z } from 'zod';
import { EpicInput, StoryInput } from '@sdlc/core';
import type { DocStoreProvider } from '../../adapters/doc-store-provider.js';
import { APPROVALS_OFF, type ApprovalPolicy } from '../../approvals/policy.js';
import { storeBacklogDraft } from '../../shaping/store-draft.js';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { FlowStore } from '../../state/index.js';
import type { AdminStore } from '../../admin/store.js';
import { resolveFlowForCtx } from './flow-access.js';
import { assertRole } from './role-guard.js';
import { assertFlowNotAborted } from './abort-flow.js';
import { validateBreakdown } from '../../validation/breakdown.js';
import type { Labels } from '../../config/labels.js';

export const SubmitBacklogDraftInput = z.object({
  flow_id: z.string().min(1),
  epic: EpicInput,
  stories: z.array(StoryInput).min(1),
});
export type SubmitBacklogDraftInput = z.infer<typeof SubmitBacklogDraftInput>;

/**
 * `submit_backlog_draft` (RFC criterios-confirmados-por-pm, historia B2): el PMO envía
 * la épica y las historias, con sus criterios ya revisados, para que el PM los
 * confirme en bloque antes de crear nada en el sistema de tareas.
 *
 * Guarda el borrador con su `sha256` canónico, publica el documento "Backlog" como
 * Draft y devuelve el link de aprobación para el rol product-manager. Reenviarlo lo
 * reemplaza; si el contenido cambió, la aprobación anterior deja de estar vigente.
 */
export function makeSubmitBacklogDraftTool(
  store: FlowStore,
  docStoreProvider: DocStoreProvider,
  adminStore?: AdminStore,
  approvals: ApprovalPolicy = APPROVALS_OFF,
  labels?: Labels,
) {
  return {
    name: 'submit_backlog_draft',
    description:
      'Submits the draft backlog (epic + stories with their acceptance criteria) for the product-manager to confirm before anything is created in the task system. Requires role pmo or tech-lead and status=rfc_ready, before create_epic. Stores the draft with a canonical sha256, publishes a "Backlog" document as Draft and returns the approval link for the product-manager. Resubmitting replaces the draft; if the content changed, the previous approval is no longer current. Does NOT approve anything.',
    inputSchema: SubmitBacklogDraftInput,
    handler: async (input: SubmitBacklogDraftInput, ctx: TenantCtx) => {
      const resolved = await resolveFlowForCtx(store, ctx, input.flow_id);
      if (!resolved.ok) return { ok: false, error: resolved.error };
      const flow = resolved.flow;

      const roleDenied = assertRole(ctx, ['pmo', 'tech-lead'], 'submit_backlog_draft', flow.project);
      if (roleDenied) {
        return {
          ok: false,
          error: `${roleDenied} El borrador de backlog lo envía alguien con rol pmo o tech-lead; lo aprueba el product-manager.`,
        };
      }
      const abortedDenied = assertFlowNotAborted(flow, 'submit_backlog_draft');
      if (abortedDenied) return { ok: false, error: abortedDenied };

      if (flow.status !== 'rfc_ready') {
        return {
          ok: false,
          error: `No se puede enviar el borrador de backlog: el flow está en "${flow.status}" y se espera "rfc_ready" (RFC aprobado, antes de crear la épica).`,
          next_actions: ['get_flow_state'],
        };
      }
      if (flow.epic_external_id) {
        return {
          ok: false,
          error: `La épica ${flow.epic_external_id} ya está creada: el borrador se aprueba antes de crear nada en el sistema de tareas.`,
        };
      }

      const validation = validateBreakdown({ epic: input.epic, stories: input.stories });
      const errors = validation.issues.filter((i) => i.severity === 'error');
      if (errors.length > 0) {
        return {
          ok: false,
          error: `El borrador no pasa la validación: ${errors.map((e) => e.message).join(' ')}`,
          data: { validation },
        };
      }

      const stored = await storeBacklogDraft(
        { store, docStoreProvider, adminStore, approvals, labels },
        { flow, ctx, epic: input.epic, stories: input.stories, strictPrimary: true },
      );
      if (!stored.ok) return { ok: false, error: stored.error };
      const { sha256, doc_ref, publish_error, criteria_count, approval } = stored;

      return {
        ok: true,
        data: {
          sha256,
          status: 'draft' as const,
          doc_url: doc_ref?.url ?? null,
          ...(publish_error ? { publish_error } : {}),
          story_count: input.stories.length,
          criteria_count,
          approval,
          validation,
        },
        next_actions: [
          `Pedile a una persona con rol product-manager que revise el Backlog${doc_ref?.url ? ` (${doc_ref.url})` : ''} y apruebe los criterios en ${approval.url} (vence ${approval.expires_at}). Vos no abras el link.`,
          'get_role_prompt({role:"product-manager", phase:"acceptance-review", flow_id})',
        ],
      };
    },
  };
}
