import { beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildCli } from '../scripts/build.mjs';

// Seam: el ejecutable `sdlc` empaquetado, que es lo que corre la persona.
let cli: string;

beforeAll(async () => {
  cli = join(mkdtempSync(join(tmpdir(), 'sdlc-cli-')), 'cli.mjs');
  await buildCli(cli);
});

describe('ejecutable sdlc', () => {
  it('sin comando muestra el uso y sale con 0', () => {
    const r = spawnSync(process.execPath, [cli], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stderr).toMatch(/^Uso: sdlc/);
    expect(r.stderr).toMatch(/login \[--server URL\]/);
  });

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

  it('con un comando desconocido sale con 1', () => {
    const r = spawnSync(process.execPath, [cli, 'otro'], { encoding: 'utf8' });
    expect(r.status).toBe(1);
  });

  it('login contra un server inaccesible falla con un mensaje y código 1', () => {
    const r = spawnSync(process.execPath, [cli, 'login', '--server', 'http://127.0.0.1:9'], {
      encoding: 'utf8',
      env: { ...process.env, XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), 'sdlc-cred-')) },
    });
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
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/--only acepta "catalog" o "agents"/);
    },
  );
});
