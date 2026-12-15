import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GateConfig } from '../src/gate/config.js';
import { decidePre, type PreDecision } from '../src/gate/decide.js';
import { resolveLease } from '../src/gate/lease.js';
import type { GateEvent, GateServer } from '../src/gate/server.js';
import { triggerSegment } from '../src/gate/trigger.js';
import { leasePath } from '../src/gate/session-files.js';

// Historia #543 (RFC gate-valida-desde-git, REQ-6): cada bloqueo por texto lleva `detail.rule`
// y `detail.trigger` (el segmento del comando que lo disparó) para medir falsos positivos.

let repo: string;
let wt: string;
const config: GateConfig = {
  version: 1,
  server_url: 'http://127.0.0.1:1',
  workspace: 'demo',
  default_branch: 'main',
  exclude: [],
  release: { tag_patterns: ['cli-v*'] },
};
const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', a, { cwd, stdio: 'pipe', encoding: 'utf8' });

beforeAll(() => {
  repo = join(realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-trigger-'))), 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@example.org');
  git(repo, 'config', 'user.name', 'T');
  writeFileSync(join(repo, 'a.txt'), 'x');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  wt = join(repo, '.claude', 'worktrees', 'feat-a');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/a', wt);
});
afterAll(() => rmSync(join(repo, '..'), { recursive: true, force: true }));

const bash = (command: string, cfg = config): PreDecision =>
  decidePre({ tool_name: 'Bash', tool_input: { command }, cwd: wt }, repo, cfg);

describe('triggerSegment', () => {
  it('devuelve el segmento que cumple, no el comando entero', () => {
    expect(triggerSegment('ls -la && git commit -m x; echo ok', (s) => /\bgit\b/.test(s))).toBe(
      'git commit -m x',
    );
  });
  it('si ningún segmento cumple, devuelve el comando (acotado a 1000)', () => {
    expect(triggerSegment('  abc  ', () => false)).toBe('abc');
    expect(triggerSegment('x'.repeat(5000), () => false)).toHaveLength(1000);
  });
});

describe('detail.rule y detail.trigger de los bloqueos por texto', () => {
  it('protected_text: un comando que nombra un archivo protegido', () => {
    const d = bash('echo hola && cat .mcp.json | head');
    expect(d).toMatchObject({
      decision: 'deny',
      event: {
        kind: 'protected.blocked',
        reason: 'protected_text',
        detail: { rule: 'protected_text', trigger: 'cat .mcp.json' },
      },
    });
  });

  it('protected_text: el subcomando de excepción del agente', () => {
    const d = bash('echo ok; sdlc bypass --reason x');
    expect(d).toMatchObject({
      decision: 'deny',
      event: { detail: { rule: 'protected_text', trigger: 'sdlc bypass --reason x' } },
    });
  });

  it('release_scan: un tag de release que el gate no puede leer', () => {
    const d = bash('echo x; sh -c "$CMD git push"');
    expect(d).toMatchObject({
      decision: 'deny',
      event: {
        kind: 'release.blocked',
        detail: { rule: 'release_scan', trigger: 'sh -c "$CMD git push"' },
      },
    });
  });

  it('commit_regex: el needs_lease de un commit lleva el segmento que activó la regex', () => {
    const d = bash('echo antes && git commit -m "x" ; echo despues');
    expect(d).toMatchObject({ decision: 'needs_lease', action: 'commit', trigger: 'git commit -m "x"' });
  });

  it('un edit no lleva trigger', () => {
    const d = decidePre({ tool_name: 'Edit', tool_input: { file_path: join(wt, 'b.txt') }, cwd: wt }, repo, config);
    expect(d).toMatchObject({ decision: 'needs_lease', action: 'edit' });
    expect(d).not.toHaveProperty('trigger');
  });
});

describe('resolveLease: commit_regex en commit.blocked', () => {
  const events: GateEvent[] = [];
  const server: GateServer = {
    check: async () => ({ valid: false, reason: 'unknown', next_step: 'reclamá' }),
    releaseCheck: async () => ({ valid: true }),
    events: async (req) => {
      events.push(...req.events);
    },
  };
  const deps = { server, config, repo: 'github.com/acme/app' };

  it('un commit sin lease registra rule y trigger', async () => {
    rmSync(leasePath(wt), { force: true });
    events.length = 0;
    const d = bash('git commit -m "x"');
    if (d.decision !== 'needs_lease') throw new Error('esperaba needs_lease');
    const out = await resolveLease({ ...d, root: wt }, deps);
    expect(out.allow).toBe(false);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: 'commit.blocked',
      reason: 'no_lease',
      detail: { rule: 'commit_regex', trigger: 'git commit -m "x"' },
    });
  });

  it('un edit bloqueado no suma rule ni trigger', async () => {
    rmSync(leasePath(wt), { force: true });
    events.length = 0;
    const d = decidePre({ tool_name: 'Edit', tool_input: { file_path: join(wt, 'b.txt') }, cwd: wt }, repo, config);
    if (d.decision !== 'needs_lease') throw new Error('esperaba needs_lease');
    await resolveLease(d, deps);
    expect(events[0]!.kind).toBe('edit.blocked');
    expect(events[0]!.detail).not.toHaveProperty('trigger');
  });
});
