import { readFileSync } from 'node:fs';
import { preSdlcOutput } from '../catalog/pre-sdlc.js';

/**
 * Punto de entrada de `sdlc-gate.mjs`. El modo `pre-sdlc` (historia #110) corre en cada
 * llamada a una tool `mcp__sdlc__*` con un presupuesto de 30 ms, casi todo arranque de
 * node: se despacha acá, antes de evaluar el gate de commits. El resto de los modos se
 * carga con `import()`, que esbuild deja en el mismo bundle pero evalúa recién al usarlo.
 */
if (process.argv[2] === 'pre-sdlc') {
  let raw = '';
  try {
    raw = readFileSync(0, 'utf8');
  } catch {
    // Sin stdin: sin salida, la tool corre con su input original.
  }
  process.stdout.write(preSdlcOutput(raw));
} else {
  await import('./run.js');
}
