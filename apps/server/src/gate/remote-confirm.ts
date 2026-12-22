import type { IntegrationConfigStore } from '../integrations/types.js';
import { githubRepoIdentity, sameRepo } from '../repos/identity.js';
import { COMMIT_SHA_RE } from '../approvals/release.js';
import { isSafeBranchName, remoteBranch, type ConfirmRemote, type RemoteBudget, type RemoteConfirmation } from './ref-check.js';

/**
 * Confirmación en el proveedor (RFC gate-observe-a-enforce, Cambio 1): ¿`new_sha` está en la rama `branch`
 * del repo? Sólo GitHub, sólo repos registrados en el workspace, y con el token del `pr_provider` del workspace.
 *
 * Dos llamadas, ancladas a una rama real: `GET branches/{rama}` (sólo ramas: no resuelve shas ni tags; da el tip)
 * y `GET compare/{sha}...{tip}?per_page=1`; `ahead` o `identical` quiere decir que el tip contiene al sha.
 * Comparar contra el nombre de la rama (en vez del tip) dejaba que `compare/x...x` con un sha o un tag se confirmara solo.
 * Presupuesto: 2 s y `MAX_QUERIES_PER_REQUEST` llamadas en total por pedido (`input.budget`), no por ref; el registro del repo
 * se resuelve una vez por pedido y también cuenta contra el tiempo. Sin seguir redirects: un 3xx es falla.
 *
 * Falla cerrado: sin proveedor, sin token, error, timeout o respuesta rara es "no confirmado" y el motivo
 * viaja en `failure` para que quede en el evento. La respuesta de la API no se vuelca al log ni al evento.
 */

export const REMOTE_CONFIRM_TIMEOUT_MS = 2000;
const POSITIVE_TTL_MS = 60_000;
const NEGATIVE_TTL_MS = 10_000;
const TIP_TTL_MS = 15_000;
const CACHE_MAX = 500;
/** Tope de llamadas al proveedor por pedido del hook (cada rama consulta hasta dos). */
export const MAX_QUERIES_PER_REQUEST = 10;

export interface RemoteConfirmDeps {
  integrations?:
    | Pick<IntegrationConfigStore, 'getTaskSystemConfig' | 'getProcessConfig' | 'getPrProviderConfig'>
    | undefined;
  fetch?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  apiBaseUrl?: string;
}

type Cached = { value: string; until: number };

export function createRemoteConfirm(deps: RemoteConfirmDeps): ConfirmRemote {
  const doFetch = deps.fetch ?? fetch;
  const timeoutMs = deps.timeoutMs ?? REMOTE_CONFIRM_TIMEOUT_MS;
  const clock = deps.now ?? Date.now;
  const base = deps.apiBaseUrl ?? 'https://api.github.com';
  // Cache corta del tip por rama y de la confirmación por (sha, tip): un `git pull` o un rebase repiten el mismo sha en varias refs.
  const cache = new Map<string, Cached>();
  const put = (key: string, value: Cached['value'], ttl: number) => {
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
    cache.set(key, { value, until: clock() + ttl });
  };
  const cached = (key: string) => {
    const hit = cache.get(key);
    return hit && hit.until > clock() ? hit.value : undefined;
  };

  const exhausted = (b: RemoteBudget) =>
    b.used >= MAX_QUERIES_PER_REQUEST || (b.deadline !== undefined && b.deadline - clock() <= 0);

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
      // Un presupuesto por pedido: la ventana de tiempo arranca acá y vale también para las consultas de registro.
      const budget = (input.budget ??= { used: 0 });
      budget.deadline ??= clock() + timeoutMs;
      if (exhausted(budget)) return no('budget_exhausted');
      // El repo es el del pedido: se resuelve una sola vez y queda en el presupuesto para las demás refs.
      if (!budget.registered) {
        budget.registered = isRegistered(deps.integrations, ctx.tenantId, workspace, repo);
        budget.registered.catch(() => {}); // si termina tarde y nadie la espera, no es un rechazo sin manejar
      }
      // La espera compite contra lo que le queda a la ventana: un store lento no estira el pedido.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<'late'>((res) => {
        timer = setTimeout(() => res('late'), Math.max(0, budget.deadline! - clock()));
      });
      let registered: boolean | 'late';
      try {
        registered = await Promise.race([budget.registered, late]);
      } finally {
        clearTimeout(timer);
      }
      if (registered === 'late') return no('budget_exhausted');
      if (!registered) return no();
      const id = githubRepoIdentity(repo);
      if (!id) return no('unsupported_repo');

      const scope = `${ctx.tenantId}\0${workspace}\0${id}`;
      const tipKey = `tip\0${scope}\0${branch}`;
      const tipHit = cached(tipKey);
      if (tipHit === 'not_a_branch') return no('not_a_branch');

      // Sólo se pide token si hay que ir al proveedor.
      let headers: Record<string, string> | undefined;
      const get = async (path: string): Promise<Response | 'budget_exhausted'> => {
        if (exhausted(budget)) return 'budget_exhausted';
        budget.used++;
        if (!headers) {
          const pr = await deps.integrations!.getPrProviderConfig(ctx.tenantId, workspace);
          if (!pr || pr.kind !== 'github' || !pr.secret_ref) throw new NoProvider();
          headers = {
            Authorization: `Bearer ${await ctx.resolveSecret(pr.secret_ref)}`,
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
          };
        }
        // El tiempo restante se calcula recién ahora: el proveedor y el secreto también consumen presupuesto.
        const left = budget.deadline! - clock();
        if (left <= 0) return 'budget_exhausted';
        // Un 3xx es falla: no se sigue (el token no viaja a otro destino).
        return doFetch(`${base}/repos/${id}/${path}`, {
          method: 'GET',
          redirect: 'manual',
          signal: AbortSignal.timeout(left),
          headers,
        });
      };

      // 1) El tip de una rama real del repo (el endpoint de ramas no resuelve tags, shas ni otras refs).
      let tip = typeof tipHit === 'string' ? tipHit : undefined;
      if (!tip) {
        const res = await get(`branches/${branch.split('/').map(encodeURIComponent).join('/')}`);
        if (res === 'budget_exhausted') return no('budget_exhausted');
        if (res.status === 404) {
          await res.body?.cancel();
          put(tipKey, 'not_a_branch', NEGATIVE_TTL_MS);
          return no('not_a_branch');
        }
        if (isRedirect(res)) {
          await res.body?.cancel();
          return no('redirect');
        }
        if (!res.ok) {
          await res.body?.cancel();
          return no(`http_${res.status}`);
        }
        const sha = ((await res.json()) as { commit?: { sha?: unknown } }).commit?.sha;
        if (typeof sha !== 'string' || !COMMIT_SHA_RE.test(sha)) return no('bad_response');
        tip = sha.toLowerCase();
        put(tipKey, tip, TIP_TTL_MS);
      }

      // 2) ¿El sha es ancestro (o igual) de ese tip? compare base=sha, head=tip.
      const key = `cmp\0${scope}\0${new_sha}\0${tip}`;
      const hit = cached(key);
      if (hit === 'yes' || hit === 'no') return { confirmed: hit === 'yes', branch };
      const res = await get(`compare/${new_sha}...${tip}?per_page=1`);
      if (res === 'budget_exhausted') return no('budget_exhausted');
      if (res.status === 404) {
        await res.body?.cancel();
        put(key, 'no', NEGATIVE_TTL_MS);
        return no();
      }
      if (isRedirect(res)) {
        await res.body?.cancel();
        return no('redirect');
      }
      if (!res.ok) {
        await res.body?.cancel();
        return no(`http_${res.status}`);
      }
      const status = ((await res.json()) as { status?: unknown }).status;
      const confirmed = status === 'ahead' || status === 'identical';
      put(key, confirmed ? 'yes' : 'no', confirmed ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS);
      return { confirmed, branch };
    } catch (e) {
      if (e instanceof NoProvider) return no('no_provider');
      const name = (e as { name?: string } | null)?.name;
      return no(name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'error');
    }
  };
}

class NoProvider extends Error {}

const isRedirect = (res: Response) => res.status >= 300 && res.status < 400;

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
