import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitHookChecks } from '../src/doctor/git-hook-checks.js';
import type { GateConfig } from '../src/gate/config.js';
import * as hookScript from '../src/gate/git-hook/hook-script.js';
import { harnessTrustsGitHook, outdatedHookHint } from '../src/gate/hook-installed.js';
import { installGitHook } from '../src/init/git-hook.js';

// Historia hook-entorno-permitido: el shebang de reserva (sin `-p`) sólo se escribe y sólo vale donde /bin/sh no acepta `-p`.

const sh = vi.hoisted(() => ({ accepts: true }));
vi.mock('../src/gate/git-hook/hook-script.js', async (original) => ({
  ...(await original<typeof hookScript>()),
  shAcceptsPrivileged: () => sh.accepts,
}));

let root: string;
let repo: string;
let hook: string;
const config = { version: 1, server_url: 'http://127.0.0.1:9', workspace: 'w', default_branch: 'main', exclude: [], git_hook: 'enforce' } as unknown as GateConfig;
const shebang = () => readFileSync(hook, 'utf8').split('\n')[0];
const install = () => {
  const entry = join(root, 'bundle.mjs');
  writeFileSync(entry, '// bundle\n');
  installGitHook({ root: repo, node: process.execPath, entry, mode: 'enforce', repo: 'h/o/r' });
};
const trusted = () => harnessTrustsGitHook(config, repo, join(repo, '.git'));
const hint = () => outdatedHookHint(repo, join(repo, '.git'));

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-hook-shebang-')));
  repo = join(root, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  hook = join(repo, '.git', 'sdlc', 'hooks', 'reference-transaction');
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  sh.accepts = true;
});

describe('shebang del hook', () => {
  it('donde /bin/sh acepta -p: init lo escribe y el harness confía', () => {
    install();
    expect(shebang()).toBe('#!/bin/sh -p');
    expect(trusted()).toBe(true);
    expect(hint()).toBeUndefined();
  });

  it('donde no lo acepta: init escribe el simple, y el harness confía sin aviso', () => {
    sh.accepts = false;
    install();
    expect(shebang()).toBe('#!/bin/sh');
    expect(trusted()).toBe(true);
    expect(hint()).toBeUndefined();
  });

  it('un hook con el simple donde -p funciona no es de fiar: el harness, el aviso y doctor piden reinstalar', async () => {
    sh.accepts = false;
    install();
    sh.accepts = true;
    expect(trusted()).toBe(false);
    expect(hint()).toContain('sdlc init --git-hook enforce');
    const checks: Array<[string, boolean, string]> = [];
    await gitHookChecks({ skipGitHookDryRun: true } as never, repo, config, (name, ok, detail) => checks.push([name, ok, detail]));
    const c = checks.find(([name]) => name === 'hook de git: sha del hook')!;
    expect(c[1]).toBe(false);
    expect(c[2]).toContain('sdlc init --git-hook');
  });

  it('otro intérprete no es de fiar en ningún caso', () => {
    install();
    writeFileSync(hook, readFileSync(hook, 'utf8').replace('#!/bin/sh -p', '#!/tmp/sh -p'));
    for (const accepts of [true, false]) {
      sh.accepts = accepts;
      expect(trusted()).toBe(false);
    }
  });

  it('la prueba real coincide con lo que hace el /bin/sh de esta máquina con ese shebang', async () => {
    const { shAcceptsPrivileged } = await vi.importActual<typeof hookScript>('../src/gate/git-hook/hook-script.js');
    const probe = join(root, 'probe');
    writeFileSync(probe, `${hookScript.PRIVILEGED_SHEBANG}\nexit 0\n`, { mode: 0o755 });
    expect(shAcceptsPrivileged()).toBe(spawnSync(probe).status === 0);
  });
});
