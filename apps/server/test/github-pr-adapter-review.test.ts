import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitHubPullRequestAdapter } from '../src/adapters/github-pr-adapter.js';

const f = vi.fn();
beforeEach(() => {
  f.mockReset();
  vi.stubGlobal('fetch', f);
});
afterEach(() => vi.unstubAllGlobals());

const ctx = { tenantId: 't', userId: 'u', roles: [], resolveSecret: async () => '' };
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } });
const gh = new GitHubPullRequestAdapter({ token: 't' });
const ref = gh.parsePrUrl('https://github.com/o/r/pull/7');

const input = {
  pr_ref: ref,
  outcome: 'changes_requested' as const,
  commit_sha: 'abc',
  review_key: 's1:1',
  body: 'Resumen',
  comments: [
    { key: 's1:a', path: 'x.ts', line: 3, body: 'bug A' },
    { key: 's1:b', path: 'y.ts', line: 9, line_end: 11, body: 'bug B' },
  ],
};
const reviewPosts = () =>
  f.mock.calls.filter((c) => String(c[0]).endsWith('/pulls/7/reviews') && c[1]?.method === 'POST');

const thread = (id: string, body: string, isResolved = false) => ({
  id,
  isResolved,
  comments: { nodes: [{ body }] },
});
const threadsPage = (nodes: unknown[], next: string | null = null) =>
  json({
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: next !== null, endCursor: next },
            nodes,
          },
        },
      },
    },
  });

describe('GitHub publishReview', () => {
  it('un solo review con el resumen y los comentarios en línea, cada uno con su marcador', async () => {
    f.mockResolvedValueOnce(json([]))
      .mockResolvedValueOnce(json([]))
      .mockResolvedValueOnce(json({}));
    const r = await gh.publishReview(input, ctx);
    expect(r.published_inline).toBe(2);
    const posts = reviewPosts();
    expect(posts).toHaveLength(1);
    const body = JSON.parse(posts[0]![1].body);
    expect(body.event).toBe('REQUEST_CHANGES');
    expect(body.commit_id).toBe('abc');
    expect(body.body).toContain('<!-- sdlc-review:s1%3A1 -->');
    expect(body.comments).toHaveLength(2);
    expect(body.comments[0].body).toContain('<!-- sdlc-finding:s1%3Aa -->');
    expect(body.comments[1]).toMatchObject({ line: 11, start_line: 9, side: 'RIGHT' });
  });

  it('as_author publica COMMENT', async () => {
    f.mockResolvedValueOnce(json([]))
      .mockResolvedValueOnce(json([]))
      .mockResolvedValueOnce(json({}));
    await gh.publishReview({ ...input, as_author: true }, ctx);
    expect(JSON.parse(reviewPosts()[0]![1].body).event).toBe('COMMENT');
  });

  it('el mismo review dos veces no duplica', async () => {
    f.mockResolvedValueOnce(json([{ body: '<!-- sdlc-review:s1%3A1 -->\nx' }]));
    const r = await gh.publishReview(input, ctx);
    expect(r).toEqual({ published_inline: 0, already_open: 2 });
    expect(reviewPosts()).toHaveLength(0);
  });

  it('no repite el comentario de un hallazgo que ya tiene hilo', async () => {
    f.mockResolvedValueOnce(json([]))
      .mockResolvedValueOnce(json([{ body: '<!-- sdlc-finding:s1%3Aa -->\nbug A' }]))
      .mockResolvedValueOnce(threadsPage([thread('T1', '<!-- sdlc-finding:s1%3Aa -->\nbug A')]))
      .mockResolvedValueOnce(json({}));
    const r = await gh.publishReview(input, ctx);
    expect(r.published_inline).toBe(1);
    const body = JSON.parse(reviewPosts()[0]![1].body);
    expect(body.comments).toHaveLength(1);
    expect(body.comments[0].path).toBe('y.ts');
  });

  it('una línea rechazada con 422 mueve ese hallazgo al resumen y el review sale igual', async () => {
    f.mockResolvedValueOnce(json([]))
      .mockResolvedValueOnce(json([]))
      .mockResolvedValueOnce(
        json({ message: 'Unprocessable', errors: ['comments[1].line invalid'] }, 422),
      )
      .mockResolvedValueOnce(json({}));
    const r = await gh.publishReview(input, ctx);
    expect(r.published_inline).toBe(1);
    const posts = reviewPosts();
    expect(posts).toHaveLength(2);
    const retry = JSON.parse(posts[1]![1].body);
    expect(retry.comments).toHaveLength(1);
    expect(retry.comments[0].path).toBe('x.ts');
    expect(retry.body).toContain('`y.ts:9` — bug B');
  });

  it('422 sin indicar cuál mueve todos al resumen', async () => {
    f.mockResolvedValueOnce(json([]))
      .mockResolvedValueOnce(json([]))
      .mockResolvedValueOnce(json({ message: 'nope' }, 422))
      .mockResolvedValueOnce(json({}));
    const r = await gh.publishReview(input, ctx);
    expect(r.published_inline).toBe(0);
    const retry = JSON.parse(reviewPosts()[1]![1].body);
    expect(retry.comments).toEqual([]);
    expect(retry.body).toContain('bug A');
    expect(retry.body).toContain('bug B');
  });

  it('el 422 real de GitHub (sin comments[i]) mueve todo al resumen', async () => {
    f.mockResolvedValueOnce(json([]))
      .mockResolvedValueOnce(json([]))
      .mockResolvedValueOnce(
        json(
          {
            message: 'Unprocessable Entity',
            errors: ['Pull request review thread line must be part of the diff'],
          },
          422,
        ),
      )
      .mockResolvedValueOnce(json({}));
    const r = await gh.publishReview(input, ctx);
    expect(r.published_inline).toBe(0);
    const retry = JSON.parse(reviewPosts()[1]![1].body);
    expect(retry.comments).toEqual([]);
    expect(retry.body).toContain('bug A');
  });

  it('si el reintento da 422 otra vez, publica todo en el resumen sin comentarios en línea', async () => {
    f.mockResolvedValueOnce(json([]))
      .mockResolvedValueOnce(json([]))
      .mockResolvedValueOnce(json({ message: 'x', errors: ['comments[1].line'] }, 422))
      .mockResolvedValueOnce(json({ message: 'x', errors: ['comments[0].line'] }, 422))
      .mockResolvedValueOnce(json({}));
    const r = await gh.publishReview(input, ctx);
    expect(r.published_inline).toBe(0);
    const posts = reviewPosts();
    expect(posts).toHaveLength(3);
    const last = JSON.parse(posts[2]![1].body);
    expect(last.comments).toEqual([]);
    expect(last.body).toContain('bug A');
    expect(last.body).toContain('bug B');
  });

  it('un hallazgo cuyo hilo está resuelto y reaparece se publica de nuevo en línea', async () => {
    f.mockResolvedValueOnce(json([]))
      .mockResolvedValueOnce(json([{ body: '<!-- sdlc-finding:s1%3Aa -->\nbug A' }]))
      .mockResolvedValueOnce(
        threadsPage([thread('T1', '<!-- sdlc-finding:s1%3Aa -->\nbug A', true)]),
      )
      .mockResolvedValueOnce(json({}));
    const r = await gh.publishReview(input, ctx);
    expect(r.published_inline).toBe(2);
  });

  it('si no puede leer los hilos asume abierto y no duplica', async () => {
    f.mockResolvedValueOnce(json([]))
      .mockResolvedValueOnce(json([{ body: '<!-- sdlc-finding:s1%3Aa -->\nbug A' }]))
      .mockResolvedValueOnce(json({ errors: [{ message: 'boom' }] }))
      .mockResolvedValueOnce(json({}));
    const r = await gh.publishReview(input, ctx);
    expect(r).toEqual({ published_inline: 1, already_open: 1 });
  });

  it('pagina reviews y comentarios (más de 100)', async () => {
    const page = (n: number) => Array.from({ length: n }, () => ({ body: 'otro' }));
    f.mockResolvedValueOnce(json(page(100)))
      .mockResolvedValueOnce(json([{ body: '<!-- sdlc-review:s1%3A1 -->' }]));
    const r = await gh.publishReview(input, ctx);
    expect(r.published_inline).toBe(0);
    expect(String(f.mock.calls[1]![0])).toContain('page=2');
    f.mockReset();
    f.mockResolvedValueOnce(json([]))
      .mockResolvedValueOnce(json(page(100)))
      .mockResolvedValueOnce(json([{ body: '<!-- sdlc-finding:s1%3Aa -->' }]))
      .mockResolvedValueOnce(threadsPage([thread('T1', '<!-- sdlc-finding:s1%3Aa -->')]))
      .mockResolvedValueOnce(json({}));
    const r2 = await gh.publishReview(input, ctx);
    expect(r2.published_inline).toBe(1);
  });

  it('otros errores se propagan', async () => {
    f.mockResolvedValueOnce(json([]))
      .mockResolvedValueOnce(json([]))
      .mockResolvedValueOnce(json({}, 500));
    await expect(gh.publishReview(input, ctx)).rejects.toThrow(/500/);
  });
});

describe('GitHub resolveFindingThreads', () => {
  it('resuelve sólo los hilos de las claves pedidas', async () => {
    f.mockResolvedValueOnce(
      json({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  thread('T1', '<!-- sdlc-finding:s1%3Aa -->\nx'),
                  thread('T2', '<!-- sdlc-finding:s1%3Ab -->\ny'),
                  thread('T3', '<!-- sdlc-finding:s1%3Aa -->\nz', true),
                ],
              },
            },
          },
        },
      }),
    ).mockResolvedValueOnce(json({ data: { resolveReviewThread: { thread: { id: 'T1' } } } }));
    const r = await gh.resolveFindingThreads(ref, ['s1:a'], ctx);
    expect(r.resolved).toBe(1);
    expect(f).toHaveBeenCalledTimes(2);
    expect(JSON.parse(f.mock.calls[1]![1].body).variables).toEqual({ id: 'T1' });
  });

  it('sin claves no llama a GitHub', async () => {
    expect((await gh.resolveFindingThreads(ref, [], ctx)).resolved).toBe(0);
    expect(f).not.toHaveBeenCalled();
  });

  it('pagina los hilos (más de 100)', async () => {
    f.mockResolvedValueOnce(threadsPage([thread('T0', 'otro')], 'C1'))
      .mockResolvedValueOnce(threadsPage([thread('T9', '<!-- sdlc-finding:s1%3Aa -->')]))
      .mockResolvedValueOnce(json({ data: { resolveReviewThread: { thread: { id: 'T9' } } } }));
    const r = await gh.resolveFindingThreads(ref, ['s1:a'], ctx);
    expect(r.resolved).toBe(1);
    expect(JSON.parse(f.mock.calls[1]![1].body).variables.after).toBe('C1');
  });

  it('una respuesta GraphQL sin data ni errors falla', async () => {
    f.mockResolvedValueOnce(json({}));
    await expect(gh.resolveFindingThreads(ref, ['s1:a'], ctx)).rejects.toThrow(/data/);
  });

  it('errores de GraphQL se propagan', async () => {
    f.mockResolvedValueOnce(json({ errors: [{ message: 'boom' }] }));
    await expect(gh.resolveFindingThreads(ref, ['s1:a'], ctx)).rejects.toThrow(/boom/);
  });
});

describe('GitHub submitOutcome (v1) no cambia', () => {
  it('sigue publicando un review sin comentarios en línea', async () => {
    f.mockResolvedValueOnce(json({}));
    await gh.submitOutcome({ pr_ref: ref, outcome: 'approved' }, ctx);
    expect(f).toHaveBeenCalledTimes(1);
    expect(JSON.parse(f.mock.calls[0]![1].body)).toEqual({ event: 'APPROVE', body: '' });
  });
});
