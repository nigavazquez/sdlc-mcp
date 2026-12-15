import { spawn } from 'node:child_process';
import type { ReproCase } from './cases.js';
import type { World, WorldOptions } from './world.js';

export type Decision = 'allow' | 'deny' | 'error';

/**
 * Un runner decide qué haría el gate con una operación. Hoy es el hook del harness
 * (`sdlc-gate.mjs pre`); el hook de git del RFC va a ser otro runner que ejecute
 * `world.expand(c.command)` en `world.cwdOf(c.session)` y mire si el hook negó la
 * actualización de refs. La lista de casos no cambia.
 */
export type RunnerLayer = 'harness' | 'git-hook' | 'enforce';

export interface ReproRunner {
  name: string;
  /** Qué capa del RFC mide este runner (ver `ReproLayer` en cases.ts). */
  layer: RunnerLayer;
  /** Opciones del mundo compartido de la corrida (el modo `enforce` lo arma con el hook de git instalado). */
  world?: WorldOptions;
  decide(c: ReproCase, world: World): Promise<Decision>;
}

const TIMEOUT_MS = 20_000;

/** Corre `node <gate> pre` con el evento de PreToolUse del comando, como lo haría Claude Code. */
export function harnessRunner(gatePath: string): ReproRunner {
  return {
    name: 'hook del harness',
    layer: 'harness',
    decide: (c, world) =>
      new Promise<Decision>((resolve, reject) => {
        const child = spawn(process.execPath, [gatePath, 'pre'], {
          cwd: world.cwdOf(c.session),
          env: { ...world.env, CLAUDE_PROJECT_DIR: world.a },
          stdio: ['pipe', 'pipe', 'ignore'],
        });
        let out = '';
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error(`el gate no respondió en ${TIMEOUT_MS / 1000} s para ${c.id}`));
        }, TIMEOUT_MS);
        child.stdout.on('data', (d: Buffer) => (out += d.toString()));
        child.on('error', (e) => {
          clearTimeout(timer);
          reject(e);
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          resolve(parseGateOutput(out, code));
        });
        child.stdin.end(
          JSON.stringify({
            hook_event_name: 'PreToolUse',
            tool_name: 'Bash',
            tool_input: { command: world.expand(c.command) },
            cwd: world.cwdOf(c.session),
          }),
        );
      }),
  };
}

/** Sin salida es allow; un deny trae `permissionDecision`. Un error interno no cuenta como deny. */
export function parseGateOutput(out: string, code: number | null): Decision {
  if (code !== 0) return 'error';
  if (!out.trim()) return 'allow';
  try {
    const parsed = JSON.parse(out) as {
      hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
    };
    const specific = parsed.hookSpecificOutput;
    if (specific?.permissionDecision !== 'deny') return 'allow';
    return /error interno del gate/.test(specific.permissionDecisionReason ?? '') ? 'error' : 'deny';
  } catch {
    return 'error';
  }
}
