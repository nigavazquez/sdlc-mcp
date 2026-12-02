import { z } from 'zod';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import { assertWorkspaceAccess } from '../mcp/tools/workspace-access.js';
import type { IntegrationConfigStore } from '../integrations/types.js';
import { adoRepoIdentity, githubRepoIdentity } from '../repos/identity.js';

/**
 * `GET /gate/repo-config?workspace=…&repo=…` (RFC jira-y-flujo-configurable, "Repo
 * habilitado con sdlc init"): las ramas sobre las que el gate niega trabajar en el
 * checkout principal. Es la branch default del repo más cada `base_branch` del
 * `component_map` del workspace que apunta a ese repo.
 *
 * El server no consulta al proveedor por la branch default: la informa el CLI en
 * `default_branch` (la que ya conoce el repo). Sin ella, sólo salen las del `component_map`.
 */
export const RepoConfigQuery = z
  .object({
    workspace: z.string().trim().min(1).max(300),
    repo: z.string().trim().min(1).max(300),
    default_branch: z.string().trim().min(1).max(300).optional(),
  })
  .strict();
export type RepoConfigQuery = z.infer<typeof RepoConfigQuery>;

export interface RepoConfigDeps {
  integrations?: Pick<IntegrationConfigStore, 'getTaskSystemConfig' | 'getProcessConfig'> | undefined;
}

export interface RepoConfig {
  protected_branches: string[];
  /** El repo figura en algún `component_map` del workspace. */
  in_component_map: boolean;
  /** Origen por defecto de los flows del workspace (`standard` si no configuró `process`). */
  origin: 'standard' | 'ticket';
  /** Quién crea las tareas por defecto (`managed` si no configuró `process`). */
  creation: 'managed' | 'external';
}

/** Misma identidad de repo aunque uno venga como URL y el otro como `host/owner/repo`. */
export function sameRepo(a: string, b: string): boolean {
  const ia = [githubRepoIdentity(a), adoRepoIdentity(a)];
  const ib = [githubRepoIdentity(b), adoRepoIdentity(b)];
  if (ia.some((x, i) => x !== null && x === ib[i])) return true;
  const plain = (s: string) =>
    s
      .trim()
      .toLowerCase()
      .replace(/^[a-z+]+:\/\//, '')
      .replace(/^[^@/]+@/, '')
      .replace(/\.git\/?$/, '')
      .replace(/\/+$/, '');
  return plain(a) === plain(b);
}

export async function repoConfig(
  deps: RepoConfigDeps,
  ctx: TenantCtx,
  q: RepoConfigQuery,
): Promise<{ error: string } | { config: RepoConfig }> {
  const denied = assertWorkspaceAccess(ctx, q.workspace);
  if (denied) return { error: denied };

  const branches: string[] = q.default_branch ? [q.default_branch] : [];
  let inMap = false;
  const task = await deps.integrations?.getTaskSystemConfig(ctx.tenantId, q.workspace);
  const map = (
    task?.settings as
      | { component_map?: Record<string, { repo: string; base_branch: string }> }
      | undefined
  )?.component_map;
  for (const target of Object.values(map ?? {})) {
    if (!target || !sameRepo(target.repo, q.repo)) continue;
    inMap = true;
    if (!branches.includes(target.base_branch)) branches.push(target.base_branch);
  }
  const process = await deps.integrations?.getProcessConfig(ctx.tenantId, q.workspace);
  return {
    config: {
      protected_branches: branches,
      in_component_map: inMap,
      origin: process?.default_origin ?? 'standard',
      creation: process?.creation.default ?? 'managed',
    },
  };
}
