import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGate } from '../scripts/build.mjs';
import { dryRunGate } from '../src/doctor/dry-run.js';
import { commitFiles } from '../src/gate/commit-files.js';
import type { GateConfig } from '../src/gate/config.js';
import { decidePre } from '../src/gate/decide.js';
import { globToRegExp, sampleForGlob, tryGlobToRegExp } from '../src/gate/glob.js';

// Historia #428, ronda 3. Seams: `globToRegExp`/`sampleForGlob`, `commitFiles`, `decidePre`, `dryRunGate`.

const RULE = 'apps/server/migrations/00[0-1][0-9]_*.sql';

describe('glob con clases de caracteres', () => {
  const re = globToRegExp(RULE);
  it('la regla de la fase 1 matchea las migraciones reales (0000 a 0019) y no las 002x', () => {
    for (const n of ['0000_init.sql', '0014_gate.sql', '0019_jira_configurable.sql']) {
      expect(re.test(`apps/server/migrations/${n}`)).toBe(true);
    }
    expect(re.test('apps/server/migrations/0020_release_approvals.sql')).toBe(false);
    expect(re.test('apps/server/migrations/meta/_journal.json')).toBe(false);
  });
  it('rango, negación y literal sin cierre', () => {
    expect(globToRegExp('a[a-c]').test('ab')).toBe(true);
    expect(globToRegExp('a[a-c]').test('ad')).toBe(false);
    expect(globToRegExp('a[!a-c]').test('ad')).toBe(true);
    expect(globToRegExp('a[!a-c]').test('ab')).toBe(false);
    expect(globToRegExp('a[^a-c]').test('ab')).toBe(false);
    expect(globToRegExp('a[!a-c]').test('a/')).toBe(false);
    expect(globToRegExp('a[b').test('a[b')).toBe(true);
  });
  it('sampleForGlob arma una ruta que la regla matchea', () => {
    for (const g of [RULE, 'a/**/b[!0-9].ts', 'x[0-9]/*.sql', 'm/**']) {
      expect(globToRegExp(g).test(sampleForGlob(g))).toBe(true);
    }
  });
});

let repo: string;
const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, stdio: 'pipe', encoding: 'utf8' });
const files = (cmd: string) => commitFiles(repo, repo, cmd);

beforeAll(() => {
  repo = join(realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-cf-'))), 'repo');
  mkdirSync(join(repo, 'migrations'), { recursive: true });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.org');
  git('config', 'user.name', 'T');
  writeFileSync(join(repo, 'migrations', '0001.sql'), 'a');
  writeFileSync(join(repo, 'free.ts'), 'a');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  writeFileSync(join(repo, 'migrations', '0001.sql'), 'b'); // modificado, sin stage
});
afterAll(() => rmSync(join(repo, '..'), { recursive: true, force: true }));

describe('commitFiles falla cerrado', () => {
  const P = 'migrations/0001.sql';
  it.each([
    ['subshell', '(git add -A; git commit -m x)'],
    ['llave', '{ git add -A; git commit -m x; }'],
    ['negado', '! git add -A && git commit -m x'],
    ['sh -c', `sh -c "git add -A && git commit -m x"`],
    ['bash -c', `bash -c 'git add -A; git commit -m x'`],
    ['eval', `eval "git add -A; git commit -m x"`],
    ['cd relativo', 'cd migrations && git add 0001.sql && git commit -m x'],
    ['-C relativo', 'git -C migrations add 0001.sql && git commit -m x'],
    ['pathspec-from-file', 'git commit --pathspec-from-file=list.txt -m x'],
  ])('%s cuenta el archivo protegido sin stage', (_n, cmd) => {
    expect(files(cmd)).toContain(P);
  });
  it.each([
    ['bash -c', `git commit -m x --allow-empty; bash -c "git commit -am y"`],
    ['sh -c', `git commit -m x --allow-empty && sh -c 'git commit -am y'`],
    ['eval', `git commit -m x --allow-empty && eval "git commit -am y"`],
    ['env bash -c', `git commit -m x --allow-empty; env X=1 bash -c "git commit -am y"`],
  ])('un commit legible delante no salva a un %s posterior', (_n, cmd) => {
    expect(files(cmd)).toContain(P);
  });
  it('un commit con "bash" en el mensaje no cuenta como forma anidada', () => {
    expect(files('git commit -m "arregla bash -c" --allow-empty')).not.toContain(P);
  });
  it('un subshell simple con add de un archivo libre sigue leyéndose', () => {
    expect(files('(git add free.ts && git commit -m x)')).not.toContain(P);
  });
  it('un commit normal no cuenta lo que no se agregó', () => {
    expect(files('git commit -m x')).not.toContain(P);
    expect(files('git push')).not.toContain(P);
  });
  it('-C absoluto resuelve los pathspec contra esa ruta', () => {
    expect(files(`git -C ${join(repo, 'migrations')} add 0001.sql && git commit -m x`)).toContain(P);
  });
});

describe('decidePre: mayúsculas y symlink en Edit', () => {
  const cfg: GateConfig = {
    version: 1,
    server_url: 'http://127.0.0.1:1',
    workspace: 'demo',
    default_branch: 'main',
    exclude: [],
    protected_paths: [{ path: 'migrations/**', reason: 'ya aplicadas' }],
  };
  const wtPath = () => join(repo, '.claude', 'worktrees', 'feat-c');
  beforeAll(() => {
    git('worktree', 'add', '-q', '-b', 'feat/c', wtPath());
  });
  const edit = (file: string) =>
    decidePre({ tool_name: 'Edit', tool_input: { file_path: file }, cwd: wtPath() }, repo, cfg);

  it('un symlink de archivo a una ruta protegida se deniega', () => {
    symlinkSync(join(wtPath(), 'migrations', '0001.sql'), join(wtPath(), 'link.sql'));
    expect(edit(join(wtPath(), 'link.sql'))).toMatchObject({ decision: 'deny' });
  });
  it.runIf(process.platform === 'darwin' || process.platform === 'win32')(
    'MIGRATIONS/ en mayúsculas se deniega en un FS case-insensitive',
    () => {
      expect(edit(join(wtPath(), 'MIGRATIONS', '0001.sql'))).toMatchObject({ decision: 'deny' });
    },
  );
});

describe('glob: clases degeneradas e inválidas (#428 r3)', () => {
  it('"]" al inicio de la clase es un literal', () => {
    const re = globToRegExp('a[]]b');
    expect(re.test('a]b')).toBe(true);
    expect(re.test('axb')).toBe(false);
    expect(globToRegExp('a[]x]').test('ax')).toBe(true);
  });
  it.each(['a[z-a]', 'a[a-\\]', 'src/[9-0]*.ts'])('%s no compila: tryGlobToRegExp da undefined', (g) => {
    expect(tryGlobToRegExp(g)).toBeUndefined();
    expect(() => globToRegExp(g)).toThrow();
  });
  it('un glob válido compila', () => {
    expect(tryGlobToRegExp('a/**/[a-c]*')).toBeInstanceOf(RegExp);
  });
});

describe('regla con glob inválido: el gate no se cae', () => {
  const cfg: GateConfig = {
    version: 1,
    server_url: 'http://127.0.0.1:1',
    workspace: 'demo',
    default_branch: 'main',
    exclude: [],
    protected_paths: [
      { path: 'a[z-a]', reason: 'mala' },
      { path: 'migrations/**', reason: 'buena' },
    ],
  };
  it('la regla inválida se ignora y la válida sigue aplicando (Edit y commit)', () => {
    const edit = (f: string) =>
      decidePre({ tool_name: 'Edit', tool_input: { file_path: join(repo, f) }, cwd: repo }, repo, cfg);
    expect(edit('migrations/0001.sql').decision).toBe('deny');
    expect(JSON.stringify(edit('free.ts'))).not.toContain('ruta protegida');
    expect(() =>
      decidePre({ tool_name: 'Bash', tool_input: { command: 'git commit -am x' }, cwd: repo }, repo, cfg),
    ).not.toThrow();
  });
  it('el dry-run del doctor no tira y no usa la regla inválida', () => {
    const gp = join(mkdtempSync(join(tmpdir(), 'sdlc-dry-bad-')), 'gate.mjs');
    writeFileSync(gp, '');
    expect(() => dryRunGate(gp, cfg.protected_paths)).not.toThrow();
  });
});

describe('dry-run de doctor con clases', () => {
  let gatePath: string;
  beforeAll(async () => {
    gatePath = join(mkdtempSync(join(tmpdir(), 'sdlc-dry-gate-')), 'gate.mjs');
    await buildGate(gatePath);
  });
  it('usa una ruta que la regla de clases realmente matchea y se deniega', () => {
    const cases = dryRunGate(gatePath, [{ path: RULE, reason: 'migraciones' }]);
    const c = cases.find((x) => x.name.startsWith('Edit en una ruta protegida'));
    expect(c).toMatchObject({ got: 'deny', ok: true });
  });
});
