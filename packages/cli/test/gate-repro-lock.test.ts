import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { clearIndex, indexedLease } from './helpers/lease-index.js';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GateConfig } from '../src/gate/config.js';
import { decidePre, type PreDecision } from '../src/gate/decide.js';
import { handlePost } from '../src/gate/post.js';
import { leasePath, writeLease } from '../src/gate/session-files.js';

// Historia #429: puerta `lock_repro_tests`. El claim_story de un flow fix trae `repro_files`, el
// PostToolUse los guarda en lease.json y el gate niega editar o commitear un test del repro que ya
// se commiteó en la branch. Seam: `decidePre` y `handlePost` contra repos git reales.

let base: string;
let repo: string;
let wt: string;
const REPRO = 'test/repro.test.ts';

const config = (over: Partial<GateConfig> = {}): GateConfig => ({
  version: 1,
  server_url: 'http://localhost:3100',
  workspace: 'demo',
  default_branch: 'main',
  exclude: [],
  lock_repro_tests: true,
  ...over,
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' });

const lease = (repro_files?: string[]) =>
  writeLease(wt, {
    lease_id: 'gl_x',
    kind: 'story',
    expires_at: '2099-01-01T00:00:00Z',
    ...(repro_files ? { repro_files } : {}),
  });

const edit = (file: string, c = config()): PreDecision =>
  decidePre({ tool_name: 'Edit', tool_input: { file_path: join(wt, file) }, cwd: wt }, repo, c);
const bash = (command: string, c = config()): PreDecision =>
  decidePre({ tool_name: 'Bash', tool_input: { command }, cwd: wt }, repo, c);

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-repro-')));
  repo = join(base, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@example.org');
  git(repo, 'config', 'user.name', 'T');
  writeFileSync(join(repo, 'README.md'), 'x');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  wt = join(repo, '.claude', 'worktrees', 'fix-a');
  git(repo, 'worktree', 'add', '-q', '-b', 'fix/a', wt);
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

beforeEach(() => {
  // Cada caso arranca con el repro sin commitear.
  git(wt, 'reset', '-q', '--hard', 'main');
  rmSync(join(wt, 'test'), { recursive: true, force: true });
  rmSync(leasePath(wt), { force: true });
  clearIndex(wt);
});

function commitRepro() {
  mkdirSync(join(wt, 'test'), { recursive: true });
  writeFileSync(join(wt, REPRO), 'it("falla", () => {})');
  git(wt, 'add', '.');
  git(wt, 'commit', '-q', '-m', 'test: repro');
}

describe('decideEdit con lock_repro_tests', () => {
  it('el repro todavía sin commitear se puede editar (sigue al paso del lease)', () => {
    lease([REPRO]);
    expect(edit(REPRO).decision).toBe('needs_lease');
  });

  it('el repro ya commiteado en la branch se deniega y trae el evento protected.blocked', () => {
    lease([REPRO]);
    commitRepro();
    const d = edit(REPRO);
    expect(d.decision).toBe('deny');
    if (d.decision !== 'deny') return;
    expect(d.reason).toContain(REPRO);
    expect(d.event).toEqual({
      kind: 'protected.blocked',
      branch: 'fix/a',
      lease_id: 'gl_x',
      reason: 'repro_test',
      detail: { rule: 'repro_test', path: REPRO, action: 'edit' },
    });
  });

  it('otro archivo no se toca aunque el repro esté commiteado', () => {
    lease([REPRO]);
    commitRepro();
    expect(edit('src/fix.ts').decision).toBe('needs_lease');
  });

  it('con la puerta apagada se comporta como siempre', () => {
    lease([REPRO]);
    commitRepro();
    expect(edit(REPRO, config({ lock_repro_tests: false })).decision).toBe('needs_lease');
    expect(edit(REPRO, config({ lock_repro_tests: undefined })).decision).toBe('needs_lease');
  });

  it('un lease sin repro_files (flow que no es fix, o nota con no_repro) no bloquea nada', () => {
    lease();
    commitRepro();
    expect(edit(REPRO).decision).toBe('needs_lease');
  });

  it('un lease de bypass no tiene repro_files y no bloquea', () => {
    writeLease(wt, { lease_id: 'gl_b', kind: 'bypass', expires_at: '2099-01-01T00:00:00Z' });
    commitRepro();
    expect(edit(REPRO).decision).toBe('needs_lease');
  });

  it('sin ninguna default resoluble, cualquier commit que toque el repro lo bloquea', () => {
    lease([REPRO]);
    commitRepro();
    expect(edit(REPRO, config({ default_branch: 'no-existe' })).decision).toBe('deny');
  });
});

describe('decideBash git commit con lock_repro_tests', () => {
  it('el primer commit del repro se permite; uno posterior sobre él se deniega', () => {
    lease([REPRO]);
    mkdirSync(join(wt, 'test'), { recursive: true });
    writeFileSync(join(wt, REPRO), 'v1');
    git(wt, 'add', REPRO);
    expect(bash('git commit -m repro').decision).toBe('needs_lease');
    git(wt, 'commit', '-q', '-m', 'repro');

    writeFileSync(join(wt, REPRO), 'v2');
    git(wt, 'add', REPRO);
    const d = bash('git commit -m cambio');
    expect(d.decision).toBe('deny');
    if (d.decision === 'deny') expect(d.event?.detail).toEqual({ rule: 'repro_test', path: REPRO, action: 'commit' });
  });

  it('con -a también cuenta lo modificado sin indexar (un sed sobre el repro)', () => {
    lease([REPRO]);
    commitRepro();
    writeFileSync(join(wt, REPRO), 'editado con sed');
    expect(bash('git commit -m x').decision).toBe('needs_lease');
    expect(bash('git commit -am x').decision).toBe('deny');
    expect(bash('git commit --all -m x').decision).toBe('deny');
  });

  it('un commit sin tocar el repro sigue su curso', () => {
    lease([REPRO]);
    commitRepro();
    writeFileSync(join(wt, 'fix.ts'), 'x');
    git(wt, 'add', 'fix.ts');
    expect(bash('git commit -m fix').decision).toBe('needs_lease');
  });

  it('con la puerta apagada no mira los archivos', () => {
    lease([REPRO]);
    commitRepro();
    writeFileSync(join(wt, REPRO), 'v2');
    git(wt, 'add', REPRO);
    expect(bash('git commit -m x', config({ lock_repro_tests: false })).decision).toBe('needs_lease');
  });
});

describe('decideBash: formas que el índice solo no ve (#429 r2)', () => {
  const dirty = () => {
    lease([REPRO]);
    commitRepro();
    writeFileSync(join(wt, REPRO), 'editado');
  };
  const denies = (cmd: string) => expect(bash(cmd).decision, cmd).toBe('deny');

  it('git add f && git commit', () => {
    dirty();
    denies(`git add ${REPRO} && git commit -m x`);
  });
  it('git add -A && git commit', () => {
    dirty();
    denies('git add -A && git commit -m x');
  });
  it('git commit -m x <pathspec>', () => {
    dirty();
    denies(`git commit -m x ${REPRO}`);
  });
  it('git commit -o / -i con path', () => {
    dirty();
    denies(`git commit -o ${REPRO} -m x`);
    denies(`git commit -i ${REPRO} -m x`);
  });
  it('un commit de otro archivo no se bloquea', () => {
    dirty();
    writeFileSync(join(wt, 'fix.ts'), 'x');
    expect(bash('git commit -m x fix.ts').decision).toBe('needs_lease');
  });
  it('bash -c / eval después de un commit legible usan todos los modificados', () => {
    dirty();
    denies('git commit -m x --allow-empty; bash -c "git commit -am y"');
    denies('git commit -m x --allow-empty && eval "git commit -am y"');
  });
  it('sin repro_files ni reglas no corre git: un repo ilegible igual pasa a la validación', () => {
    lease();
    expect(bash('git commit -m x').decision).toBe('needs_lease');
  });
});

describe('PostToolUse de claim_story guarda repro_files', () => {
  const response = (data: Record<string, unknown>) => [
    { type: 'text', text: JSON.stringify({ ok: true, data }) },
  ];
  const post = (data: Record<string, unknown>) =>
    handlePost(
      { tool_name: 'mcp__sdlc__claim_story', tool_input: { story_id: 's-1' }, tool_response: response(data), cwd: wt },
      repo,
    );

  it('con repro_files en la respuesta quedan en lease.json', () => {
    post({ gate_lease: { lease_id: 'gl_r', expires_at: '2099-01-01T00:00:00Z' }, repro_files: [REPRO] });
    expect(indexedLease(wt)?.repro_files).toEqual([REPRO]);
  });

  it('sin repro_files el lease queda como hoy', () => {
    post({ gate_lease: { lease_id: 'gl_r', expires_at: '2099-01-01T00:00:00Z' } });
    expect(indexedLease(wt)).not.toHaveProperty('repro_files');
  });
});
