import { z } from 'zod';
import { EpicInput } from '@sdlc/core';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { TaskSystemProvider } from '../../adapters/task-system-provider.js';
import type { FlowStore } from '../../state/index.js';
import { resolveFlowForCtx } from './flow-access.js';
import { assertRole } from './role-guard.js';
import { crearEpic } from './backlog-core.js';
import type { IntegrationConfigStore } from '../../integrations/types.js';
import { readAndVerify, registrarEpicExterna } from './external-registration.js';
import { APPROVALS_OFF, backlogGuard, missingApproval, type ApprovalPolicy } from '../../approvals/policy.js';

export const CreateEpicInput = z.object({
  flow_id: z.string().min(1),
  /** Con `creation: external` es opcional: sin él vale la épica del borrador. */
  epic: EpicInput.optional(),
  /** Con `creation: external`, la clave de la épica que ya existe en el sistema de tareas. */
  external_ref: z.string().min(1).optional(),
});
export type CreateEpicInput = z.infer<typeof CreateEpicInput>;

const ANCLA_MSG = (ancla?: string) =>
  `Este flow nace de un ticket (${ancla ?? 'ancla'}): la épica es el ticket ancla y no se crea con create_epic. ` +
  'El próximo paso es create_stories({from_draft:true}) una vez aprobados los criterios del Backlog (get_flow_state muestra el estado).';

export function makeCreateEpicTool(
  store: FlowStore,
  taskSystemProvider: TaskSystemProvider,
  approvals: ApprovalPolicy = APPROVALS_OFF,
  integrations?: IntegrationConfigStore,
) {
  return {
    name: 'create_epic',
    description:
      'Creates the epic for the flow in the external task system (a local id if no component uses tickets, process.creation) and persists its external id on the flow. Requires status=rfc_ready and, if the workspace requires phase approval, a current approval of the RFC. With `creation: external` it does not create anything: `external_ref` is the key of the existing epic, read in one batch and verified (project, approved title, key not taken). With backlog approval on, the epic must be the one in the backlog draft whose acceptance criteria the product-manager approved (submit_backlog_draft).',
    inputSchema: CreateEpicInput,
    handler: async (input: CreateEpicInput, ctx: TenantCtx) => {
      const resolved = await resolveFlowForCtx(store, ctx, input.flow_id);
      if (!resolved.ok) return { ok: false, error: resolved.error };
      const flow = resolved.flow;

      // Guarda de rol antes de cualquier side-effect, y acá el orden importa de
      // verdad: `taskSystem.createEpic` escribe en el sistema externo de tareas y no
      // hay rollback. El catálogo le asigna `shaping` a `pmo`; `tech-lead` como
      // break-glass.
      const roleDenied = assertRole(ctx, ['pmo', 'tech-lead'], 'create_epic', flow.project);
      if (roleDenied) {
        return {
          ok: false,
          error:
            `${roleDenied} Verificá tus roles con whoami y pedile a alguien con rol pmo o tech-lead en ` +
            'ese workspace que ejecute create_epic.' +
            (flow.origin === 'ticket' ? ` ${ANCLA_MSG(flow.epic_external_id)}` : ''),
        };
      }

      // Un flow `aborted` no llega acá: el status requerido es `rfc_ready`.
      if (flow.status !== 'rfc_ready') {
        if (flow.origin === 'ticket') {
          return {
            ok: false,
            error: ANCLA_MSG(flow.epic_external_id),
            next_actions: ['get_flow_state'],
          };
        }
        return {
          ok: false,
          error: `Cannot create epic: flow status is "${flow.status}", expected "rfc_ready".`,
        };
      }
      if (flow.epic_external_id) {
        return {
          ok: false,
          error: `Epic already created for this flow: ${flow.epic_external_id}.`,
        };
      }
      // Antes de tocar el sistema de tareas, que no tiene rollback.
      if (approvals.required(flow.project)) {
        const sinRfc = await missingApproval(store, flow, 'rfc', 'create_epic', approvals.metrics);
        if (sinRfc) return { ok: false, error: `No se creó la épica. ${sinRfc}`, next_actions: ['get_flow_state'] };
      }

      const external = flow.creation === 'external';
      if (external && !input.external_ref) {
        return {
          ok: false,
          error: 'creation: external: falta external_ref (la clave de la épica que ya existe en el sistema de tareas). No se registró la épica.',
        };
      }
      if (!external && input.external_ref) {
        return { ok: false, error: 'Este flow crea las tareas con sdlc-mcp (creation: managed): no admite external_ref. No se creó la épica.' };
      }
      const epic = input.epic ?? (external ? flow.backlog_draft?.epic : undefined);
      if (!epic) {
        return { ok: false, error: 'Falta "epic" (título y descripción). No se creó la épica.' };
      }

      const guard = await backlogGuard(store, flow, approvals, 'create_epic', { epic }, ctx.userId);
      if ('error' in guard) return { ok: false, error: `No se creó la épica. ${guard.error}`, ...(guard.approval ? { data: { approval: guard.approval } } : {}), next_actions: ['get_flow_state'] };

      if (external) {
        const key = input.external_ref!;
        const verified = await readAndVerify(
          { store, taskSystemProvider, integrations },
          flow,
          ctx,
          [{ key, kind: 'epic', title: epic.title }],
          key,
          'la épica',
        );
        if (!verified.ok) return { ok: false, error: verified.error, next_actions: ['get_flow_state'] };
        const registered = await registrarEpicExterna(store, flow, verified.items.get(key)!, ctx);
        return { ok: true, data: { epic_ref: registered.ref, flow: registered.flow }, next_actions: ['create_stories'] };
      }

      const tickets = {
        adapter: () => taskSystemProvider.resolve(ctx, flow),
        process: await integrations?.getProcessConfig(ctx.tenantId, flow.project),
      };
      const { ref, flow: updated } = await crearEpic(store, tickets, flow, epic, ctx);

      return {
        ok: true,
        data: { epic_ref: ref, flow: updated },
        next_actions: ['create_stories'],
      };
    },
  };
}
