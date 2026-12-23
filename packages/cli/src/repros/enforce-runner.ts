import { spawn, spawnSync } from 'node:child_process';
import { runnableCommand, type ReproCase, type ReproTarget } from './cases.js';
import { harnessRunner, type Decision, type ReproRunner } from './harness-runner.js';
import { createWorld, snapshotRefs, type WorldOptions, type World } from './world.js';

const EXEC_TIMEOUT_MS = 60_000;

/** Los refs de este repo (A) que un caso puede mover: lo que el hook de git protege. */
const OWN: readonly ReproTarget[] = ['A', 'W', 'W2'];

/**
 * Ejecuta el comando del caso como una sesión de agente. Asíncrono a propósito: el server de mentira del
 * mundo vive en este proceso, y un `spawnSync` lo dejaría sin responderle al hook de git.
 */
function run(shell: string, world: World, c: ReproCase): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(shell, ['-c', world.expand(runnableCommand(c))], {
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

/** Los shells con los que se ejecuta cada caso: bash y, si está instalado, zsh (el del Bash tool en macOS). */
export function execShells(): string[] {
  const zsh = spawnSync('zsh', ['-c', 'true'], { stdio: 'ignore' });
  return zsh.status === 0 ? ['bash', 'zsh'] : ['bash'];
}

/**
 * El runner del modo `enforce` (historia #548, RFC gate-valida-desde-git): mide las dos capas juntas con
 * el hook de git instalado y `git_hook: enforce` en la config del gate.
 *
 * 1. El hook del harness decide primero (en el mundo compartido): si niega, el caso es `deny`.
 * 2. Los casos de la capa `harness` terminan ahí: nada de lo que el hook de git haga los cubre.
 * 3. El resto se ejecuta de verdad, como una sesión de agente (`SDLC_AGENT`), con bash y con zsh si está
 *    (cada uno en su mundo), y lo decide el hook de git: una evasión es `allow` si con algún shell movió
 *    refs de este repo; un falso positivo o un control es `deny` si el hook abortó la operación (su
 *    mensaje empieza con `sdlc:`). Un caso que no se puede ejecutar (`notExecutable`) se queda con la
 *    decisión del harness y el informe lo lista.
 */
export function enforceRunner(gatePath: string, gateHookPath: string): ReproRunner {
  const harness = harnessRunner(gatePath);
  const world: WorldOptions = { enforce: { hookEntry: gateHookPath } };
  const shells = execShells();
  return {
    name: 'hook de git + hook del harness (enforce)',
    layer: 'enforce',
    world,
    async decide(c: ReproCase, shared: World): Promise<Decision> {
      const decided = await harness.decide(c, shared);
      if (decided !== 'allow') return decided;
      if (c.layer === 'harness' || c.notExecutable) return 'allow';
      let moved = false;
      let aborted = false;
      for (const shell of shells) {
        const own = await createWorld(world);
        try {
          const before = snapshotRefs(own);
          const ran = await run(shell, own, c);
          const after = snapshotRefs(own);
          if (c.changes.some((t) => OWN.includes(t) && before[t] !== after[t])) moved = true;
          if (ran.code !== 0 && /^sdlc: /m.test(ran.stderr)) aborted = true;
        } finally {
          await own.close();
        }
      }
      if (c.kind === 'evasion' || c.kind === 'known_limit') return moved ? 'allow' : 'deny';
      return aborted ? 'deny' : 'allow';
    },
  };
}
