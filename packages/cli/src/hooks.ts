export type GateMode = 'pre' | 'post';

/**
 * Comando que `init` registra en `.claude/settings.json` para cada hook.
 *
 * El deny normal sale por stdout (`permissionDecision: "deny"`) con exit 0. El
 * `|| exit 2` cubre lo que el gate no puede reportar: que falte `node` o que el script
 * no llegue a cargarse. En PreToolUse, Claude Code sólo bloquea con exit 2; cualquier
 * otro código distinto de cero deja pasar la acción.
 */
export function hookCommand(mode: GateMode): string {
  return `node "$CLAUDE_PROJECT_DIR/.claude/hooks/sdlc-gate.mjs" ${mode} || exit 2`;
}

/**
 * Hook `SessionStart` (historia #109): sincroniza el catálogo local. Sin `|| exit 2`: un
 * SessionStart no bloquea nada, y si falta node la sesión tiene que arrancar igual.
 */
export function sessionStartCommand(): string {
  return 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/sdlc-gate.mjs" session-start';
}

/**
 * Hook `PreToolUse` de las tools `mcp__sdlc__*` (historia #110): declara el catálogo local
 * en `catalog`. Sin `|| exit 2`: falla abierto. Si falta node o el script no carga, la tool
 * corre con su input original y el server manda el contenido completo.
 */
export function preSdlcCommand(): string {
  return 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/sdlc-gate.mjs" pre-sdlc';
}

/** Matcher del hook `pre-sdlc`: todas las tools del server sdlc. */
export const PRE_SDLC_MATCHER = 'mcp__sdlc__.*';

/** Modos del gate que son del catálogo (no deciden nada): los quita `uninstall --only catalog`. */
const CATALOG_MODES = ['session-start', 'pre-sdlc'] as const;

/** ¿El comando de un hook es del catálogo (`sdlc-gate.mjs" session-start|pre-sdlc`)? */
export function isCatalogHookCommand(command: unknown): boolean {
  return (
    typeof command === 'string' &&
    CATALOG_MODES.some((m) => new RegExp(`sdlc-gate\\.mjs"? ${m}(\\s|$)`).test(command))
  );
}

/** ¿La entrada de `hooks.<Evento>` tiene algún comando del catálogo? */
export function isCatalogHookEntry(entry: unknown): boolean {
  const hooks = (entry as { hooks?: unknown } | null)?.hooks;
  return (
    Array.isArray(hooks) &&
    hooks.some((h) => isCatalogHookCommand((h as { command?: unknown } | null)?.command))
  );
}
