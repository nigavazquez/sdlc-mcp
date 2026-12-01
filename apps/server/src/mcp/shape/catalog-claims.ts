import type { CommonInput } from './common-input.js';

/**
 * Catálogo declarado por sesión (historia #131, épica #130).
 *
 * El hook `SessionStart` del CLI manda una vez `PUT /catalog/claim {digest, have}` y el
 * server lo guarda por (tenant, usuario). Una llamada MCP que no trae `catalog` usa el
 * claim del usuario autenticado de esa llamada. Reemplaza al hook PreToolUse `pre-sdlc`,
 * que inyectaba `catalog` con `updatedInput` y auto mode de Claude Code rechazaba.
 *
 * La caché es en memoria: perder un claim sólo cuesta tokens, nunca correctitud. Con
 * DATABASE_URL, `PostgresCatalogClaims` (catalog-claims-postgres.ts) además lo persiste y lo
 * recarga al arrancar, así un reinicio no manda contenido completo hasta el próximo
 * SessionStart. Con varias réplicas, la que no recibió el claim lo ve recién al reiniciar.
 */

/** Vida de un claim: una sesión larga de un día. Después, contenido completo. */
export const CATALOG_CLAIM_TTL_MS = 24 * 60 * 60 * 1000;

/** Tope de claims guardados: uno por usuario. Pasado el tope se descarta el más viejo. */
export const CATALOG_CLAIM_MAX_ENTRIES = 10_000;

export type CatalogDeclaration = NonNullable<CommonInput['catalog']>;

/** De quién es un claim: el tenant y el usuario del bearer. */
export interface CatalogClaimOwner {
  tenantId: string;
  userId: string;
}

export interface CatalogClaims {
  /** Guarda (o reemplaza: gana la última escritura) el claim del usuario. */
  put(owner: CatalogClaimOwner, declared: CatalogDeclaration): { expiresAt: Date };
  /** El claim vigente del usuario, o `undefined` si no hay o venció. */
  get(owner: CatalogClaimOwner): CatalogDeclaration | undefined;
}

interface Entry {
  declared: CatalogDeclaration;
  expiresAt: number;
}

export class InMemoryCatalogClaims implements CatalogClaims {
  private readonly entries = new Map<string, Entry>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(opts: { ttlMs?: number; maxEntries?: number; now?: () => number } = {}) {
    this.ttlMs = opts.ttlMs ?? CATALOG_CLAIM_TTL_MS;
    this.maxEntries = opts.maxEntries ?? CATALOG_CLAIM_MAX_ENTRIES;
    this.now = opts.now ?? Date.now;
  }

  put(owner: CatalogClaimOwner, declared: CatalogDeclaration): { expiresAt: Date } {
    const key = keyOf(owner);
    const now = this.now();
    const expiresAt = now + this.ttlMs;
    // Borrar antes de escribir deja la entrada al final del Map: el orden de inserción
    // es el de la última escritura, y el primero es el que se descarta.
    this.entries.delete(key);
    this.prune(now);
    this.entries.set(key, { declared: { digest: declared.digest, have: [...declared.have] }, expiresAt });
    return { expiresAt: new Date(expiresAt) };
  }

  get(owner: CatalogClaimOwner): CatalogDeclaration | undefined {
    const key = keyOf(owner);
    const e = this.entries.get(key);
    if (!e) return undefined;
    if (e.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return e.declared;
  }

  /** Carga un claim con su vencimiento original (lo usa la carga desde Postgres al arrancar). */
  restore(owner: CatalogClaimOwner, declared: CatalogDeclaration, expiresAt: Date): void {
    const now = this.now();
    if (expiresAt.getTime() <= now) return;
    const key = keyOf(owner);
    this.entries.delete(key);
    this.prune(now);
    this.entries.set(key, {
      declared: { digest: declared.digest, have: [...declared.have] },
      expiresAt: expiresAt.getTime(),
    });
  }

  /** Cuántos claims hay guardados (los vencidos cuentan hasta que se limpian). */
  get size(): number {
    return this.entries.size;
  }

  private prune(now: number): void {
    for (const [k, e] of this.entries) if (e.expiresAt <= now) this.entries.delete(k);
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}

/** Sin ambigüedad aunque un id tenga `:` adentro. */
function keyOf(owner: CatalogClaimOwner): string {
  return JSON.stringify([owner.tenantId, owner.userId]);
}
