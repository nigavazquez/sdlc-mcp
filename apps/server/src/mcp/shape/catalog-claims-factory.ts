import { InMemoryCatalogClaims, type CatalogClaims } from './catalog-claims.js';
import { PostgresCatalogClaims, type CatalogClaimsLogger } from './catalog-claims-postgres.js';

export interface CatalogClaimsHandle {
  claims: CatalogClaims;
  kind: 'in-memory' | 'postgres';
  /** Carga inicial (Postgres: trae los claims vigentes). Esperarla antes de servir. */
  load: () => Promise<void>;
  close: () => Promise<void>;
}

/** Postgres con DATABASE_URL, memoria si no (mismo criterio que createGateStore). */
export function createCatalogClaims(opts: {
  databaseUrl?: string | undefined;
  logger?: CatalogClaimsLogger;
}): CatalogClaimsHandle {
  if (opts.databaseUrl) {
    const pg = new PostgresCatalogClaims({
      databaseUrl: opts.databaseUrl,
      ...(opts.logger ? { logger: opts.logger } : {}),
    });
    return { claims: pg, kind: 'postgres', load: async () => void (await pg.load()), close: () => pg.close() };
  }
  return { claims: new InMemoryCatalogClaims(), kind: 'in-memory', load: async () => {}, close: async () => {} };
}
