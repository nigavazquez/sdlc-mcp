import postgres, { type Sql } from 'postgres';
import {
  InMemoryCatalogClaims,
  type CatalogClaimOwner,
  type CatalogClaims,
  type CatalogDeclaration,
} from './catalog-claims.js';

/** Segundos que espera el cliente para conectar (por defecto): acota `load()` al arrancar sin Postgres. */
const DEFAULT_CONNECT_TIMEOUT_S = 5;

export interface CatalogClaimsLogger {
  warn(obj: object, msg?: string): void;
  info?(obj: object, msg?: string): void;
}

export interface PostgresCatalogClaimsOptions {
  databaseUrl: string;
  client?: Sql;
  logger?: CatalogClaimsLogger;
  cache?: InMemoryCatalogClaims;
  /** `connect_timeout` del cliente propio (segundos, default 5). Se ignora si se pasa `client`. */
  connectTimeoutSeconds?: number;
}

/**
 * Claims del catálogo con persistencia (historia #191). `get` sigue síncrono y lee de la
 * caché en memoria; `put` escribe en la caché y hace upsert a `catalog_claims` sin esperar. El upsert sólo
 * pisa si el claim es más nuevo (`expires_at`): si dos commitean en orden inverso, gana el más tardío.
 * Si Postgres falla, se loguea y el claim queda en memoria: nunca falla la llamada.
 */
export class PostgresCatalogClaims implements CatalogClaims {
  private readonly client: Sql;
  private readonly cache: InMemoryCatalogClaims;
  private readonly logger: CatalogClaimsLogger | undefined;
  private readonly pending = new Set<Promise<void>>();

  constructor(opts: PostgresCatalogClaimsOptions) {
    this.client =
      opts.client ??
      postgres(opts.databaseUrl, {
      max: 2,
      connect_timeout: opts.connectTimeoutSeconds ?? DEFAULT_CONNECT_TIMEOUT_S,
    });
    this.cache = opts.cache ?? new InMemoryCatalogClaims();
    this.logger = opts.logger;
  }

  /** Trae a la caché los claims no vencidos. Si falla, loguea y arranca vacío. */
  async load(): Promise<number> {
    try {
      const rows = await this.client<
        { tenant_id: string; user_id: string; digest: string; have: unknown; expires_at: Date }[]
      >`SELECT tenant_id, user_id, digest, have, expires_at FROM catalog_claims WHERE expires_at > now()`;
      for (const r of rows) {
        const have = Array.isArray(r.have) ? (r.have as string[]) : [];
        this.cache.restore(
          { tenantId: r.tenant_id, userId: r.user_id },
          { digest: r.digest, have },
          new Date(r.expires_at),
        );
      }
      return rows.length;
    } catch (err) {
      this.logger?.warn({ err }, 'catalog_claims: no se pudieron cargar los claims; arranca vacío');
      return 0;
    }
  }

  put(owner: CatalogClaimOwner, declared: CatalogDeclaration): { expiresAt: Date } {
    const res = this.cache.put(owner, declared);
    const p = this.persist(owner, declared, res.expiresAt).finally(() => this.pending.delete(p));
    this.pending.add(p);
    return res;
  }

  get(owner: CatalogClaimOwner): CatalogDeclaration | undefined {
    return this.cache.get(owner);
  }

  /** Espera las escrituras en vuelo (tests y cierre ordenado). */
  async flush(): Promise<void> {
    await Promise.all([...this.pending]);
  }

  async close(): Promise<void> {
    await this.flush();
    await this.client.end({ timeout: 5 });
  }

  private async persist(owner: CatalogClaimOwner, declared: CatalogDeclaration, expiresAt: Date): Promise<void> {
    try {
      // Nota: si el reloj del server retrocede, un claim nuevo tiene `expires_at` menor al de la fila
      // guardada y el WHERE no lo graba: queda en memoria hasta el próximo reinicio y sólo cuesta tokens.
      await this.client`
        INSERT INTO catalog_claims (tenant_id, user_id, digest, have, expires_at)
        VALUES (${owner.tenantId}, ${owner.userId}, ${declared.digest}, ${this.client.json(declared.have)}, ${expiresAt})
        ON CONFLICT (tenant_id, user_id)
        DO UPDATE SET digest = EXCLUDED.digest, have = EXCLUDED.have, expires_at = EXCLUDED.expires_at
        WHERE catalog_claims.expires_at <= EXCLUDED.expires_at`;
    } catch (err) {
      this.logger?.warn({ err }, 'catalog_claims: no se pudo persistir el claim; queda en memoria');
    }
  }
}
