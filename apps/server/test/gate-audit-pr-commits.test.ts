import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrCommit } from '@sdlc/adapters-contracts';
import { GitHubPullRequestAdapter } from '../src/adapters/github-pr-adapter.js';
import { AzureDevOpsPullRequestAdapter } from '../src/adapters/azure-devops-pull-request.js';
import { InMemoryGateStore } from '../src/gate/in-memory.js';
import { auditPrCommits, AUDIT_MAX_COMMITS } from '../src/gate/audit.js';
import type { GateEventKind, GateEventRow } from '../src/gate/types.js';
import { testCtx } from './helpers/tenant-ctx.js';

const mockFetch = vi.fn();
beforeEach(() => {
  mockFetch.mockReset();
  vi.stubGlobal('fetch', mockFetch);
});
afterEach(() => vi.unstubAllGlobals());

const resp = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const ctx = testCtx({ tenantId: 't1', userId: 'u1', roles: [] });
const hex = (n: number) => n.toString(16).padStart(40, '0');

function ev(kind: GateEventKind, newSha: string, o: Partial<GateEventRow> = {}): GateEventRow {
  return {
    tenant_id: 't1', workspace_id: 'ws', user_id: 'u1', repo: 'o/r', branch: 'feat/x', kind,
    lease_kind: 'story', story_id: 'S-1', reason: null,
    detail: { op: 'commit', ref: 'refs/heads/feat/x', old_sha: hex(0), new_sha: newSha },
    created_at: new Date().toISOString(), ...o,
  };
}

const ghCommit = (n: number, o: { author?: string; committer?: string; verified?: boolean } = {}) => ({
  sha: hex(n),
  author: { login: o.author ?? 'dev' },
  committer: { login: o.committer ?? 'dev' },
  commit: {
    author: { name: 'Dev', email: 'dev@x.com' },
    committer: { name: o.committer ?? 'Dev', email: 'dev@x.com' },
    verification: { verified: o.verified ?? false },
  },
});

describe('GitHubPullRequestAdapter.listCommits', () => {
  const gh = new GitHubPullRequestAdapter({ token: 't' });
  const ref = gh.parsePrUrl('https://github.com/o/r/pull/7');
  /** GET /pulls/7 devuelve el total; /commits entrega páginas de 100 hasta `served` (GitHub corta en 250). */
  const mockGithub = (opts: { total?: number; served: number }) =>
    mockFetch.mockImplementation(async (url: string) => {
      if (!url.includes('/commits')) return resp({ number: 7, ...(opts.total !== undefined ? { commits: opts.total } : {}) });
      const p = Number(/[?&]page=(\d+)/.exec(url)![1]);
      const from = (p - 1) * 100;
      const n = Math.max(0, Math.min(100, opts.served - from));
      return resp(Array.from({ length: n }, (_, i) => ghCommit(from + i + 1)));
    });

  it('lista los commits del PR por /pulls/{n}/commits y mapea autor y committer', async () => {
    mockFetch.mockImplementation(async (url: string) =>
      url.includes('/commits')
        ? resp([ghCommit(1, { author: 'ana', committer: 'web-flow', verified: true })])
        : resp({ number: 7, commits: 1 }),
    );
    const out = await gh.listCommits(ref, ctx);
    expect(mockFetch.mock.calls.map((c) => c[0])).toContain(
      'https://api.github.com/repos/o/r/pulls/7/commits?per_page=100&page=1',
    );
    expect(out).toEqual({
      truncated: false,
      commits: [expect.objectContaining({ sha: hex(1), author: 'ana', committer: 'web-flow', committer_verified: true })],
    });
  });

  it('pagina y marca truncated si el PR supera el tope', async () => {
    mockGithub({ total: 300, served: 300 });
    const out = await gh.listCommits(ref, ctx, { limit: 150 });
    expect(out.commits).toHaveLength(150);
    expect(out.truncated).toBe(true);
  });

  it('PR de 300 commits: GitHub entrega 250 (100/100/50) y igual es truncated', async () => {
    mockGithub({ total: 300, served: 250 });
    const out = await gh.listCommits(ref, ctx);
    expect(out.commits).toHaveLength(250);
    expect(out.truncated).toBe(true);
  });

  it('PR de exactamente 250 commits: no es truncated', async () => {
    mockGithub({ total: 250, served: 250 });
    const out = await gh.listCommits(ref, ctx);
    expect(out.commits).toHaveLength(250);
    expect(out.truncated).toBe(false);
  });

  it('sin el total del PR, 250 commits se tratan como truncados', async () => {
    mockGithub({ served: 250 });
    expect((await gh.listCommits(ref, ctx)).truncated).toBe(true);
  });

  it('con justo el tope de commits no marca truncated', async () => {
    mockGithub({ total: 50, served: 50 });
    const out = await gh.listCommits(ref, ctx, { limit: 50 });
    expect(out.truncated).toBe(false);
  });

  it('propaga el error del provider', async () => {
    mockFetch.mockResolvedValue(resp({}, 403));
    await expect(gh.listCommits(ref, ctx)).rejects.toThrow(/auth/i);
  });
});

describe('AzureDevOpsPullRequestAdapter.listCommits', () => {
  const ado = new AzureDevOpsPullRequestAdapter({ pat: 'p' });
  const ref = ado.parsePrUrl('https://dev.azure.com/org/proj/_git/repo/pullrequest/42');
  const adoCommit = (n: number) => ({
    commitId: hex(n).toUpperCase(),
    author: { name: 'Ana', email: 'ana@x.com' },
    committer: { name: 'Beto', email: 'beto@x.com' },
  });

  it('lista los commits del PR por /pullRequests/{id}/commits', async () => {
    mockFetch.mockResolvedValueOnce(resp({ value: [adoCommit(1)] }));
    const out = await ado.listCommits(ref, ctx);
    expect(String(mockFetch.mock.calls[0]![0])).toContain('/pullRequests/42/commits?api-version=7.1&$top=100');
    expect(out.commits[0]).toMatchObject({
      sha: hex(1), author: 'Ana', committer: 'Beto', committer_aliases: ['beto', 'beto@x.com'],
    });
    expect(out.truncated).toBe(false);
  });

  const page = (from: number, n: number, token?: string) =>
    new Response(JSON.stringify({ value: Array.from({ length: n }, (_, i) => adoCommit(from + i)) }), {
      status: 200,
      headers: { 'Content-Type': 'application/json', ...(token ? { 'x-ms-continuationtoken': token } : {}) },
    });

  it('pagina con continuationToken: 180 commits en dos páginas, sin repetidos y sin $skip', async () => {
    mockFetch.mockImplementation(async (url: string) =>
      url.includes('continuationToken=tok1') ? page(101, 80) : page(1, 100, 'tok1'),
    );
    const out = await ado.listCommits(ref, ctx);
    expect(out.commits).toHaveLength(180);
    expect(new Set(out.commits.map((c) => c.sha)).size).toBe(180);
    expect(out.truncated).toBe(false);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(String(mockFetch.mock.calls[0]![0])).not.toContain('continuationToken');
    expect(String(mockFetch.mock.calls[1]![0])).toContain('&continuationToken=tok1');
    for (const c of mockFetch.mock.calls) expect(String(c[0])).not.toContain('$skip');
  });

  it('falla cerrado si el endpoint ignora el token y repite la página', async () => {
    mockFetch.mockImplementation(async () => page(1, 100, 'tok1'));
    await expect(ado.listCommits(ref, ctx)).rejects.toThrow(/repetidos/);
  });

  it('falla cerrado si el token no avanza', async () => {
    mockFetch.mockImplementation(async (url: string) => {
      const n = mockFetch.mock.calls.length;
      return page(n * 100 - 99, 100, 'same');
    });
    await expect(ado.listCommits(ref, ctx)).rejects.toThrow(/no avanza/);
  });

  it('con más de 250 commits corta en el tope y marca truncated', async () => {
    mockFetch.mockImplementation(async () => {
      const n = mockFetch.mock.calls.length;
      return page((n - 1) * 100 + 1, 100, `tok${n}`);
    });
    const out = await ado.listCommits(ref, ctx);
    expect(out.commits).toHaveLength(250);
    expect(out.truncated).toBe(true);
  });
});

describe('auditPrCommits', () => {
  const scope = { workspace: 'ws', story_id: 'S-1' };
  const fakeAdapter = (commits: PrCommit[], truncated = false) => ({
    listCommits: async () => ({ commits, truncated }),
  });
  const c = (n: number, o: Partial<PrCommit> = {}): PrCommit => ({
    sha: hex(n), author: 'ana', committer: 'ana', committer_aliases: [], committer_verified: true, ...o,
  });
  const ref = { url: 'u', pr_id: '1', _parsed: {} };

  it('ok cuando todos los commits tienen ref.allowed de la historia', async () => {
    const gateStore = new InMemoryGateStore();
    await gateStore.insertEvents([ev('ref.allowed', hex(1)), ev('ref.allowed', hex(2))]);
    const r = await auditPrCommits({ gateStore, adapter: fakeAdapter([c(1), c(2)]) }, ctx, scope, ref);
    expect(r).toMatchObject({ status: 'ok', unrecorded: [], truncated: false, checked: 2 });
  });

  it('un ref.unattended no cuenta como registrado y se informa como tal', async () => {
    const gateStore = new InMemoryGateStore();
    await gateStore.insertEvents([ev('ref.unattended', hex(1), { lease_kind: null, story_id: null })]);
    const r = await auditPrCommits({ gateStore, adapter: fakeAdapter([c(1), c(2)]) }, ctx, scope, ref);
    expect(r.unrecorded).toEqual([
      { sha: hex(1), author: 'ana', committer: 'ana', unattended: true },
      { sha: hex(2), author: 'ana', committer: 'ana', unattended: false },
    ]);
  });

  it('un ref.allowed de otra historia, otro workspace u otro tenant no cuenta', async () => {
    const gateStore = new InMemoryGateStore();
    await gateStore.insertEvents([
      ev('ref.allowed', hex(1), { story_id: 'S-2' }),
      ev('ref.allowed', hex(2), { workspace_id: 'otro' }),
      ev('ref.allowed', hex(3), { tenant_id: 't2' }),
    ]);
    const r = await auditPrCommits({ gateStore, adapter: fakeAdapter([c(1), c(2), c(3)]) }, ctx, scope, ref);
    expect(r.unrecorded.map((u) => u.sha)).toEqual([hex(1), hex(2), hex(3)]);
  });

  it('un ref.allowed de un lease de bypass (lo emite una persona) cuenta', async () => {
    const gateStore = new InMemoryGateStore();
    await gateStore.insertEvents([ev('ref.allowed', hex(1), { lease_kind: 'bypass', story_id: null })]);
    const r = await auditPrCommits({ gateStore, adapter: fakeAdapter([c(1)]) }, ctx, scope, ref);
    expect(r.status).toBe('ok');
  });

  it('audit_ignore_committers: ignora al committer verificado, no al que el provider no respalda', async () => {
    const gateStore = new InMemoryGateStore();
    const web = c(1, { committer: 'web-flow' });
    const spoof = c(2, { committer: 'web-flow', committer_verified: false });
    const byAlias = c(3, { committer: 'bot', committer_aliases: ['bot@x.com'] });
    const r = await auditPrCommits(
      { gateStore, adapter: fakeAdapter([web, spoof, byAlias]) }, ctx, scope, ref, ['Web-Flow', 'bot@x.com'],
    );
    expect(r.unrecorded.map((u) => u.sha)).toEqual([hex(2)]);
  });

  it('propaga el truncado del provider', async () => {
    const r = await auditPrCommits(
      { gateStore: new InMemoryGateStore(), adapter: fakeAdapter([], true) }, ctx, scope, ref,
    );
    expect(r.truncated).toBe(true);
    expect(AUDIT_MAX_COMMITS).toBe(250);
  });

  it('funciona igual con los dos providers (GitHub y Azure DevOps)', async () => {
    const gateStore = new InMemoryGateStore();
    await gateStore.insertEvents([ev('ref.allowed', hex(1))]);
    const gh = new GitHubPullRequestAdapter({ token: 't' });
    mockFetch.mockImplementation(async (url: string) =>
      url.includes('/commits') ? resp([ghCommit(1), ghCommit(2)]) : resp({ number: 7, commits: 2 }),
    );
    const g = await auditPrCommits({ gateStore, adapter: gh }, ctx, scope, gh.parsePrUrl('https://github.com/o/r/pull/7'));
    expect(g.unrecorded.map((u) => u.sha)).toEqual([hex(2)]);

    const ado = new AzureDevOpsPullRequestAdapter({ pat: 'p' });
    mockFetch.mockReset();
    mockFetch.mockResolvedValueOnce(
      resp({ value: [{ commitId: hex(1) }, { commitId: hex(3), author: { name: 'Ana' }, committer: { name: 'Beto' } }] }),
    );
    const a = await auditPrCommits(
      { gateStore, adapter: ado }, ctx, scope, ado.parsePrUrl('https://dev.azure.com/o/p/_git/r/pullrequest/9'),
    );
    expect(a.unrecorded).toEqual([{ sha: hex(3), author: 'Ana', committer: 'Beto', unattended: false }]);
  });
});
