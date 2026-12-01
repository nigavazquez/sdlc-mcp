import { homedir } from 'node:os';
import { getAccessToken, LoginRequiredError } from '../token.js';
import { localCatalogClaim } from './store.js';
import { CatalogSyncError, withTimeout } from './sync.js';

/** Tope del server para `have` (el mismo del input `catalog`): más que esto da 400. */
export const MAX_HAVE = 500;

const DEFAULT_TIMEOUT_MS = 5_000;

export interface ClaimDeps {
  serverUrl: string;
  home?: string;
  fetch?: typeof fetch;
  getToken?: (serverUrl: string) => Promise<string>;
  /** Tope del request (y de renovar el token). */
  timeoutMs?: number;
}

export type ClaimResult =
  | { sent: false; reason: 'no_local_catalog' }
  | { sent: true; digest: string; have: number; current: boolean; expires_at?: string };

/**
 * Declara el catálogo local de la sesión en el server (historia #131): `PUT /catalog/claim`
 * con `{digest, have}` de `localCatalogClaim`. El server lo guarda por usuario 24 h y lo
 * usa en las llamadas MCP que no traen `catalog`. Reemplaza al PreToolUse `pre-sdlc`, que
 * cambiaba el input de cada tool y auto mode de Claude Code lo rechazaba.
 *
 * Sin catálogo local verificado no manda nada. Un fallo del server tira
 * `CatalogSyncError` o `LoginRequiredError`: quien llama decide cómo avisar.
 */
export async function sendCatalogClaim(deps: ClaimDeps): Promise<ClaimResult> {
  const home = deps.home ?? homedir();
  const claim = localCatalogClaim(home);
  if (!claim) return { sent: false, reason: 'no_local_catalog' };
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const base = deps.serverUrl.replace(/\/+$/, '');
  const token = await withTimeout(
    (deps.getToken ?? ((s) => getAccessToken(s)))(deps.serverUrl),
    timeoutMs,
  );
  const have = claim.have.slice(0, MAX_HAVE);
  let res: Response;
  try {
    res = await (deps.fetch ?? fetch)(`${base}/catalog/claim`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ digest: claim.digest, have }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new CatalogSyncError(`sin respuesta de ${base} (${(err as Error).name})`);
  }
  if (res.status === 401) throw new LoginRequiredError(base, 'el server rechazó el token');
  if (res.status === 404) {
    throw new CatalogSyncError(`${base} no expone PUT /catalog/claim (server anterior a #131)`);
  }
  if (!res.ok) throw new CatalogSyncError(`PUT /catalog/claim respondió ${res.status}`);
  let body: { data?: { current?: unknown; expires_at?: unknown } } | undefined;
  try {
    body = (await res.json()) as typeof body;
  } catch {
    // Un 2xx sin JSON igual guardó el claim: no se sabe si es el vigente.
  }
  return {
    sent: true,
    digest: claim.digest,
    have: have.length,
    current: body?.data?.current !== false,
    ...(typeof body?.data?.expires_at === 'string' ? { expires_at: body.data.expires_at } : {}),
  };
}
