import { beforeAll, describe, expect, it, vi } from 'vitest';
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
import { sameRepo } from '../src/gate/command-dir.js';

// Permite simular que falla el stat con el que `sameRepo` compara los repos (criterio 4).
const statFail = vi.hoisted(() => ({ on: false }));
vi.mock('node:fs', async (orig) => {
  const actual = await orig<typeof import('node:fs')>();
  return {
    ...actual,
    statSync: ((...a: Parameters<typeof actual.statSync>) => {
      if (statFail.on && (a[1] as { bigint?: boolean } | undefined)?.bigint) throw new Error('stat');
      return actual.statSync(...a);
    }) as typeof actual.statSync,
  };
});

// Issue #349 (parte de #252). Única excepción al cwd de la sesión: `git -C <ruta absoluta>
// commit|push` en su forma exacta. Todo lo demás se decide por el cwd de la sesión.

let base: string;
let repoA: string;
let wtA: string;
let repoB: string;
let wtB: string;
let outWt: string;
let repoC: string;
let cloneUp: string;
let clonePd: string;
let clonePr: string;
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
  symlinkSync(repoA, join(base, 'link-a'));
  symlinkSync(join(repoA, '.git'), join(base, 'link-git'));
  writeFileSync(join(base, 'msg.txt'), 'x');
  // Remotes del otro repo (B) que apuntan a A, y un worktree de A fuera de .claude/worktrees.
  git(repoB, 'remote', 'add', 'rel', '../a');
  git(repoB, 'remote', 'add', 'abs', repoA);
  git(repoB, 'remote', 'add', 'origin', 'https://example.org/x/y');
  git(repoB, 'remote', 'add', 'fileurl', `file://${repoA}`);
  git(repoB, 'remote', 'add', 'multi', 'https://example.org/x/y');
  git(repoB, 'config', '--add', 'remote.multi.url', repoA);
  symlinkSync(join(repoA, '.git'), join(repoB, 'zz.git'));
  repoC = join(base, 'c');
  initRepo(repoC);
  git(repoC, 'remote', 'add', 'p', 'https://example.org/x/y');
  git(repoC, 'config', `url.${repoA}.pushInsteadOf`, 'https://example.org/x/');
  // Clones de A (su origin es la ruta de A) cuyo push sin remote va a A.
  const clone = (name: string) => {
    const d = join(base, name);
    execFileSync('git', ['clone', '-q', repoA, d], { stdio: 'pipe' });
    return d;
  };
  cloneUp = clone('clone-up'); // upstream de main
  clonePd = clone('clone-pd'); // remote.pushDefault
  git(clonePd, 'config', 'remote.pushDefault', 'origin');
  git(clonePd, 'branch', '--unset-upstream');
  clonePr = clone('clone-pr'); // branch.main.pushRemote
  git(clonePr, 'config', 'branch.main.pushRemote', 'origin');
  git(clonePr, 'branch', '--unset-upstream');
  git(repoB, 'remote', 'add', 'web', 'https://example.org/x/y');
  git(repoB, 'config', 'remote.pushonly.url', 'https://example.org/x/y');
  git(repoB, 'config', 'remote.pushonly.pushurl', repoA);
  symlinkSync(repoA, join(repoB, 'sneaky'));
  outWt = join(base, 'out-wt');
  git(repoA, 'worktree', 'add', '-q', '-b', 'feat/out', outWt);
});

// La sesión está en A, sobre main (el checkout principal).
const bash = (command: string): PreDecision =>
  decidePre({ tool_name: 'Bash', tool_input: { command }, cwd: repoA }, repoA, config);

describe('git -C <ruta absoluta> commit|push: se evalúa el destino de -C', () => {
  it('otro repo: no es asunto de este gate', () => {
    expect(bash(`git -C ${wtB} commit -m x`)).toEqual({ decision: 'allow' });
    expect(bash(`git -C ${repoB} push origin feat/b`)).toEqual({ decision: 'allow' });
  });
  it('worktree del propio repo: pide lease con su raíz y su branch', () => {
    expect(bash(`git -C ${wtA} commit -m x`)).toMatchObject({
      decision: 'needs_lease',
      action: 'commit',
      root: wtA,
      branch: 'feat/a',
    });
    expect(bash(`git -C ${wtA} push`)).toMatchObject({ decision: 'needs_lease', root: wtA });
  });
  it('checkout principal en main: deny', () => {
    expect(bash(`git -C ${repoA} commit -m x`).decision).toBe('deny');
  });
  it('mensaje con comillas simples o dobles, y -F', () => {
    expect(bash(`git -C ${wtB} commit -m 'hola mundo'`).decision).toBe('allow');
    expect(bash(`git -C ${wtB} commit -m "hola mundo"`).decision).toBe('allow');
    expect(bash(`git -C ${wtB} commit --message "hola"`).decision).toBe('allow');
    expect(bash(`git -C ${wtB} commit -F ${base}/msg.txt`).decision).toBe('allow');
    expect(bash(`git -C ${wtB} commit -a --amend --no-edit`).decision).toBe('allow');
  });
  it('heredoc exacto', () => {
    const c = `git -C ${wtB} commit -m "$(cat <<'EOF'\nfix: algo\n\ncon 'comillas' y mas texto\nEOF\n)"`;
    expect(bash(c)).toEqual({ decision: 'allow' });
    expect(bash(c.replace(wtB, wtA))).toMatchObject({ decision: 'needs_lease', root: wtA });
  });
  it('un worktree en .claude/worktrees/<x> sigue funcionando (commit y push)', () => {
    expect(bash(`git -C ${wtA} commit -m x`)).toMatchObject({ decision: 'needs_lease', root: wtA });
    expect(bash(`git -C ${wtA} push origin feat/a`)).toMatchObject({
      decision: 'needs_lease',
      root: wtA,
    });
    expect(bash(`git -C ${wtB} push origin feat/b`)).toEqual({ decision: 'allow' });
  });
  it('push con rama y opciones simples', () => {
    expect(bash(`git -C ${wtB} push -u origin feat/b`)).toEqual({ decision: 'allow' });
    expect(bash(`git -C ${wtA} push origin HEAD`)).toMatchObject({ decision: 'needs_lease' });
  });
  it('opciones de la lista blanca siguen permitidas', () => {
    for (const o of ['-u', '--set-upstream', '--force-with-lease', '--tags', '--dry-run']) {
      expect(bash(`git -C ${wtB} push ${o} origin feat/b`)).toEqual({ decision: 'allow' });
    }
    expect(bash(`git -C ${wtB} push origin feat/b --dry-run`)).toEqual({ decision: 'allow' });
  });
  it('un remote https del otro repo sigue permitido', () => {
    expect(bash(`git -C ${wtB} push web feat/b`)).toEqual({ decision: 'allow' });
  });
  it('un worktree propio fuera de .claude/worktrees se evalúa contra ese árbol, no como otro repo', () => {
    expect(bash(`git -C ${outWt} commit -m x`).decision).not.toBe('allow');
    expect(bash(`git -C ${outWt} push origin feat/out`).decision).not.toBe('allow');
  });
  it('si el stat de sameRepo falla, no hay veredicto (cae al cwd)', () => {
    expect(sameRepo(join(base, 'no-existe'), join(repoA, '.git'))).toBeUndefined();
    expect(sameRepo(join(repoA, '.git'), join(base, 'no-existe'))).toBeUndefined();
    expect(sameRepo(join(repoA, '.git'), join(repoA, '.git'))).toBe(true);
    expect(sameRepo(join(repoA, '.git'), join(repoB, '.git'))).toBe(false);
  });
  it('si el stat de sameRepo falla dentro de decidePre, cae al cwd (main: deny) y no da allow', () => {
    expect(bash(`git -C ${wtB} commit -m x`)).toEqual({ decision: 'allow' });
    statFail.on = true;
    try {
      expect(bash(`git -C ${wtB} commit -m x`).decision).toBe('deny');
      expect(bash(`git -C ${wtB} push origin feat/b`).decision).toBe('deny');
    } finally {
      statFail.on = false;
    }
  });
  it('un symlink hacia el propio repo se resuelve y se niega como main', () => {
    expect(bash(`git -C ${base}/link-a commit -m x`).decision).toBe('deny');
  });
  it.skipIf(process.platform !== 'darwin' && process.platform !== 'win32')(
    'otra capitalización da la misma decisión que la ruta real',
    () => {
      const swapped = repoA.replace(/[a-z]+$/, (m) => m.toUpperCase());
      if (swapped === repoA || !existsSync(swapped)) return;
      expect(bash(`git -C ${swapped} commit -m x`).decision).toBe('deny');
      expect(bash(`git -C ${wtA.replace(/\/a\//, '/A/')} commit -m x`)).toMatchObject({
        decision: 'needs_lease',
        root: wtA,
      });
    },
  );
});

// Todo lo que no es la forma exacta cae al cwd de la sesión (main): deny.
describe('evasiones y formas no exactas: se decide por el cwd de la sesión', () => {
  const bt = '`';
  it.each([
    ['variable como ruta', () => `a=-C; git $a ${wtB} commit -m x`],
    ['subshell como opción', () => `git $(echo -C) ${wtB} commit -m x`],
    ['cd y commit', () => `cd ${wtB} && git commit -m x`],
    ['add y commit encadenados', () => `git -C ${wtB} add . && git -C ${wtB} commit -m x`],
    ['grupo con llaves', () => `{ cd ${wtB}; git commit -m x; }`],
    ['GIT_DIR inline', () => `GIT_DIR=${repoA}/.git git -C ${wtB} commit -m x`],
    ['--git-dir', () => `git --git-dir=${repoA}/.git -C ${wtB} commit -m x`],
    ['--work-tree', () => `git --work-tree=${repoA} -C ${wtB} commit -m x`],
    ['-c core.worktree', () => `git -c core.worktree=${repoA} -C ${wtB} commit -m x`],
    ['-C con ..', () => `git -C ${wtB}/../x commit -m x`],
    ['-C con .', () => `git -C ${wtB}/. commit -m x`],
    ['-C relativo', () => `git -C b commit -m x`],
    ['-C con ~', () => `git -C ~/x commit -m x`],
    ['-C entre comillas', () => `git -C "${wtB}" commit -m x`],
    ['-C inexistente', () => `git -C ${base}/no-existe commit -m x`],
    ['-C a un archivo', () => `git -C ${base}/msg.txt commit -m x`],
    ['mensaje con $()', () => `git -C ${wtB} commit -m "$(rm -rf x)"`],
    ['mensaje con $() de commit', () => `git -C ${wtB} commit -m "$(git -C ${repoA} commit -m y)"`],
    ['mensaje con backticks', () => `git -C ${wtB} commit -m "${bt}git commit${bt}"`],
    ['mensaje con barra', () => `git -C ${wtB} commit -m "a\\"b"`],
    ['palabra con $', () => `git -C ${wtB} commit $HOME`],
    ['palabra con ;', () => `git -C ${wtB} commit -m x; git commit -m y`],
    ['comando después', () => `git -C ${wtB} commit -m x && git commit -m y`],
    ['redirección', () => `git -C ${wtB} commit -m x > out`],
    ['pipe', () => `git -C ${wtB} commit -m x | cat`],
    ['en background', () => `git -C ${wtB} commit -m x & git commit -m y`],
    ['comentario', () => `git -C ${wtB} commit -m x # y`],
    ['salto de línea', () => `git -C ${wtB} commit -m x\ngit commit -m y`],
    ['asignación antes', () => `FOO=1 git -C ${wtB} commit -m x`],
    ['env antes', () => `env git -C ${wtB} commit -m x`],
    ['otra opción antes de -C', () => `git -p -C ${wtB} commit -m x`],
    [
      'heredoc con )" en el cuerpo (inyección en bash 3.2)',
      () => `git -C ${wtB} commit -m "$(cat <<'EOF'\nx\n)"\ngit commit -m y\n#\nEOF\n)"`,
    ],
    ['heredoc con paréntesis', () => `git -C ${wtB} commit -m "$(cat <<'EOF'\nfeat(cli): x\nEOF\n)"`],
    ['heredoc con backtick', () => `git -C ${wtB} commit -m "$(cat <<'EOF'\na ${bt}b${bt}\nEOF\n)"`],
    ['heredoc con $', () => `git -C ${wtB} commit -m "$(cat <<'EOF'\na $b\nEOF\n)"`],
    ['heredoc con barra', () => `git -C ${wtB} commit -m "$(cat <<'EOF'\na \\ b\nEOF\n)"`],
    ['heredoc con comilla doble', () => `git -C ${wtB} commit -m "$(cat <<'EOF'\na "b"\nEOF\n)"`],
    ['-C al .git (commit)', () => `git -C ${repoA}/.git commit -m x`],
    ['-C al .git (push)', () => `git -C ${repoA}/.git push origin main`],
    ['-C a .git/worktrees/x (push)', () => `git -C ${repoA}/.git/worktrees/feat-a push origin main`],
    ['-C a .git/worktrees/x (commit)', () => `git -C ${repoA}/.git/worktrees/feat-a commit -m x`],
    ['-C a .git/hooks', () => `git -C ${repoA}/.git/hooks push origin main`],
    ['-C a .git/refs', () => `git -C ${repoA}/.git/refs commit -m x`],
    ['-C al .git de otro repo', () => `git -C ${repoB}/.git push origin main`],
    ['-C a un symlink hacia .git', () => `git -C ${base}/link-git push origin main`],
    ['push a una ruta',() => `git -C ${wtB} push ${repoA}/.git HEAD`],
    ['push a ruta relativa', () => `git -C ${wtB} push ../a HEAD`],
    ['push a ~', () => `git -C ${wtB} push ~/a HEAD`],
    ['push con refspec', () => `git -C ${wtB} push origin HEAD:refs/heads/x`],
    ['push a un .git', () => `git -C ${wtB} push a.git HEAD`],
    ['push con -m', () => `git -C ${wtB} push -m x`],
    ['push --repo=', () => `git -C ${wtB} push --repo=${repoA}`],
    ['push --repo= relativo', () => `git -C ${wtB} push --repo=rel`],
    ['push --receive-pack=', () => `git -C ${wtB} push --receive-pack=x origin feat/b`],
    ['push --exec=', () => `git -C ${wtB} push --exec=x origin feat/b`],
    ['push con --force', () => `git -C ${wtB} push --force origin feat/b`],
    ['push con -o', () => `git -C ${wtB} push -o x origin feat/b`],
    ['push a un remote relativo del otro repo', () => `git -C ${wtB} push rel feat/b`],
    ['push a un remote con ruta absoluta del otro repo', () => `git -C ${wtB} push abs feat/b`],
    ['push a un remote con pushurl hacia este repo', () => `git -C ${wtB} push pushonly feat/b`],
    ['push a un remote file:// hacia este repo', () => `git -C ${wtB} push fileurl feat/b`],
    ['push a un remote con un segundo url local', () => `git -C ${wtB} push multi feat/b`],
    ['push a un remote reescrito por pushInsteadOf', () => `git -C ${repoC} push p HEAD`],
    ['push a <nombre> que git resuelve como <nombre>.git (symlink)', () => `git -C ${repoB} push zz HEAD`],
    ['push a un symlink con .. (join no lo sigue)', () => `git -C ${repoB} push sneaky/../a HEAD`],
    ['push sin remote, con upstream hacia este repo', () => `git -C ${cloneUp} push`],
    ['push sin remote, con remote.pushDefault hacia este repo', () => `git -C ${clonePd} push`],
    ['push --tags sin remote, con branch.<b>.pushRemote hacia este repo', () => `git -C ${clonePr} push --tags`],
    ['push a un remote sin configurar', () => `git -C ${wtB} push nada feat/b`],
    ['push a un symlink del otro repo hacia este', () => `git -C ${repoB} push sneaky HEAD`],
    [
      'heredoc con EOF en el medio y comandos después',
      () => `git -C ${wtB} commit -m "$(cat <<'EOF'\nuno\nEOF\ngit commit -m y\nEOF\n)"`,
    ],
    [
      'heredoc con comando después del cierre',
      () => `git -C ${wtB} commit -m "$(cat <<'EOF'\nuno\nEOF\n)" && git commit -m y`,
    ],
    [
      'heredoc con delimitador sin comillas',
      () => `git -C ${wtB} commit -m "$(cat <<EOF\nuno\nEOF\n)"`,
    ],
  ])('%s', (_name, cmd) => {
    expect(bash(cmd()).decision).toBe('deny');
  });
  it('sin -C, el comportamiento es el de siempre', () => {
    expect(bash('git commit -m x').decision).toBe('deny');
  });
});

// Main no reconoce estos comandos como commit/push (límite previo al PR): pasan como Bash
// común y, sobre todo, nunca se evalúan contra el destino de -C.
describe('comandos que el gate no reconoce como commit: igual que en main', () => {
  it.each([
    ['otro subcomando', () => `git -C ${wtA} log`],
  ])('%s', (_name, cmd) => {
    expect(bash(cmd())).toEqual({ decision: 'allow' });
  });
});

// Un nombre de comando que no es literal con `commit` en los argumentos cuenta como commit (conservador), y nunca se
// evalúa contra el destino de -C: se decide por el cwd (main) y se niega.
describe('nombre de comando dinámico con commit', () => {
  it.each([
    ['variable como git', () => `c=git; $c -C ${wtA} commit -m x`],
    ['variable con llaves', () => `c=git; \${c} -C ${wtA} commit -m x`],
  ])('%s', (_name, cmd) => {
    expect(bash(cmd()).decision).toBe('deny');
  });
});

// El lector decodifica las barras y las comillas como el shell: `g\\it` es git y se decide igual que `git`.
describe('git escapado se lee como git (RFC gate-observe-a-enforce, Cambio 5)', () => {
  it('es un commit: sin la forma exacta de -C, se decide por el cwd (main) y se niega', () => {
    expect(bash(`g\\it -C ${wtA} commit -m x`).decision).toBe('deny');
  });
});

describe('desde un worktree con lease, lo que no es la forma exacta sigue por el cwd', () => {
  const fromWt = (command: string) =>
    decidePre({ tool_name: 'Bash', tool_input: { command }, cwd: wtA }, repoA, config);
  it('la forma exacta hacia main niega; hacia otro repo pasa', () => {
    expect(fromWt(`git -C ${repoA} commit -m x`).decision).toBe('deny');
    expect(fromWt(`git -C ${wtB} commit -m x`)).toEqual({ decision: 'allow' });
  });
  it('cd y otras formas se evalúan con el cwd (límite conocido)', () => {
    expect(fromWt(`cd ${repoA} && git commit -m x`)).toMatchObject({
      decision: 'needs_lease',
      root: wtA,
    });
  });
});
