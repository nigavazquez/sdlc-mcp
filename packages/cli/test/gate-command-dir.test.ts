import { beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GateConfig } from '../src/gate/config.js';
import { decidePre, type PreDecision } from '../src/gate/decide.js';
import { commandDirs } from '../src/gate/command-dir.js';

// Issue #252. La sesión corre en el repo A (en main); el comando de git se ejecuta en
// otro lado: `git -C` o `cd … &&` con rutas literales simples. El gate evalúa donde corre
// el comando; ante cualquier duda, el cwd de la sesión.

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
  it('cd a un worktree del mismo repo, con ruta absoluta o ./relativa', () => {
    expect(bash(`cd ${wtA} && git push`)).toMatchObject({ decision: 'needs_lease', root: wtA });
    expect(bash(`cd ./.claude/worktrees/feat-a && git push`)).toMatchObject({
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
  it('si la ruta no es literal (variable), se evalúa el cwd de la sesión', () => {
    expect(commandDirs('git -C $WT commit -m x', repoA)).toMatchObject({ unresolved: true });
    expect(bash(`git -C $WT commit -m x`).decision).toBe('deny');
    expect(bash(`cd $WT && git commit -m x`).decision).toBe('deny');
  });
  it('desde un worktree con lease, un segundo tramo hacia main niega todo el comando', () => {
    const fromWt = (command: string) =>
      decidePre({ tool_name: 'Bash', tool_input: { command }, cwd: wtA }, repoA, config);
    expect(fromWt('git commit -m x')).toMatchObject({ decision: 'needs_lease', root: wtA });
    expect(fromWt(`git commit -m x && git -C ${repoA} commit -m y`).decision).toBe('deny');
    expect(fromWt(`git commit -m x; git -C "${repoA}" commit -m y`).decision).toBe('deny');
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
    ['cd con ..', () => `cd ${wtB}/.. && git commit -m x`],
    ['cd con ~ entre comillas', () => `cd "~" && git commit -m x`],
    ['cd con ~ escapado', () => `cd \\~ && git commit -m x`],
    ['cd con comillas', () => `cd "${wtB}" && git commit -m x`],
    ['-C con comillas', () => `git -C "${wtB}" commit -m x`],
    ['cd con barra invertida', () => `cd ${wtB}\\ && git commit -m x`],
    ['cd con glob *', () => `cd ${base}/* && git commit -m x`],
    ['cd con glob []', () => `cd ${base}/[a] && git commit -m x`],
    ['cd con glob ?', () => `cd ${base}/? && git commit -m x`],
    ['cd relativo (CDPATH)', () => `cd b && git commit -m x`],
    ['-C con glob', () => `git -C ${base}/? commit -m x`],
    ['bash -c', () => `bash -c "git -C ${wtB} commit -m x"`],
  ])('%s', (_name, cmd) => {
    expect(bash(cmd()).decision).toBe('deny');
  });
});

// macOS: el FS es case-insensitive y la misma ruta con otra capitalización es el mismo repo.
describe('capitalización distinta', () => {
  const swapped = () => repoA.replace(/[a-z]+$/, (m) => m.toUpperCase());
  const insensitive = () => swapped() !== repoA && existsSync(swapped());
  it.skipIf(process.platform !== 'darwin' && process.platform !== 'win32')(
    'git -C y cd con otra capitalización del proyecto siguen negados',
    () => {
      if (!insensitive()) return;
      expect(bash(`git -C ${swapped()} commit -m x`).decision).toBe('deny');
      expect(bash(`cd ${swapped()} && git commit -m x`).decision).toBe('deny');
    },
  );
});

describe('destinos de cd en el fallback', () => {
  it('desde un worktree con lease, un cd literal a main después de otro tramo niega', () => {
    const fromWt = (command: string) =>
      decidePre({ tool_name: 'Bash', tool_input: { command }, cwd: wtA }, repoA, config);
    expect(fromWt(`git commit -m x && cd ${repoA} && git commit -m y`).decision).toBe('deny');
  });
});

// Sesión en un worktree con lease: caer al cwd habría dejado pasar un commit hacia main.
describe('desde un worktree con lease, un cd o -C no resoluble niega', () => {
  const fromWt = (command: string) =>
    decidePre({ tool_name: 'Bash', tool_input: { command }, cwd: wtA }, repoA, config);
  it.each([
    ['cd ~ y relativo', () => `cd ~ && cd ./Documents/x && git commit -m x`],
    ['cd relativo sin ./', () => `true && cd / && cd Users/x/repo && git commit -m x`],
    ['cd sin argumento', () => `cd && true && git commit -m x`],
    ['cd con ..', () => `cd ${repoA}/sub/.. && true && git commit -m x`],
    ['cd por symlink con ..', () => `cd ${base}/link/.. && true && git commit -m x`],
    ['cd con comillas', () => `true && cd "${repoA}" && git commit -m x`],
    ['cd con variable', () => `true && cd $HOME && git commit -m x`],
    ['cd con glob', () => `true && cd ${base}/* && git commit -m x`],
    ['pushd relativo', () => `true && pushd x && git commit -m x`],
    ['cd inexistente', () => `true && cd ${base}/no-existe && git commit -m x`],
    ['-C con ~', () => `git commit -m x && git -C ~/x commit -m y`],
    ['-C con comillas', () => `git commit -m x; git -C "${repoA}" commit -m y`],
    ['-C relativo después de un cd', () => `cd ${repoA} && true && git -C sub commit -m y`],
  ])('%s', (_name, cmd) => {
    expect(fromWt(cmd()).decision).toBe('deny');
  });
  it('un fallback con destinos literales válidos sigue pidiendo lease del worktree', () => {
    expect(fromWt(`git add . && git commit -m x`)).toMatchObject({
      decision: 'needs_lease',
      root: wtA,
    });
    expect(fromWt(`git add . && git -C ${wtA} commit -m x`)).toMatchObject({
      decision: 'needs_lease',
    });
  });
  it('un cd literal a main en un tramo posterior niega', () => {
    expect(fromWt(`git commit -m x && cd ${repoA} && git commit -m y`).decision).toBe('deny');
  });
});

// Casos 1-3 del QA: redirigen git sin pasar por -C ni cd. Niegan desde cualquier sesión.
describe('--git-dir, --work-tree, GIT_*, chdir: unresolved', () => {
  const fromWt = (command: string) =>
    decidePre({ tool_name: 'Bash', tool_input: { command }, cwd: wtA }, repoA, config);
  const cmds = (): [string, string][] => [
    ['--git-dir', `git --git-dir=${repoA}/.git commit -m x`],
    ['GIT_DIR inline', `GIT_DIR=${repoA}/.git git commit -m x`],
    ['env GIT_DIR', `env GIT_DIR=${repoA}/.git git commit -m x`],
    ['export GIT_DIR', `export GIT_DIR=${repoA}/.git && git commit -m x`],
    ['--work-tree', `git --work-tree=${repoA} commit -m x`],
    ['--git-dir y --work-tree', `git --git-dir=${repoA}/.git --work-tree=${repoA} commit -m x`],
    ['GIT_WORK_TREE', `GIT_WORK_TREE=${repoA} git commit -m x`],
    ['env GIT_WORK_TREE', `env GIT_WORK_TREE=${repoA} git commit -m x`],
    ['core.worktree', `git -c core.worktree=${repoA} commit -m x`],
    ['core.bare', `git -c core.bare=true commit -m x`],
    ['chdir', `chdir ${repoA} && git commit -m x`],
  ];
  it.each(cmds())('desde main: %s', (_name, cmd) => {
    expect(bash(cmd).decision).toBe('deny');
  });
  it.each(cmds())('desde un worktree con lease: %s', (_name, cmd) => {
    expect(fromWt(cmd).decision).toBe('deny');
    expect(commandDirs(cmd, wtA).unresolved).toBe(true);
  });
  it('el heredoc de un -m con $(cat <<EOF) sigue pasando desde un worktree con lease', () => {
    const cmd = [
      "git commit -m \"$(cat <<'EOF'",
      'fix(gate): evalúa el repo del comando',
      '',
      'Detalle del cambio.',
      'EOF',
      ')"',
    ].join('\n');
    expect(fromWt(cmd)).toMatchObject({ decision: 'needs_lease', root: wtA });
  });
});

// Séptima vuelta de QA: las reglas miran palabras en posición de comando u opción de git,
// no el texto del mensaje. Ningún mensaje normal puede dar un falso deny.
describe('mensajes de commit: sin falsos deny', () => {
  const fromWt = (command: string) =>
    decidePre({ tool_name: 'Bash', tool_input: { command }, cwd: wtA }, repoA, config);
  const msgs = [
    'fix: cd al directorio correcto',
    'fix: hacer cd al directorio',
    'feat: usa chdir en vez de cd',
    'docs: explica GIT_DIR y GIT_WORK_TREE',
    'docs: la opción --git-dir',
    'docs: la opción --work-tree',
    'fix: pushd/popd en el script',
    'fix(gate): ruta ~/proyecto',
    'fix: ruta /usr/local/bin',
    'fix: usa $HOME y $PWD',
    'fix: arregla `cd` en el hook',
    'fix: maneja core.bare',
    'fix: evalúa el directorio (#252)',
    'fix: cd',
    'fix: cd..',
    'fix: sdlc cd -P',
    'refactor: eval y source',
    'fix: -C flag',
    'docs: git -C dir',
    'fix: `git -C` ya no rompe',
    'fix: acción, versión, año; ñandú',
    'fix: a && b || c',
    'fix: usa $(pwd)',
    'fix: compara a|b',
    'fix: el cd ../ sube',
    'fix: cd /tmp',
    'fix: cd ~ falla',
    'fix: dice "hola" y don\'t',
    'feat: algo\n\nPor qué: la validación.\n- cambio (acción)\n\nCierra #349',
    'feat: cd al directorio\n\nSe hace cd al directorio (~/x) y se usa GIT_DIR.\nRuta: /Users/a/b $HOME',
  ];
  const wraps: ((m: string) => string)[] = [
    (m) => `git commit -m "${m.replace(/(["\\`$])/g, '\\$1')}"`,
    (m) => `git commit -m '${m.replace(/'/g, `'\\''`)}'`,
    (m) => `git add -A && git commit -m '${m.replace(/'/g, `'\\''`)}'`,
    (m) => `git add -A && git commit -m '${m.replace(/'/g, `'\\''`)}' && git push -u origin HEAD`,
    (m) => `git commit -m "$(cat <<'EOF'\n${m}\n\nCuerpo con más texto.\nEOF\n)"`,
    (m) => `git add -A && git commit -m "$(cat <<'EOF'\n${m}\n\nCo-Authored-By: X <x@y.z>\nEOF\n)"`,
    (m) => `git commit -F - <<'EOF'\n${m}\nEOF`,
    (m) => `git add -A && git commit -F - <<'EOF'\n${m}\nEOF\ngit push`,
    (m) => `git commit -m "x" -m '${m.replace(/'/g, `'\\''`)}'`,
    (m) => `cd ${wtA} && git commit -m '${m.replace(/'/g, `'\\''`)}'`,
    (m) => `git -C ${wtA} commit -m '${m.replace(/'/g, `'\\''`)}'`,
  ];
  it('desde un worktree con lease ningún mensaje da deny', () => {
    const denied: string[] = [];
    let total = 0;
    for (const m of msgs)
      for (const wrap of wraps) {
        total++;
        const r = fromWt(wrap(m));
        if (r.decision === 'deny') denied.push(wrap(m));
      }
    expect(total).toBe(msgs.length * wraps.length);
    expect(denied).toEqual([]);
  });
  it('desde main siguen en deny por estar en main (si no apuntan a un worktree)', () => {
    for (const m of msgs.slice(0, 12)) {
      expect(bash(wraps[0]!(m)).decision).toBe('deny');
      expect(bash(wraps[4]!(m)).decision).toBe('deny');
    }
  });
  it('un $(…) con un commit adentro del mensaje sigue siendo unresolved', () => {
    expect(fromWt(`git commit -m "$(git -C ${repoA} commit -m y)"`).decision).toBe('deny');
  });
  it('un $(…) fuera de un mensaje es unresolved', () => {
    expect(fromWt(`git add $(ls) && git commit -m x`).decision).toBe('deny');
    expect(fromWt(`echo $(pwd) && git commit -m x`).decision).toBe('deny');
  });
});

describe('GIT_DIR ofuscado niega desde main y desde un worktree con lease', () => {
  const fromWt = (command: string) =>
    decidePre({ tool_name: 'Bash', tool_input: { command }, cwd: wtA }, repoA, config);
  const cmds = (): string[] => [
    `export G\\IT_DIR=${repoA}/.git; git commit -m x`,
    `env G"IT"_DIR=${repoA}/.git git commit -m x`,
    `export 'GIT_'DIR=${repoA}/.git; git commit -m x`,
    `declare -x G\\IT_DIR=${repoA}/.git; git commit -m x`,
  ];
  it.each(cmds())('%s', (cmd) => {
    expect(bash(cmd).decision).toBe('deny');
    expect(fromWt(cmd).decision).toBe('deny');
  });
});

describe('continuación de línea', () => {
  it('git -C a otro repo con una barra invertida al final se resuelve como el shell', () => {
    expect(bash(`cd ${wtB} && git -C ${wtB} commit \\\n-m x`)).toEqual({ decision: 'allow' });
  });
});

describe('commandDirs', () => {
  it('resuelve -C acumulados y cd encadenados con &&, en forma física', () => {
    expect(commandDirs(`git -C ${wtA} -C .. commit`, repoA).dirs).toEqual([
      join(repoA, '.claude', 'worktrees'),
    ]);
    expect(commandDirs(`cd ${repoB} && cd ./.claude && git push`, repoA).dirs).toEqual([
      join(repoB, '.claude'),
    ]);
    expect(commandDirs('git status', repoA).dirs).toEqual([]);
  });
});
