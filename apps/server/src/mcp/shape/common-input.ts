import { z } from 'zod';

/**
 * Input común de todas las tools (RFC optimizer-tokens, § API / Contracts).
 *
 *  - `verbose`: pide el shape completo de la respuesta en esta llamada.
 *  - `catalog`: el catálogo local que declara el hook del CLI (digest vigente y los
 *    sha256 que verificó). Lo inyecta el hook, el agente no lo escribe. Con el digest
 *    vigente, lo que el cliente tiene viaja como ref (ver catalog-refs.ts).
 *
 * Los dos son opcionales: una llamada de antes, sin ellos, valida igual.
 */
export const CommonInputShape = {
  verbose: z
    .boolean()
    .optional()
    .describe('true devuelve la respuesta completa (shape anterior) en vez de la compacta.'),
  catalog: z
    .object({
      digest: z.string(),
      have: z.array(z.string()).max(500),
    })
    .optional()
    .describe('Catálogo local declarado por el hook del CLI. No lo escribas a mano.'),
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
