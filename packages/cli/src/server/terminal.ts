import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import type { DockerOps, ServerPrompter } from './types.js';

/** Preguntas en la terminal; los secretos con eco apagado. */
export function serverTerminalPrompter(): ServerPrompter {
  if (!process.stdin.isTTY) {
    throw new Error('`sdlc server init` es interactivo: corrélo en una terminal o pasá --name, --public-url, --admin, --version y --yes');
  }
  const ask = async (question: string, defaultValue?: string): Promise<string> => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = await rl.question(defaultValue !== undefined && defaultValue !== '' ? `${question} [${defaultValue}]: ` : `${question}: `);
      return answer.trim() === '' && defaultValue !== undefined ? defaultValue : answer;
    } finally {
      rl.close();
    }
  };
  const secret = async (question: string): Promise<string> => {
    process.stdout.write(`${question} (no se muestra): `);
    // Salida muda: readline escribe el eco a un stream que lo descarta.
    const mute = new Writable({ write: (_c, _e, cb) => cb() });
    const rl = createInterface({ input: process.stdin, output: mute, terminal: true });
    try {
      return await rl.question('');
    } finally {
      rl.close();
      process.stdout.write('\n');
    }
  };
  return {
    ask,
    secret,
    confirm: async (q) => /^(s|si|sí|y|yes)$/i.test((await ask(`${q} (s/N)`)).trim()),
  };
}

function run(cmd: string, args: string[], cwd?: string): Promise<{ code: number; output: string }> {
  return new Promise((resolveRun) => {
    let output = '';
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (d) => (output += String(d)));
    child.stderr.on('data', (d) => (output += String(d)));
    child.on('error', (err) => resolveRun({ code: 127, output: err.message }));
    child.on('close', (code) => resolveRun({ code: code ?? 1, output }));
  });
}

const VOLUME_CHECK_MS = 5_000;

const composeBase = (dir: string) => ['compose', '--project-directory', dir, '-f', `${dir}/compose.yml`];

export const systemDocker: DockerOps = {
  pull: (image) => run('docker', ['pull', '--quiet', image]),
  composeCapture: (dir, args) =>
    new Promise((resolveRun) => {
      const chunks: Buffer[] = [];
      let stderr = '';
      const child = spawn('docker', [...composeBase(dir), ...args], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout.on('data', (d: Buffer) => chunks.push(d));
      child.stderr.on('data', (d) => (stderr += String(d)));
      child.on('error', (err) => resolveRun({ code: 127, stdout: Buffer.alloc(0), stderr: err.message }));
      child.on('close', (code) => resolveRun({ code: code ?? 1, stdout: Buffer.concat(chunks), stderr }));
    }),
  composeInput: (dir, args, input) =>
    new Promise((resolveRun) => {
      let output = '';
      const child = spawn('docker', [...composeBase(dir), ...args], { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'] });
      child.stdout.on('data', (d) => (output += String(d)));
      child.stderr.on('data', (d) => (output += String(d)));
      child.on('error', (err) => resolveRun({ code: 127, output: err.message }));
      child.on('close', (code) => resolveRun({ code: code ?? 1, output }));
      child.stdin.end(input);
    }),
  composeVersion: async () => {
    const r = await run('docker', ['compose', 'version', '--short']);
    return r.code === 0 ? r.output.trim() : undefined;
  },
  volumeExists: async (volume) => {
    // Si Docker no contesta en 5 s, "no sé": init sigue como si no hubiera chequeo.
    const r = await Promise.race([
      run('docker', ['volume', 'inspect', volume]),
      new Promise<undefined>((r) => setTimeout(() => r(undefined), VOLUME_CHECK_MS).unref()),
    ]);
    if (!r) return undefined;
    if (r.code === 0) return true;
    // Un volumen inexistente responde "No such volume"; cualquier otra falla es "no sé".
    return /no such volume/i.test(r.output) ? false : undefined;
  },
  compose: (dir, args) => run('docker', ['compose', '--project-directory', dir, '-f', `${dir}/compose.yml`, ...args], dir),
  composeAuth: (dir, args, env) =>
    new Promise((resolveRun) => {
      let stdout = '';
      const child = spawn('docker', ['compose', '--project-directory', dir, '-f', `${dir}/compose.yml`, ...args], {
        cwd: dir,
        env: { ...process.env, ...env },
        stdio: ['inherit', 'pipe', 'inherit'],
      });
      child.stdout.on('data', (d) => (stdout += String(d)));
      child.on('error', () => resolveRun({ code: 127, stdout: '' }));
      child.on('close', (code) => resolveRun({ code: code ?? 1, stdout }));
    }),
};
