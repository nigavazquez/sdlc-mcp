import { z } from 'zod';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import { assertAccessOrMerged, mergedGateNextStep } from '../mcp/tools/workspace-merged.js';
import type { IntegrationConfigStore } from '../integrations/types.js';
import type { FlowStore } from '../state/store.js';
import { repoKey } from '../repos/identity.js';
import { COMMIT_SHA_RE, releaseConfigOf, tagMatches } from '../approvals/release.js';

/**
 * `POST /gate/v1/release-check` (RFC playbook-metricas-evals-puertas, historia 15): el hook del
 * CLI pregunta si un tag, en un commit, tiene aprobación de release vigente. Sólo lee.
 */
export const ReleaseCheckRequest = z
  .object({
    workspace: z.string().trim().min(1).max(300),
    repo: z.string().trim().min(1).max(300),
    tag: z.string().trim().min(1).max(200),
    commit_sha: z.string().trim().toLowerCase().regex(COMMIT_SHA_RE),
  })
  .strict();
export type ReleaseCheckRequest = z.infer<typeof ReleaseCheckRequest>;

export type ReleaseCheckResult =
  | { valid: true; approved_by: string; self_signed: boolean }
  | { valid: true; reason: 'release_gate_off' }
  | { valid: false; reason: 'release_not_approved' | 'release_sha_mismatch' | 'workspace_merged'; next_step: string };

export interface ReleaseCheckDeps {
  flowStore: Pick<FlowStore, 'getReleaseApproval' | 'getWorkspaceMergedInto'>;
  integrations?: Pick<IntegrationConfigStore, 'getProcessConfig'> | undefined;
}

export async function releaseCheck(
  deps: ReleaseCheckDeps,
  ctx: TenantCtx,
  req: ReleaseCheckRequest,
): Promise<{ error: string } | { result: ReleaseCheckResult }> {
  // Un workspace unido ya no tiene integración: sin esto la puerta de release quedaría "apagada" y dejaría pasar el tag.
  // Con la unión el token suele traer sólo el destino: a quien es miembro del viejo o del destino se le responde
  // `valid:false` con el próximo paso (el CLI lo muestra tal cual); el resto recibe la denegación de siempre.
  const access = await assertAccessOrMerged(deps.flowStore, ctx, req.workspace);
  if (access && 'denied' in access) return { error: access.denied };
  if (access) {
    return {
      result: { valid: false, reason: 'workspace_merged', next_step: mergedGateNextStep(req.workspace, access.merged) },
    };
  }

  const process = await deps.integrations?.getProcessConfig(ctx.tenantId, req.workspace);
  const release = releaseConfigOf(process?.gate, req.repo);
  if (!release || !release.tag_patterns.some((p) => tagMatches(p, req.tag))) {
    return { result: { valid: true, reason: 'release_gate_off' } };
  }

  const repo = repoKey(req.repo);
  const args = `{workspace: "${req.workspace}", repo: "${repo}", tag: "${req.tag}", commit_sha: "${req.commit_sha}"}`;
  const roles = release.approver_roles.join(' o ');
  const approval = await deps.flowStore.getReleaseApproval(ctx.tenantId, req.workspace, repo, req.tag);
  if (!approval) {
    return {
      result: {
        valid: false,
        reason: 'release_not_approved',
        next_step: `Pedí la aprobación con request_release_approval(${args}) (seguí la skill skill-release-approval) y que alguien con rol ${roles} abra el link.`,
      },
    };
  }
  if (approval.commit_sha !== req.commit_sha) {
    return {
      result: {
        valid: false,
        reason: 'release_sha_mismatch',
        next_step: `El tag ${req.tag} está aprobado para el commit ${approval.commit_sha.slice(0, 12)}, no para ${req.commit_sha.slice(0, 12)}. Si el release es el commit nuevo, pedí de nuevo con request_release_approval(${args}) (skill skill-release-approval) y que lo apruebe alguien con rol ${roles}; si no, dejá el tag en el commit aprobado.`,
      },
    };
  }
  return { result: { valid: true, approved_by: approval.approved_by, self_signed: approval.self_signed } };
}
