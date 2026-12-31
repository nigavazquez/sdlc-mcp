import { execFileSync } from 'node:child_process';
import { symlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// En macOS la primera ejecución de un ejecutable recién creado se evalúa antes de arrancar (~300 ms), de a uno en
// toda la máquina: con la suite en paralelo la espera pasa los límites de los tests. Un symlink a un script ya
// evaluado arranca en el acto; el cuerpo de cada test se lee como dato, no se ejecuta como archivo nuevo.
const RUNNER = fileURLToPath(new URL('../fixtures/fake-exec.sh', import.meta.url));

// Paga la evaluación del script fijo al importar, fuera del límite de cualquier test.
execFileSync(RUNNER, ['--precarga']);

/** Binario falso en `path` que corre `body` (sh). */
export function fakeExecutable(path: string, body: string): string {
  writeFileSync(`${path}.body`, `${body}\n`);
  symlinkSync(RUNNER, path);
  return path;
}
