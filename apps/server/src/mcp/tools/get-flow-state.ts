import { z } from 'zod';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { FlowStore } from '../../state/index.js';
import { resolveFlowForCtx } from './flow-access.js';
import type { AdminStore } from '../../admin/store.js';
import { workspaceSelfSignoff } from '../../admin/self-signoff.js';
import { approvalRefsOf, currentApprovals } from '@sdlc/core';
import { docStatusOf } from '../../approvals/doc-status.js';
import { isLocalId } from '../../integrations/creation.js';
import { APPROVALS_OFF, pendingApprovalOf, type ApprovalPolicy } from '../../approvals/policy.js';

export const GetFlowStateInput = z.object({
  flow_id: z.string().min(1),
  /**
   * Sólo para el CLI (`sdlc eval new`): devuelve en `recent_events` los eventos de estos
   * tipos, hasta `EVENT_TYPES_LIMIT`, en vez de los últimos 10 del flow.
   */
  event_types: z.array(z.string().min(1)).max(10).optional(),
});
export const EVENT_TYPES_LIMIT = 50;
export type GetFlowStateInput = z.infer<typeof GetFlowStateInput>;

export function makeGetFlowStateTool(
  store: FlowStore,
  adminStore?: AdminStore,
  approvals: ApprovalPolicy = APPROVALS_OFF,
) {
  return {
    name: 'get_flow_state',
    description:
      'Returns the current phase, status, and artifact references for a flow, plus the most recent events. Use this at the start of any session to know where you are. flow_id accepts the full id (tenant:workspace:slug) or just the slug, searched among your workspaces; if the slug is in several, it lists the full ids. `stories_without_ticket` ([{story_id, ticket: false}]) lists the stories with a `local-` id, which exist only in sdlc-mcp; it is omitted when there are none.',
    inputSchema: GetFlowStateInput,
    handler: async (input: GetFlowStateInput, ctx: TenantCtx) => {
      const resolved = await resolveFlowForCtx(store, ctx, input.flow_id, { archived: 'read', bySlug: 'read' });
      if (!resolved.ok) return { ok: false, error: resolved.error };
      // La guarda completa (tenant + workspace) vive en resolveFlowForCtx, la misma que
      // usan las tools de escritura. Antes acá sólo se comparaba el tenant, y como el
      // deploy es single-tenant eso no filtraba nada: cualquier usuario autenticado leía
      // el estado entero de un flow de otro workspace —prd_ref/rfc_ref con URLs de Drive,
      // título y los últimos 10 eventos—. Corre antes de listar los eventos: si el acceso
      // está denegado no se toca el store.
      const flow = resolved.flow;

      const allEvents = await store.listEvents(flow.flow_id);
      const events = input.event_types
        ? allEvents.filter((e) => input.event_types!.includes(e.type)).slice(-EVENT_TYPES_LIMIT)
        : allEvents.slice(-10);
      const workspace = {
        workspace_id: flow.project,
        self_signoff: await workspaceSelfSignoff(adminStore, flow.project),
      };
      // Aprobaciones vigentes (del sha256 actual de cada artefacto) y la que espera el flow.
      const vigentes = currentApprovals(await store.listApprovals(flow.flow_id), approvalRefsOf(flow));
      const approvalsView = Object.fromEntries(
        Object.entries(vigentes).map(([artifact, a]) => [
          artifact,
          {
            sha256: a.sha256,
            approved_by: a.approved_by,
            approved_at: a.approved_at,
            self_signed: a.self_signed,
            // Si el documento en Drive ya muestra la aprobación (updated), o falló (failed).
            doc_status: docStatusOf(allEvents, artifact, a.sha256) ?? null,
          },
        ]),
      );
      const pending_approval = pendingApprovalOf(flow, vigentes, approvals);
      const storyList = await store.listStoriesByFlow(flow.flow_id);
      // El id completo de cada historia (el que piden claim_story y compañía), en compacto también.
      const stories = storyList.map((s) => s.story_id);
      // Estado de cada historia, para no pedir verbose ni un get_implementation_context por historia.
      // Clave: lo que sigue al último `::` del story_id: el external_id, o `578~2` en una reabierta
      // (comparte external_id con la original, así que external_id solo pisaría una entrada).
      const story_status = Object.fromEntries(storyList.map((s) => [s.story_id.slice(s.story_id.lastIndexOf('::') + 2), s.status]));
      // Las historias sin ticket (id local): la marca sale del id, no de la configuración vigente.
      const sinTicket = storyList.filter((s) => isLocalId(s.external_id)).map((s) => ({ story_id: s.story_id, ticket: false }));
      // Historial de un workspace unido: cada historia con el link a su issue original,
      // que sigue donde estaba. Sólo viaja en flows archivados.
      const archived = flow.merged_from
        ? {
            merged_from: flow.merged_from,
            merged_into: flow.project,
            stories: storyList.map((s) => ({ story_id: s.story_id, title: s.title, status: s.status, external_id: s.external_id, external_url: s.external_url, ...(isLocalId(s.external_id) ? { ticket: false } : {}) })),
          }
        : undefined;
      return {
        ok: true,
        data: { flow, workspace, approvals: approvalsView, pending_approval, stories, story_status, ...(sinTicket.length > 0 ? { stories_without_ticket: sinTicket } : {}), recent_events: events, ...(archived ? { archived } : {}) },
        next_actions: nextActionsFor(flow.current_phase, flow.status, storyList.length > 0),
      };
    },
  };
}

function nextActionsFor(phase: string, status: string, hasStories = false): string[] {
  // Flow desde un ticket: el borrador ya está armado, sólo falta la confirmación y registrarlo.
  // Con las historias ya registradas el flow sigue en spec_ready hasta sync_backlog.
  if (status === 'spec_ready' && hasStories) return ['sync_backlog']; // next_actions
  if (status === 'spec_ready') return ['request_approval', 'create_stories({from_draft})', 'sync_ticket_spec']; // next_actions
  switch (phase) {
    case 'prd':
      return ['submit_prd', 'validate_prd'];
    case 'rfc':
      return ['generate_rfc_skeleton', 'submit_rfc', 'validate_rfc'];
    case 'shaping':
      return ['propose_breakdown', 'create_epic'];
    case 'implementation':
      return ['claim_story', 'report_progress'];
    case 'qa':
      return ['generate_qa_plan', 'submit_qa_results'];
    case 'review':
      return ['request_code_review', 'submit_review_outcome'];
    default:
      return [];
  }
}
