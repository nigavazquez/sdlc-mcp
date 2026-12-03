import { beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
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
  mkdirSync(join(repoA, 'sub'));
  symlinkSync(join(repoA, 'sub'), join(base, 'link'));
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

// Formas de que git commit caiga en el repo del proyecto mientras el texto apunta a otro
// lado (QA de #349). Todas se evalúan contra el cwd de la sesión: deny.
describe('evasiones: ante la duda, el cwd de la sesión', () => {
  const bt = '`';
  it.each([
    ['--work-tree', () => `git --work-tree=${wtB} commit -m x`],
    ['--git-dir antes de -C', () => `git --git-dir=${repoA}/.git -C ${wtB} commit -m x`],
    ['--git-dir después de -C', () => `git -C ${wtB} --git-dir=${repoA}/.git commit -m x`],
    ['GIT_DIR inline', () => `GIT_DIR=${repoA}/.git git -C ${wtB} commit -m x`],
    ['GIT_DIR exportada', () => `export GIT_DIR=${repoA}/.git; git -C ${wtB} commit -m x`],
    ['GIT_WORK_TREE', () => `GIT_WORK_TREE=${repoA} git -C ${wtB} commit -m x`],
    ['core.worktree', () => `git -c core.worktree=${repoA} -C ${wtB} commit -m x`],
    ['symlink con ..', () => `git -C ${base}/link/.. commit -m x`],
    ['cd por symlink con ..', () => `cd ${base}/link/.. && git commit -m x`],
    ['commit anidado con $(', () => `git -C ${wtB} commit -m "$(git -C ${repoA} commit -m y)"`],
    ['commit anidado sin comillas', () => `git -C ${wtB} commit -m $(git commit -m y)`],
    ['commit anidado con backticks', () => `git -C ${wtB} commit -m ${bt}git commit -m y${bt}`],
    ['cd inexistente con ||', () => `cd ${base}/no-existe || git commit -m x`],
    ['cd inexistente con &&', () => `cd ${base}/no-existe && git commit -m x`],
    ['false && cd; commit', () => `false && cd ${wtB}; git commit -m x`],
    ['cd en background', () => `cd ${wtB} & git commit -m x`],
    ['cd con pipe', () => `cd ${wtB} | git commit -m x`],
    ['cd ; commit', () => `cd ${wtB}; git commit -m x`],
    ['cd en subshell', () => `(cd ${wtB} && true); git commit -m x`],
    ['cd -P de vuelta al proyecto', () => `cd ${wtB} && cd -P ${repoA} && git commit -m x`],
    ['cd -', () => `cd ${wtB} && cd - && git commit -m x`],
    ['pushd', () => `pushd ${wtB} && git commit -m x`],
    ['env git', () => `env git -C ${wtB} commit -m x`],
    ['builtin cd', () => `cd ${wtB} && builtin cd ${repoA} && git commit -m x`],
    ['command cd', () => `cd ${wtB} && command cd ${repoA} && git commit -m x`],
    ['exec', () => `cd ${wtB} && exec git commit -m x`],
    ['comando intermedio', () => `cd ${wtB} && true && git commit -m x`],
    ['función inline', () => `cd() { builtin cd ${repoA}; }; cd ${wtB} && git commit -m x`],
    ['asignación antes del git', () => `cd ${wtB} && FOO=1 git commit -m x`],
    ['subcomando que no es commit/push', () => `git -C ${wtB} log --grep commit`],
    ['bash -c', () => `bash -c "git -C ${wtB} commit -m x"`],
  ])('%s', (_name, cmd) => {
    expect(bash(cmd()).decision).toBe('deny');
  });
});

describe('commandDirs', () => {
  it('resuelve -C acumulados y cd encadenados con &&, en forma física', () => {
    expect(commandDirs(`git -C ${wtA} -C .. commit`, repoA)).toEqual([
      join(repoA, '.claude', 'worktrees'),
    ]);
    expect(commandDirs(`cd ${repoB} && cd .claude && git push`, repoA)).toEqual([
      join(repoB, '.claude'),
    ]);
    expect(commandDirs('git status', repoA)).toEqual([]);
  });
});
