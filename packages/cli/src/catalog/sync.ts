import { homedir } from 'node:os';
import { getAccessToken, LoginRequiredError } from '../token.js';
import {
  digestHex,
  installCatalog,
  parseManifest,
  readCurrent,
  readManifest,
  reverify,
  sha256Hex,
  writeCurrent,
  type CatalogManifest,
} from './store.js';

export interface SyncDeps {
  serverUrl: string;
  home?: string;
  /** Vuelve a descargar aunque el digest local sea el vigente. */
  force?: boolean;
  fetch?: typeof fetch;
  getToken?: (serverUrl: string) => Promise<string>;
  now?: () => Date;
  /** Tope de cada request al server. */
  timeoutMs?: number;
}

export interface SyncResult {
  digest: string;
  version: string;
  /** `true` si se bajó el catálogo; `false` si ya estaba y sólo se verificó. */
  downloaded: boolean;
  verified: number;
  /** Archivos que faltan o no coinciden con el manifest (no quedan en `.verified`). */
  failed: string[];
}

/** El server no respondió o respondió algo que no se entiende. */
export class CatalogSyncError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = 'CatalogSyncError';
  }
}

export { LoginRequiredError };

const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * `sdlc catalog sync` (historia #109). Pregunta al server qué digest corre
 * (`GET /catalog/current`); si ya está en disco con un manifest válido no descarga nada:
 * verifica los archivos y regenera `.verified`. Si no está (o con `force`), baja
 * `GET /catalog/:digest`, verifica cada archivo contra el manifest antes de escribir y lo
 * instala de forma atómica. `current` cambia sólo después de un sync exitoso.
 */
export async function syncCatalog(deps: SyncDeps): Promise<SyncResult> {
  const home = deps.home ?? homedir();
  const doFetch = deps.fetch ?? fetch;
  const now = deps.now ?? (() => new Date());
  const base = deps.serverUrl.replace(/\/+$/, '');
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  // La renovación del token también cuenta: el hook no puede quedar colgado en ella.
  const token = await withTimeout(
    (deps.getToken ?? ((s) => getAccessToken(s)))(deps.serverUrl),
    timeoutMs,
  );

  async function get(path: string): Promise<unknown> {
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new CatalogSyncError(`sin respuesta de ${base} (${(err as Error).name})`);
    }
    if (res.status === 401) throw new LoginRequiredError(base, 'el server rechazó el token');
    if (res.status === 404 && path !== '/catalog/current') {
      throw new CatalogSyncError('el catálogo del server cambió durante el sync: volvé a correrlo');
    }
    if (!res.ok) {
      throw new CatalogSyncError(
        res.status === 404
          ? `${base} no expone /catalog (server anterior a optimizer-tokens)`
          : `${base}${path} respondió ${res.status}`,
      );
    }
    try {
      return await res.json();
    } catch {
      throw new CatalogSyncError(`${base}${path} no devolvió JSON`);
    }
  }

  const current = (await get('/catalog/current')) as { digest?: unknown; version?: unknown };
  if (!digestHex(current?.digest)) {
    throw new CatalogSyncError('GET /catalog/current devolvió un digest inválido');
  }
  const digest = current.digest as string;

  const local = deps.force ? undefined : readManifest(home, digest);
  if (local) {
    const v = reverify(home, local, now());
    if (readCurrent(home) !== digest) writeCurrent(home, digest);
    return {
      digest,
      version: local.version,
      downloaded: false,
      verified: v.ok.length,
      failed: v.failed,
    };
  }

  const body = (await get(`/catalog/${encodeURIComponent(digest)}`)) as {
    manifest?: unknown;
    files?: unknown;
  };
  const manifest = checkSnapshot(digest, body);
  installCatalog(home, manifest, body.files as Record<string, string>, now());
  writeCurrent(home, digest);
  return {
    digest,
    version: manifest.version,
    downloaded: true,
    verified: manifest.entries.length,
    failed: [],
  };
}

/** Un snapshot que no cierra (otro digest, archivo faltante o sha distinto) no se escribe. */
function checkSnapshot(
  digest: string,
  body: { manifest?: unknown; files?: unknown },
): CatalogManifest {
  const manifest = parseManifest(body?.manifest);
  if (!manifest) throw new CatalogSyncError('el server devolvió un manifest inválido');
  if (manifest.digest !== digest) {
    throw new CatalogSyncError(`el server devolvió el catálogo ${manifest.digest} y no ${digest}`);
  }
  const files = body.files;
  if (typeof files !== 'object' || files === null) {
    throw new CatalogSyncError('el server no devolvió los archivos del catálogo');
  }
  for (const e of manifest.entries) {
    const content = (files as Record<string, unknown>)[e.path];
    if (typeof content !== 'string') throw new CatalogSyncError(`falta ${e.path} en la descarga`);
    if (sha256Hex(Buffer.from(content, 'utf8')) !== e.sha256) {
      throw new CatalogSyncError(`${e.path} no coincide con el sha256 del manifest`);
    }
  }
  return manifest;
}

/** `p` o `CatalogSyncError` si tarda más de `ms` (también lo usa el claim). */
export async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new CatalogSyncError('el login con el server tardó demasiado')),
      ms,
    );
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
