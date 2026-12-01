import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Catalog } from '@sdlc/catalog';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import { AuthError, type AuthRequestLike } from '../auth/oauth-bearer.js';
import { CatalogDeclarationSchema } from '../mcp/shape/common-input.js';
import type { CatalogClaims } from '../mcp/shape/catalog-claims.js';

export interface CatalogRoutesDeps {
  catalog: Catalog;
  authenticate: (req: AuthRequestLike) => Promise<TenantCtx>;
  /** Dónde guarda `PUT /catalog/claim`. Sin esto la ruta no se registra. */
  claims?: CatalogClaims;
}

/** Un digest no cambia de contenido nunca: el cliente lo puede guardar para siempre. */
export const CATALOG_CACHE_CONTROL = 'private, max-age=31536000, immutable';

/**
 * Sync del catálogo local del CLI (RFC optimizer-tokens):
 *
 * - `GET /catalog/current` → `{ digest, version }`: qué catálogo corre este server.
 * - `GET /catalog/:digest` → `{ manifest, files }` si `digest` es el vigente; 404 si no.
 * - `PUT /catalog/claim` `{digest, have}` → declara el catálogo local de la sesión
 *   (historia #131). Lo manda el hook SessionStart del CLI; las llamadas MCP de ese
 *   usuario que no traen `catalog` lo usan (ver mcp/shape/catalog-claims).
 *
 * Mismo bearer que `/mcp`: el catálogo no tiene datos de clientes, pero se sirve sólo a
 * usuarios autenticados. El server no guarda versiones viejas: sirve únicamente el
 * catálogo con el que arrancó, así que cualquier otro digest es 404 y el CLI vuelve a
 * preguntar por `current`.
 *
 * El digest es el del contenido en disco (`Catalog.contentDigest`), el mismo que el
 * sello cuando el catálogo está sellado y sin drift, que es lo que reporta
 * `whoami.catalog_digest`.
 */
export function registerCatalogRoutes(app: FastifyInstance, deps: CatalogRoutesDeps): void {
  // Se arma una vez y queda en memoria; arrancarlo acá evita que el primer sync lo pague.
  void deps.catalog.snapshot().catch((err: unknown) => {
    app.log.error({ err }, 'catalog snapshot failed');
  });

  app.get('/catalog/current', async (req, reply) => {
    if (!(await authenticateOrReply(deps, req, reply))) return reply;
    const { manifest } = await deps.catalog.snapshot();
    return { digest: manifest.digest, version: manifest.version };
  });

  app.get('/catalog/:digest', async (req, reply) => {
    if (!(await authenticateOrReply(deps, req, reply))) return reply;
    const { digest } = req.params as { digest: string };
    const snapshot = await deps.catalog.snapshot();
    if (digest !== snapshot.manifest.digest) {
      return reply.code(404).send({ ok: false, error: `Catalog ${digest} is not the current one` });
    }
    reply.header('etag', `"${snapshot.manifest.digest}"`);
    reply.header('cache-control', CATALOG_CACHE_CONTROL);
    const notModified = matchesEtag(req.headers['if-none-match'], snapshot.manifest.digest);
    req.log.info(
      { evt: 'catalog.sync', catalog_digest: snapshot.manifest.digest, not_modified: notModified },
      'catalog sync',
    );
    if (notModified) return reply.code(304).send();
    return snapshot;
  });

  const claims = deps.claims;
  if (claims) {
    app.put('/catalog/claim', async (req, reply) => {
      const ctx = await authenticateOrReply(deps, req, reply);
      if (!ctx) return reply;
      const parsed = CatalogDeclarationSchema.strict().safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ ok: false, error: 'Invalid catalog claim', issues: parsed.error.issues });
      }
      const { expiresAt } = claims.put({ tenantId: ctx.tenantId, userId: ctx.userId }, parsed.data);
      const { manifest } = await deps.catalog.snapshot();
      // Un claim con otro digest se guarda igual (gana la última escritura) pero no da
      // refs: `current:false` le dice al CLI que sincronice.
      const current = hex(parsed.data.digest) === hex(manifest.digest);
      req.log.info(
        { evt: 'catalog.claim', catalog_digest: parsed.data.digest, have: parsed.data.have.length, current },
        'catalog claim',
      );
      return { ok: true, data: { expires_at: expiresAt.toISOString(), current, have: parsed.data.have.length } };
    });
  }
}

/** `sha256:abc…` y `abc…` son el mismo digest (como en catalog-refs). */
function hex(value: string): string {
  return value.trim().toLowerCase().replace(/^sha256:/, '');
}

/** `If-None-Match` con el digest, con o sin comillas, o `*`. */
function matchesEtag(header: string | string[] | undefined, digest: string): boolean {
  if (!header) return false;
  const values = (Array.isArray(header) ? header.join(',') : header).split(',').map((v) =>
    v
      .trim()
      .replace(/^W\//, '')
      .replace(/^"(.*)"$/, '$1'),
  );
  return values.includes('*') || values.includes(digest);
}

async function authenticateOrReply(
  deps: CatalogRoutesDeps,
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<TenantCtx | undefined> {
  try {
    return await deps.authenticate(req);
  } catch (err) {
    if (err instanceof AuthError) {
      if (err.wwwAuthenticate) reply.header('www-authenticate', err.wwwAuthenticate);
      reply.code(err.status).send({ ok: false, error: err.message });
      return undefined;
    }
    throw err;
  }
}
