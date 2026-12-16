import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { FlowStore } from '../../state/store.js';
import { assertWorkspaceAccess } from './workspace-access.js';

/**
 * Guarda de "workspace unido" (RFC unificar-workspaces): un workspace que se unió a otro
 * (`workspaces.merged_into`) no recibe trabajo nuevo. Hace falta aunque la membresía ya no
 * exista, porque un access token vive hasta una hora y todavía puede traer el workspace viejo.
 *
 * Para un acceso denegado sigue respondiendo lo de siempre: quien no es miembro ni del viejo ni del destino no ve
 * nada de la unión. Y el destino sólo se nombra si el ctx también es miembro de él: a quien no lo es no
 * se le revela a qué workspace se unió.
 */
export interface MergedWorkspace {
  /** Workspace al que se unió. */
  into: string;
  /** `true` si el ctx tiene acceso al destino: sólo entonces se puede nombrar. */
  nameable: boolean;
}

export async function findMergedWorkspace(
  store: Pick<FlowStore, 'getWorkspaceMergedInto'>,
  ctx: TenantCtx,
  workspaceId: string,
): Promise<MergedWorkspace | null> {
  const into = await store.getWorkspaceMergedInto(workspaceId);
  if (!into) return null;
  return { into, nameable: assertWorkspaceAccess(ctx, into) === null };
}

/**
 * Para las rutas que hoy empiezan con `assertWorkspaceAccess`: después de la unión el caso normal es un
 * token que lista sólo el destino, y la denegación de siempre ("pedí el alta en el workspace viejo") sería
 * imposible de cumplir. Si el workspace está unido y el ctx es miembro del viejo o del destino, devuelve la
 * unión; en cualquier otro caso `null` y el caller responde la denegación de siempre, sin revelar nada.
 */
export async function findMergedForMember(
  store: Pick<FlowStore, 'getWorkspaceMergedInto'>,
  ctx: TenantCtx,
  workspaceId: string,
): Promise<MergedWorkspace | null> {
  const merged = await findMergedWorkspace(store, ctx, workspaceId);
  if (!merged) return null;
  return merged.nameable || assertWorkspaceAccess(ctx, workspaceId) === null ? merged : null;
}

/** Igual que `assertWorkspaceAccess` pero un workspace unido sólo se rechaza como unido (a quien es miembro). */
export async function assertAccessOrMerged(
  store: Pick<FlowStore, 'getWorkspaceMergedInto'>,
  ctx: TenantCtx,
  workspaceId: string,
): Promise<{ denied: string } | { merged: MergedWorkspace } | null> {
  const merged = await findMergedForMember(store, ctx, workspaceId);
  if (merged) return { merged };
  const denied = assertWorkspaceAccess(ctx, workspaceId);
  return denied ? { denied } : null;
}

/** Mensaje para las tools de escritura (`start_flow`, bypass). `null` si el workspace no se unió. */
export async function assertWorkspaceNotMerged(
  store: Pick<FlowStore, 'getWorkspaceMergedInto'>,
  ctx: TenantCtx,
  workspaceId: string,
): Promise<string | null> {
  const merged = await findMergedForMember(store, ctx, workspaceId);
  if (!merged) return null;
  return merged.nameable
    ? `El workspace "${workspaceId}" se unió a "${merged.into}" y ya no recibe trabajo nuevo. Usá "${merged.into}".`
    : `El workspace "${workspaceId}" se unió a otro workspace y ya no recibe trabajo nuevo. Pedile a un admin el workspace al que te toca pasar y volvé a iniciar sesión.`;
}

/** Próximo paso del gate para un repo que apunta a un workspace unido. */
export function mergedGateNextStep(workspaceId: string, merged: MergedWorkspace): string {
  return merged.nameable
    ? `el repo apunta al workspace "${workspaceId}", que se unió a "${merged.into}": corré \`sdlc init --workspace ${merged.into}\` en este repo`
    : `el repo apunta al workspace "${workspaceId}", que se unió a otro workspace: pedile a un admin el workspace destino y corré \`sdlc init --workspace <destino>\``;
}
