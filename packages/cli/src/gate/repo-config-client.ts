/** Lo que `GET /gate/repo-config` le cuenta al CLI sobre un repo del workspace. */
export interface RepoConfigData {
  protected_branches: string[];
  in_component_map: boolean;
  origin: string;
  creation: string;
  /** Puertas opcionales del workspace (`process.gate`); un server viejo no las manda = apagadas. */
  protected_paths?: GateProtectedPath[];
  lock_repro_tests?: boolean;
  release?: { tag_patterns: string[] };
}

export interface GateProtectedPath {
  path: string;
  reason: string;
  exception?: string;
}

const isStr = (v: unknown): v is string => typeof v === 'string' && v !== '';

/** Normaliza las puertas de la respuesta; lo que no tiene la forma esperada se ignora (= apagada). */
function parseGate(d: Partial<RepoConfigData>): Pick<RepoConfigData, 'protected_paths' | 'lock_repro_tests' | 'release'> {
  const paths: GateProtectedPath[] = [];
  if (Array.isArray(d.protected_paths)) {
    for (const p of d.protected_paths as unknown[]) {
      const o = p as { path?: unknown; reason?: unknown; exception?: unknown } | null;
      if (o && isStr(o.path) && isStr(o.reason)) {
        paths.push({ path: o.path, reason: o.reason, ...(isStr(o.exception) ? { exception: o.exception } : {}) });
      }
    }
  }
  const tags = (d.release as { tag_patterns?: unknown } | undefined)?.tag_patterns;
  const release = Array.isArray(tags) && tags.length > 0 && tags.every(isStr) ? { tag_patterns: tags as string[] } : undefined;
  return { protected_paths: paths, lock_repro_tests: d.lock_repro_tests === true, ...(release ? { release } : {}) };
}

export type RepoConfigResult =
  | { kind: 'ok'; data: RepoConfigData }
  /** El server no tiene el endpoint (más viejo que el CLI): "sin ramas extra". */
  | { kind: 'not_found' }
  | { kind: 'error'; detail: string };

const TIMEOUT_MS = 3000;

/** Nunca tira: init y doctor tratan cualquier falla como "sin ramas extra" y la avisan. */
export async function fetchRepoConfig(
  serverUrl: string,
  token: string,
  q: { workspace: string; repo: string; defaultBranch: string },
  doFetch: typeof fetch = fetch,
): Promise<RepoConfigResult> {
  const url = new URL(`${serverUrl.replace(/\/+$/, '')}/gate/repo-config`);
  url.searchParams.set('workspace', q.workspace);
  url.searchParams.set('repo', q.repo);
  url.searchParams.set('default_branch', q.defaultBranch);
  try {
    const res = await doFetch(url, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 404) return { kind: 'not_found' };
    const body = (await res.json().catch(() => undefined)) as
      | { ok?: boolean; data?: Partial<RepoConfigData>; error?: string }
      | undefined;
    if (!res.ok || !body?.ok || !body.data) {
      return { kind: 'error', detail: `el server respondió ${res.status}: ${body?.error ?? 'sin detalle'}` };
    }
    const d = body.data;
    if (!Array.isArray(d.protected_branches) || d.protected_branches.some((b) => typeof b !== 'string')) {
      return { kind: 'error', detail: 'respuesta sin protected_branches' };
    }
    return {
      kind: 'ok',
      data: {
        protected_branches: d.protected_branches,
        in_component_map: d.in_component_map === true,
        origin: typeof d.origin === 'string' ? d.origin : 'standard',
        creation: typeof d.creation === 'string' ? d.creation : 'managed',
        ...parseGate(d),
      },
    };
  } catch (err) {
    return { kind: 'error', detail: `sin respuesta de ${serverUrl} (${(err as Error).name})` };
  }
}
