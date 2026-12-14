/**
 * Seam bajo test: el contrato `TaskSystemAdapter` implementado por JiraTaskSystemAdapter con
 * `fetch` falso. Nada le pega a Jira real.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import { CapabilityNotSupportedError } from '@sdlc/adapters-contracts';
import {
  JIRA_TIMEOUT_MS,
  JiraInvalidInputError,
  JiraSettings,
  JiraTaskSystemAdapter,
  JiraUnavailableError,
  validateJiraSettings,
  type JiraLogRecord,
} from '../src/adapters/jira-task-system.js';
import { adfSha256, adfToMarkdown, canonicalJson } from '../src/adapters/jira-adf.js';
import { validateIntegrationConfig } from '../src/integrations/validate.js';

const SECRET = 'qa-bot@empresa.com:ATATT-super-secreto';
const DESC_TEXT = 'DESCRIPCION-CONFIDENCIAL-DEL-TICKET';
const ctx: TenantCtx = { tenantId: 't', userId: 'u', roles: [], resolveSecret: async () => '' };

const ADF = {
  type: 'doc',
  version: 1,
  content: [
    { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Alcance' }] },
    { type: 'paragraph', content: [{ type: 'text', text: DESC_TEXT }] },
  ],
};

function issue(key: string, extra: Record<string, unknown> = {}): unknown {
  return {
    key,
    fields: {
      summary: `Resumen ${key}`,
      description: ADF,
      status: { name: 'En curso', statusCategory: { key: 'indeterminate' } },
      components: [{ name: 'backoffice' }],
      issuelinks: [
        {
          type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
          inwardIssue: { key: 'PRJ-1', fields: { status: { statusCategory: { key: 'done' } } } },
        },
        { type: { name: 'Duplicate' }, outwardIssue: { key: 'PRJ-9' } },
      ],
      subtasks: [{ key: 'PRJ-11' }, { key: 'PRJ-12' }],
      parent: { key: 'PRJ-100' },
      issuetype: { name: 'Story', subtask: false },
      project: { key: 'PRJ' },
      labels: ['x'],
      ...extra,
    },
  };
}

function settings(over: Record<string, unknown> = {}): JiraSettings {
  return JiraSettings.parse({ site: 'empresa.atlassian.net', project_key: 'PRJ', ...over });
}

function make(over: Record<string, unknown> = {}, extra: Partial<ConstructorParameters<typeof JiraTaskSystemAdapter>[0]> = {}) {
  const metrics = { request: vi.fn() };
  const logs: JiraLogRecord[] = [];
  const sleep = vi.fn(async () => {});
  const adapter = new JiraTaskSystemAdapter({
    credential: SECRET,
    settings: settings(over),
    metrics,
    log: (r) => logs.push(r),
    sleep,
    ...extra,
  });
  return { adapter, metrics, logs, sleep };
}

function stubFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const spy = vi.fn(async (url: string, init: RequestInit) => handler(url, init));
  vi.stubGlobal('fetch', spy);
  return spy;
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

afterEach(() => vi.unstubAllGlobals());

describe('lecturas', () => {
  it('getItem devuelve el TaskItem del RFC', async () => {
    const spy = stubFetch(() => json(issue('PRJ-101')));
    const item = await make().adapter.getItem('PRJ-101', ctx);
    expect(item).toMatchObject({
      external_id: 'PRJ-101',
      project_key: 'PRJ',
      status: 'En curso',
      status_category: 'in_progress',
      components: ['backoffice'],
      children: ['PRJ-11', 'PRJ-12'],
      parent_id: 'PRJ-100',
      type: 'story',
      url: 'https://empresa.atlassian.net/browse/PRJ-101',
    });
    // Sólo los tipos de link configurados (Blocks), con la dirección y la categoría del otro.
    expect(item.links).toEqual([
      { type: 'Blocks', label: 'is blocked by', direction: 'inward', target: 'PRJ-1', target_status_category: 'done' },
    ]);
    expect(item.description_markdown).toBe(`## Alcance\n\n${DESC_TEXT}`);
    expect(item.description_sha256).toBe(adfSha256(ADF));
    const [url, init] = spy.mock.calls[0]!;
    expect(url).toContain('https://empresa.atlassian.net/rest/api/3/issue/PRJ-101?fields=');
    expect((init.headers as Record<string, string>).Authorization).toBe(
      `Basic ${Buffer.from(SECRET).toString('base64')}`,
    );
  });

  it('getItems lee hasta 50 claves en una sola llamada y puede omitir inexistentes', async () => {
    const keys = Array.from({ length: 50 }, (_, i) => `PRJ-${i + 1}`);
    const spy = stubFetch((_u, init) => {
      const body = JSON.parse(init.body as string) as { jql: string };
      expect(body.jql).toBe(`key in (${keys.join(',')})`);
      return json({ issues: keys.slice(0, 49).map((k) => issue(k)) });
    });
    const items = await make().adapter.getItems(keys, ctx);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(items).toHaveLength(49);
    expect(items.map((i) => i.external_id)).not.toContain('PRJ-50');
  });

  it('más de 50 claves se parten en llamadas de 50', async () => {
    const keys = Array.from({ length: 51 }, (_, i) => `PRJ-${i + 1}`);
    const spy = stubFetch(() => json({ issues: [] }));
    await make().adapter.getItems(keys, ctx);
    expect(spy).toHaveBeenCalledTimes(2);
  });
});

describe('component_field', () => {
  const read = async (over: Record<string, unknown>, fields: Record<string, unknown>) => {
    const spy = stubFetch(() => json(issue('PRJ-101', { components: [{ name: 'estandar' }], ...fields })));
    const item = await make(over).adapter.getItem('PRJ-101', ctx);
    return { item, url: spy.mock.calls[0]![0] as string };
  };
  const custom = { component_field: 'customfield_10334' };

  it('lee el campo custom con una opción única y lo pide en fields', async () => {
    const { item, url } = await read(custom, { customfield_10334: { value: 'App' } });
    expect(item.components).toEqual(['App']);
    expect(url).toContain('customfield_10334');
  });
  it('normaliza opción múltiple, texto, Team de Atlassian y vacío', async () => {
    expect((await read(custom, { customfield_10334: [{ value: 'A' }, { value: 'B' }] })).item.components).toEqual(['A', 'B']);
    expect((await read(custom, { customfield_10334: 'App' })).item.components).toEqual(['App']);
    expect((await read(custom, { customfield_10334: { id: 'x', name: 'Equipo', title: 'Equipo' } })).item.components).toEqual(['Equipo']);
    expect((await read(custom, { customfield_10334: null })).item.components).toEqual([]);
    expect((await read(custom, { customfield_10334: [] })).item.components).toEqual([]);
    expect((await read(custom, {})).item.components).toEqual([]);
  });
  it('sin component_field lee el campo estándar components', async () => {
    const { item, url } = await read({}, {});
    expect(item.components).toEqual(['estandar']);
    expect(url).not.toContain('customfield');
  });
  it('validate rechaza valores que no son components ni customfield_N', () => {
    for (const bad of ['Component', 'customfield_', 'customfield_abc', 'customfield_10334x']) {
      expect(validateJiraSettings({ site: 'a.atlassian.net', project_key: 'PRJ', component_field: bad }).map((e) => e.path)).toContain(
        'task_system.settings.component_field',
      );
    }
    for (const ok of ['components', 'customfield_10334']) {
      expect(validateJiraSettings({ site: 'a.atlassian.net', project_key: 'PRJ', component_field: ok })).toEqual([]);
    }
  });
});

describe('validación antes del request', () => {
  it('rechaza claves inválidas sin llamar a fetch', async () => {
    const spy = stubFetch(() => json({}));
    const { adapter } = make();
    await expect(adapter.getItem('prj-1', ctx)).rejects.toBeInstanceOf(JiraInvalidInputError);
    await expect(adapter.getItems(['PRJ-1', 'PRJ-1) OR project = X'], ctx)).rejects.toBeInstanceOf(JiraInvalidInputError);
    expect(spy).not.toHaveBeenCalled();
  });

  it('rechaza un site que no termina en .atlassian.net', () => {
    for (const site of ['empresa.example.com', 'atlassian.net.evil.com', 'https://a.atlassian.net', 'a.atlassian.net/x']) {
      expect(() => new JiraTaskSystemAdapter({ credential: SECRET, settings: { ...settings(), site } })).toThrow(
        JiraInvalidInputError,
      );
      expect(validateJiraSettings({ site, project_key: 'PRJ' }).map((e) => e.path)).toContain(
        'task_system.settings.site',
      );
    }
  });

  it('no sigue redirects', async () => {
    const spy = stubFetch(() => {
      throw new TypeError('redirect');
    });
    const { adapter } = make();
    await expect(adapter.getItem('PRJ-1', ctx)).rejects.toBeInstanceOf(JiraUnavailableError);
    expect(spy.mock.calls[0]![1].redirect).toBe('error');
  });

  it('capabilities con create o transition se rechaza al guardar los settings', () => {
    for (const c of ['create', 'transition']) {
      const errs = validateJiraSettings({ site: 'a.atlassian.net', project_key: 'PRJ', capabilities: ['read', c] });
      expect(errs[0]!.path).toBe('task_system.settings.capabilities');
      expect(errs[0]!.message).toContain(c);
    }
    const viaIntegration = validateIntegrationConfig({
      task_system: { kind: 'jira', secret_ref: 'x', settings: { site: 'a.atlassian.net', project_key: 'PRJ', capabilities: ['read', 'create'] } },
      process: { creation: { default: 'external', allow_override: false } } as never,
    });
    expect(viaIntegration.map((e) => e.path)).toContain('task_system.settings.capabilities');
    expect(validateJiraSettings({ site: 'a.atlassian.net', project_key: 'PRJ', qa_comment: true }).map((e) => e.path)).toEqual([
      'task_system.settings.qa_comment',
    ]);
    expect(validateJiraSettings({ site: 'a.atlassian.net', project_key: 'PRJ', capabilities: ['read', 'comment'], qa_comment: true })).toEqual([]);
  });

  it('los métodos de escritura tiran CapabilityNotSupportedError', async () => {
    const { adapter } = make();
    await expect(adapter.transition('PRJ-1', 'Active', ctx)).rejects.toBeInstanceOf(CapabilityNotSupportedError);
    await expect(adapter.annotate('PRJ-1', { labels: [], body: 'x' }, ctx)).rejects.toBeInstanceOf(CapabilityNotSupportedError);
  });
});

describe('ADF', () => {
  it('el mismo ADF con otro orden de claves da el mismo sha256', () => {
    const a = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hola' }] }] };
    const b = { content: [{ content: [{ text: 'hola', type: 'text' }], type: 'paragraph' }], version: 1, type: 'doc' };
    expect(adfSha256(a)).toBe(adfSha256(b));
    expect(canonicalJson(b)).not.toMatch(/\s/);
    expect(adfSha256({ ...a, version: 2 })).not.toBe(adfSha256(a));
  });

  it('un nodo desconocido sale como texto plano con marca, nunca se descarta', () => {
    const md = adfToMarkdown({
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'antes' }] },
        { type: 'extensionRaro', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'contenido vivo' }] }] },
        { type: 'paragraph', content: [{ type: 'nodoInlineNuevo', text: 'texto inline' }] },
      ],
    });
    expect(md).toContain('[adf:extensionRaro] contenido vivo');
    expect(md).toContain('[adf:nodoInlineNuevo] texto inline');
    expect(md).toContain('antes');
  });

  it('convierte listas, código, tablas, menciones y marcas', () => {
    const md = adfToMarkdown({
      type: 'doc',
      content: [
        { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'uno', marks: [{ type: 'strong' }] }] }] }] },
        { type: 'orderedList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'mention', attrs: { text: '@ana' } }] }] }] },
        { type: 'codeBlock', attrs: { language: 'ts' }, content: [{ type: 'text', text: 'const a = 1' }] },
        {
          type: 'table',
          content: [
            { type: 'tableRow', content: [{ type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'A' }] }] }, { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'B' }] }] }] },
            { type: 'tableRow', content: [{ type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: '1' }] }] }, { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: '2' }] }] }] },
          ],
        },
      ],
    });
    expect(md).toBe('- **uno**\n\n1. @ana\n\n```ts\nconst a = 1\n```\n\n| A | B |\n| --- | --- |\n| 1 | 2 |');
  });
});

describe('errores, timeout y reintento', () => {
  it('un error distinto de 429 sube como JiraUnavailableError con status y clave', async () => {
    stubFetch(() => json({}, 503));
    const err = await make().adapter.getItem('PRJ-7', ctx).catch((e) => e);
    expect(err).toBeInstanceOf(JiraUnavailableError);
    expect(err.status).toBe(503);
    expect(err.key).toBe('PRJ-7');
    expect(err.message).toContain('PRJ-7');
  });

  it('un request que supera el timeout (4 s por defecto) sube como JiraUnavailableError', async () => {
    const spy = stubFetch(
      (_u, init) =>
        new Promise<Response>((_res, rej) => {
          init.signal!.addEventListener('abort', () => rej(init.signal!.reason));
        }),
    );
    const err = await make({}, { timeoutMs: 30 }).adapter.getItem('PRJ-7', ctx).catch((e) => e);
    expect(err).toBeInstanceOf(JiraUnavailableError);
    expect(err.status).toBe('timeout');
    expect(err.key).toBe('PRJ-7');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(JIRA_TIMEOUT_MS).toBe(4000);
  });

  it('un 429 con Retry-After de hasta 2 s se reintenta una vez', async () => {
    let n = 0;
    const spy = stubFetch(() => (n++ === 0 ? json({}, 429, { 'Retry-After': '2' }) : json(issue('PRJ-1'))));
    const { adapter, sleep } = make();
    expect((await adapter.getItem('PRJ-1', ctx)).external_id).toBe('PRJ-1');
    expect(spy).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(2000);
  });

  it('un 429 con Retry-After mayor a 2 s, o un segundo 429, no se reintentan de más', async () => {
    const spy = stubFetch(() => json({}, 429, { 'Retry-After': '3' }));
    const err = await make().adapter.getItem('PRJ-1', ctx).catch((e) => e);
    expect(err).toBeInstanceOf(JiraUnavailableError);
    expect(err.status).toBe(429);
    expect(spy).toHaveBeenCalledTimes(1);

    const spy2 = stubFetch(() => json({}, 429, { 'Retry-After': '1' }));
    await expect(make().adapter.getItem('PRJ-1', ctx)).rejects.toBeInstanceOf(JiraUnavailableError);
    expect(spy2).toHaveBeenCalledTimes(2);
  });
});

describe('métricas y secretos', () => {
  it('cada request suma jira_requests_total{op,status} y jira_request_duration_ms{op}', async () => {
    let n = 0;
    stubFetch(() => (n++ === 0 ? json({}, 429, { 'Retry-After': '1' }) : json(issue('PRJ-1'))));
    const { adapter, metrics } = make();
    await adapter.getItem('PRJ-1', ctx);
    expect(metrics.request.mock.calls.map((c) => c[0])).toEqual([
      { op: 'get_issue', status: '429' },
      { op: 'get_issue', status: '200' },
    ]);
    expect(typeof metrics.request.mock.calls[0]![1]).toBe('number');
  });

  it('las métricas por defecto son las de OTel con los nombres del RFC', async () => {
    const { otelJiraMetrics } = await import('../src/adapters/jira-metrics.js');
    expect(() => otelJiraMetrics.request({ op: 'get_issue', status: '200' }, 12)).not.toThrow();
  });

  it('ni la credencial ni la descripción aparecen en logs, métricas ni errores', async () => {
    const lines: string[] = [];
    const spies = (['log', 'info', 'warn', 'error'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' '))),
    );
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(((c: unknown) => {
      lines.push(String(c));
      return true;
    }) as never);
    try {
      let n = 0;
      stubFetch(() => (n++ === 0 ? json(issue('PRJ-1')) : json({}, 500)));
      const metrics = { request: vi.fn() };
      const logs: JiraLogRecord[] = [];
      const adapter = new JiraTaskSystemAdapter({ credential: SECRET, settings: settings(), metrics, log: (r) => logs.push(r) });
      await adapter.getItem('PRJ-1', ctx);
      const err = await adapter.getItem('PRJ-1', ctx).catch((e) => e as Error);
      // Y con el adapter por defecto (sin log ni logger): no escribe nada en stdout.
      stubFetch(() => json(issue('PRJ-2')));
      await new JiraTaskSystemAdapter({ credential: SECRET, settings: settings() }).getItem('PRJ-2', ctx);
      expect(lines).toEqual([]);

      const everything = JSON.stringify([logs, metrics.request.mock.calls, (err as Error).message, lines]);
      expect(everything).not.toContain(SECRET);
      expect(everything).not.toContain('ATATT');
      expect(everything).not.toContain(Buffer.from(SECRET).toString('base64'));
      expect(everything).not.toContain(DESC_TEXT);
      expect(logs[0]).toEqual({ evt: 'jira.request', external_id: 'PRJ-1', host: 'empresa.atlassian.net', op: 'get_issue', status: '200', ms: expect.any(Number) });
    } finally {
      write.mockRestore();
      spies.forEach((s) => s.mockRestore());
    }
  });
});

describe('comment', () => {
  it('con la capacidad comment publica un comentario y lo actualiza por marcador', async () => {
    const calls: Array<{ method: string; url: string }> = [];
    stubFetch((url, init) => {
      calls.push({ method: init.method!, url });
      if (init.method === 'GET') return json({ comments: [{ id: '77', body: { text: '<!-- sdlc-annotation:k -->' } }] });
      return json({});
    });
    const { adapter } = make({ capabilities: ['read', 'comment'] });
    await adapter.annotate('PRJ-1', { labels: [], body: 'QA ok <!-- sdlc-annotation:k -->' }, ctx);
    expect(calls.map((c) => c.method)).toEqual(['GET', 'PUT']);
    expect(calls[1]!.url).toContain('/comment/77');
    await adapter.annotate('PRJ-1', { labels: [], body: 'sin marcador' }, ctx);
    expect(calls[2]).toMatchObject({ method: 'POST' });
  });
});

describe('logging y robustez (review)', () => {
  it('con logger pino y logContext cada registro lleva tenant, workspace, flow y external_id', async () => {
    stubFetch(() => json(issue('PRJ-1')));
    const info = vi.fn();
    const adapter = new JiraTaskSystemAdapter({
      credential: SECRET,
      settings: settings(),
      metrics: { request: vi.fn() },
      logger: { info },
      logContext: { tenant_id: 't', workspace_id: 'ws', flow_id: 'f1' },
    });
    await adapter.getItem('PRJ-1', ctx);
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ evt: 'jira.request', tenant_id: 't', workspace_id: 'ws', flow_id: 'f1', external_id: 'PRJ-1' }),
      'jira.request',
    );
  });

  it('un timeout leyendo el body sale como JiraUnavailableError', async () => {
    const broken = () => ({ ok: true, status: 200, headers: new Headers(), json: async () => { throw Object.assign(new Error('t'), { name: 'TimeoutError' }); } }) as unknown as Response;
    stubFetch(broken);
    const { adapter } = make();
    await expect(adapter.getItem('PRJ-1', ctx)).rejects.toBeInstanceOf(JiraUnavailableError);
    await expect(adapter.getItems(['PRJ-1'], ctx)).rejects.toMatchObject({ status: 'timeout' });
  });

  it('getItems ante un 400 del lote lee de a una clave y omite las que no existen', async () => {
    const urls: string[] = [];
    stubFetch((url, init) => {
      urls.push(`${init.method} ${url}`);
      if (init.method === 'POST') return json({ errorMessages: ['no existe'] }, 400);
      if (url.includes('/issue/PRJ-2?')) return json({}, 404);
      return json(issue(url.includes('PRJ-1') ? 'PRJ-1' : 'PRJ-3'));
    });
    const { adapter } = make();
    const items = await adapter.getItems(['PRJ-1', 'PRJ-2', 'PRJ-3'], ctx);
    expect(items.map((i) => i.external_id)).toEqual(['PRJ-1', 'PRJ-3']);
  });

  it('annotate: sin párrafos vacíos y con el marcador fuera del texto visible', async () => {
    const bodies: Array<Record<string, any>> = [];
    stubFetch((_url, init) => {
      if (init.method === 'GET') return json({ comments: [], total: 0 });
      bodies.push(JSON.parse(String(init.body)));
      return json({});
    });
    const { adapter } = make({ capabilities: ['read', 'comment'] });
    await adapter.annotate('PRJ-1', { labels: [], body: '\n\nQA ok\n\n<!-- sdlc-annotation:k -->\n\n' }, ctx);
    const doc = bodies[0]!.body;
    expect(doc.content).toEqual([{ type: 'paragraph', content: [{ type: 'text', text: 'QA ok' }] }]);
    expect(JSON.stringify(doc)).not.toContain('sdlc-annotation');
    expect(bodies[0]!.properties[0].value.marker).toBe('<!-- sdlc-annotation:k -->');
  });

  it('annotate: el comentario de QA llega como heading, table y link, con el marcador en properties', async () => {
    const bodies: Array<Record<string, any>> = [];
    stubFetch((_url, init) => {
      if (init.method === 'GET') return json({ comments: [], total: 0 });
      bodies.push(JSON.parse(String(init.body)));
      return json({});
    });
    const { adapter } = make({ capabilities: ['read', 'comment'] });
    const body = [
      '<!-- sdlc-annotation:k -->',
      '### QA: pass (Historia)',
      '',
      'Ambiente: staging',
      'Módulo: server',
      '',
      '| Caso | Resultado | Evidencia |',
      '|---|---|---|',
      '| AC1 | pass | [evidencia](https://ci.acme.dev/1) |',
      '',
    ].join('\n');
    await adapter.annotate('PRJ-1', { labels: [], body }, ctx);
    const doc = bodies[0]!.body;
    expect(doc.content.map((n: any) => n.type)).toEqual(['heading', 'paragraph', 'table']);
    expect(doc.content[0]).toMatchObject({ attrs: { level: 3 }, content: [{ type: 'text', text: 'QA: pass (Historia)' }] });
    const rows = doc.content[2].content;
    expect(rows[0].content.every((c: any) => c.type === 'tableHeader')).toBe(true);
    expect(rows[1].content[2].content[0].content[0]).toEqual({
      type: 'text',
      text: 'evidencia',
      marks: [{ type: 'link', attrs: { href: 'https://ci.acme.dev/1' } }],
    });
    expect(JSON.stringify(doc)).not.toContain('sdlc-annotation');
    expect(bodies[0]!.properties[0].value.marker).toBe('<!-- sdlc-annotation:k -->');
  });

  it('annotate: un comentario más nuevo sin properties en el listado se consulta en lote y es el que se actualiza (#475)', async () => {
    const calls: string[] = [];
    const marker = '<!-- sdlc-annotation:k -->';
    stubFetch((url, init) => {
      calls.push(`${init.method} ${url}`);
      if (init.method === 'GET') {
        return json({
          comments: [
            { id: '100', body: 'x', properties: [{ key: 'sdlc-annotation', value: { marker } }] },
            { id: '200', body: 'x' },
            { id: '150', body: 'y' },
          ],
          total: 3,
        });
      }
      if (init.method === 'POST' && url.includes('/comment/list')) {
        // Sólo se consultan los más nuevos que el acierto del listado (100): 200 y 150.
        expect(JSON.parse(String(init.body)).ids).toEqual([200, 150]);
        return json({
          values: [
            { id: '200', properties: [{ key: 'sdlc-annotation', value: { marker } }] },
            { id: '150', properties: [] },
          ],
        });
      }
      return json({});
    });
    const { adapter } = make({ capabilities: ['read', 'comment'] });
    await adapter.annotate('PRJ-1', { labels: [], body: `QA ${marker}` }, ctx);
    expect(calls.filter((c) => c.includes('/comment/list'))).toHaveLength(1);
    expect(calls.at(-1)).toMatch(/^PUT .*\/comment\/200\?notifyUsers=false$/);
    expect(calls.filter((c) => c.startsWith('POST') && !c.includes('/comment/list'))).toHaveLength(0);
  });

  it('annotate pagina los comentarios y actualiza el existente en la segunda página', async () => {
    const calls: string[] = [];
    stubFetch((url, init) => {
      calls.push(`${init.method} ${url}`);
      if (init.method === 'GET') {
        return url.includes('startAt=0')
          ? json({ comments: Array.from({ length: 100 }, (_, i) => ({ id: String(i), body: 'x' })), total: 101 })
          : json({ comments: [{ id: '500', body: 'x', properties: [{ key: 'sdlc-annotation', value: { marker: '<!-- sdlc-annotation:k -->' } }] }], total: 101 });
      }
      return json({});
    });
    const { adapter } = make({ capabilities: ['read', 'comment'] });
    await adapter.annotate('PRJ-1', { labels: [], body: 'QA <!-- sdlc-annotation:k -->' }, ctx);
    expect(calls.at(-1)).toMatch(/^PUT .*\/comment\/500\?notifyUsers=false$/);
    expect(calls.filter((c) => c.startsWith('POST'))).toHaveLength(0);
  });
});
