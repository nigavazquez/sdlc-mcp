import type { ChildProcess } from 'node:child_process';

// Los procesos de `sdlc eval` (server, agente, comandos de verificación) se lanzan con
// `detached: true`: grupo propio, así se mata el proceso y todo lo que haya lanzado.
export function killGroup(child: ChildProcess, signal: NodeJS.Signals = 'SIGKILL'): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    // el grupo ya no existe
  }
}
