import { z } from 'zod';

/** Tope de `have`: el mismo en el input `catalog` y en `PUT /catalog/claim`. */
export const MAX_CATALOG_HAVE = 500;

/** Tope del largo del `digest` (el real es `sha256:` + 64 hex) y de cada elemento de `have` (un sha256 hex). */
export const MAX_CATALOG_DIGEST_LENGTH = 128;
export const MAX_CATALOG_HAVE_ITEM_LENGTH = 256;

/** `{digest, have}`: lo que valida el input `catalog` y el body de `PUT /catalog/claim`. */
export const CatalogDeclarationSchema = z.object({
  digest: z.string().max(MAX_CATALOG_DIGEST_LENGTH),
  have: z.array(z.string().max(MAX_CATALOG_HAVE_ITEM_LENGTH)).max(MAX_CATALOG_HAVE),
});

/**
 * Input común de todas las tools (RFC optimizer-tokens, § API / Contracts).
 *
 *  - `verbose`: pide el shape completo de la respuesta en esta llamada.
 *  - `catalog`: el catálogo local (digest vigente y los sha256 verificados). Desde la
 *    historia #131 el CLI lo declara una vez por sesión con `PUT /catalog/claim` (ver
 *    catalog-claims.ts); en la llamada gana sobre el claim. Con el digest vigente, lo
 *    que el cliente tiene viaja como ref (ver catalog-refs.ts).
 *
 * Los dos son opcionales: una llamada de antes, sin ellos, valida igual.
 */
export const CommonInputShape = {
  verbose: z
    .boolean()
    .optional()
    .describe('true devuelve la respuesta completa (shape anterior) en vez de la compacta.'),
  catalog: CatalogDeclarationSchema.optional().describe(
    'Catálogo local declarado por el CLI. No lo escribas a mano.',
  ),
};

export interface CommonInput {
  verbose?: boolean | undefined;
  catalog?: { digest: string; have: string[] } | undefined;
}

/** Agrega `verbose` y `catalog` al schema de una tool, conservando sus campos y modo. */
export function withCommonInput<S extends z.ZodRawShape>(schema: z.ZodObject<S>) {
  return schema.extend(CommonInputShape);
}

/**
 * Separa el input común del de la tool. El handler recibe sólo lo suyo: así ningún
 * handler que guarde o reenvíe su input se lleva `verbose`/`catalog` puestos.
 */
export function splitCommonInput(input: unknown): { common: CommonInput; rest: unknown } {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { common: {}, rest: input };
  }
  const { verbose, catalog, ...rest } = input as Record<string, unknown> & CommonInput;
  const common: CommonInput = {};
  if (typeof verbose === 'boolean') common.verbose = verbose;
  if (catalog !== undefined) common.catalog = catalog;
  return { common, rest };
}
