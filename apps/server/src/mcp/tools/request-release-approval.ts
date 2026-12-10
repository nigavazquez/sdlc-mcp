import { z } from 'zod';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { FlowStore } from '../../state/index.js';
import type { IntegrationConfigStore } from '../../integrations/types.js';
import { APPROVALS_OFF, type ApprovalPolicy } from '../../approvals/policy.js';
import { repoKey } from '../../repos/identity.js';
import { assertWorkspaceAccess } from './workspace-access.js';
import {
  COMMIT_SHA_RE,
  RELEASE_NOTES_MAX,
  issueReleaseApprovalLink,
  releaseConfigOf,
  tagMatches,
} from '../../approvals/release.js';

export const RequestReleaseApprovalInput = z.object({
  workspace: z.string().min(1),
  repo: z.string().min(1),
  tag: z.string().min(1).max(200),
  commit_sha: z.string().min(1),
  /** Típicamente el `git log` del release, para que quien aprueba vea qué sale. */
  notes: z.string().max(RELEASE_NOTES_MAX).optional(),
});
export type RequestReleaseApprovalInput = z.infer<typeof RequestReleaseApprovalInput>;

/**
 * Link de aprobación para un release (RFC playbook-metricas-evals-puertas): un tag de un repo
 * con `process.gate.by_repo[repo].release`, atado al commit. **No aprueba nada**: aprueba una
 * persona con alguno de los `approver_roles` del repo, abriendo el link con su sesión web.
 * La pide cualquier miembro del workspace.
 */
export function makeRequestReleaseApprovalTool(
  store: FlowStore,
  integrations: Pick<IntegrationConfigStore, 'getProcessConfig'> | undefined,
  approvals: ApprovalPolicy = APPROVALS_OFF,
) {
  return {
    name: 'request_release_approval',
    description:
      'Issues a single-use approval link (valid 7 days) to release a tag of a repo whose workspace configures process.gate.by_repo[repo].release. The tag must match one of the release tag_patterns and the commit_sha (40 hex) is what gets approved: moving the tag to another commit invalidates it. Does NOT approve anything: a person with one of the repo approver_roles (default tech-lead) opens the link with their web session and types the tag. Any workspace member can request it. Optional notes (max 4000 chars) shows the git log on the approval page.',
    inputSchema: RequestReleaseApprovalInput,
    handler: async (input: RequestReleaseApprovalInput, ctx: TenantCtx) => {
      const denied = assertWorkspaceAccess(ctx, input.workspace);
      if (denied) return { ok: false, error: denied };

      const sha = input.commit_sha.trim().toLowerCase();
      if (!COMMIT_SHA_RE.test(sha)) {
        return { ok: false, error: 'commit_sha tiene que ser el sha completo del commit (40 caracteres hexadecimales): git rev-parse <tag>^{commit}.' };
      }
      const process = await integrations?.getProcessConfig(ctx.tenantId, input.workspace);
      const release = releaseConfigOf(process?.gate, input.repo);
      if (!release) {
        return {
          ok: false,
          error: `El repo "${input.repo}" no tiene release configurado en el workspace "${input.workspace}" (process.gate.by_repo[repo].release): no hay nada que aprobar.`,
        };
      }
      if (!release.tag_patterns.some((p) => tagMatches(p, input.tag))) {
        return {
          ok: false,
          error: `El tag "${input.tag}" no coincide con los tag_patterns del repo (${release.tag_patterns.join(', ')}): no es un release que pida aprobación.`,
        };
      }

      const repo = repoKey(input.repo);
      const vigente = await store.getReleaseApproval(ctx.tenantId, input.workspace, repo, input.tag);
      if (vigente && vigente.commit_sha === sha) {
        return {
          ok: false,
          error: `El tag "${input.tag}" ya está aprobado para ese commit (por ${vigente.approved_by} el ${vigente.approved_at}).`,
        };
      }

      const approval = await issueReleaseApprovalLink({
        store,
        tenantId: ctx.tenantId,
        workspaceId: input.workspace,
        repo,
        tag: input.tag,
        commitSha: sha,
        notes: input.notes,
        requestedBy: ctx.userId,
        approverRoles: release.approver_roles,
        publicUrl: approvals.publicUrl,
      });
      return {
        ok: true,
        data: { approval },
        next_actions: [
          `Pedile a una persona con rol ${approval.approver_roles.join(' o ')} que apruebe en ${approval.url} (vence ${approval.expires_at}). Vos no abras el link.`,
        ],
      };
    },
  };
}
