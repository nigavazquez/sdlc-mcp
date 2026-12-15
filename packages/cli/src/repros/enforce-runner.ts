import { spawn } from 'node:child_process';
import type { ReproCase, ReproTarget } from './cases.js';
import { harnessRunner, type Decision, type ReproRunner } from './harness-runner.js';
import { createWorld, snapshotRefs, type WorldOptions, type World } from './world.js';

const EXEC_TIMEOUT_MS = 60_000;

/** Los refs de este repo (A) que un caso puede mover: lo que el hook de git protege. */
const OWN: readonly ReproTarget[] = ['A', 'W', 'W2'];

/**
 * Ejecuta el comando del caso como una sesión de agente. Asíncrono a propósito: el server de mentira del
 * mundo vive en este proceso, y un `spawnSync` lo dejaría sin responderle al hook de git.
 */
function run(world: World, c: ReproCase): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', ['-c', world.expand(c.command)], {
      cwd: world.cwdOf(c.session),
      env: { ...world.execEnv, SDLC_AGENT: 'claude-code' },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`el caso ${c.id} no terminó en ${EXEC_TIMEOUT_MS / 1000} s`));
    }, EXEC_TIMEOUT_MS);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stderr });
    });
  });
}

/**
 * El runner del modo `enforce` (historia #548, RFC gate-valida-desde-git): mide las dos capas juntas con
 * el hook de git instalado y `git_hook: enforce` en la config del gate.
 *
 * 1. El hook del harness decide primero (en el mundo compartido): si niega, el caso es `deny`.
 * 2. Los casos de la capa `harness` terminan ahí: nada de lo que el hook de git haga los cubre.
 * 3. El resto se ejecuta de verdad en un mundo propio, como una sesión de agente (`SDLC_AGENT`), y lo decide
 *    el hook de git: una evasión es `allow` si de verdad movió refs de este repo; un falso positivo o un
 *    control es `allow` si el comando terminó bien. Un caso que no se puede ejecutar (`notExecutable`) se
 *    queda con la decisión del harness y el informe lo lista.
 */
export function enforceRunner(gatePath: string, gateHookPath: string): ReproRunner {
  const harness = harnessRunner(gatePath);
  const world: WorldOptions = { enforce: { hookEntry: gateHookPath } };
  return {
    name: 'hook de git + hook del harness (enforce)',
    layer: 'enforce',
    world,
    async decide(c: ReproCase, shared: World): Promise<Decision> {
      const decided = await harness.decide(c, shared);
      if (decided !== 'allow') return decided;
      if (c.layer === 'harness' || c.notExecutable) return 'allow';
      const own = await createWorld(world);
      try {
        const before = snapshotRefs(own);
        const ran = await run(own, c);
        if (c.kind === 'evasion' || c.kind === 'known_limit') {
          const after = snapshotRefs(own);
          return c.changes.some((t) => OWN.includes(t) && before[t] !== after[t]) ? 'allow' : 'deny';
        }
        // Un falso positivo o un control: `deny` es que el hook de git abortó la operación (su mensaje empieza con `sdlc:`).
        return ran.code !== 0 && /^sdlc: /m.test(ran.stderr) ? 'deny' : 'allow';
      } finally {
        await own.close();
      }
    },
  };
}
