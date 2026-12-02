import {
  hasCapability,
  type TaskSystemAdapter,
  type TaskSystemCapability,
  type TenantCtx,
} from '@sdlc/adapters-contracts';

/** Lo que el helper necesita de un logger: la forma de pino. */
export interface CapabilityLogger {
  info(obj: Record<string, unknown>, msg?: string): void;
}

/**
 * Transiciona el work item si el adapter tiene la capacidad `transition`. Si no, deja el log
 * `task_system.capability_skipped` y sigue: la story avanza igual en el flow.
 */
export async function transitionIfSupported(
  taskSystem: TaskSystemAdapter,
  externalId: string,
  status: string,
  ctx: TenantCtx,
  op: string,
  flow: { flow_id: string; project: string },
  logger?: CapabilityLogger,
): Promise<void> {
  if (!hasCapability(taskSystem, 'transition')) {
    logCapabilitySkipped(logger, 'transition', op, externalId, ctx, flow);
    return;
  }
  await taskSystem.transition(externalId, status, ctx);
}

export function logCapabilitySkipped(
  logger: CapabilityLogger | undefined,
  capability: TaskSystemCapability,
  op: string,
  externalId: string,
  ctx: TenantCtx,
  flow: { flow_id: string; project: string },
): void {
  logger?.info({
    evt: 'task_system.capability_skipped',
    tenant_id: ctx.tenantId,
    workspace_id: flow.project,
    flow_id: flow.flow_id,
    capability,
    op,
    external_id: externalId,
  });
}
