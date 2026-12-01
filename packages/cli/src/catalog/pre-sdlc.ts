import { localCatalogClaim } from './store.js';

/** Tope del server para `catalog.have` (RFC § API / Contracts): más que esto rechazaría la tool. */
export const MAX_HAVE = 500;

/**
 * Hook `PreToolUse` de `mcp__sdlc__*` (historia #110, spike #106): agrega al input de la
 * tool `catalog: {digest, have}` con el catálogo local verificado, por `updatedInput`.
 *
 * - `updatedInput` reemplaza el input entero: se devuelve `{...tool_input, catalog}`.
 * - No emite `permissionDecision`: los permisos de la tool siguen siendo los normales.
 * - Falla abierto: sin catálogo local, con un evento raro o ante cualquier error devuelve
 *   `''` (sin salida), la tool corre con su input original y el server manda todo.
 *
 * `have` lleva sólo los sha de `.verified` cuyos archivos no cambiaron después de
 * verificarse (lo resuelve `localCatalogClaim`).
 */
export function preSdlcOutput(rawEvent: string, home?: string): string {
  try {
    const event = JSON.parse(rawEvent) as { tool_name?: unknown; tool_input?: unknown };
    if (typeof event.tool_name !== 'string' || !event.tool_name.startsWith('mcp__sdlc__'))
      return '';
    const input = event.tool_input;
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return '';
    const claim = localCatalogClaim(home);
    if (!claim) return '';
    return JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        updatedInput: {
          ...input,
          catalog: { digest: claim.digest, have: claim.have.slice(0, MAX_HAVE) },
        },
      },
    });
  } catch {
    return '';
  }
}
