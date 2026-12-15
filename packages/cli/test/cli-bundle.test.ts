import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildCli } from '../scripts/build.mjs';

// Seam: el ejecutable `sdlc` empaquetado, que es lo que corre la persona.
let cli: string;
let cliDir: string;

beforeAll(async () => {
  cliDir = mkdtempSync(join(tmpdir(), 'sdlc-cli-'));
  cli = join(cliDir, 'cli.mjs');
  await buildCli(cli);
});

afterAll(() => {
  rmSync(cliDir, { recursive: true, force: true });
});

describe('ejecutable sdlc', () => {
  it('sin comando muestra el uso y sale con 0', () => {
    const r = spawnSync(process.execPath, [cli], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stderr).toMatch(/^Uso: sdlc/);
    expect(r.stderr).toMatch(/login \[--server URL\]/);
  });

  // #598: una flag de eval-token sin valor no se ignora en silencio.
  it.each(['--workspace', '--tenant', '--name', '--root'])(
    'server eval-token %s sin valor sale con error que lo nombra',
    (f) => {
      const argv =
        f === '--workspace'
          ? [cli, 'server', 'eval-token', 'create', f]
          : [cli, 'server', 'eval-token', 'create', '--workspace', 'w', f, '--yes'];
      const r = spawnSync(process.execPath, argv, { encoding: 'utf8' });
      expect(r.status).toBe(1);
      expect(r.stdout + r.stderr).toContain(`Falta el valor de ${f}`);
    },
  );

  // Ruteo de main(): `eval new` va al generador y `eval` sin subcomando al runner.
  it('eval new sin --from-flow llega al generador (uso, código 2)', () => {
    const r = spawnSync(process.execPath, [cli, 'eval', 'new'], { encoding: 'utf8' });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/Uso: sdlc eval new --from-flow/);
    expect(r.stderr).not.toMatch(/argumento desconocido/);
  });

  it('eval sin subcomando llega al runner (falta el directorio de casos, código 2)', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'sdlc-eval-empty-'));
    const r = spawnSync(process.execPath, [cli, 'eval'], { encoding: 'utf8', cwd });
    rmSync(cwd, { recursive: true, force: true });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/sdlc eval: no existe el directorio de casos/);
  });

  it('eval --help menciona eval new y eval new --help da su uso', () => {
    const a = spawnSync(process.execPath, [cli, 'eval', '--help'], { encoding: 'utf8' });
    expect(a.status).toBe(0);
    expect(a.stdout).toMatch(/sdlc eval new --from-flow/);
    const b = spawnSync(process.execPath, [cli, 'eval', 'new', '--help'], { encoding: 'utf8' });
    expect(b.status).toBe(0);
    expect(b.stdout).toMatch(/Uso: sdlc eval new --from-flow/);
  });

  // Ctrl-C o el cancel del CI: no puede quedar vivo el server, el agente ni los temporales.
  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const)('eval: %s corta la corrida, mata server y agente y borra los temporales (sale %i)', async (sig, code) => {
    const root = mkdtempSync(join(tmpdir(), 'sdlc-sigtest-'));
    try {
      const tmpHome = join(root, 'tmp');
      const bin = join(root, 'bin');
      const dir = join(root, 'repo');
      for (const d of [tmpHome, bin, join(dir, 'evals')]) mkdirSync(d, { recursive: true });
      writeFileSync(
        join(dir, 'evals/config.yaml'),
        `schema: sdlc.eval-config/v1\nthreshold: 0.9\nlimits: { timeout_s: 120, max_tokens: 100000 }\ntargets:\n  - id: claude\n    agent: claude-code\n    models: { opus: m, sonnet: m, haiku: m }\n    required: true\n`,
      );
      writeFileSync(
        join(dir, 'evals/a.yaml'),
        'schema: sdlc.eval/v1\nid: a\nversion: 1\nrole: qa\nphase: qa\ncovers: []\nprompt: hacelo\nchecks:\n  - tool_called: foo\n',
      );
      // Server falso: guarda su pid y responde 200 a todo. Agente falso: guarda su pid y se duerme.
      writeFileSync(
        join(root, 'server.mjs'),
        `import { createServer } from 'node:http';\nimport { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(join(root, 'server.pid'))}, String(process.pid));\ncreateServer((q, r) => r.end('{}')).listen(Number(process.env.PORT), '127.0.0.1');\n`,
      );
      writeFileSync(join(bin, 'claude'), `#!/bin/sh\necho $$ > ${join(root, 'agent.pid')}\nexec sleep 300\n`);
      chmodSync(join(bin, 'claude'), 0o755);

      const child = spawn(
        process.execPath,
        [cli, 'eval', '--server-cmd', `node ${join(root, 'server.mjs')}`],
        {
          cwd: dir,
          env: { ...process.env, TMPDIR: tmpHome, PATH: `${bin}:${process.env.PATH}` },
          stdio: ['ignore', 'ignore', 'pipe'],
        },
      );
      const exited = new Promise<{ code: number | null; signal: string | null }>((r) =>
        child.on('exit', (c, s) => r({ code: c, signal: s })),
      );
      const until = async (cond: () => boolean, what: string) => {
        for (let i = 0; i < 300 && !cond(); i++) await new Promise((r) => setTimeout(r, 100));
        if (!cond()) throw new Error(`timeout esperando ${what}`);
      };
      const pidOf = (f: string) => Number(readFileSync(join(root, f), 'utf8'));
      await until(() => existsSync(join(root, 'agent.pid')) && existsSync(join(root, 'server.pid')), 'server y agente');
      const [serverPid, agentPid] = [pidOf('server.pid'), pidOf('agent.pid')];
      expect(readdirSync(tmpHome).some((n) => n.startsWith('sdlc-evalrun-'))).toBe(true);

      child.kill(sig);
      const r = await exited;
      expect(r).toEqual({ code, signal: null });
      const alive = (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      await until(() => !alive(serverPid) && !alive(agentPid), 'que mueran server y agente');
      expect(readdirSync(tmpHome)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it('con un comando desconocido sale con 1', () => {
    const r = spawnSync(process.execPath, [cli, 'otro'], { encoding: 'utf8' });
    expect(r.status).toBe(1);
  });

  it('login contra un server inaccesible falla con un mensaje y código 1', () => {
    const xdg = mkdtempSync(join(tmpdir(), 'sdlc-cred-'));
    const r = spawnSync(process.execPath, [cli, 'login', '--server', 'http://127.0.0.1:9'], {
      encoding: 'utf8',
      env: { ...process.env, XDG_CONFIG_HOME: xdg },
    });
    rmSync(xdg, { recursive: true, force: true });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/^sdlc: /);
  });

  it.each([[['--only']], [['--only', 'gate']]])(
    'uninstall %j sale con 2 sin caer en la desinstalación completa',
    (extra) => {
      const cwd = mkdtempSync(join(tmpdir(), 'sdlc-un-'));
      const r = spawnSync(process.execPath, [cli, 'uninstall', ...extra, '--yes'], {
        encoding: 'utf8',
        cwd,
      });
      rmSync(cwd, { recursive: true, force: true });
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/--only acepta "catalog" o "agents"/);
    },
  );
});
