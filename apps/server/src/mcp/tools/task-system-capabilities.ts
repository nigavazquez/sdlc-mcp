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
  logger?: CapabilityLogger,
): Promise<void> {
  if (!hasCapability(taskSystem, 'transition')) {
    logCapabilitySkipped(logger, 'transition', op, externalId);
    return;
  }
  await taskSystem.transition(externalId, status, ctx);
}

export function logCapabilitySkipped(
  logger: CapabilityLogger | undefined,
  capability: TaskSystemCapability,
  op: string,
  externalId: string,
): void {
  logger?.info({ evt: 'task_system.capability_skipped', capability, op, external_id: externalId });
}
