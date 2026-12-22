import type { IntegrationConfigStore } from '../integrations/types.js';
import { githubRepoIdentity, sameRepo } from '../repos/identity.js';
import { isSafeBranchName, remoteBranch, type ConfirmRemote, type RemoteConfirmation } from './ref-check.js';

/**
 * Confirmación en el proveedor (RFC gate-observe-a-enforce, Cambio 1): ¿`new_sha` está en la rama `branch`
 * del repo? Sólo GitHub, sólo repos registrados en el workspace, y con el token del `pr_provider` del workspace.
 *
 * Consulta: `GET /repos/{o}/{r}/compare/{sha}...{branch}?per_page=1`. Es una llamada, no pagina y con
 * `per_page=1` no trae la lista de commits; `status` `ahead` o `identical` quiere decir que la rama
 * contiene al sha. (`/commits?sha=rama` obligaría a recorrer la historia hasta encontrarlo.)
 *
 * Falla cerrado: sin proveedor, sin token, error, timeout o respuesta rara es "no confirmado" y el motivo
 * viaja en `failure` para que quede en el evento. La respuesta de la API no se vuelca al log ni al evento.
 */

export const REMOTE_CONFIRM_TIMEOUT_MS = 2000;
const POSITIVE_TTL_MS = 60_000;
const NEGATIVE_TTL_MS = 10_000;
const CACHE_MAX = 500;

export interface RemoteConfirmDeps {
  integrations?:
    | Pick<IntegrationConfigStore, 'getTaskSystemConfig' | 'getProcessConfig' | 'getPrProviderConfig'>
    | undefined;
  fetch?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  apiBaseUrl?: string;
}

type Cached = { value: RemoteConfirmation; until: number };

export function createRemoteConfirm(deps: RemoteConfirmDeps): ConfirmRemote {
  const doFetch = deps.fetch ?? fetch;
  const timeoutMs = deps.timeoutMs ?? REMOTE_CONFIRM_TIMEOUT_MS;
  const clock = deps.now ?? Date.now;
  const base = deps.apiBaseUrl ?? 'https://api.github.com';
  // Cache corta por (tenant, repo, rama, sha): un `git pull` o un rebase repiten el mismo sha en varias refs.
  const cache = new Map<string, Cached>();
  const put = (key: string, value: RemoteConfirmation, ttl: number) => {
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
    cache.set(key, { value, until: clock() + ttl });
  };

  return async (input) => {
    const { ctx, workspace, repo, branch, new_sha } = input;
    const no = (failure?: string): RemoteConfirmation => ({ confirmed: false, branch, ...(failure ? { failure } : {}) });
    try {
      if (!isSafeBranchName(branch)) return no('invalid_branch');
      // El cliente dice en qué ramas remotas vio el sha; sin esa rama no hay nada que preguntar.
      const claimed = input.remote_refs.some(
        (r) => r.sha === new_sha && remoteBranch(r.ref)?.toLowerCase() === branch.toLowerCase(),
      );
      if (!claimed) return no();
      if (!deps.integrations) return no('no_provider');
      if (!(await isRegistered(deps.integrations, ctx.tenantId, workspace, repo))) return no();
      const id = githubRepoIdentity(repo);
      if (!id) return no('unsupported_repo');

      const key = `${ctx.tenantId}\0${workspace}\0${id}\0${branch}\0${new_sha}`;
      const hit = cache.get(key);
      if (hit && hit.until > clock()) return hit.value;

      const pr = await deps.integrations.getPrProviderConfig(ctx.tenantId, workspace);
      if (!pr || pr.kind !== 'github' || !pr.secret_ref) return no('no_provider');
      const token = await ctx.resolveSecret(pr.secret_ref);

      const url = `${base}/repos/${id}/compare/${new_sha}...${encodeURIComponent(branch)}?per_page=1`;
      const res = await doFetch(url, {
        method: 'GET',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
      });
      if (res.status === 404) {
        // El sha o la rama no existen en el remoto: respuesta firme, no falla.
        const out = no();
        put(key, out, NEGATIVE_TTL_MS);
        return out;
      }
      if (!res.ok) return no(`http_${res.status}`);
      const body = (await res.json()) as { status?: unknown };
      const confirmed = body.status === 'ahead' || body.status === 'identical';
      const out: RemoteConfirmation = { confirmed, branch };
      put(key, out, confirmed ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS);
      return out;
    } catch (e) {
      const name = (e as { name?: string } | null)?.name;
      return no(name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'error');
    }
  };
}

/** El repo figura en `process.gate.by_repo`, en un `component_map` o es el del task system del workspace. */
async function isRegistered(
  integrations: NonNullable<RemoteConfirmDeps['integrations']>,
  tenantId: string,
  workspace: string,
  repo: string,
): Promise<boolean> {
  const process = await integrations.getProcessConfig(tenantId, workspace);
  if (Object.keys(process?.gate?.by_repo ?? {}).some((k) => sameRepo(k, repo))) return true;
  const task = await integrations.getTaskSystemConfig(tenantId, workspace);
  const s = (task?.settings ?? {}) as {
    component_map?: Record<string, { repo?: string }>;
    owner?: unknown;
    repo?: unknown;
  };
  if (Object.values(s.component_map ?? {}).some((t) => typeof t?.repo === 'string' && sameRepo(t.repo, repo))) return true;
  return task?.kind === 'github' && typeof s.owner === 'string' && typeof s.repo === 'string'
    ? sameRepo(`github.com/${s.owner}/${s.repo}`, repo)
    : false;
}
