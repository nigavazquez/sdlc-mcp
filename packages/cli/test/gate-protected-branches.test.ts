import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGate } from '../scripts/build.mjs';
import { branchHasTicketKey, branchKeyWarning } from '../src/gate/branch-key.js';
import { readConfig, type GateConfig } from '../src/gate/config.js';
import { decidePre } from '../src/gate/decide.js';
import { handlePost, postWarning } from '../src/gate/post.js';
import { leasePath } from '../src/gate/session-files.js';

// Historia #276 (épica jira-y-flujo-configurable). Seams: `decidePre` con
// `protected_branches`, el aviso de la clave del ticket en la rama, y el bundle del gate.

let base: string;
let repo: string;
let wt: string;
const config: GateConfig = {
  version: 1,
  server_url: 'http://127.0.0.1:9',
  workspace: 'demo',
  default_branch: 'master',
  protected_branches: ['master', 'release'],
  exclude: [],
};
const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', a, { cwd, stdio: 'pipe', encoding: 'utf8' });

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-protected-')));
  repo = join(base, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'master');
  git(repo, 'config', 'user.email', 't@example.org');
  git(repo, 'config', 'user.name', 'T');
  writeFileSync(join(repo, 'a.txt'), 'x');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  git(repo, 'branch', 'release');
  wt = join(repo, '.claude', 'worktrees', 'PRJ-1-algo');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/otra', wt);
});
afterAll(() => undefined);

const claim = (branch_name?: string) => ({
  tool_name: 'mcp__sdlc__claim_story',
  tool_input: { story_id: 's-1' },
  tool_response: [
    {
      type: 'text',
      text: JSON.stringify({
        ok: true,
        data: {
          gate_lease: { lease_id: 'gl_x', expires_at: '2026-12-09T00:00:00Z' },
          ...(branch_name ? { branch_name } : {}),
        },
      }),
    },
  ],
  cwd: wt,
});


const onBranch = <T>(branch: string, fn: () => T): T => {
  git(repo, 'switch', '-q', branch);
  try {
    return fn();
  } finally {
    git(repo, 'switch', '-q', 'master');
  }
};
const commit = (cfg: GateConfig, cwd = repo) =>
  decidePre({ tool_name: 'Bash', tool_input: { command: 'git commit -m x' }, cwd }, repo, cfg);
const edit = (cfg: GateConfig) =>
  decidePre({ tool_name: 'Edit', tool_input: { file_path: join(repo, 'src', 'x.ts') }, cwd: repo }, repo, cfg);

describe('ramas protegidas en el checkout principal', () => {
  it('commitear sobre release se niega como con la branch default', () => {
    const d = onBranch('release', () => commit(config));
    expect(d).toMatchObject({ decision: 'deny', reason: expect.stringContaining('release') });
    expect(onBranch('release', () => edit(config))).toMatchObject({ decision: 'deny' });
    expect(commit(config)).toMatchObject({ decision: 'deny', reason: expect.stringContaining('master') });
  });

  it('el motivo de la branch default no cambia', () => {
    expect(commit(config)).toMatchObject({
      reason: 'no se trabaja sobre la branch default (master) del checkout principal',
    });
  });

  it('sin protected_branches, release se comporta como hoy (necesita lease)', () => {
    const { protected_branches: _omit, ...legacy } = config;
    expect(onBranch('release', () => commit(legacy))).toMatchObject({ decision: 'needs_lease' });
    expect(commit(legacy)).toMatchObject({ decision: 'deny' });
  });

  it('en un worktree sobre una branch no protegida sigue pidiendo lease', () => {
    expect(commit(config, wt)).toMatchObject({ decision: 'needs_lease' });
  });

  it('readConfig acepta el campo, lo deja pasar ausente y rechaza uno mal formado', () => {
    const dir = join(base, 'cfg');
    mkdirSync(join(dir, '.claude', 'sdlc'), { recursive: true });
    const write = (c: unknown) => writeFileSync(join(dir, '.claude', 'sdlc', 'config.json'), JSON.stringify(c));
    const ok = { version: 1, server_url: 'http://x', workspace: 'w', default_branch: 'master' };
    write({ ...ok, protected_branches: ['master', 'release'] });
    expect(readConfig(dir).protected_branches).toEqual(['master', 'release']);
    write(ok);
    expect(readConfig(dir).protected_branches).toBeUndefined();
    write({ ...ok, protected_branches: 'release' });
    expect(() => readConfig(dir)).toThrow(/protected_branches/);
  });
});

describe('la rama lleva la clave del ticket', () => {
  it.each([
    ['PRJ-1-algo', 'PRJ-1-algo', true],
    ['PRJ-1', 'PRJ-1-algo', true],
    ['prj-1-otro', 'PRJ-1-algo', true],
    ['PRJ-10-algo', 'PRJ-1-algo', false],
    ['PRJ-1x', 'PRJ-1-algo', false],
    ['feat/otra', 'PRJ-1-algo', false],
    ['feat/PRJ-1-algo', 'PRJ-1-algo', false],
    ['feat/otra', 'sin-clave', true],
  ])('rama %s con branch_name %s -> %s', (branch, name, ok) => {
    expect(branchHasTicketKey(branch, name)).toBe(ok);
    expect(branchKeyWarning(branch, name) === undefined).toBe(ok);
  });

  it('sin branch_name no hay aviso', () => {
    expect(branchKeyWarning('feat/otra', undefined)).toBeUndefined();
  });

  it('claim_story guarda branch_name en el lease y avisa sin negar si la rama no lleva la clave', () => {
    expect(handlePost(claim('PRJ-1-algo'), repo)).toBe(wt);
    expect(JSON.parse(readFileSync(leasePath(wt), 'utf8')).branch_name).toBe('PRJ-1-algo');
    expect(postWarning(wt)).toMatch(/no empieza con la clave del ticket \(PRJ-1\).*No bloquea/);
  });

  it('con la rama correcta o sin branch_name no avisa', () => {
    handlePost(claim(), repo);
    expect(JSON.parse(readFileSync(leasePath(wt), 'utf8')).branch_name).toBeUndefined();
    expect(postWarning(wt)).toBeUndefined();
    git(wt, 'branch', '-m', 'PRJ-1-algo');
    handlePost(claim('PRJ-1-algo'), repo);
    expect(postWarning(wt)).toBeUndefined();
    git(wt, 'branch', '-m', 'feat/otra');
  });
});

describe('bundle del gate', () => {
  let gatePath: string;
  beforeAll(async () => {
    gatePath = join(base, 'gate.mjs');
    await buildGate(gatePath);
  });
  const run = (mode: 'pre' | 'post', event: unknown, project: string) =>
    spawnSync(process.execPath, [gatePath, mode], {
      input: JSON.stringify(event),
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_PROJECT_DIR: project, XDG_CONFIG_HOME: join(base, 'xdg') },
    });

  it('niega el commit sobre release y avisa (sin negar) tras claim_story con otra rama', () => {
    const proj = join(base, 'proj');
    mkdirSync(join(proj, '.claude', 'sdlc'), { recursive: true });
    git(proj, 'init', '-q', '-b', 'master');
    git(proj, 'config', 'user.email', 't@example.org');
    git(proj, 'config', 'user.name', 'T');
    writeFileSync(join(proj, 'a.txt'), 'x');
    git(proj, 'add', 'a.txt');
    git(proj, 'commit', '-q', '-m', 'init');
    git(proj, 'switch', '-q', '-c', 'release');
    writeFileSync(join(proj, '.claude', 'sdlc', 'config.json'), JSON.stringify(config));
    const denied = run('pre', { tool_name: 'Bash', tool_input: { command: 'git commit -m x' }, cwd: proj }, proj);
    expect(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
    expect(denied.stdout).toContain('release');

    git(proj, 'switch', '-q', '-c', 'feat/otra');
    const warned = run('post', { ...claim('PRJ-1-algo'), cwd: proj }, proj);
    expect(warned.status).toBe(0);
    const out = JSON.parse(warned.stdout);
    expect(out.hookSpecificOutput.additionalContext).toMatch(/PRJ-1/);
    expect(out.hookSpecificOutput.permissionDecision).toBeUndefined();
  });
});
