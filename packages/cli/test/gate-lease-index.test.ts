import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, mkdtempSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GateConfig } from '../src/gate/config.js';
import { gitTree } from '../src/gate/git.js';
import { entryBranch, leaseIndexDir, readIndex, removeIndexEntry, resolveSessionLease } from '../src/gate/lease-index.js';
import { resolveLease } from '../src/gate/lease.js';
import { handlePost } from '../src/gate/post.js';
import type { CheckResponse, GateServer } from '../src/gate/server.js';
import { writeLease } from '../src/gate/session-files.js';

// Índice de leases por repo (<git-common-dir>/sdlc/leases): un claim de la sesión principal lo ve
// el worktree de un subagente, y cada worktree resuelve el suyo por rama.

let repo: string;
let wtA: string;
let wtB: string;
const cfg = { default_branch: 'main', protected_branches: ['release'] };
const config: GateConfig = {
  version: 1,
  server_url: 'http://127.0.0.1:1',
  workspace: 'demo',
  default_branch: 'main',
  exclude: [],
};
const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', a, { cwd, stdio: 'pipe', encoding: 'utf8' });

beforeAll(() => {
  repo = join(realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-index-'))), 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@example.org');
  git(repo, 'config', 'user.name', 'T');
  writeFileSync(join(repo, 'a.txt'), 'x');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  wtA = join(repo, '.claude', 'worktrees', 'a');
  wtB = join(repo, '.claude', 'worktrees', 'b');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/a', wtA);
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/b', wtB);
});

beforeEach(() => rmSync(leaseIndexDir(tree(repo).commonDir), { recursive: true, force: true }));

const claim = (id: string, branch: string | null | undefined, cwd = repo) => ({
  tool_name: 'mcp__sdlc-local__claim_story',
  tool_input: { story_id: `s-${id}`, developer_id: 'dev' },
  cwd,
  session_id: 'sess',
  tool_response: [
    {
      type: 'text',
      text: JSON.stringify({
        ok: true,
        data: {
          story_id: `s-${id}`,
          gate_lease: {
            lease_id: `gl_${id}`,
            expires_at: '2099-01-01T00:00:00.000Z',
            ...(branch === undefined ? {} : { branch }),
          },
        },
      }),
    },
  ],
});
const at = (s: string) => new Date(s);
const tree = (dir: string) => gitTree(dir)!;

describe('índice de leases por repo', () => {
  it('un claim con branch desde la sesión principal (cwd en main) lo resuelve el worktree de esa rama', () => {
    expect(handlePost(claim('one', 'feat/a'), repo, cfg)).toBe(repo);
    const file = readdirSync(leaseIndexDir(tree(repo).commonDir))[0]!;
    expect(file).toMatch(/^[0-9a-f]{16}\.json$/);
    expect(statSync(join(leaseIndexDir(tree(repo).commonDir), file)).mode & 0o777).toBe(0o600);
    expect(resolveSessionLease(tree(wtA))?.lease_id).toBe('gl_one');
    expect(resolveSessionLease(tree(wtB))).toBeUndefined();
    // La entrada trae el LeaseFile completo más branch y claimed_at.
    expect(readIndex(tree(repo).commonDir)[0]).toMatchObject({
      kind: 'story', story_id: 's-one', branch: 'feat/a', tree: repo, session_id: 'sess',
      claimed_at: expect.any(String),
    });
  });

  it('dos claims en paralelo dejan las dos entradas y cada worktree resuelve la suya', () => {
    handlePost(claim('a2', 'feat/a'), repo, cfg, at('2026-12-22T10:00:00Z'));
    handlePost(claim('b2', 'feat/b', wtB), repo, cfg, at('2026-12-22T10:00:01Z'));
    const ids = readIndex(tree(repo).commonDir).map((e) => e.lease_id);
    expect(ids).toEqual(expect.arrayContaining(['gl_a2', 'gl_b2']));
    expect(resolveSessionLease(tree(wtA), at('2026-12-22T11:00:00Z'))?.lease_id).toBe('gl_a2');
    expect(resolveSessionLease(tree(wtB), at('2026-12-22T11:00:00Z'))?.lease_id).toBe('gl_b2');
  });

  it('entre varias de la misma rama gana la más reciente por claimed_at', () => {
    handlePost(claim('old', 'feat/b'), repo, cfg, at('2026-12-22T09:00:00Z'));
    handlePost(claim('new', 'feat/b'), repo, cfg, at('2026-12-22T12:00:00Z'));
    expect(resolveSessionLease(tree(wtB), at('2026-12-22T13:00:00Z'))?.lease_id).toBe('gl_new');
  });

  it('cae al árbol si la rama cambió (tree == árbol actual y branch no nulo)', () => {
    handlePost(claim('tr', 'feat/renamed', wtA), repo, cfg, at('2026-12-22T14:00:00Z'));
    expect(resolveSessionLease(tree(wtA), at('2026-12-22T14:30:00Z'))?.lease_id).toBe('gl_tr');
  });

  it('branch del árbol cuando el server no lo devuelve; null en la default, protegida o detached', () => {
    expect(entryBranch(undefined, 'feat/x', cfg)).toBe('feat/x');
    expect(entryBranch(undefined, 'main', cfg)).toBeNull();
    expect(entryBranch(undefined, 'release', cfg)).toBeNull();
    expect(entryBranch(undefined, 'HEAD', cfg)).toBeNull();
    // Advisory: una rama default/protegida que devuelva el server también es null.
    expect(entryBranch('main', 'feat/x', cfg)).toBeNull();
    expect(entryBranch('release', 'feat/x', cfg)).toBeNull();
    expect(entryBranch('feat/y', 'main', cfg)).toBe('feat/y');
  });

  it('un claim vencido se barre en el siguiente claim', () => {
    handlePost(claim('dead', 'feat/dead'), repo, cfg, at('2020-01-01T00:00:00Z'));
    const e = readIndex(tree(repo).commonDir).find((x) => x.lease_id === 'gl_dead')!;
    expect(e).toBeDefined();
    handlePost(claim('x', 'feat/x'), repo, cfg, at('2099-06-01T00:00:00Z'));
    expect(readIndex(tree(repo).commonDir).some((x) => x.lease_id === 'gl_dead')).toBe(false);
  });
});

describe('resolveLease con el índice', () => {
  const commitAt = (root: string, branch: string) => ({
    decision: 'needs_lease' as const,
    action: 'commit' as const,
    root,
    branch,
  });
  const server = (res: CheckResponse): GateServer => ({
    async check() {
      return res;
    },
    async events() {
      return { accepted: 1 } as never;
    },
  });
  const deps = (s: GateServer) => ({ server: s, config, repo: 'github.com/acme/app' });
  const valid = { valid: true, kind: 'story', valid_until: '2099-01-01T00:00:00Z' } as CheckResponse;

  it('un claim sin rama (sesión en main) nunca sirve para commitear y el deny dice cómo reclamar', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-index-nb-')));
    mkdirSync(join(dir, 'r'));
    const r = join(dir, 'r');
    git(r, 'init', '-q', '-b', 'main');
    git(r, 'config', 'user.email', 't@example.org');
    git(r, 'config', 'user.name', 'T');
    writeFileSync(join(r, 'a'), 'x');
    git(r, 'add', '.');
    git(r, 'commit', '-q', '-m', 'i');
    git(r, 'switch', '-q', '-c', 'feat/z');
    handlePost(claim('nb', undefined, r), r, { default_branch: 'feat/z' });
    expect(readIndex(tree(r).commonDir)[0]).toMatchObject({ lease_id: 'gl_nb', branch: null });
    const out = await resolveLease(commitAt(r, 'feat/z'), deps(server(valid)));
    expect(out).toMatchObject({ allow: false, next: expect.stringContaining('branch: feat/z') });
  });

  it('expired o revoked: borra el archivo de ese lease y deja los demás', async () => {
    handlePost(claim('keep', 'feat/keep'), repo, cfg);
    handlePost(claim('gone', 'feat/a'), repo, cfg, new Date());
    const dead = server({ valid: false, reason: 'revoked', next_step: 'reclamá' } as CheckResponse);
    const out = await resolveLease(commitAt(wtA, 'feat/a'), { ...deps(dead), now: () => new Date() });
    expect(out).toMatchObject({ allow: false });
    const ids = readIndex(tree(repo).commonDir).map((e) => e.lease_id);
    expect(ids).not.toContain('gl_gone');
    expect(ids).toContain('gl_keep');
  });

  it('un lease.json de la versión anterior se sigue leyendo', async () => {
    writeLease(wtB, { lease_id: 'gl_legacy', kind: 'story', expires_at: '2099-01-01T00:00:00Z', tree: wtB });
    // wtB: se borran las entradas del índice de su rama para que sólo quede el legado.
    for (const e of readIndex(tree(repo).commonDir)) {
      if (e.branch === 'feat/b' || e.tree === wtB) {
            removeIndexEntry(tree(repo).commonDir, e.lease_id);
      }
    }
    expect(resolveSessionLease(tree(wtB))?.lease_id).toBe('gl_legacy');
    expect(await resolveLease(commitAt(wtB, 'feat/b'), deps(server(valid)))).toEqual({ allow: true });
    expect(existsSync(join(wtB, '.claude', 'sdlc', 'lease.json'))).toBe(true);
  });
});
