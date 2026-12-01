/**
 * Punto de entrada de `sdlc-gate.mjs`.
 *
 * El modo `pre-sdlc` (historia #110) se retiró en la #131: declaraba el catálogo con
 * `updatedInput` en cada tool `mcp__sdlc__*`, y auto mode de Claude Code rechaza una
 * llamada cuyo input cambió un hook después de revisarla. Ahora el catálogo se declara
 * una vez por sesión desde `session-start` (`PUT /catalog/claim`). Un settings viejo que
 * todavía lo invoque recibe un no-op: sin salida y exit 0, la tool corre con su input
 * original. `sdlc doctor` avisa que sigue instalado y `sdlc init` lo quita.
 *
 * El resto de los modos se carga con `import()`.
 */
if (process.argv[2] !== 'pre-sdlc') {
  await import('./run.js');
}
