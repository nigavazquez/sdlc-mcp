import { z } from 'zod';
import { lazyHistogram } from '../../telemetry/meter.js';
import { transitionIfSupported, type CapabilityLogger } from './task-system-capabilities.js';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { TaskSystemProvider } from '../../adapters/task-system-provider.js';
import type { Catalog } from '@sdlc/catalog';
import type { FlowStore } from '../../state/index.js';
import { resolveStoryComponent, scenarioForStory, storyBranchFields, storyTargetFields } from './story-component.js';
import { resolveBareStoryKey, resolveStoryForCtx } from './flow-access.js';
import { canTransition } from '../../stories/index.js';
import { assertRole } from './role-guard.js';
import { assertFlowNotAborted } from './abort-flow.js';
import { SkillsHaveInput } from '../shape/skills-have.js';
import { isValidRefName, issueStoryLease, type GateStore } from '../../gate/index.js';
import type { IntegrationConfigStore } from '../../integrations/types.js';
import { checkTicketClaim, readTicketSpecBundle, restampConfirmation } from '../../shaping/ticket-claim.js';
import { taskSystemFor } from '../../adapters/task-system-provider.js';

const claimDuration = lazyHistogram('claim_story_duration_ms', {
  description: 'Latencia de claim_story, por resultado (ok | rejected)',
  unit: 'ms',
});

/**
 * Gate de repos habilitados (RFC sdlc-repo-onboarding). Prendido, cada claim aceptado
 * devuelve `data.gate_lease`, el permiso que el gate del repo valida contra el server.
 * Apagado (`GATE_API_ENABLED=false`) o ausente, la respuesta queda como antes.
 */
export interface ClaimStoryGate {
  store: GateStore;
  enabled: boolean;
}

export const ClaimStoryInput = z.object({
  story_id: z.string().min(1),
  developer_id: z.string().min(1),
  branch: z
    .string()
    .min(1)
    .max(250)
    .refine(isValidRefName, { message: 'nombre de rama inválido (git check-ref-format)' })
    .refine((b) => !b.startsWith('refs/') && !b.startsWith('-'), {
      message: 'pasá el nombre corto de la rama (feat/x), no la ref completa',
    })
    .optional(),
  ...SkillsHaveInput,
});
export type ClaimStoryInput = z.infer<typeof ClaimStoryInput>;

export function makeClaimStoryTool(
  store: FlowStore,
  taskSystemProvider: TaskSystemProvider,
  catalog: Catalog,
  gate?: ClaimStoryGate,
  logger?: CapabilityLogger,
  /** Config de integración por workspace: sólo la leen los flows con origen ticket. */
  integrations?: IntegrationConfigStore,
) {
  const tool = {
    name: 'claim_story',
    description:
      'Marks a story as claimed by the given developer. Idempotent if the same developer re-claims while the story is claimed, in_progress or blocked: returns the bundle with idempotent=true and a fresh gate_lease, without changing the status or emitting story.claimed (use it to recover the lease in a new session; for blocked, the next step is report_progress in_progress). Also re-claimable by the assignee in in_review without QA result (back to in_progress, fresh lease). Others, qa_passed and merged are rejected. Optional `branch` (short git branch name, e.g. feat/x): with the gate enabled the lease is issued already bound to that branch and gate_lease.branch echoes it; a lease bound to another branch denies writes there (branch_mismatch). Without it the lease binds to the branch of the first gate check. Invalid ref names are rejected. Otherwise transitions the external work item to Active and emits story.claimed. In a flow with ticket origin, a story in created first re-reads the anchor and its ticket (one batch) and is rejected, changing nothing, if the description changed since the confirmation (the approval is invalidated: run sync_ticket_spec), the anchor has PROPUESTO points, the ticket has an open "is blocked by", or Jira does not answer; on success it returns ticket_spec (the anchor and ticket description in markdown, never stored).',
    inputSchema: ClaimStoryInput,
    handler: async (input: ClaimStoryInput, ctx: TenantCtx) => {
      // Una clave sola (KAN-5, 380) se acepta si es única en los workspaces del usuario.
      let storyId = input.story_id;
      if (!storyId.includes('::')) {
        const bare = await resolveBareStoryKey(store, ctx, storyId);
        if (!bare.ok) return { ok: false, error: bare.error };
        storyId = bare.storyId;
      }
      const resolved = await resolveStoryForCtx(store, ctx, storyId);
      if (!resolved.ok) return { ok: false, error: resolved.error };
      const { story, flow } = resolved;

      // Guarda de rol antes de cualquier side-effect. El chequeo de identidad de
      // abajo (`developer_id === ctx.userId`) **ata** al actor a la story, pero no
      // dice nada de si ese actor tiene derecho a implementar: sin esto, cualquier
      // miembro del workspace se autoasignaba trabajo.
      //
      // `developer` solo, sin break-glass, y a propósito. El catálogo le asigna la
      // fase `implement` únicamente a `developer`, y `tech-lead` es break-glass en
      // las guardas de verificación (submit_qa_results, submit_review_outcome):
      // sumarlo también acá le daría los dos lados del mismo cambio. Un tech-lead
      // que además escribe código lleva el rol `developer` en ese workspace, que es
      // lo que el modelo ya sabe expresar.
      // La salida ejecutable es el rol, no otra persona: en un equipo chico "pedile
      // a alguien con rol developer" no es una salida —puede no haber nadie más—, y
      // el caso real es un tech-lead que además implementa. Ese caso se resuelve
      // teniendo el rol `developer` en el workspace, que es lo que el mensaje
      // nombra, con el mismo lugar y la misma re-autenticación que
      // `assertWorkspaceAccess`: los roles vienen del claim del token.
      const roleDenied = assertRole(ctx, ['developer'], 'claim_story', flow.project);
      if (roleDenied) {
        return {
          ok: false,
          error:
            `${roleDenied} Verificá tus roles con whoami. Para tomar una story necesitás el rol developer ` +
            `en el workspace "${flow.project}" — incluso si sos tech-lead: implementar y verificar el mismo ` +
            'cambio son roles distintos a propósito. Pedí a un admin que te asigne el rol developer en ese ' +
            'workspace desde el panel admin (Workspaces → miembros) y volvé a loguearte para que el token ' +
            'traiga el rol nuevo; si la story es de otra persona, que la tome quien la va a implementar.',
        };
      }

      // Un flow abandonado no reparte trabajo nuevo.
      const abortedDenied = assertFlowNotAborted(flow, 'claim_story');
      if (abortedDenied) return { ok: false, error: abortedDenied };

      if (input.developer_id !== ctx.userId) {
        return {
          ok: false,
          error: 'developer_id must match the authenticated userId (ctx.userId)',
        };
      }

      // Rama, prefijo del PR y rama base del componente (sólo los campos que aplican).
      const branchFields = (s: typeof story) => {
        const c = resolveStoryComponent(flow, s);
        return storyBranchFields(flow, s, c.ok ? c.component : undefined);
      };

      const buildBundle = async (s: typeof story) => {
        const promptBundle = await catalog.getRolePrompt(
          'developer',
          'implement',
          scenarioForStory(flow, s),
        );
        return {
          story: s,
          rfc_ref: flow.rfc_ref ?? null,
          epic_external_id: flow.epic_external_id ?? null,
          architecture_mode: flow.architecture_mode ?? null,
          codebase_status: flow.codebase_status ?? null,
          ...storyTargetFields(flow, s),
          ...branchFields(s),
          skills: promptBundle.skills,
        };
      };

      // Sólo se llama con el claim ya aceptado: un rechazo nunca emite lease. Un
      // re-claim emite uno nuevo y el store revoca el anterior de la story.
      const gateLease = async (s: typeof story) =>
        gate?.enabled
          ? {
              gate_lease: await issueStoryLease(gate.store, {
                tenantId: ctx.tenantId,
                workspaceId: flow.project,
                storyId: s.story_id,
                flowId: flow.flow_id,
                userId: ctx.userId,
                ...(input.branch ? { branch: input.branch } : {}),
              }),
            }
          : {};

      // Flow fix con la puerta del repro prendida: los tests que la nota de cambio declaró, para
      // que el hook los guarde en lease.json. Sin puerta, sin nota o con no_repro, no hay campo.
      const reproFields = async (): Promise<{ repro_files?: string[] }> => {
        if (!gate?.enabled || !integrations || flow.initiative_type !== 'fix') return {};
        const process = await integrations.getProcessConfig(ctx.tenantId, flow.project);
        if (!process?.gate?.lock_repro_tests) return {};
        const events = await store.listEvents(flow.flow_id);
        const note = events.filter((e) => e.type === 'change_note.submitted').at(-1);
        const files = (note?.payload as { repro_files?: unknown } | undefined)?.repro_files;
        return Array.isArray(files) && files.length > 0 && files.every((f) => typeof f === 'string')
          ? { repro_files: files as string[] }
          : {};
      };

      // Re-claim del mismo assignee: sólo reemite el lease (sesión nueva, lease vencido o
      // revocado). No toca el estado ni emite `story.claimed`. in_review/qa_passed/merged
      // quedan afuera a propósito: ahí la story ya no es del developer.
      if (
        (story.status === 'claimed' ||
          story.status === 'in_progress' ||
          story.status === 'blocked') &&
        story.assignee === input.developer_id
      ) {
        // Flow ticket: la descripción se relee a mejor esfuerzo. Una historia ya tomada nunca se
        // rechaza por Jira (report_progress, QA y review no dependen de él).
        const ticketSpec =
          flow.origin === 'ticket'
            ? await readTicketSpecBundle({ store, taskSystemProvider, integrations }, flow, story, ctx)
            : {};
        return {
          ok: true,
          data: { ...(await buildBundle(story)), idempotent: true, ...ticketSpec, ...(await gateLease(story)), ...(await reproFields()) },
          next_actions:
            story.status === 'in_progress'
              ? ['report_progress({status:"in_review", pr_url})']
              : ['report_progress({status:"in_progress"})'],
        };
      }
      // Corregir antes del QA: el mismo assignee vuelve a in_progress con lease nuevo mientras la
      // story siga en in_review. Un resultado de QA saca a la story de in_review (passed → qa_passed,
      // blocked → blocked), así que en in_review nunca hay QA enviado.
      if (story.status === 'in_review' && story.assignee === input.developer_id && canTransition('in_review', 'in_progress')) {
        const taskSystem = await taskSystemFor(taskSystemProvider, ctx, flow, story.external_id);
        await transitionIfSupported(taskSystem, story.external_id, 'Active', ctx, 'claim_story', flow, logger);
        const reopened = await store.updateStory(story.story_id, { status: 'in_progress' });
        await store.appendEvent({
          flow_id: flow.flow_id,
          type: 'progress.reported',
          actor: ctx.userId,
          payload: {
            story_id: story.story_id,
            status: 'in_progress',
            pr_url: reopened.pr_url ?? null,
            notes: 'reclaimed_in_review',
          },
        });
        const ticketSpec =
          flow.origin === 'ticket'
            ? await readTicketSpecBundle({ store, taskSystemProvider, integrations }, flow, reopened, ctx)
            : {};
        return {
          ok: true,
          data: { ...(await buildBundle(reopened)), reopened: true, ...ticketSpec, ...(await gateLease(reopened)), ...(await reproFields()) },
          next_actions: ['report_progress({status:"in_review", pr_url})'],
        };
      }
      // QA passed: sigue en review, no hay nada que corregir hasta que el review decida.
      if (story.status === 'qa_passed' && story.assignee === input.developer_id) {
        return {
          ok: false,
          error:
            'Cannot claim story: el QA ya pasó (status=qa_passed) y la historia espera el review. ' +
            'Esperá el review; si pide cambios, la historia vuelve a in_progress y la reclamás de nuevo.',
        };
      }
      if (story.status !== 'created') {
        return {
          ok: false,
          error: `Cannot claim story: already claimed by ${story.assignee ?? 'unknown'} (status=${story.status})`,
        };
      }

      // Flow ticket: relee el ancla y el ticket en lote antes de cambiar nada. Falla cerrado: si
      // algo cambió, hay un punto pendiente, un bloqueo abierto o Jira no responde, no se toma.
      let ticketSpec: object = {};
      if (flow.origin === 'ticket') {
        const checked = await checkTicketClaim({ store, taskSystemProvider, integrations }, flow, story, ctx);
        if (!checked.ok) {
          return { ok: false, error: checked.error, ...(checked.next_actions ? { next_actions: checked.next_actions } : {}) };
        }
        ticketSpec = { ticket_spec: checked.spec };
        await restampConfirmation(store, flow, story);
      }

      const taskSystem = await taskSystemFor(taskSystemProvider, ctx, flow, story.external_id);
      await transitionIfSupported(taskSystem, story.external_id, 'Active', ctx, 'claim_story', flow, logger);
      const updated = await store.updateStory(story.story_id, {
        status: 'claimed',
        assignee: input.developer_id,
      });
      await store.appendEvent({
        flow_id: flow.flow_id,
        type: 'story.claimed',
        actor: ctx.userId,
        payload: {
          story_id: story.story_id,
          external_id: story.external_id,
          developer_id: input.developer_id,
        },
      });

      return {
        ok: true,
        data: { ...(await buildBundle(updated)), ...ticketSpec, ...(await gateLease(updated)), ...(await reproFields()) },
        next_actions: ['report_progress({status:"in_progress"})'],
      };
    },
  };
  // La latencia entera de la tool (incluida la lectura de Jira de un flow ticket) alimenta la alerta de p95.
  return {
    ...tool,
    handler: async (input: ClaimStoryInput, ctx: TenantCtx) => {
      const started = performance.now();
      let result = 'rejected';
      try {
        const res = await tool.handler(input, ctx);
        if ((res as { ok?: boolean }).ok) result = 'ok';
        return res;
      } finally {
        claimDuration.record(performance.now() - started, { result });
      }
    },
  };
}
