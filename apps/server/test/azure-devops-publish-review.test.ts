import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AzureDevOpsPullRequestAdapter } from '../src/adapters/azure-devops-pull-request.js';

// Fixtures con la forma documentada de la API de threads de ADO (sin instancia real).
const f = vi.fn();
beforeEach(() => {
  f.mockReset();
  vi.stubGlobal('fetch', f);
});
afterEach(() => vi.unstubAllGlobals());

const ctx = { tenantId: 't', userId: 'reviewer-guid', roles: [], resolveSecret: async () => '' };
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } });

const ado = new AzureDevOpsPullRequestAdapter({ pat: 'p' });
const ref = ado.parsePrUrl('https://dev.azure.com/o/p/_git/r/pullrequest/42');

const input = {
  pr_ref: ref,
  outcome: 'changes_requested' as const,
  review_key: 's:1',
  body: '**Review 1**',
  comments: [
    { key: 's:F1', path: 'src/a.ts', line: 10, body: 'bug uno' },
    { key: 's:F2', path: '/src/b.ts', line: 3, line_end: 5, body: 'bug dos' },
  ],
};

/** Llamadas por método y sufijo de URL. */
const calls = () =>
  f.mock.calls.map(([u, o]) => ({
    method: (o as RequestInit | undefined)?.method ?? 'GET',
    url: String(u),
    body: (o as RequestInit | undefined)?.body
      ? JSON.parse(String((o as RequestInit).body))
      : undefined,
  }));

describe('AzureDevOps publishReview', () => {
  it('publica voto, un thread en línea por hallazgo y el resumen', async () => {
    f.mockResolvedValueOnce(json({})) // PUT voto
      .mockResolvedValueOnce(json({ value: [] })) // GET threads
      .mockImplementation(async () => json({ id: 1 })); // POSTs
    const r = await ado.publishReview(input, ctx);
    expect(r.published_inline).toBe(2);
    const c = calls();
    expect(c[0]).toMatchObject({ method: 'PUT' });
    expect(c[0]!.url).toContain('/reviewers/reviewer-guid');
    expect(c[0]!.body).toEqual({ vote: -10 });
    const posts = c.filter((x) => x.method === 'POST');
    expect(posts).toHaveLength(3);
    expect(posts[0]!.body.threadContext).toEqual({
      filePath: '/src/a.ts',
      rightFileStart: { line: 10, offset: 1 },
      rightFileEnd: { line: 10, offset: 2 },
    });
    expect(posts[0]!.body.status).toBe('active');
    expect(posts[0]!.body.comments[0].content).toContain('<!-- sdlc-finding:s%3AF1 -->');
    expect(posts[1]!.body.threadContext.filePath).toBe('/src/b.ts');
    expect(posts[1]!.body.threadContext.rightFileEnd.line).toBe(5);
    expect(posts[2]!.body.threadContext).toBeUndefined();
    expect(posts[2]!.body.comments[0].content).toContain('<!-- sdlc-review:s%3A1 -->');
  });

  it('publicar dos veces no duplica threads y actualiza el resumen en el mismo thread', async () => {
    f.mockResolvedValueOnce(json({}))
      .mockResolvedValueOnce(
        json({
          value: [
            {
              id: 7,
              threadContext: {},
              comments: [{ id: 1, content: 'x <!-- sdlc-finding:s%3AF1 -->' }],
            },
            {
              id: 8,
              threadContext: {},
              comments: [{ id: 1, content: 'x <!-- sdlc-finding:s%3AF2 -->' }],
            },
            { id: 9, comments: [{ id: 4, content: '<!-- sdlc-review:s%3A1 -->\nviejo' }] },
          ],
        }),
      )
      .mockImplementation(async () => json({}));
    const r = await ado.publishReview({ ...input, body: 'nuevo' }, ctx);
    expect(r).toEqual({ published_inline: 0, already_open: 2 });
    const c = calls();
    expect(c.filter((x) => x.method === 'POST')).toHaveLength(0);
    const patch = c.find((x) => x.method === 'PATCH')!;
    expect(patch.url).toContain('/threads/9/comments/4');
    expect(patch.body.content).toContain('nuevo');
    expect(patch.body.content).toContain('<!-- sdlc-review:s%3A1 -->');
  });

  it('si ADO rechaza un thread en línea, el hallazgo va al resumen', async () => {
    f.mockResolvedValueOnce(json({}))
      .mockResolvedValueOnce(json({ value: [] }))
      .mockResolvedValueOnce(json({ id: 1 })) // F1 ok
      .mockResolvedValueOnce(new Response('bad line', { status: 400 })) // F2 rechazado
      .mockResolvedValueOnce(json({ id: 2 })); // resumen
    const r = await ado.publishReview(input, ctx);
    expect(r.published_inline).toBe(1);
    const summary = calls().filter((x) => x.method === 'POST')[2]!;
    expect(summary.body.comments[0].content).toContain('Fuera del diff');
    expect(summary.body.comments[0].content).toContain('src/b.ts:3');
    expect(summary.body.comments[0].content).toContain('bug dos');
  });

  it('un hilo en línea fixed o closed no cuenta: el hallazgo vuelve a publicarse (#470)', async () => {
    const thread = (id: number, status: string, key: string) => ({
      id,
      status,
      threadContext: {},
      comments: [{ id: 1, content: `x <!-- sdlc-finding:${key} -->` }],
    });
    f.mockResolvedValueOnce(json({}))
      .mockResolvedValueOnce(
        json({ value: [thread(7, 'fixed', 's%3AF1'), thread(8, 'closed', 's%3AF2')] }),
      )
      .mockImplementation(async () => json({ id: 1 }));
    const r = await ado.publishReview(input, ctx);
    expect(r.published_inline).toBe(2);
    const posts = calls().filter((x) => x.method === 'POST');
    expect(posts.filter((p) => p.body.threadContext)).toHaveLength(2);
  });

  it('un hilo en línea activo sigue contando y no se duplica (#470)', async () => {
    f.mockResolvedValueOnce(json({}))
      .mockResolvedValueOnce(
        json({
          value: [
            {
              id: 7,
              status: 'active',
              threadContext: {},
              comments: [{ id: 1, content: 'x <!-- sdlc-finding:s%3AF1 -->' }],
            },
          ],
        }),
      )
      .mockImplementation(async () => json({ id: 1 }));
    await ado.publishReview({ ...input, comments: [input.comments[0]!] }, ctx);
    expect(calls().filter((x) => x.method === 'POST' && x.body.threadContext)).toHaveLength(0);
  });

  it('hilo activo previo más un 400 en el otro hallazgo: ya abierto 1, nuevos 0 (#520)', async () => {
    f.mockResolvedValueOnce(json({}))
      .mockResolvedValueOnce(
        json({
          value: [
            {
              id: 7,
              status: 'active',
              threadContext: {},
              comments: [{ id: 1, content: 'x <!-- sdlc-finding:s%3AF1 -->' }],
            },
          ],
        }),
      )
      .mockResolvedValueOnce(new Response('bad line', { status: 400 })) // F2 rechazado
      .mockResolvedValueOnce(json({ id: 2 })); // resumen
    const r = await ado.publishReview(input, ctx);
    expect(r).toEqual({ published_inline: 0, already_open: 1 });
  });

  it('el hilo resumen en estado closed se encuentra y se actualiza sin duplicarse (#520)', async () => {
    f.mockResolvedValueOnce(json({}))
      .mockResolvedValueOnce(
        json({
          value: [
            {
              id: 9,
              status: 'closed',
              comments: [{ id: 4, content: '<!-- sdlc-review:s%3A1 -->\nviejo' }],
            },
          ],
        }),
      )
      .mockImplementation(async () => json({ id: 1 }));
    const r = await ado.publishReview({ ...input, body: 'nuevo', comments: [] }, ctx);
    expect(r).toEqual({ published_inline: 0, already_open: 0 });
    const c = calls();
    expect(c.filter((x) => x.method === 'POST')).toHaveLength(0);
    const patch = c.find((x) => x.method === 'PATCH')!;
    expect(patch.url).toContain('/threads/9/comments/4');
    expect(patch.body.content).toContain('nuevo');
  });

  it('un error que no es 400 se propaga', async () => {
    f.mockResolvedValueOnce(json({}))
      .mockResolvedValueOnce(json({ value: [] }))
      .mockResolvedValueOnce(new Response('', { status: 500 }));
    await expect(ado.publishReview(input, ctx)).rejects.toThrow(/500/);
  });

  it('approved vota 10', async () => {
    f.mockImplementation(async () => json({ value: [] }));
    await ado.publishReview({ ...input, outcome: 'approved', comments: [] }, ctx);
    expect(calls()[0]!.body).toEqual({ vote: 10 });
  });
});

describe('AzureDevOps resolveFindingThreads', () => {
  it('pasa a fixed sólo los threads de las claves pedidas', async () => {
    f.mockResolvedValueOnce(
      json({
        value: [
          {
            id: 1,
            status: 'active',
            comments: [{ id: 1, content: '<!-- sdlc-finding:s%3AF1 -->' }],
          },
          {
            id: 2,
            status: 'active',
            comments: [{ id: 1, content: '<!-- sdlc-finding:s%3AF2 -->' }],
          },
          {
            id: 3,
            status: 'fixed',
            comments: [{ id: 1, content: '<!-- sdlc-finding:s%3AF1 -->' }],
          },
          {
            id: 4,
            status: 'active',
            comments: [{ id: 1, content: '<!-- sdlc-finding:s%3AF10 -->' }],
          },
          { id: 5, status: 'closed', comments: [{ id: 1, content: '<!-- sdlc-review:s%3A1 -->' }] },
        ],
      }),
    ).mockImplementation(async () => json({}));
    const r = await ado.resolveFindingThreads(ref, ['s:F1'], ctx);
    expect(r).toEqual({ resolved: 1 });
    const patches = calls().filter((x) => x.method === 'PATCH');
    expect(patches).toHaveLength(1);
    expect(patches[0]!.url).toContain('/threads/1?');
    expect(patches[0]!.body).toEqual({ status: 'fixed' });
  });

  it('sin claves no llama a la API', async () => {
    expect(await ado.resolveFindingThreads(ref, [], ctx)).toEqual({ resolved: 0 });
    expect(f).not.toHaveBeenCalled();
  });
});

describe('AzureDevOps publishReview: reintento con hallazgos movidos al resumen', () => {
  it('un hallazgo que quedó en el resumen no se confunde con un thread en línea', async () => {
    const movedMarker = '<!-- sdlc-finding:s%3AF1 -->';
    f.mockResolvedValueOnce(json({}))
      .mockResolvedValueOnce(
        json({
          value: [
            // resumen sin threadContext que menciona el marcador
            { id: 9, comments: [{ id: 4, content: `<!-- sdlc-review:s%3A1 -->\n${movedMarker}` }] },
          ],
        }),
      )
      .mockImplementation(async () => json({}));
    const r = await ado.publishReview({ ...input, comments: [input.comments[0]!] }, ctx);
    expect(r.published_inline).toBe(1);
    const posts = calls().filter((x) => x.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body.threadContext.filePath).toBe('/src/a.ts');
  });

  it('el resumen no lleva el marcador del hallazgo movido ni repite la sección', async () => {
    const header = '**Fuera del diff o sin línea**';
    f.mockResolvedValueOnce(json({}))
      .mockResolvedValueOnce(json({ value: [] }))
      .mockResolvedValueOnce(json({ message: 'bad' }, 400))
      .mockImplementation(async () => json({}));
    await ado.publishReview(
      {
        ...input,
        body: `${header}\nya estaba`,
        comments: [{ ...input.comments[0]!, body: 'bug <!-- sdlc-finding:s%3AF1 -->' }],
      },
      ctx,
    );
    const summary = calls().filter((x) => x.method === 'POST')[1]!.body.comments[0]
      .content as string;
    expect(summary.split(header)).toHaveLength(2);
    expect(summary).not.toContain('sdlc-finding');
  });
});
