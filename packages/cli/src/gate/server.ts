import { getAccessToken, LoginRequiredError } from '../token.js';

/** Timeout de cada llamada del gate al server (RFC: 1,5 s → deny con salida por bypass). */
export const GATE_TIMEOUT_MS = 1500;

/**
 * Timeout del ref-check del hook de git. El server espera hasta 2 s (`REMOTE_CONFIRM_TIMEOUT_MS`) al proveedor
 * para confirmar `remote_refs`: este tiene que quedar por encima, con margen, y por debajo de `HARD_TIMEOUT_MS`
 * (3,5 s, que incluye el arranque y las consultas a git). El harness PreToolUse sigue con `GATE_TIMEOUT_MS`.
 */
export const REF_CHECK_TIMEOUT_MS = 2900;

export type CheckResponse =
  | { valid: true; kind: 'story' | 'bypass'; story_id?: string; valid_until: string }
  | { valid: false; reason: string; next_step: string };

export interface GateEvent {
  kind:
    | 'commit.allowed'
    | 'commit.blocked'
    | 'edit.blocked'
    | 'protected.blocked'
    | 'release.allowed'
    | 'release.blocked'
    | 'ref.unattended';
  branch?: string;
  lease_id?: string;
  reason?: string;
  detail?: Record<string, unknown>;
  at: string;
}

export type ReleaseCheckResponse =
  | { valid: true; approved_by?: string; self_signed?: boolean; reason?: string }
  | { valid: false; reason: string; next_step: string };

/** `POST /gate/v1/check` con `op: "ref"` (hook `reference-transaction`, historia #546). */
export interface RefCheckRequestBody {
  op: 'ref';
  workspace: string;
  lease_id?: string;
  repo: string;
  worktree_branch: string;
  worktree: string;
  default_branch: string;
  refs: Array<{
    ref: string;
    old_sha: string;
    new_sha: string;
    op: 'commit' | 'tag' | 'branch' | 'reset' | 'merge' | 'rebase' | 'receive' | 'other';
    /** Commits que la actualización hace alcanzables (`rev-list new --not old --branches --tags --remotes`, hasta 200): el server los registra como `ref.allowed`. `null`: no se pudo calcular (no es "sin commits"). */
    commits?: string[] | null;
    /** `refs/remotes/*` que contienen `new_sha` (hasta 5; primero la del mismo nombre que la rama y la default). `sha` es `new_sha`. */
    remote_refs?: Array<{ ref: string; sha: string }>;
  }>;
  /** Modo del archivo `<git-common-dir>/sdlc/mode`; el server aplica max(local_mode, modo del workspace). */
  local_mode?: 'off' | 'observe' | 'enforce';
  agent?: string;
  agent_source?: 'env' | 'ancestry';
}

export type RefCheckMode = 'off' | 'observe' | 'enforce';

export type RefCheckResponse =
  | { decision: 'allow'; mode: RefCheckMode; observed?: { reason: string; next_step: string } }
  | { decision: 'deny'; mode: 'enforce'; reason: string; next_step: string };

/** Lo que el gate necesita del server; los tests lo reemplazan o apuntan a un server falso. */
export interface GateServer {
  check(req: {
    workspace: string;
    lease_id: string;
    repo: string;
    branch: string;
    worktree: string;
  }): Promise<CheckResponse>;
  releaseCheck(req: {
    workspace: string;
    repo: string;
    tag: string;
    commit_sha: string;
  }): Promise<ReleaseCheckResponse>;
  refCheck(req: RefCheckRequestBody): Promise<RefCheckResponse>;
  events(req: { workspace: string; repo: string; events: GateEvent[] }): Promise<void>;
}

/** Server caído, lento o respondiendo algo que no se entiende. */
export class ServerUnavailableError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = 'ServerUnavailableError';
  }
}

/**
 * El server respondió 400: el pedido es inválido (en el chequeo de refs, una ref que no tiene la
 * forma canónica). Llega en cualquier modo del hook, antes de que el server lea `git_hook`.
 */
export class ServerRejectedError extends ServerUnavailableError {
  constructor(detail: string) {
    super(detail);
    this.name = 'ServerRejectedError';
  }
}

export { LoginRequiredError };

export function httpGateServer(serverUrl: string, timeoutMs = GATE_TIMEOUT_MS): GateServer {
  const base = serverUrl.replace(/\/+$/, '');

  async function post<T>(path: string, body: unknown): Promise<T> {
    const signal = AbortSignal.timeout(timeoutMs);
    // El token también cuenta para el timeout: una renovación colgada no puede trabar la edición.
    const token = await withTimeout(getAccessToken(serverUrl), timeoutMs);
    let res: Response;
    try {
      res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      throw new ServerUnavailableError(`sin respuesta de ${base} (${(err as Error).name})`);
    }
    if (res.status === 401) throw new LoginRequiredError(serverUrl, 'el server rechazó el token');
    const json = (await res.json().catch(() => undefined)) as
      | { ok?: boolean; data?: T; error?: string }
      | undefined;
    if (res.status === 400) {
      throw new ServerRejectedError(`el server rechazó el pedido (400): ${json?.error ?? 'sin detalle'}`);
    }
    if (!res.ok || !json?.ok) {
      throw new ServerUnavailableError(
        `el server respondió ${res.status}: ${json?.error ?? 'sin detalle'}`,
      );
    }
    return json.data as T;
  }

  return {
    check: (req) => post<CheckResponse>('/gate/v1/check', req),
    refCheck: (req) => post<RefCheckResponse>('/gate/v1/check', req),
    releaseCheck: (req) => post<ReleaseCheckResponse>('/gate/v1/release-check', req),
    events: async (req) => {
      await post<unknown>('/gate/v1/events', req);
    },
  };
}

async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new ServerUnavailableError('el login con el server tardó demasiado')),
      ms,
    );
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
