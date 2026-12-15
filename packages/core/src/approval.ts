import { z } from 'zod';
import type { Flow } from './flow.js';

/**
 * Aprobación humana de una fase (RFC `aprobacion-de-fases`).
 *
 * Una aprobación es de **una versión exacta** de un artefacto: queda atada al
 * `sha256` del markdown que la persona leyó. Si el contenido cambia, el `sha256`
 * de la referencia del flow deja de coincidir y la aprobación ya no vale, aunque
 * siga guardada para la auditoría.
 */
export const ApprovalArtifact = z.enum(['prd', 'rfc', 'acceptance_criteria']);
export type ApprovalArtifact = z.infer<typeof ApprovalArtifact>;

/**
 * Por qué una aprobación dejó de valer.
 *
 *  - `content_changed`: se reenvió el mismo artefacto con otro contenido.
 *  - `upstream_resubmitted`: se reenvió el artefacto del que depende (un PRD nuevo
 *    invalida también el RFC aprobado sobre el PRD anterior).
 */
export const ApprovalInvalidationReason = z.enum(['content_changed', 'upstream_resubmitted']);
export type ApprovalInvalidationReason = z.infer<typeof ApprovalInvalidationReason>;

export const Approval = z.object({
  id: z.string(),
  tenant_id: z.string(),
  flow_id: z.string(),
  artifact: ApprovalArtifact,
  sha256: z.string().min(1),
  /** Identidad de la sesión web que aprobó, nunca la del token MCP. */
  approved_by: z.string().min(1),
  /** Roles que tenía quien aprobó en el workspace, al momento de aprobar. */
  approver_roles: z.array(z.string()),
  /** true si aprobó quien envió el artefacto (permitido sólo con firma propia). */
  self_signed: z.boolean(),
  approved_at: z.string(),
  invalidated_at: z.string().optional(),
  invalidated_reason: ApprovalInvalidationReason.optional(),
});
export type Approval = z.infer<typeof Approval>;

/** Rol dueño de cada artefacto: el único que puede aprobarlo. */
export const OWNER_ROLE = {
  prd: 'product-manager',
  rfc: 'tech-lead',
  acceptance_criteria: 'product-manager',
} as const satisfies Record<ApprovalArtifact, string>;

/**
 * Quién más puede aprobar cada artefacto en un flow con origen ticket: el `tech-lead` reemplaza
 * al `product-manager` en los criterios. Los flows estándar siguen con `OWNER_ROLE` solo.
 */
export const OWNER_ROLES = {
  prd: ['product-manager'],
  rfc: ['tech-lead'],
  acceptance_criteria: ['product-manager'],
} as const satisfies Record<ApprovalArtifact, readonly string[]>;

const TICKET_OWNER_ROLES: Record<ApprovalArtifact, readonly string[]> = {
  ...OWNER_ROLES,
  acceptance_criteria: ['product-manager', 'tech-lead'],
};

/** Los roles que pueden aprobar `artifact` en este flow. */
export function ownerRolesFor(flow: Pick<Flow, 'origin'>, artifact: ApprovalArtifact): readonly string[] {
  return flow.origin === 'ticket' ? TICKET_OWNER_ROLES[artifact] : OWNER_ROLES[artifact];
}

/** El `sha256` vigente de cada artefacto, o `undefined` si todavía no hay referencia. */
export type ApprovalRefs = Partial<Record<ApprovalArtifact, string | undefined>>;

/**
 * Las referencias de un flow contra las que se mide la vigencia. La de
 * `acceptance_criteria` es el `sha256` canónico del borrador de backlog.
 */
export function approvalRefsOf(flow: Pick<Flow, 'prd_ref' | 'rfc_ref' | 'backlog_draft'>): ApprovalRefs {
  return {
    prd: flow.prd_ref?.sha256,
    rfc: flow.rfc_ref?.sha256,
    acceptance_criteria: flow.backlog_draft?.sha256,
  };
}

/**
 * ¿Vale esta aprobación hoy? Vale si nadie la invalidó y aprobó exactamente la
 * versión que el flow tiene ahora.
 */
export function isApprovalCurrent(approval: Approval, refs: ApprovalRefs): boolean {
  if (approval.invalidated_at !== undefined) return false;
  const current = refs[approval.artifact];
  return current !== undefined && current === approval.sha256;
}

/**
 * La aprobación vigente de cada artefacto. Si hubiera más de una vigente para el
 * mismo artefacto (dos aprobaciones de la misma versión), gana la más reciente.
 */
export function currentApprovals(
  approvals: readonly Approval[],
  refs: ApprovalRefs,
): Partial<Record<ApprovalArtifact, Approval>> {
  const out: Partial<Record<ApprovalArtifact, Approval>> = {};
  for (const a of approvals) {
    if (!isApprovalCurrent(a, refs)) continue;
    const prev = out[a.artifact];
    if (!prev || prev.approved_at < a.approved_at) out[a.artifact] = a;
  }
  return out;
}

/**
 * Un link de aprobación emitido. El token sólo viaja en el link: acá se guarda su
 * `sha256` (`token_hash`). Un uso (`used_at`) y vencimiento (`expires_at`), atado
 * al `sha256` del artefacto que se pidió aprobar.
 */
export const ApprovalRequest = z.object({
  token_hash: z.string(),
  tenant_id: z.string(),
  flow_id: z.string(),
  artifact: ApprovalArtifact,
  sha256: z.string(),
  requested_by: z.string(),
  expires_at: z.string(),
  used_at: z.string().optional(),
});
export type ApprovalRequest = z.infer<typeof ApprovalRequest>;

/**
 * Pedido de aprobación de un release (RFC playbook-metricas-evals-puertas). Un release no
 * pertenece a un flow: se ata a workspace + repo + tag + commit. Como el link de un flow,
 * guarda sólo el hash del token, vence y se usa una vez.
 */
export const ReleaseApprovalRequest = z.object({
  token_hash: z.string(),
  tenant_id: z.string(),
  workspace_id: z.string(),
  repo: z.string(),
  tag: z.string(),
  commit_sha: z.string(),
  /** `git log` que mandó el agente, para que quien aprueba vea qué sale (máx. 4000). */
  notes: z.string().optional(),
  requested_by: z.string(),
  /** Cuándo se pidió. Los pedidos anteriores a la migración 0022 no lo tienen. */
  requested_at: z.string().optional(),
  expires_at: z.string(),
  used_at: z.string().optional(),
});
export type ReleaseApprovalRequest = z.infer<typeof ReleaseApprovalRequest>;

/** Aprobación de un release: una por (workspace, repo, tag); aprobar de nuevo la reemplaza. */
export const ReleaseApproval = z.object({
  id: z.string(),
  tenant_id: z.string(),
  workspace_id: z.string(),
  repo: z.string(),
  tag: z.string(),
  commit_sha: z.string(),
  approved_by: z.string(),
  approver_roles: z.array(z.string()),
  self_signed: z.boolean(),
  approved_at: z.string(),
});
export type ReleaseApproval = z.infer<typeof ReleaseApproval>;
