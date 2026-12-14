import { z } from 'zod';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { FlowComponent, RoleId, StoryInput } from '@sdlc/core';
import type { TaskSystemProvider } from '../../adapters/task-system-provider.js';
import { ticketSourceFor } from '../../adapters/task-system-provider.js';
import type { DocStoreProvider } from '../../adapters/doc-store-provider.js';
import type { AdminStore } from '../../admin/store.js';
import type { Labels } from '../../config/labels.js';
import type { IntegrationConfigStore } from '../../integrations/types.js';
import { APPROVALS_OFF, invalidateApprovalsWithEvents, type ApprovalPolicy } from '../../approvals/policy.js';
import type { FlowStore } from '../../state/index.js';
import { backlogSha256 } from '../../shaping/backlog-draft.js';
import { storeBacklogDraft } from '../../shaping/store-draft.js';
import { readAnchorDraft } from '../../shaping/ticket-read.js';
import { resolveFlowForCtx } from './flow-access.js';
import { assertRole } from './role-guard.js';
import { assertFlowNotAborted } from './abort-flow.js';

export const SyncTicketSpecInput = z.object({
  flow_id: z.string().min(1),
});
export type SyncTicketSpecInput = z.infer<typeof SyncTicketSpecInput>;

export interface SyncTicketSpecDeps {
  taskSystemProvider: TaskSystemProvider;
  docStoreProvider: DocStoreProvider;
  adminStore?: AdminStore | undefined;
  approvals?: ApprovalPolicy | undefined;
  labels?: Labels | undefined;
  integrations?: IntegrationConfigStore | undefined;
}

const sameList = (a: readonly string[] = [], b: readonly string[] = []): boolean =>
  JSON.stringify(a.map((x) => x.trim())) === JSON.stringify(b.map((x) => x.trim()));

/**
 * `sync_ticket_spec` (RFC jira-y-flujo-configurable, "Bloqueos y cambios del ticket al tomar"):
 * relee el ancla, vuelve a armar el borrador con su sha256 nuevo y devuelve un link de
 * aprobación nuevo. Sólo cambia historias en `created`; una historia ya tomada que dejó de estar
 * en el ticket se informa y no se toca (se descarta con `discard_story` si corresponde).
 * Es de sólo lectura sobre Jira.
 */
export function makeSyncTicketSpecTool(store: FlowStore, deps: SyncTicketSpecDeps) {
  return {
    name: 'sync_ticket_spec',
    description:
      'Flow with ticket origin only. Re-reads the anchor ticket (and its subtasks or links), rebuilds the backlog draft with its new description sha256 and returns a new approval link. Use it when claim_story rejected a story because the ticket changed since the confirmation. Only stories in created are updated (title, criteria, blocked_by; their confirmation is cleared until the new approval); a claimed story that left the ticket is reported and not touched (discard_story if it applies). Read-only on the task system. Needs role product-manager, tech-lead or pmo.',
    inputSchema: SyncTicketSpecInput,
    handler: async (input: SyncTicketSpecInput, ctx: TenantCtx) => {
      const resolved = await resolveFlowForCtx(store, ctx, input.flow_id);
      if (!resolved.ok) return { ok: false, error: resolved.error };
      const flow = resolved.flow;

      const allowed: RoleId[] = ['product-manager', 'tech-lead', 'pmo'];
      const roleDenied = assertRole(ctx, allowed, 'sync_ticket_spec', flow.project);
      if (roleDenied) {
        return {
          ok: false,
          error: `${roleDenied} Verificá tus roles con whoami y pedile a alguien con rol ${allowed.join(', ')} en ese workspace que ejecute sync_ticket_spec.`,
        };
      }
      const abortedDenied = assertFlowNotAborted(flow, 'sync_ticket_spec');
      if (abortedDenied) return { ok: false, error: abortedDenied };
      if (flow.origin !== 'ticket' || !flow.spec_ref) {
        return { ok: false, error: 'sync_ticket_spec sólo vale en un flow con origen ticket (el que se abrió con start_flow y external_ref).' };
      }

      const cfg = await deps.integrations?.getTaskSystemConfig(ctx.tenantId, flow.project);
      const source = ticketSourceFor(cfg);
      if (!source.ok) {
        const system = source.reason === 'invalid' ? source.label : 'Jira o Notion';
        return { ok: false, error: `La config de ${system} del workspace falta o es inválida; corregila con sdlc server integrations validate. No se cambió nada.` };
      }

      const read = await readAnchorDraft({
        key: flow.spec_ref.external_id,
        source: source.source,
        flow,
        ctx,
        taskSystemProvider: deps.taskSystemProvider,
        tool: 'sync_ticket_spec',
      });
      if (!read.ok) return { ok: false, error: read.error, ...(read.data ? { data: read.data } : {}) };
      const { anchor, draft } = read;

      const stories = await store.listStoriesByFlow(flow.flow_id);
      // La última historia de cada clave (un re-registro por QA funcional deja la vieja en merged).
      const latest = new Map(stories.map((s) => [s.external_id, s]));
      const inDraft = new Map(draft.stories.map((s) => [s.external_ref!, s]));
      const sha256 = backlogSha256(draft.epic, draft.stories);
      const unchanged = flow.backlog_draft?.sha256 === sha256 && flow.spec_ref.sha256 === draft.anchor_sha256;

      const removedCreated: string[] = [];
      const removedTaken: string[] = [];
      for (const [key, st] of latest) {
        if (inDraft.has(key) || st.status === 'merged' || st.status === 'discarded') continue;
        (st.status === 'created' ? removedCreated : removedTaken).push(key);
      }
      const newTickets = draft.stories.map((s) => s.external_ref!).filter((k) => !latest.has(k));

      if (unchanged) {
        return {
          ok: true,
          data: {
            changed: false,
            sha256,
            message: 'El ancla y los tickets no cambiaron desde el borrador: no hay nada que rearmar ni que volver a confirmar.',
            removed_from_ticket: { created: removedCreated, taken: removedTaken },
            new_tickets: newTickets,
          },
          next_actions: ['get_flow_state'],
        };
      }

      // El flow se actualiza antes que el borrador: si el borrador falla, `sync_ticket_spec` se puede repetir.
      const known = new Map((flow.components ?? []).map((c) => [c.name, c]));
      for (const c of draft.components) known.set(c.name, c as FlowComponent);
      await store.updateFlow(flow.flow_id, {
        spec_ref: {
          external_id: anchor.external_id,
          url: anchor.url,
          sha256: draft.anchor_sha256,
          pending_count: draft.pending.length,
        },
        spec_context: draft.context,
        components: [...known.values()],
      });
      await store.appendEvent({
        flow_id: flow.flow_id,
        type: 'spec.registered',
        actor: ctx.userId,
        payload: {
          external_id: anchor.external_id,
          sha256: draft.anchor_sha256,
          pending_count: draft.pending.length,
          work: draft.stories.map((st) => st.external_ref),
          context: draft.context.map((c) => c.external_id),
          resync: true,
        },
      });
      const current = (await store.getFlow(flow.flow_id)) ?? flow;
      const stored = await storeBacklogDraft(
        {
          store,
          docStoreProvider: deps.docStoreProvider,
          adminStore: deps.adminStore,
          approvals: deps.approvals ?? APPROVALS_OFF,
          labels: deps.labels,
        },
        { flow: current, ctx, epic: draft.epic, stories: draft.stories as StoryInput[], strictPrimary: false },
      );
      if (!stored.ok) {
        // El ancla nueva ya quedó en spec_ref: sin esto, la aprobación del contenido viejo seguiría vigente
        // y el próximo claim pasaría con una descripción que nadie confirmó.
        await invalidateApprovalsWithEvents(store, flow.flow_id, ctx.userId, [
          { artifacts: ['acceptance_criteria'], reason: 'content_changed' },
        ]);
        return {
          ok: false,
          error: `No se pudo guardar el borrador (${stored.error}). Se invalidó la aprobación de los criterios. Reintentá sync_ticket_spec.`,
        };
      }

      // Sólo las historias en created. Su confirmación vieja ya no vale: la retoma claim_story de la aprobación nueva.
      const updated: string[] = [];
      for (const st of stories) {
        const d = inDraft.get(st.external_id);
        if (st.status !== 'created' || latest.get(st.external_id) !== st || !d) continue;
        await store.updateStory(st.story_id, {
          title: d.title,
          acceptance_criteria: d.acceptance_criteria,
          blocked_by: d.blocked_by ?? [],
          criteria_confirmation: null,
        });
        if (st.title !== d.title || !sameList(st.acceptance_criteria, d.acceptance_criteria) || !sameList(st.blocked_by, d.blocked_by)) {
          updated.push(st.external_id);
        }
      }

      const docUrl = stored.doc_ref?.url;
      return {
        ok: true,
        data: {
          changed: true,
          backlog: {
            sha256: stored.sha256,
            doc_url: docUrl ?? null,
            story_count: draft.stories.length,
            criteria_count: stored.criteria_count,
            approval: stored.approval,
            ...(stored.publish_error ? { publish_error: stored.publish_error } : {}),
          },
          stories_updated: updated,
          removed_from_ticket: { created: removedCreated, taken: removedTaken },
          new_tickets: newTickets,
          ...(draft.pending.length > 0 ? { pending_points: draft.pending } : {}),
        },
        next_actions: [
          `Pedile a una persona con rol product-manager (o tech-lead) que revise el Backlog${docUrl ? ` (${docUrl})` : ''} y apruebe los criterios en ${stored.approval.url} (vence ${stored.approval.expires_at}). Vos no abras el link.`,
          ...(removedTaken.length > 0
            ? [`${removedTaken.join(', ')} ya está tomada y dejó de estar en el ticket: no se tocó. Si no se va a hacer, descartala con discard_story.`]
            : []),
          ...(removedCreated.length > 0
            ? [`${removedCreated.join(', ')} dejó de estar en el ticket y sigue creada: no se tocó. Descartala con discard_story si no se va a hacer.`]
            : []),
          ...(newTickets.length > 0
            ? [`Hay tickets nuevos sin registrar (${newTickets.join(', ')}): con la aprobación vigente, registralos con create_stories({stories}) pasando sólo esas historias del borrador.`]
            : []),
          ...(draft.pending.length > 0
            ? [`El ancla tiene ${draft.pending.length} punto(s) PROPUESTO sin resolver: hay que cerrarlos en ${source.source.label} antes de tomar historias.`]
            : []),
        ],
      };
    },
  };
}
