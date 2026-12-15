import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrCommit } from '@sdlc/adapters-contracts';
import { GitHubPullRequestAdapter } from '../src/adapters/github-pr-adapter.js';
import { AzureDevOpsPullRequestAdapter } from '../src/adapters/azure-devops-pull-request.js';
import { InMemoryGateStore } from '../src/gate/in-memory.js';
import { auditPrCommits, escapeIdentity, formatBypassed, formatIgnored, formatUnrecorded, AUDIT_MAX_COMMITS } from '../src/gate/audit.js';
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

const ghCommit = (
  n: number,
  o: { author?: string; committer?: string; verified?: boolean; parents?: number; message?: string; cname?: string } = {},
) => ({
  sha: hex(n),
  parents: Array.from({ length: o.parents ?? 1 }, (_, i) => ({ sha: hex(900 + i) })),
  author: { login: o.author ?? 'dev' },
  committer: { login: o.committer ?? 'dev' },
  commit: {
    message: o.message ?? 'feat: algo',
    author: { name: 'Dev', email: 'dev@x.com' },
    committer: { name: o.cname ?? o.committer ?? 'Dev', email: 'dev@x.com' },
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
        : resp({ number: 7, commits: 1, base: { ref: 'main' } }),
    );
    const out = await gh.listCommits(ref, ctx);
    expect(mockFetch.mock.calls.map((c) => c[0])).toContain(
      'https://api.github.com/repos/o/r/pulls/7/commits?per_page=100&page=1',
    );
    expect(out).toEqual({
      truncated: false,
      commits: [expect.objectContaining({ sha: hex(1), author: 'ana', committer: 'web-flow', committer_login: 'web-flow', merges_base: false })],
    });
  });

  describe('merges_base (Update branch)', () => {
    const upd = (n: number, o: Partial<Parameters<typeof ghCommit>[1]> = {}) =>
      ghCommit(n, { committer: 'web-flow', verified: true, parents: 2, message: "Merge branch 'main' into feat/x", ...o });
    const run = async (commits: unknown[], compare: (url: string) => unknown) => {
      mockFetch.mockImplementation(async (url: string) => {
        if (url.includes('/compare/')) {
          const r = compare(url);
          if (r instanceof Error) throw r;
          return resp(r);
        }
        return url.includes('/commits') ? resp(commits) : resp({ number: 7, commits: commits.length, base: { ref: 'main' } });
      });
      return gh.listCommits(ref, ctx);
    };

    it('válido: el segundo padre está en la base (compare behind/identical)', async () => {
      const out = await run([upd(1), upd(2)], (u) => ({ status: u.includes(hex(901)) ? 'behind' : 'identical' }));
      expect(out.commits.map((c) => c.merges_base)).toEqual([true, true]);
      expect(mockFetch.mock.calls.map((c) => String(c[0]))).toContain(
        `https://api.github.com/repos/o/r/compare/heads/main...${hex(901)}`,
      );
    });

    it('segundo padre fuera de la base (ahead o diverged): no es Update branch', async () => {
      const out = await run([upd(1), upd(2)], (u) => ({ status: u.includes('...' + hex(901)) ? 'ahead' : 'diverged' }));
      expect(out.commits.map((c) => c.merges_base)).toEqual([false, false]);
    });

    it('compare con error: falla cerrado, no se ignora', async () => {
      const out = await run([upd(1)], () => new Error('boom'));
      expect(out.commits[0]!.merges_base).toBe(false);
    });

    it('compare sólo para web-flow verificado con exactamente 2 padres; la base va como heads/<base> con barras', async () => {
      mockFetch.mockImplementation(async (url: string) =>
        url.includes('/compare/')
          ? resp({ status: 'behind' })
          : url.includes('/commits')
            ? resp([
                upd(1, { message: "Merge branch 'release/x' into feat/x" }),
                upd(2, { parents: 3, message: "Merge branch 'release/x' into feat/x" }),
                upd(3, { committer: 'mallory', message: "Merge branch 'release/x' into feat/x" }),
                upd(4, { verified: false, message: "Merge branch 'release/x' into feat/x" }),
              ])
            : resp({ number: 7, commits: 4, base: { ref: 'release/x' } }),
      );
      const out = await gh.listCommits(ref, ctx);
      expect(out.commits.map((c) => c.merges_base)).toEqual([true, false, false, false]);
      const compares = mockFetch.mock.calls.map((c) => String(c[0])).filter((u) => u.includes('/compare/'));
      expect(compares).toEqual([`https://api.github.com/repos/o/r/compare/heads/release/x...${hex(901)}`]);
    });

    it('un solo padre u otra base: no; sin firma verificada no hay login ni merges_base', async () => {
      const out = await run(
        [
          upd(1, { parents: 1 }),
          upd(2, { message: "Merge branch 'otra' into feat/x" }),
          upd(3, { verified: false }),
        ],
        () => ({ status: 'behind' }),
      );
      expect(out.commits.map((c) => c.merges_base)).toEqual([false, false, false]);
      expect(out.commits[2]!.committer_login).toBe('');
    });
  });

  it('verificado de otro usuario con nombre web-flow: el login es el suyo, se audita aunque web-flow esté en la lista', async () => {
    mockFetch.mockImplementation(async (url: string) =>
      url.includes('/commits')
        ? resp([ghCommit(1, { committer: 'mallory', cname: 'web-flow', verified: true })])
        : resp({ number: 7, commits: 1, base: { ref: 'main' } }),
    );
    const r = await auditPrCommits(
      { gateStore: new InMemoryGateStore(), adapter: gh }, ctx, { workspace: 'ws', story_id: 'S-1' }, ref, ['web-flow'],
    );
    expect(r.unrecorded.map((u) => u.sha)).toEqual([hex(1)]);
    expect(r.ignored).toEqual([]);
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
      sha: hex(1), author: 'Ana', committer: 'Beto', committer_login: '', merges_base: false,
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

  it('página llena sin continuationToken: avisa con un warn y marca truncated', async () => {
    mockFetch.mockImplementation(async () => page(1, 100));
    const warn = vi.fn();
    const adoLog = new AzureDevOpsPullRequestAdapter({ pat: 'p', logger: { warn } });
    const out = await adoLog.listCommits(ref, ctx);
    expect(out.commits).toHaveLength(100);
    expect(out.truncated).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatchObject({ evt: 'ado.commits_pagination' });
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
    sha: hex(n), author: 'ana', committer: 'ana', committer_login: 'ana', merges_base: false, ...o,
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

  it('un commit registrado sólo bajo bypass cuenta como registrado y se informa aparte', async () => {
    const gateStore = new InMemoryGateStore();
    await gateStore.insertEvents([
      ev('ref.allowed', hex(1), { lease_kind: 'bypass', story_id: null }),
      ev('ref.allowed', hex(2)),
      // Registrado por la historia y además bajo bypass: no es sólo bypass.
      ev('ref.allowed', hex(3)),
      ev('ref.allowed', hex(3), { lease_kind: 'bypass', story_id: null }),
    ]);
    const r = await auditPrCommits({ gateStore, adapter: fakeAdapter([c(1, { committer: 'beto' }), c(2), c(3)]) }, ctx, scope, ref);
    expect(r.status).toBe('ok');
    expect(r.bypassed).toEqual([{ sha: hex(1), author: 'ana', committer: 'beto' }]);
    expect(formatBypassed(r.bypassed)).toContain(hex(1).slice(0, 12));
  });

  it('audit_ignore_committers compara sólo el login verificado: ni el nombre ni el email', async () => {
    const gateStore = new InMemoryGateStore();
    const bot = c(1, { committer: 'Bot', committer_login: 'ci-bot' });
    // Otro usuario cuyo nombre es web-flow: el adapter lo mapea con committer_login de él.
    const homonimo = c(2, { committer: 'web-flow', committer_login: 'mallory' });
    const sinFirma = c(3, { committer: 'ci-bot', committer_login: '' });
    const r = await auditPrCommits(
      { gateStore, adapter: fakeAdapter([bot, homonimo, sinFirma]) }, ctx, scope, ref, ['CI-Bot', 'web-flow', 'bot@x.com'],
    );
    expect(r.unrecorded.map((u) => u.sha)).toEqual([hex(2), hex(3)]);
    expect(r.ignored).toEqual([{ sha: hex(1), committer: 'ci-bot', reason: expect.stringContaining('ci-bot') }]);
  });

  it('web-flow en la lista: se ignora el merge de Update branch y se audita el commit no-merge', async () => {
    const gateStore = new InMemoryGateStore();
    const update = c(1, { committer: 'web-flow', committer_login: 'web-flow', merges_base: true });
    const api = c(2, { committer: 'web-flow', committer_login: 'web-flow', merges_base: false });
    const r = await auditPrCommits(
      { gateStore, adapter: fakeAdapter([update, api]) }, ctx, scope, ref, ['web-flow'],
    );
    expect(r.unrecorded.map((u) => u.sha)).toEqual([hex(2)]);
    expect(r.ignored).toEqual([{ sha: hex(1), committer: 'web-flow', reason: expect.stringMatching(/Update branch/) }]);
    expect(formatIgnored(r.ignored)).toContain(`${hex(1).slice(0, 12)} (`);
  });

  it('sin web-flow en la lista, el merge de Update branch se audita', async () => {
    const update = c(1, { committer: 'web-flow', committer_login: 'web-flow', merges_base: true });
    const r = await auditPrCommits({ gateStore: new InMemoryGateStore(), adapter: fakeAdapter([update]) }, ctx, scope, ref, []);
    expect(r.unrecorded).toHaveLength(1);
  });

  it('escapeIdentity: code span, un @ no menciona, sin emails, imágenes, links ni referencias', () => {
    expect(escapeIdentity('@octocat')).toBe('`@\u200boctocat`');
    expect(escapeIdentity('ana@x.com')).toBe('`[email]`');
    expect(escapeIdentity('Ana <ana@x.com>')).toBe('`Ana`');
    expect(escapeIdentity('a`\nb')).toBe('`a b`');
    expect(escapeIdentity('')).toBe('`desconocido`');
    // Todo queda dentro de un code span sin backticks internos: no se renderiza como imagen, link ni referencia.
    for (const evil of ['![x](http://e.com/p.png)', '[click](http://e.com)', 'owner/repo#12', 'x`](http://e.com) `y']) {
      const out = escapeIdentity(evil);
      expect(out.startsWith('`') && out.endsWith('`')).toBe(true);
      expect(out.slice(1, -1)).not.toContain('`');
    }
    const txt = formatUnrecorded([{ sha: hex(1), author: '@octocat', committer: 'beto@x.com', unattended: false }]);
    expect(txt).not.toMatch(/@(?!\u200b)/);
    expect(txt).not.toContain('beto@x.com');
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
