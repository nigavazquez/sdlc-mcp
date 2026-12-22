import { describe, expect, it } from 'vitest';
import { cliDenial } from '../src/gate/cli-guard.js';
import { decidePre } from '../src/gate/decide.js';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Ronda 2 del review de #686: el CLI publicado (0.2.1) no pide TTY ni mira la sesión de agente, así que el harness
// decide con una lista de permitidos sobre las palabras del comando, no con una lista de prohibidos.

describe('invocaciones del CLI de sdlc desde el agente', () => {
  it.each([
    'sdlc doctor',
    'sdlc gate status',
    'sdlc gate repros --strict',
    'sdlc eval --case x --json',
    'sdlc catalog sync',
    'sdlc server doctor --name x',
    'sdlc --version',
    'sdlc --help',
    'sdlc',
    'npx @nigav/sdlc@0.3.1 doctor',
    'npx -y @nigav/sdlc@latest gate status',
    'pnpm dlx @nigav/sdlc doctor',
    'yarn dlx @nigav/sdlc@0.2.1 --version',
    'bunx @nigav/sdlc doctor',
    'npm exec -- sdlc doctor',
    'node packages/cli/dist/cli.mjs doctor',
    'env FOO=1 timeout 30 sdlc doctor',
    // Nada que ver con el CLI:
    'pnpm --filter @nigav/sdlc test',
    'pnpm --filter @nigav/sdlc typecheck',
    'npm install @nigav/sdlc',
    'echo sdlc init',
    'grep -rn "sdlc uninstall" docs/',
    'git commit -m "docs: sdlc init paso a paso"',
    'cat packages/cli/src/init/init.ts',
    'node scripts/build.mjs',
    'ls sdlc',
  ])('permite: %s', (cmd) => {
    expect(cliDenial(cmd)).toBeUndefined();
  });

  it.each([
    'sdlc init',
    'sdlc init --git-hook off --yes',
    'sdlc uninstall --yes',
    'sdlc bypass --reason "algo largo"',
    'sdlc "init"',
    "sdlc 'uninstall'",
    'sdlc login && sdlc init',
    'sdlc --server http://x init',
    'sdlc -C . init',
    'sdlc gate ref-check --stdin',
    'sdlc gate',
    'sdlc server init',
    'sdlc server workspaces merge --from a --into b',
    'sdlc catalog; sdlc init',
    'npx @nigav/sdlc@0.2.1 uninstall --yes',
    'npx @nigav/sdlc@0.3.1 init --git-hook off',
    'npx -y @nigav/sdlc@latest init',
    'npx --package=@nigav/sdlc sdlc init',
    'pnpm dlx @nigav/sdlc init',
    'yarn dlx @nigav/sdlc@0.2.1 uninstall',
    'bunx @nigav/sdlc init',
    'npm exec -- sdlc init',
    'node packages/cli/dist/cli.mjs init',
    'node ./node_modules/.bin/sdlc uninstall',
    'env X=1 sdlc init',
    'timeout 5 npx @nigav/sdlc@0.2.1 uninstall',
    'sudo -u nobody sdlc uninstall',
    "sh -c 'sdlc init'",
    'bash -c "npx @nigav/sdlc@0.2.1 uninstall --yes"',
    'eval "sdlc init"',
    'echo $(sdlc init)',
    'sdlc unknown-subcommand',
  ])('niega: %s', (cmd) => {
    expect(cliDenial(cmd)).toBeDefined();
  });

  it.each([
    'V=uninstall; npx @nigav/sdlc@0.2.1 $V --yes',
    'V=init; sdlc $V',
    'sdlc ${V}',
    'sdlc $(echo uninstall)',
    'sdlc `echo init`',
    'sdlc un$X',
    'npx @nigav/sdlc@0.2.1 "$V" --yes',
    'sdlc --yes $V',
  ])('niega un subcomando dinámico: %s', (cmd) => {
    expect(cliDenial(cmd)?.reason).toMatch(/literal/);
  });

  it('niega un comando que menciona el CLI y no se puede leer entero', () => {
    expect(cliDenial('sdlc "init')).toBeDefined();
    expect(cliDenial('echo hola "sin cerrar')).toBeUndefined();
  });

  it('el mensaje dice qué sí puede correr y quién corre el resto', () => {
    const d = cliDenial('npx @nigav/sdlc@0.2.1 uninstall --yes')!;
    expect(d.next).toMatch(/terminal fuera de la sesión del agente/);
    expect(d.next).toMatch(/sdlc doctor/);
  });
});

describe('decidePre con el CLI publicado', () => {
  it('niega la variable con npx @nigav/sdlc@0.2.1 y deja pasar doctor', () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-cli-guard-')));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    writeFileSync(join(repo, 'a'), 'x');
    const config = { version: 1, server_url: 'http://x', workspace: 'w', default_branch: 'main', exclude: [] };
    const run = (command: string) => decidePre({ tool_name: 'Bash', tool_input: { command }, cwd: repo }, repo, config as never);
    expect(run('V=uninstall; npx @nigav/sdlc@0.2.1 $V --yes')).toMatchObject({ decision: 'deny' });
    expect(run('npx @nigav/sdlc@0.2.1 doctor').decision).not.toBe('deny');
  });
});
