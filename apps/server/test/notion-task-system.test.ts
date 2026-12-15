/**
 * Seam bajo test: el contrato `TaskSystemAdapter` implementado por NotionTaskSystemAdapter con
 * `fetch` falso. Nada le pega a Notion real.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import { CapabilityNotSupportedError } from '@sdlc/adapters-contracts';
import {
  NOTION_TIMEOUT_MS,
  NOTION_VERSION,
  NotionInvalidInputError,
  NotionUnavailableError,
  type NotionLogRecord,
} from '../src/adapters/notion-client.js';
import { NotionSettings, validateNotionSettings } from '../src/adapters/notion-settings.js';
import {
  NotionSchemaError,
  NotionTaskSystemAdapter,
  markdownSha256,
  normalizeNotionId,
} from '../src/adapters/notion-task-system.js';

const TOKEN = 'ntn_super-secreto-123';
const DESC = 'DESCRIPCION-CONFIDENCIAL-DEL-ITEM';
const DS = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const ctx: TenantCtx = { tenantId: 't', userId: 'u', roles: [], resolveSecret: async () => '' };

const id = (n: number) => n.toString(16).padStart(32, '0');
const dashed = (hex: string) =>
  `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;

const SCHEMA = {
  properties: {
    Name: { id: 'title', type: 'title' },
    Tipo: { id: 'p1', type: 'select' },
    Estado: {
      id: 'p2',
      type: 'status',
      status: {
        options: [
          { id: 'o1', name: 'Pendiente' },
          { id: 'o2', name: 'En curso' },
          { id: 'o3', name: 'Listo' },
        ],
        groups: [
          { name: 'To-do', option_ids: ['o1'] },
          { name: 'In progress', option_ids: ['o2'] },
          { name: 'Complete', option_ids: ['o3'] },
        ],
      },
    },
    Padre: { id: 'p3', type: 'relation' },
    Componente: { id: 'p4', type: 'select' },
    'Bloqueado por': { id: 'p5', type: 'relation' },
    Etiquetas: { id: 'p6', type: 'multi_select' },
  },
};

function page(
  n: number,
  o: {
    title?: string;
    type?: string;
    status?: string;
    parent?: number;
    comp?: string;
    blockedBy?: number[];
    labels?: string[];
  } = {},
): Record<string, unknown> {
  return {
    id: dashed(id(n)),
    url: `https://www.notion.so/Item-${id(n)}`,
    properties: {
      Name: { type: 'title', title: [{ plain_text: o.title ?? `Item ${n}` }] },
      Tipo: { type: 'select', select: o.type ? { name: o.type } : null },
      Estado: { type: 'status', status: { name: o.status ?? 'En curso' } },
      Padre: { type: 'relation', relation: o.parent ? [{ id: dashed(id(o.parent)) }] : [] },
      Componente: { type: 'select', select: o.comp ? { name: o.comp } : null },
      'Bloqueado por': {
        type: 'relation',
        relation: (o.blockedBy ?? []).map((b) => ({ id: dashed(id(b)) })),
      },
      Etiquetas: { type: 'multi_select', multi_select: (o.labels ?? []).map((name) => ({ name })) },
    },
  };
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

interface Call {
  method: string;
  path: string;
  body: unknown;
  headers: Record<string, string>;
}

/** fetch falso: el handler recibe cada request y devuelve la Response. */
function fakeFetch(handler: (c: Call) => Response | Promise<Response>): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      const call: Call = {
        method: init.method ?? 'GET',
        path: new URL(url).pathname + new URL(url).search,
        body: init.body ? JSON.parse(init.body as string) : undefined,
        headers: init.headers as Record<string, string>,
      };
      calls.push(call);
      return handler(call);
    }),
  );
  return calls;
}

/** Notion de mentira para una épica (1) con historia (2) hija, bloqueada por (3, listo). */
function notionHandler(extra?: (c: Call) => Response | undefined): (c: Call) => Response {
  return (c) => {
    const over = extra?.(c);
    if (over) return over;
    if (c.path === `/v1/data_sources/${DS}`) return json(SCHEMA);
    const m = /^\/v1\/pages\/([0-9a-f]{32})\/markdown$/.exec(c.path);
    if (m) return json({ object: 'page_markdown', markdown: `## Alcance\n${DESC}  \r\n` });
    const p = /^\/v1\/pages\/([0-9a-f]{32})/.exec(c.path);
    if (p) {
      const n = parseInt(p[1]!, 16);
      if (n === 2)
        return json(
          page(2, {
            type: 'Historia',
            status: 'En curso',
            parent: 1,
            comp: 'backoffice',
            blockedBy: [3],
            labels: ['api', 'v2'],
          }),
        );
      if (n === 3) return json(page(3, { status: 'Listo' }));
      return json(page(n, { type: 'Épica' }));
    }
    if (c.path.split('?')[0] === `/v1/data_sources/${DS}/query`) {
      const f = JSON.stringify((c.body as { filter?: unknown }).filter);
      if (f.includes(id(2)) && f.includes('relation'))
        return json({ results: [page(4, { parent: 2 })] });
      return json({ results: [] });
    }
    return json({ code: 'object_not_found' }, 404);
  };
}

function build(opts: {
  logs?: NotionLogRecord[];
  settings?: Record<string, unknown>;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
}): NotionTaskSystemAdapter {
  return new NotionTaskSystemAdapter({
    token: TOKEN,
    settings: NotionSettings.parse({ data_source_id: DS, ...opts.settings }),
    metrics: { request: () => {} },
    log: (r) => opts.logs?.push(r),
    ...(opts.sleep ? { sleep: opts.sleep } : {}),
    ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
  });
}

afterEach(() => vi.unstubAllGlobals());

describe('getItem', () => {
  it('traduce la página: id en 32 hex, tipo, estado con categoría, padre, hijos, componente, bloqueos, etiquetas y markdown', async () => {
    const calls = fakeFetch(notionHandler());
    const item = await build({}).getItem(dashed(id(2)).toUpperCase(), ctx);
    expect(item).toMatchObject({
      external_id: id(2),
      url: `https://www.notion.so/Item-${id(2)}`,
      title: 'Item 2',
      type: 'story',
      status: 'En curso',
      status_category: 'in_progress',
      parent_id: id(1),
      children: [id(4)],
      components: ['backoffice'],
      labels: ['api', 'v2'],
      links: [
        {
          type: 'Bloqueado por',
          label: 'is blocked by',
          direction: 'inward',
          target: id(3),
          target_status_category: 'done',
        },
      ],
      description_markdown: `## Alcance\n${DESC}  \r\n`,
    });
    expect(item.description_sha256).toBe(markdownSha256(`## Alcance\n${DESC}`));
    expect(item.project_key).toBeUndefined();
    const first = calls[0]!;
    expect(first.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(first.headers['Notion-Version']).toBe(NOTION_VERSION);
    expect(NOTION_VERSION).toBe('2026-12-01');
  });

  it('el tipo sin valor es task y un id inválido no hace ningún request', async () => {
    const calls = fakeFetch(
      notionHandler((c) =>
        c.path.startsWith(`/v1/pages/${id(7)}`) && !c.path.endsWith('markdown')
          ? json(page(7))
          : undefined,
      ),
    );
    expect((await build({}).getItem(id(7), ctx)).type).toBe('task');
    const before = calls.length;
    await expect(build({}).getItem('SDLC-12', ctx)).rejects.toBeInstanceOf(NotionInvalidInputError);
    await expect(build({}).getItem(`${id(1)}/../x`, ctx)).rejects.toBeInstanceOf(
      NotionInvalidInputError,
    );
    expect(calls.length).toBe(before);
  });

  it('el sha256 normaliza fin de línea y espacios finales', () => {
    expect(markdownSha256('a  \r\nb\r\n')).toBe(markdownSha256('a\nb'));
    expect(normalizeNotionId(dashed(id(5)).toUpperCase())).toBe(id(5));
  });

  it('una base sin las propiedades esperadas falla con un mensaje claro', async () => {
    fakeFetch(() =>
      json({
        properties: { Name: { id: 't', type: 'title' }, Tipo: { id: 'x', type: 'rich_text' } },
      }),
    );
    const err = await build({})
      .getItem(id(1), ctx)
      .catch((e) => e);
    expect(err).toBeInstanceOf(NotionSchemaError);
    expect(err.message).toContain('falta la propiedad "Estado"');
    expect(err.message).toContain('"Tipo" es rich_text, se esperaba select');
  });

  it('un id que no existe falla; getItems respeta el orden y lee con concurrencia máxima 3', async () => {
    let inFlight = 0;
    let max = 0;
    const base = notionHandler();
    fakeFetch(async (c) => {
      if (/^\/v1\/pages\/[0-9a-f]{32}(\/markdown)?$/.test(c.path)) {
        inFlight++;
        max = Math.max(max, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
      }
      return base(c);
    });
    const ids = Array.from({ length: 9 }, (_, i) => id(10 + i));
    const items = await build({}).getItems(ids, ctx);
    expect(items.map((i) => i.external_id)).toEqual(ids);
    expect(max).toBeLessThanOrEqual(3); // página y markdown cuentan juntos: nunca 6 en vuelo
    expect(max).toBe(3);

    fakeFetch((c) =>
      c.path.startsWith(`/v1/pages/${id(99)}`)
        ? json({ code: 'object_not_found' }, 404)
        : notionHandler()(c),
    );
    await expect(build({}).getItems([id(10), id(99)], ctx)).rejects.toMatchObject({ status: 404 });
  });

  it('si un ítem falla, no pide los que faltan', async () => {
    const calls = fakeFetch((c) =>
      c.path.startsWith(`/v1/pages/${id(10)}`)
        ? json({ code: 'object_not_found' }, 404)
        : notionHandler()(c),
    );
    const ids = Array.from({ length: 30 }, (_, i) => id(10 + i));
    await expect(build({}).getItems(ids, ctx)).rejects.toMatchObject({ status: 404 });
    // Esquema + los pocos que ya estaban en vuelo; no los 60 requests.
    expect(calls.filter((c) => c.path.startsWith('/v1/pages/')).length).toBeLessThanOrEqual(6);
  });

  it('un id que devuelve Notion y no es un id da un error de respuesta, no de input', async () => {
    fakeFetch(
      notionHandler((c) =>
        c.path === `/v1/pages/${id(2)}`
          ? json({ ...page(2), id: 'no-es-un-id', properties: {} })
          : undefined,
      ),
    );
    const err = await build({})
      .getItem(id(2), ctx)
      .catch((e) => e);
    expect(err.name).toBe('NotionResponseError');
    expect(err.message).toContain('Notion devolvió');
    expect(err.message).not.toContain('ningún request');
  });

  it('los hijos de varios ítems salen de una sola query', async () => {
    const calls = fakeFetch(notionHandler());
    await build({}).getItems([id(10), id(11), id(12)], ctx);
    expect(calls.filter((c) => c.path.split('?')[0]!.endsWith('/query'))).toHaveLength(1);
  });
});

describe('caché de hijos', () => {
  const pageGets = (calls: Call[], n: number) =>
    calls.filter((c) => c.method === 'GET' && c.path === `/v1/pages/${id(n)}`);

  it('un hijo que vino en la query de hijos no se pide con GET /pages', async () => {
    const calls = fakeFetch(notionHandler());
    const adapter = build({});
    await adapter.getItem(id(2), ctx); // la query de hijos de 2 trae la página 4
    expect(pageGets(calls, 4)).toHaveLength(0);
    const [child] = await adapter.getItems([id(4)], ctx);
    expect(child?.parent_id).toBe(id(2));
    expect(pageGets(calls, 4)).toHaveLength(0);
  });

  it('una escritura limpia el caché: el hijo se vuelve a pedir', async () => {
    const calls = fakeFetch(notionHandler());
    const adapter = build({});
    await adapter.getItem(id(2), ctx);
    await adapter.transition(id(2), 'Listo', ctx);
    await adapter.getItems([id(4)], ctx);
    expect(pageGets(calls, 4)).toHaveLength(1);
  });
});

describe('search', () => {
  const results = [page(2, { type: 'Historia', parent: 1 }), page(4, { parent: 1 })];

  it('arma el filtro por padre, estado y texto, y recorre todas las páginas', async () => {
    const calls = fakeFetch(
      notionHandler((c) => {
        if (!c.path.split('?')[0]!.endsWith('/query')) return undefined;
        const cursor = (c.body as { start_cursor?: string }).start_cursor;
        if (cursor === undefined)
          return json({ results: [results[0]], has_more: true, next_cursor: 'c1' });
        return json({ results: [results[1]], has_more: false, next_cursor: null });
      }),
    );
    const items = await build({}).search(
      { parent_id: dashed(id(1)), status: 'En curso', text: 'login' },
      ctx,
    );
    expect(items.map((i) => i.external_id)).toEqual([id(2), id(4)]);
    const queries = calls.filter((c) => c.path.split('?')[0]!.endsWith('/query'));
    expect(queries).toHaveLength(2);
    expect(queries[1]!.body).toMatchObject({ start_cursor: 'c1' });
    expect(queries[0]!.body).toMatchObject({
      filter: {
        and: [
          { property: 'Padre', relation: { contains: id(1) } },
          { property: 'Estado', status: { equals: 'En curso' } },
          { property: 'Name', title: { contains: 'login' } },
        ],
      },
    });
    // La búsqueda no baja descripciones ni hijos.
    expect(items[0]!.description).toBe('');
    expect(items[0]!.children).toBeUndefined();
    // Sin `links`: `[]` se leería como "sin bloqueos".
    expect(items[0]).not.toHaveProperty('links');
    expect(calls.some((c) => c.path.includes('markdown'))).toBe(false);
  });

  it('un solo criterio va sin and y limit corta el recorrido', async () => {
    const calls = fakeFetch(
      notionHandler((c) =>
        c.path.split('?')[0]!.endsWith('/query')
          ? json({ results: results, has_more: true, next_cursor: 'c' })
          : undefined,
      ),
    );
    const items = await build({}).search({ status: 'Listo', limit: 1 }, ctx);
    expect(items).toHaveLength(1);
    const q = calls.filter((c) => c.path.split('?')[0]!.endsWith('/query'));
    expect(q).toHaveLength(1);
    expect(q[0]!.body).toMatchObject({ page_size: 1, filter: { property: 'Estado' } });
  });

  it('rechaza un parent_id inválido antes de pedir nada', async () => {
    const calls = fakeFetch(notionHandler());
    await expect(build({}).search({ parent_id: 'nope' }, ctx)).rejects.toBeInstanceOf(
      NotionInvalidInputError,
    );
    expect(calls.filter((c) => c.path.split('?')[0]!.endsWith('/query'))).toHaveLength(0);
  });
});

describe('reintento y errores', () => {
  it('429 con Retry-After de 1 s: un solo reintento', async () => {
    const sleeps: number[] = [];
    let n = 0;
    fakeFetch(
      notionHandler((c) => {
        if (c.path === `/v1/pages/${id(2)}` && n++ === 0)
          return json({}, 429, { 'Retry-After': '1' });
        return undefined;
      }),
    );
    const item = await build({ sleep: async (ms) => void sleeps.push(ms) }).getItem(id(2), ctx);
    expect(item.external_id).toBe(id(2));
    expect(sleeps).toEqual([1000]);
  });

  it('dos 429 seguidos: no reintenta una segunda vez', async () => {
    let n = 0;
    fakeFetch(
      notionHandler((c) => {
        if (c.path === `/v1/pages/${id(2)}`) {
          n++;
          return json({}, 429, { 'Retry-After': '1' });
        }
        return undefined;
      }),
    );
    const err = await build({ sleep: async () => {} })
      .getItem(id(2), ctx)
      .catch((e) => e);
    expect(err).toMatchObject({ status: 429, retryable: true });
    expect(n).toBe(2);
  });

  it('429 con Retry-After de 5 s: error reintentable sin esperar ni reintentar', async () => {
    const sleeps: number[] = [];
    let n = 0;
    fakeFetch(
      notionHandler((c) => {
        if (c.path === `/v1/pages/${id(2)}`) {
          n++;
          return json({}, 429, { 'Retry-After': '5' });
        }
        return undefined;
      }),
    );
    const err = await build({ sleep: async (ms) => void sleeps.push(ms) })
      .getItem(id(2), ctx)
      .catch((e) => e);
    expect(err).toBeInstanceOf(NotionUnavailableError);
    expect(err).toMatchObject({ status: 429, retryable: true });
    expect(err.message).toContain('5 s');
    expect(sleeps).toEqual([]);
    expect(n).toBe(1);
  });

  it('529 se trata igual que 429', async () => {
    let n = 0;
    fakeFetch(
      notionHandler((c) => {
        if (c.path === `/v1/data_sources/${DS}` && n++ === 0)
          return json({}, 529, { 'Retry-After': '0' });
        return undefined;
      }),
    );
    await expect(build({ sleep: async () => {} }).getItem(id(2), ctx)).resolves.toBeTruthy();
  });

  it('ni el token ni la descripción aparecen en el log ni en el error (fallo con cuerpo sensible, timeout y red)', async () => {
    const logs: NotionLogRecord[] = [];
    fakeFetch(
      notionHandler((c) =>
        c.path === `/v1/pages/${id(2)}`
          ? json({ code: 'validation_error', message: `${DESC} ${TOKEN}` }, 400)
          : undefined,
      ),
    );
    const err = await build({ logs })
      .getItem(id(2), ctx)
      .catch((e) => e);
    expect(err).toMatchObject({ status: 400, retryable: false });
    expect(err.message).toContain('validation_error');

    fakeFetch(() => {
      throw Object.assign(new Error(`boom ${TOKEN}`), { name: 'TimeoutError' });
    });
    const t = await build({ logs })
      .getItem(id(2), ctx)
      .catch((e) => e);
    expect(t).toMatchObject({ status: 'timeout', retryable: true });

    fakeFetch(notionHandler());
    await build({ logs }).getItem(id(2), ctx);

    const dump = JSON.stringify([err.message, t.message, logs]);
    expect(dump).not.toContain(TOKEN);
    expect(dump).not.toContain(DESC);
    expect(logs.length).toBeGreaterThan(0);
    expect(logs[0]).toMatchObject({ evt: 'notion.request', op: 'get_schema' });
  });

  it('el code del error sólo se incluye si tiene la forma esperada', async () => {
    fakeFetch(() => json({ code: `${DESC} con espacios` }, 400));
    const err = await build({})
      .getItem(id(2), ctx)
      .catch((e) => e);
    expect(err.message).not.toContain(DESC);
  });

  it('el log refleja un timeout durante la lectura del body, no el status de los headers', async () => {
    const logs: NotionLogRecord[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        const body = new ReadableStream({
          start(ctrl) {
            ctrl.enqueue(new TextEncoder().encode('{"a":'));
            init.signal!.addEventListener('abort', () => ctrl.error(init.signal!.reason));
          },
        });
        return new Response(body, { status: 200 });
      }),
    );
    const err = await build({ logs, timeoutMs: 20 })
      .getItem(id(2), ctx)
      .catch((e) => e);
    expect(err).toMatchObject({ status: 'timeout', retryable: true });
    expect(logs).toHaveLength(1);
    expect(logs[0]!.status).toBe('timeout');
  });

  it('un request que tarda más del timeout corta con status timeout', async () => {
    expect(NOTION_TIMEOUT_MS).toBe(4000);
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise((_res, rej) => {
            init.signal!.addEventListener('abort', () => rej(init.signal!.reason));
          }),
      ),
    );
    const err = await build({ timeoutMs: 20 })
      .getItem(id(2), ctx)
      .catch((e) => e);
    expect(err).toMatchObject({ status: 'timeout', retryable: true });
  });
});

describe('capacidades y settings', () => {
  it('declara las capacidades de settings; sin ellas las escrituras tiran CapabilityNotSupportedError', async () => {
    expect([...build({}).capabilities]).toEqual(['read', 'create', 'transition', 'comment']);
    const a = build({ settings: { capabilities: ['read'] } });
    expect([...a.capabilities]).toEqual(['read']);
    await expect(
      a.createEpic({ project_key: 'x', title: 't', description: 'd' }, ctx),
    ).rejects.toBeInstanceOf(CapabilityNotSupportedError);
    await expect(a.transition(id(1), 'Listo', ctx)).rejects.toBeInstanceOf(
      CapabilityNotSupportedError,
    );
    await expect(a.annotate(id(1), { labels: [], body: 'x' }, ctx)).rejects.toBeInstanceOf(
      CapabilityNotSupportedError,
    );
  });

  it('NotionSettings aplica los defaults del RFC', () => {
    const s = NotionSettings.parse({ data_source_id: DS });
    expect(s.properties).toMatchObject({
      title: 'Name',
      type: 'Tipo',
      status: 'Estado',
      parent: 'Padre',
    });
    expect(s.type_values).toEqual({ epic: 'Épica', story: 'Historia', subtask: 'Subtarea' });
    expect(s.blocked_by_link).toEqual({ type: 'Bloqueado por', label: 'is blocked by' });
    expect(s.capabilities).toEqual(['read', 'create', 'transition', 'comment']);
    expect(s.children.subtasks).toBe(true);
  });

  it('validateNotionSettings usa el formato {path, allowed, message}', () => {
    expect(validateNotionSettings({ data_source_id: DS })).toEqual([]);
    const errs = validateNotionSettings({ data_source_id: 'nope', capabilities: ['comment'] });
    expect(errs.map((e) => e.path)).toEqual(
      expect.arrayContaining([
        'task_system.settings.data_source_id',
        'task_system.settings.capabilities',
      ]),
    );
    expect(errs[0]).toHaveProperty('allowed');
    // El mensaje no mezcla "se esperaba" con el texto de zod ("Expected string...").
    expect(errs.every((e) => !e.message.includes('se esperaba'))).toBe(true);
    expect(validateNotionSettings({ data_source_id: DS, properties: { status: 5 } })[0]!.message).toBe(
      'task_system.settings.properties.status: valor permitido: string (llegó number).',
    );
    expect(
      validateNotionSettings({ data_source_id: DS, capabilities: ['read'], qa_comment: true })[0]!
        .path,
    ).toBe('task_system.settings.qa_comment');
  });
});
