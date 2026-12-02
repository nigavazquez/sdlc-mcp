import { z } from 'zod';
import { EpicInput, StoryInput, type BacklogDocRef, type BacklogDraft } from '@sdlc/core';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { FlowStore } from '../../state/index.js';
import { isNoOpDocStoreAdapter, PrimaryDocStoreUnavailableError, type DocStoreProvider } from '../../adapters/doc-store-provider.js';
import { publishToSecondaries, recordPrimaryPublish, type MirrorRun } from '../../docs/mirrors.js';
import type { AdminStore } from '../../admin/store.js';
import { resolveFlowForCtx } from './flow-access.js';
import { assertRole } from './role-guard.js';
import { assertFlowNotAborted } from './abort-flow.js';
import { resolveDocFolderPath } from '../../docs/folder-path.js';
import { validateBreakdown } from '../../validation/breakdown.js';
import type { Labels } from '../../config/labels.js';
import { backlogSha256, renderBacklogMarkdown } from '../../shaping/backlog-draft.js';
import { APPROVALS_OFF, invalidateApprovalsWithEvents, type ApprovalPolicy } from '../../approvals/policy.js';
import { issueApprovalLink } from '../../approvals/links.js';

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

      const sha256 = backlogSha256(input.epic, input.stories);
      const previous = flow.backlog_draft;
      const changed = previous !== undefined && previous.sha256 !== sha256;

      // Documento "Backlog" en la carpeta del flow, como el PRD y el RFC. No es fatal:
      // el borrador vale por su sha256, el documento es para que el PM lo lea.
      const folderPath =
        flow.doc_folder_path ??
        (adminStore ? await resolveDocFolderPath({ adminStore, workspaceId: flow.project }) : [flow.project]);
      let doc_ref: BacklogDocRef | undefined = previous?.doc_ref;
      let publish_error: string | undefined;
      let mirrorRun: MirrorRun | undefined;
      try {
        const { primary: ds, secondaries } = await docStoreProvider.resolve(ctx, flow);
        const publishInput = {
          title: `Backlog: ${flow.title}`,
          markdown: renderBacklogMarkdown(flow, input.epic, input.stories, sha256, labels),
          doc_kind: 'backlog' as const,
          flow_folder: flow.slug,
          folder_path: folderPath,
        };
        let ref;
        try {
          ref = await ds.publish(publishInput, ctx);
        } catch (err) {
          if (!isNoOpDocStoreAdapter(ds)) recordPrimaryPublish(ds.kind, false);
          // Con destinos secundarios el principal es obligatorio: sin él, no se guarda nada.
          if (secondaries.length > 0) {
            return { ok: false, error: `El destino principal (${ds.kind}) falló: ${(err as Error).message}. No se guardó el borrador; reintentá submit_backlog_draft.` };
          }
          throw err;
        }
        if (!isNoOpDocStoreAdapter(ds)) recordPrimaryPublish(ds.kind, true);
        if (ref.id && ref.id !== 'noop') {
          doc_ref = {
            ...(ref.url ? { url: ref.url } : {}),
            external_id: ref.id,
            ...(ref.gdoc_id ? { gdoc_id: ref.gdoc_id } : {}),
          };
          if (secondaries.length > 0) {
            mirrorRun = await publishToSecondaries({ store, flow, ctx, secondaries, publishInput, target: { kind: 'backlog' }, sha256 });
            doc_ref.mirrors = mirrorRun.mirrors;
          }
        }
      } catch (err) {
        if (err instanceof PrimaryDocStoreUnavailableError) {
          recordPrimaryPublish(err.kind, false);
          console.warn('[submit_backlog_draft] primary doc store unavailable:', err.message);
          return { ok: false, error: `${err.message} Reintentá submit_backlog_draft.` };
        }
        publish_error = (err as Error).message;
      }

      const draft: BacklogDraft = {
        epic: input.epic,
        stories: input.stories,
        sha256,
        submitted_by: ctx.userId,
        submitted_at: new Date().toISOString(),
        ...(doc_ref ? { doc_ref } : {}),
      };
      const updated = await store.updateFlow(flow.flow_id, {
        backlog_draft: draft,
        ...(flow.doc_folder_path === undefined && doc_ref ? { doc_folder_path: folderPath } : {}),
      });

      mirrorRun?.startRetries();

      if (changed) {
        await invalidateApprovalsWithEvents(store, flow.flow_id, ctx.userId, [
          { artifacts: ['acceptance_criteria'], reason: 'content_changed' },
        ]);
      }
      const criteria_count = input.stories.reduce((n, s) => n + s.acceptance_criteria.length, 0);
      await store.appendEvent({
        flow_id: flow.flow_id,
        type: 'backlog.draft.submitted',
        actor: ctx.userId,
        payload: { sha256, story_count: input.stories.length, criteria_count, replaced: previous !== undefined, changed },
      });

      const approval = await issueApprovalLink({
        store,
        flow: updated,
        artifact: 'acceptance_criteria',
        requestedBy: ctx.userId,
        publicUrl: approvals.publicUrl,
      });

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
