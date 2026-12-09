import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AzureDevOpsPullRequestAdapter } from '../src/adapters/azure-devops-pull-request.js';
import { NoOpPullRequestAdapter } from '../src/adapters/pull-request-provider.js';
import { GitHubPullRequestAdapter, rightSideLines } from '../src/adapters/github-pr-adapter.js';

const f = vi.fn();
beforeEach(() => {
  f.mockReset();
  vi.stubGlobal('fetch', f);
});
afterEach(() => vi.unstubAllGlobals());

const ctx = { tenantId: 't', userId: 'u', roles: [], resolveSecret: async () => '' };
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } });
const text = (b: string, status = 200) => new Response(b, { status });

describe('GitHub: base_sha, archivo en un ref, líneas cambiadas', () => {
  const gh = new GitHubPullRequestAdapter({ token: 't' });
  const ref = gh.parsePrUrl('https://github.com/o/r/pull/7');

  it('getPullRequest informa base_sha además de head_sha', async () => {
    f.mockResolvedValueOnce(
      json({
        number: 7,
        title: 'T',
        state: 'open',
        user: { login: 'a' },
        base: { ref: 'main', sha: 'b1' },
        head: { ref: 'x', sha: 'h1' },
      }),
    );
    const d = await gh.getPullRequest(ref, ctx);
    expect(d.base_sha).toBe('b1');
    expect(d.head_sha).toBe('h1');
  });

  it('getFileAtRef lee en el sha de la base y devuelve null si no existe', async () => {
    f.mockResolvedValueOnce(text('# reglas'));
    expect(await gh.getFileAtRef(ref, 'REVIEW.md', 'b1', ctx)).toBe('# reglas');
    expect(String(f.mock.calls[0]![0])).toContain('/contents/REVIEW.md?ref=b1');
    f.mockResolvedValueOnce(text('{}', 404));
    expect(await gh.getFileAtRef(ref, 'AGENTS.md', 'b1', ctx)).toBeNull();
  });

  it('getChangedLines: líneas del lado derecho y binario no comentable', async () => {
    const patch =
      '@@ -1,3 +1,4 @@\n a\n-b\n+b2\n+b3\n c\n@@ -10,2 +11,2 @@\n x\n-y\n+z\n\\ No newline at end of file';
    f.mockResolvedValueOnce(
      json([
        { filename: 'src/a.ts', status: 'modified', patch },
        { filename: 'img.png', status: 'added' },
      ]),
    );
    expect(await gh.getChangedLines(ref, 'h1', ctx)).toEqual(
      new Map<string, 'none' | Set<number>>([
        ['src/a.ts', new Set([1, 2, 3, 4, 11, 12])],
        ['img.png', 'none'],
      ]),
    );
  });

  it('getChangedLines pagina y marca los removed como none', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      filename: `f${i}.ts`,
      status: 'modified',
      patch: '@@ -1 +1 @@\n-a\n+b',
    }));
    f.mockResolvedValueOnce(json(page1)).mockResolvedValueOnce(
      json([{ filename: 'gone.ts', status: 'removed', patch: '@@ -1 +0,0 @@\n-a' }]),
    );
    const m = await gh.getChangedLines(ref, undefined, ctx);
    expect(f).toHaveBeenCalledTimes(2);
    expect(String(f.mock.calls[1]![0])).toContain('page=2');
    expect(m.size).toBe(101);
    expect(m.get('gone.ts')).toBe('none');
    expect(m.get('f0.ts')).toEqual(new Set([1]));
  });

  it('getFileAtRef propaga errores de auth', async () => {
    f.mockResolvedValueOnce(text('', 401));
    await expect(gh.getFileAtRef(ref, 'REVIEW.md', 'b1', ctx)).rejects.toThrow(/auth/);
  });

  it('rightSideLines de un archivo nuevo', () => {
    expect(rightSideLines('@@ -0,0 +1,2 @@\n+a\n+b')).toEqual([1, 2]);
  });

  it('rightSideLines no cuenta una línea de más si el patch termina en salto de línea', () => {
    expect(rightSideLines('@@ -0,0 +1,2 @@\n+a\n+b\n')).toEqual([1, 2]);
  });
});

describe('Azure DevOps: base_sha, archivo en un ref, líneas cambiadas', () => {
  const ado = new AzureDevOpsPullRequestAdapter({ pat: 'pat' });
  const ref = ado.parsePrUrl('https://dev.azure.com/org/proj/_git/repo/pullrequest/42');

  it('getPullRequest informa base_sha desde lastMergeTargetCommit', async () => {
    f.mockResolvedValueOnce(
      json({
        pullRequestId: 42,
        title: 'T',
        status: 'active',
        createdBy: { uniqueName: 'a@x.com' },
        lastMergeTargetCommit: { commitId: 'base123' },
        lastMergeSourceCommit: { commitId: 'head456' },
      }),
    );
    const d = await ado.getPullRequest(ref, ctx);
    expect(d.base_sha).toBe('base123');
    expect(d.head_sha).toBe('head456');
  });

  it('getFileAtRef lee en el sha y devuelve null si no existe', async () => {
    f.mockResolvedValueOnce(text('# reglas'));
    expect(await ado.getFileAtRef(ref, 'REVIEW.md', 'a'.repeat(40), ctx)).toBe('# reglas');
    const url = String(f.mock.calls[0]![0]);
    expect(url).toContain('path=%2FREVIEW.md');
    expect(url).toContain(`versionDescriptor.version=${'a'.repeat(40)}`);
    expect(url).toContain('versionDescriptor.versionType=commit');
    f.mockResolvedValueOnce(text('nf', 404));
    expect(await ado.getFileAtRef(ref, 'AGENTS.md', 'a'.repeat(40), ctx)).toBeNull();
  });

  it('getFileAtRef propaga errores de auth', async () => {
    f.mockResolvedValueOnce(text('', 401));
    await expect(ado.getFileAtRef(ref, 'REVIEW.md', 'b', ctx)).rejects.toThrow(/auth/);
  });

  it('getChangedLines lista los archivos cambiados; los borrados no son comentables', async () => {
    f.mockResolvedValueOnce(json({ value: [{ id: 1 }, { id: 2 }] })).mockResolvedValueOnce(
      json({
        changeEntries: [
          { changeType: 'edit', item: { path: '/src/a.ts' } },
          { changeType: 'delete', item: { path: '/src/b.ts' } },
          { changeType: 'edit', item: { path: '/src', isFolder: true } },
        ],
      }),
    );
    const files = await ado.getChangedLines(ref, undefined, ctx);
    expect(String(f.mock.calls[1]![0])).toContain('/iterations/2/changes');
    expect(files).toEqual(
      new Map([
        ['src/a.ts', 'any'],
        ['src/b.ts', 'none'],
      ]),
    );
  });

  it('getChangedLines usa la iteración del sha revisado, maneja changeType numérico y pagina', async () => {
    f.mockResolvedValueOnce(
      json({
        value: [
          { id: 1, sourceRefCommit: { commitId: 'AAA' } },
          { id: 2, sourceRefCommit: { commitId: 'bbb' } },
        ],
      }),
    )
      .mockResolvedValueOnce(
        json({ changeEntries: [{ changeType: 16, item: { path: '/del.ts' } }], nextSkip: 1 }),
      )
      .mockResolvedValueOnce(
        json({ changeEntries: [{ changeType: 2, item: { path: '/ok.ts' } }] }),
      );
    const files = await ado.getChangedLines(ref, 'aaa', ctx);
    expect(String(f.mock.calls[1]![0])).toContain('/iterations/1/changes');
    expect(String(f.mock.calls[2]![0])).toContain('$skip=1');
    expect(files).toEqual(
      new Map([
        ['del.ts', 'none'],
        ['ok.ts', 'any'],
      ]),
    );
  });

  it('getFileAtRef con una branch usa versionType=branch', async () => {
    f.mockResolvedValueOnce(text('x'));
    await ado.getFileAtRef(ref, 'REVIEW.md', 'main', ctx);
    expect(String(f.mock.calls[0]![0])).toContain('versionDescriptor.versionType=branch');
  });
});

describe('NoOpPullRequestAdapter', () => {
  it('getFileAtRef devuelve null y getChangedLines un mapa vacío', async () => {
    const noop = new NoOpPullRequestAdapter();
    const ref = noop.parsePrUrl('https://x/pr/1');
    expect(await noop.getFileAtRef(ref, 'REVIEW.md', 'main', ctx)).toBeNull();
    expect((await noop.getChangedLines(ref, undefined, ctx)).size).toBe(0);
  });
});
