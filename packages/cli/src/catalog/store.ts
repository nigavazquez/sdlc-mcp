import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * Catálogo local del CLI (RFC optimizer-tokens § Data model):
 *
 * ```
 * ~/.@nigav-sdlc-mcp/            0700
 *   catalog/                     0700
 *     current                    digest vigente según el último sync exitoso
 *     {d}/                       d = hex del digest, sin `sha256:`
 *       manifest.json            el del server + `synced_at`
 *       .verified                archivos cuyo sha256 coincidió con el manifest
 *       roles/… skills/… templates/…
 * ```
 *
 * Todo lo que se lee de acá se trata como no confiable: un `current`, un `manifest.json`
 * o un `.verified` que no tiene la forma esperada es "no hay catálogo", nunca un crash.
 */

export const MANIFEST_SCHEMA = 'sdlc.catalog-manifest/v1';
export const VERIFIED_SCHEMA = 'sdlc.catalog-verified/v1';

export interface ManifestEntry {
  kind: string;
  id: string;
  version: string;
  /** Hex sin prefijo, sobre los bytes del archivo. */
  sha256: string;
  /** Relativo a la carpeta del digest. */
  path: string;
  summary: string;
}

export interface CatalogManifest {
  schema: typeof MANIFEST_SCHEMA;
  /** `sha256:<hex>`. */
  digest: string;
  version: string;
  /** Lo agrega el CLI al sincronizar; el manifest del server no lo trae. */
  synced_at?: string;
  entries: ManifestEntry[];
}

export interface VerifiedFile {
  path: string;
  sha256: string;
}

export interface VerifiedList {
  schema: typeof VERIFIED_SCHEMA;
  digest: string;
  verified_at: string;
  files: VerifiedFile[];
}

const DIGEST_RE = /^sha256:([0-9a-f]{64})$/;
const HEX_RE = /^[0-9a-f]{64}$/;
const SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

/** `~/.@nigav-sdlc-mcp`. */
export function sdlcHome(home = homedir()): string {
  return join(home, '.@nigav-sdlc-mcp');
}

export function catalogRoot(home = homedir()): string {
  return join(sdlcHome(home), 'catalog');
}

/** Hex del digest, o `undefined` si no es un `sha256:<64 hex>`. */
export function digestHex(digest: unknown): string | undefined {
  return typeof digest === 'string' ? DIGEST_RE.exec(digest)?.[1] : undefined;
}

export function digestDir(home: string, digest: string): string {
  const hex = digestHex(digest);
  if (!hex) throw new Error(`digest inválido: ${String(digest)}`);
  return join(catalogRoot(home), hex);
}

/**
 * Ruta relativa segura dentro de la carpeta del digest: sin `..`, sin absolutas, sin
 * archivos ocultos y con al menos una carpeta (así no pisa `manifest.json` ni `.verified`).
 */
export function isSafeEntryPath(path: unknown): path is string {
  if (typeof path !== 'string') return false;
  const segments = path.split('/');
  return segments.length >= 2 && segments.every((s) => SEGMENT_RE.test(s) && s !== '..');
}

/** Valida un manifest (del server o del disco). `undefined` si no tiene la forma esperada. */
export function parseManifest(value: unknown): CatalogManifest | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const m = value as Partial<CatalogManifest>;
  if (m.schema !== MANIFEST_SCHEMA || !digestHex(m.digest) || typeof m.version !== 'string')
    return undefined;
  if (!Array.isArray(m.entries)) return undefined;
  const paths = new Set<string>();
  for (const e of m.entries as unknown[]) {
    if (typeof e !== 'object' || e === null) return undefined;
    const entry = e as Partial<ManifestEntry>;
    if (
      typeof entry.kind !== 'string' ||
      typeof entry.id !== 'string' ||
      typeof entry.version !== 'string' ||
      typeof entry.summary !== 'string' ||
      typeof entry.sha256 !== 'string' ||
      !HEX_RE.test(entry.sha256) ||
      !isSafeEntryPath(entry.path) ||
      paths.has(entry.path)
    )
      return undefined;
    paths.add(entry.path);
  }
  return m as CatalogManifest;
}

export function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Contenido del archivo, o `undefined` si no existe o no se puede leer. */
function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

function readJsonOrUndefined(path: string): unknown {
  const text = readText(path);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Digest de `catalog/current`, o `undefined` si falta o no es un digest. */
export function readCurrent(home: string): string | undefined {
  const text = readText(join(catalogRoot(home), 'current'))?.trim();
  return digestHex(text) ? text : undefined;
}

/** Manifest de la carpeta del digest; malformado o de otro digest = ausente. */
export function readManifest(home: string, digest: string): CatalogManifest | undefined {
  const m = parseManifest(readJsonOrUndefined(join(digestDir(home, digest), 'manifest.json')));
  return m && m.digest === digest ? m : undefined;
}

/** `.verified` de la carpeta del digest; malformado o de otro digest = ausente. */
export function readVerified(home: string, digest: string): VerifiedList | undefined {
  const v = readJsonOrUndefined(join(digestDir(home, digest), '.verified')) as
    | Partial<VerifiedList>
    | undefined;
  if (
    typeof v !== 'object' ||
    v === null ||
    v.schema !== VERIFIED_SCHEMA ||
    v.digest !== digest ||
    typeof v.verified_at !== 'string' ||
    !Array.isArray(v.files) ||
    !v.files.every(
      (f: unknown) =>
        typeof f === 'object' &&
        f !== null &&
        isSafeEntryPath((f as VerifiedFile).path) &&
        typeof (f as VerifiedFile).sha256 === 'string' &&
        HEX_RE.test((f as VerifiedFile).sha256),
    )
  )
    return undefined;
  return v as VerifiedList;
}

/** Resultado de comparar cada archivo del manifest con su sha256. */
export interface Verification {
  ok: VerifiedFile[];
  /** Rutas que faltan o cuyo contenido no coincide. */
  failed: string[];
}

export function verifyFiles(dir: string, manifest: CatalogManifest): Verification {
  const ok: VerifiedFile[] = [];
  const failed: string[] = [];
  for (const e of manifest.entries) {
    let bytes: Buffer;
    try {
      bytes = readFileSync(join(dir, e.path));
    } catch {
      failed.push(e.path);
      continue;
    }
    if (sha256Hex(bytes) === e.sha256) ok.push({ path: e.path, sha256: e.sha256 });
    else failed.push(e.path);
  }
  return { ok, failed };
}

/**
 * Crea `~/.@nigav-sdlc-mcp/catalog` y deja la raíz y `catalog/` en 0700 (aunque ya
 * existieran con otros permisos o el umask los aflojara).
 */
export function ensureCatalogRoot(home: string): string {
  const root = catalogRoot(home);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(sdlcHome(home), 0o700);
  chmodSync(root, 0o700);
  return root;
}

/** Archivo temporal en la misma carpeta + rename: quien lee ve el viejo o el nuevo, nunca uno a medias. */
export function writeFileAtomic(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, content, { mode: 0o600 });
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

export function writeCurrent(home: string, digest: string): void {
  writeFileAtomic(join(ensureCatalogRoot(home), 'current'), `${digest}\n`);
}

export function writeVerified(
  home: string,
  digest: string,
  files: VerifiedFile[],
  now: Date,
): VerifiedList {
  const list: VerifiedList = {
    schema: VERIFIED_SCHEMA,
    digest,
    verified_at: now.toISOString(),
    files,
  };
  writeFileAtomic(join(digestDir(home, digest), '.verified'), `${JSON.stringify(list)}\n`);
  return list;
}

/** Verifica la carpeta del digest contra su manifest y regenera `.verified`. */
export function reverify(
  home: string,
  manifest: CatalogManifest,
  now: Date,
): Verification & { verified: VerifiedList } {
  const v = verifyFiles(digestDir(home, manifest.digest), manifest);
  return { ...v, verified: writeVerified(home, manifest.digest, v.ok, now) };
}

/**
 * Instala un catálogo descargado: arma la carpeta completa en un temporal hermano y la
 * mueve con un rename. Una carpeta previa del mismo digest (sync `--force` o rota) se
 * aparta antes y se borra después. Los archivos ya vienen verificados por el llamador.
 */
export function installCatalog(
  home: string,
  manifest: CatalogManifest,
  files: Record<string, string>,
  now: Date,
): void {
  const root = ensureCatalogRoot(home);
  const target = digestDir(home, manifest.digest);
  const hex = digestHex(manifest.digest)!;
  const nonce = `${process.pid}-${randomBytes(4).toString('hex')}`;
  const tmp = join(root, `.tmp-${hex}-${nonce}`);
  try {
    mkdirSync(tmp, { mode: 0o700 });
    for (const e of manifest.entries) {
      const abs = join(tmp, e.path);
      mkdirSync(dirname(abs), { recursive: true, mode: 0o700 });
      writeFileSync(abs, files[e.path]!, { mode: 0o600 });
    }
    const local: CatalogManifest = { ...manifest, synced_at: now.toISOString() };
    writeFileSync(join(tmp, 'manifest.json'), `${JSON.stringify(local, null, 2)}\n`, {
      mode: 0o600,
    });
    const verified: VerifiedList = {
      schema: VERIFIED_SCHEMA,
      digest: manifest.digest,
      verified_at: now.toISOString(),
      files: manifest.entries.map((e) => ({ path: e.path, sha256: e.sha256 })),
    };
    writeFileSync(join(tmp, '.verified'), `${JSON.stringify(verified)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o700);

    const trash = join(root, `.trash-${hex}-${nonce}`);
    let moved = false;
    try {
      renameSync(target, trash);
      moved = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    try {
      renameSync(tmp, target);
    } catch (err) {
      // Otro sync (otra sesión) instaló el mismo digest entre medio: vale el suyo.
      if (!readManifest(home, manifest.digest)) {
        // Si no, se devuelve la carpeta anterior a su lugar.
        if (moved) renameSync(trash, target);
        throw err;
      }
    }
    if (moved) rmSync(trash, { recursive: true, force: true });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * El catálogo que se declara (`PUT /catalog/claim` desde SessionStart, historia #131; antes
 * el PreToolUse de la #110): el digest de `current`
 * y los sha256 de `.verified` cuyos archivos no cambiaron después de verificarse
 * (mtime del archivo ≤ mtime de `.verified`). Sin `current`, manifest o `.verified`
 * válidos devuelve `undefined`: el server manda el contenido completo.
 */
export function localCatalogClaim(
  home = homedir(),
): { digest: string; dir: string; have: string[] } | undefined {
  const digest = readCurrent(home);
  if (!digest || !readManifest(home, digest)) return undefined;
  const verified = readVerified(home, digest);
  if (!verified) return undefined;
  const dir = digestDir(home, digest);
  let since: number;
  try {
    since = statSync(join(dir, '.verified')).mtimeMs;
  } catch {
    return undefined;
  }
  const have: string[] = [];
  for (const f of verified.files) {
    try {
      if (statSync(join(dir, f.path)).mtimeMs <= since) have.push(f.sha256);
    } catch {
      // Borrado después de verificarse: no se declara.
    }
  }
  return { digest, dir, have };
}
