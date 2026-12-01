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
 * Matcher del hook PreToolUse `pre-sdlc` (historia #110), retirado en la #131 porque auto
 * mode rechaza las tools cuyo input cambia un hook. `init` ya no lo instala; queda para
 * reconocerlo en settings viejos: `doctor` avisa e `init` y `uninstall --only catalog` lo
 * quitan.
 */
export const LEGACY_PRE_SDLC_MATCHER = 'mcp__sdlc__.*';

/**
 * Modos del gate que son del catálogo (no deciden nada): los quita `uninstall --only
 * catalog`. `pre-sdlc` ya no se instala, pero un settings viejo puede tenerlo.
 */
const CATALOG_MODES = ['session-start', 'pre-sdlc'] as const;

/** ¿El comando es el del hook retirado `pre-sdlc`? */
export function isLegacyPreSdlcCommand(command: unknown): boolean {
  return typeof command === 'string' && /sdlc-gate\.mjs"? pre-sdlc(\s|$)/.test(command);
}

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
