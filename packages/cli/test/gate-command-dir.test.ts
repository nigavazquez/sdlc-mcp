import { beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GateConfig } from '../src/gate/config.js';
import { decidePre, type PreDecision } from '../src/gate/decide.js';
import { commandDirs } from '../src/gate/command-dir.js';

// Issue #252. La sesión corre en el repo A (en main); el comando de git se ejecuta en
// otro lado: `git -C`, `cd … &&` o `--work-tree`. El gate evalúa donde corre el comando.

let base: string;
let repoA: string;
let wtA: string;
let repoB: string;
let wtB: string;
const config: GateConfig = {
  version: 1,
  server_url: 'http://localhost:3100',
  workspace: 'demo',
  default_branch: 'main',
  exclude: [],
};

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' });

function initRepo(dir: string) {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@example.org');
  git(dir, 'config', 'user.name', 'T');
  writeFileSync(join(dir, 'README.md'), 'x');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
}

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-cmddir-')));
  repoA = join(base, 'a');
  initRepo(repoA);
  wtA = join(repoA, '.claude', 'worktrees', 'feat-a');
  git(repoA, 'worktree', 'add', '-q', '-b', 'feat/a', wtA);
  repoB = join(base, 'b');
  initRepo(repoB);
  wtB = join(repoB, '.claude', 'worktrees', 'feat-b');
  git(repoB, 'worktree', 'add', '-q', '-b', 'feat/b', wtB);
});

// La sesión está en A, sobre main (el checkout principal).
const bash = (command: string): PreDecision =>
  decidePre({ tool_name: 'Bash', tool_input: { command }, cwd: repoA }, repoA, config);

describe('el gate evalúa donde corre el comando', () => {
  it('git -C a un worktree de otro repo no es asunto de este gate', () => {
    expect(bash(`git -C ${wtB} commit -m x`)).toEqual({ decision: 'allow' });
  });
  it('cd a un worktree de otro repo, y después commit', () => {
    expect(bash(`cd ${wtB} && git commit -m x`)).toEqual({ decision: 'allow' });
  });
  it('--work-tree de otro repo', () => {
    expect(bash(`git --work-tree=${wtB} commit -m x`)).toEqual({ decision: 'allow' });
  });
  it('git -C a un worktree del mismo repo pide lease con la raíz y la branch del worktree', () => {
    expect(bash(`git -C ${wtA} commit -m x`)).toMatchObject({
      decision: 'needs_lease',
      action: 'commit',
      root: wtA,
      branch: 'feat/a',
    });
  });
  it('cd a un worktree del mismo repo, con ruta relativa y comillas', () => {
    expect(bash(`cd "${wtA}" && git push`)).toMatchObject({ decision: 'needs_lease', root: wtA });
    expect(bash(`cd .claude/worktrees/feat-a && git push`)).toMatchObject({
      decision: 'needs_lease',
      root: wtA,
    });
  });
  it('git -C al checkout principal en main sigue negado', () => {
    expect(bash(`git -C ${repoA} commit -m x`).decision).toBe('deny');
  });
  it('sin -C ni cd, el comportamiento no cambia', () => {
    expect(bash('git commit -m x').decision).toBe('deny');
  });
  it('si un tramo no se puede resolver (variable), se evalúa el cwd de la sesión', () => {
    expect(bash(`git -C "$WT" commit -m x`).decision).toBe('deny');
    expect(bash(`cd $(pwd)/x && git commit -m x`).decision).toBe('deny');
  });
  it('con varios commits, un deny en cualquiera niega todo el comando', () => {
    expect(bash(`git -C ${wtB} commit -m x && git commit -m y`).decision).toBe('deny');
  });
});

describe('commandDirs', () => {
  it('resuelve -C acumulados y cd relativos', () => {
    expect(commandDirs('git -C a -C b commit', '/s')).toEqual(['/s/a/b']);
    expect(commandDirs('cd /x && cd y; git push', '/s')).toEqual(['/x/y']);
    expect(commandDirs('git status', '/s')).toEqual([]);
  });
});
