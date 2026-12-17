/**
 * Escrituras del adapter Notion (historia #455) contra un Notion de mentira con estado: guarda
 * páginas, markdown y comentarios en memoria. Nada le pega a Notion real.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { annotationMarker, type TenantCtx } from '@sdlc/adapters-contracts';
import type { NotionLogRecord } from '../src/adapters/notion-client.js';
import { NotionSettings } from '../src/adapters/notion-settings.js';
import {
  NotionStatusOptionError,
  NotionTaskSystemAdapter,
} from '../src/adapters/notion-task-system.js';
import { criteriaOf } from '../src/validation/external-spec.js';

const TOKEN = 'ntn_super-secreto-123';
const DESC = 'DESCRIPCION-CONFIDENCIAL-DEL-ITEM';
const DS = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const ctx: TenantCtx = { tenantId: 't', userId: 'u', roles: [], resolveSecret: async () => '' };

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
    Puntos: { id: 'p7', type: 'number' },
  },
};

interface FakePage {
  id: string;
  props: Record<string, any>;
  markdown: string;
  comments: Array<{ id: string; rich_text: Array<{ plain_text: string }> }>;
}

interface Call {
  method: string;
  path: string;
  body: any;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** Notion con estado: POST /pages crea, PATCH /pages/{id} mezcla propiedades, comentarios listan. */
function fakeNotion(opts: { editableComments?: boolean; patchStatus?: number } = {}): { calls: Call[]; pages: Map<string, FakePage> } {
  const calls: Call[] = [];
  const pages = new Map<string, FakePage>();
  let seq = 0;
  const dashed = (h: string) =>
    `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  const render = (p: FakePage) => ({
    id: dashed(p.id),
    url: `https://www.notion.so/Item-${p.id}`,
    properties: p.props,
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      const u = new URL(url);
      const call: Call = {
        method: init.method ?? 'GET',
        path: u.pathname + u.search,
        body: init.body ? JSON.parse(init.body as string) : undefined,
      };
      calls.push(call);
      if (u.pathname === `/v1/data_sources/${DS}`) return json(SCHEMA);
      if (u.pathname === `/v1/data_sources/${DS}/query`) return json({ results: [] });
      if (u.pathname === '/v1/pages' && call.method === 'POST') {
        const id = (++seq).toString(16).padStart(32, '0');
        const b = call.body;
        const props: Record<string, any> = {};
        for (const [k, v] of Object.entries<any>(b.properties)) {
          if (v.title)
            props[k] = {
              type: 'title',
              title: v.title.map((t: any) => ({ plain_text: t.text.content })),
            };
          else if (v.select) props[k] = { type: 'select', select: v.select };
          else if (v.relation) props[k] = { type: 'relation', relation: v.relation };
          else if (v.multi_select)
            props[k] = { type: 'multi_select', multi_select: v.multi_select };
          else props[k] = v;
        }
        props['Estado'] = { type: 'status', status: { name: 'Pendiente' } };
        pages.set(id, { id, props, markdown: b.markdown ?? '', comments: [] });
        return json(render(pages.get(id)!));
      }
      let m = /^\/v1\/pages\/([0-9a-f]{32})\/markdown$/.exec(u.pathname);
      if (m) return json({ markdown: pages.get(m[1]!)?.markdown ?? '' });
      m = /^\/v1\/pages\/([0-9a-f]{32})$/.exec(u.pathname);
      if (m) {
        const p = pages.get(m[1]!);
        if (!p) return json({ code: 'object_not_found' }, 404);
        if (call.method === 'PATCH') {
          for (const [k, v] of Object.entries<any>(call.body.properties)) {
            if (v.status) p.props[k] = { type: 'status', status: v.status };
            else if (v.relation) p.props[k] = { type: 'relation', relation: v.relation };
            else if (v.multi_select)
              p.props[k] = { type: 'multi_select', multi_select: v.multi_select };
          }
        }
        return json(render(p));
      }
      const edit = /^\/v1\/comments\/(.+)$/.exec(u.pathname);
      if (edit && call.method === 'PATCH') {
        if (opts.patchStatus) return json({ code: 'internal_server_error' }, opts.patchStatus);
        if (opts.editableComments === false) return json({ code: 'validation_error' }, 400);
        for (const p of pages.values()) {
          const c = p.comments.find((x) => x.id === edit[1]);
          if (c) {
            c.rich_text = call.body.rich_text.map((t: any) => ({ plain_text: t.text.content }));
            return json({ id: c.id });
          }
        }
        return json({ code: 'object_not_found' }, 404);
      }
      if (u.pathname === '/v1/comments') {
        if (call.method === 'POST') {
          const p = pages.get(call.body.parent.page_id)!;
          p.comments.push({
            id: `c${++seq}`,
            rich_text: call.body.rich_text.map((t: any) => ({ plain_text: t.text.content })),
          });
          return json({ id: 'c' });
        }
        const p = pages.get(u.searchParams.get('block_id')!)!;
        return json({ results: p.comments, has_more: false });
      }
      return json({ code: 'object_not_found' }, 404);
    }),
  );
  return { calls, pages };
}

function build(
  settings: Record<string, unknown> = {},
  logs?: NotionLogRecord[],
): NotionTaskSystemAdapter {
  return new NotionTaskSystemAdapter({
    token: TOKEN,
    settings: NotionSettings.parse({ data_source_id: DS, ...settings }),
    metrics: { request: () => {} },
    log: (r) => logs?.push(r),
  });
}

afterEach(() => vi.unstubAllGlobals());

describe('crear épica, historia y subtarea', () => {
  it('crea las tres con su tipo, enlazadas a su padre, y getItem devuelve los mismos criterios', async () => {
    const { calls, pages } = fakeNotion();
    const a = build({ properties: { estimate: 'Puntos' } });
    const epic = await a.createEpic(
      { project_key: '', title: 'Épica', description: 'Alcance de la épica', labels: ['v2'] },
      ctx,
    );
    const criteria = ['Crea la página', 'Linkea al padre\ncon salto de línea', 'Lee los criterios'];
    const story = await a.createStory(
      {
        project_key: '',
        epic_id: epic.external_id,
        title: 'Historia',
        description: '## Alcance\nHacer X',
        acceptance_criteria: criteria,
        estimate: 3,
      },
      ctx,
    );
    const sub = await a.createSubtask(
      { project_key: '', parent_story_id: story.external_id, title: 'Subtarea' },
      ctx,
    );

    for (const r of [epic, story, sub]) {
      expect(r.external_id).toMatch(/^[0-9a-f]{32}$/);
      expect(r.url).toContain(r.external_id);
    }
    const posts = calls.filter((c) => c.method === 'POST' && c.path === '/v1/pages');
    expect(posts).toHaveLength(3);
    expect(posts[0]!.body.parent).toEqual({ type: 'data_source_id', data_source_id: DS });
    expect(posts[0]!.body.properties.Tipo).toEqual({ select: { name: 'Épica' } });
    expect(posts[0]!.body.properties.Etiquetas).toEqual({ multi_select: [{ name: 'v2' }] });
    expect(posts[1]!.body.properties.Tipo).toEqual({ select: { name: 'Historia' } });
    expect(posts[1]!.body.properties.Padre).toEqual({ relation: [{ id: epic.external_id }] });
    expect(posts[1]!.body.properties.Puntos).toEqual({ number: 3 });
    expect(posts[1]!.body.markdown_version).toBe('v2');
    expect(posts[2]!.body.properties.Tipo).toEqual({ select: { name: 'Subtarea' } });
    expect(posts[2]!.body.properties.Padre).toEqual({ relation: [{ id: story.external_id }] });
    expect(posts[2]!.body).not.toHaveProperty('markdown'); // subtarea sin descripción

    const read = await a.getItem(story.external_id, ctx);
    expect(read).toMatchObject({ type: 'story', parent_id: epic.external_id });
    expect(criteriaOf(read.description_markdown!)).toEqual([
      'Crea la página',
      'Linkea al padre con salto de línea',
      'Lee los criterios',
    ]);
    expect(pages.size).toBe(3);
  });

  it('sin estimación configurada no manda la propiedad; id de épica inválido no hace requests de escritura', async () => {
    const { calls } = fakeNotion();
    const a = build();
    await a.createStory(
      {
        project_key: '',
        epic_id: 'a'.repeat(32),
        title: 'H',
        description: 'd',
        acceptance_criteria: [],
        estimate: 5,
      },
      ctx,
    );
    expect(calls.find((c) => c.method === 'POST')!.body.properties).not.toHaveProperty('Puntos');
    const before = calls.length;
    await expect(
      a.createStory(
        {
          project_key: '',
          epic_id: 'SDLC-1',
          title: 'H',
          description: '',
          acceptance_criteria: [],
        },
        ctx,
      ),
    ).rejects.toMatchObject({ name: 'NotionInvalidInputError' });
    expect(calls.length).toBe(before);
  });

  it('linkChildToParent pone el padre en la relación', async () => {
    const { calls, pages } = fakeNotion();
    const a = build();
    const epic = await a.createEpic({ project_key: '', title: 'E', description: '' }, ctx);
    const story = await a.createStory(
      {
        project_key: '',
        epic_id: epic.external_id,
        title: 'H',
        description: '',
        acceptance_criteria: [],
      },
      ctx,
    );
    const other = await a.createEpic({ project_key: '', title: 'E2', description: '' }, ctx);
    await a.linkChildToParent(other.external_id, story.external_id, ctx);
    const patch = calls.filter((c) => c.method === 'PATCH').at(-1)!;
    expect(patch.body).toEqual({
      properties: { Padre: { relation: [{ id: other.external_id }] } },
    });
    expect(pages.get(story.external_id)!.props['Padre'].relation).toEqual([
      { id: other.external_id },
    ]);
  });
});

describe('componente al crear (#635)', () => {
  const base = { project_key: '', epic_id: 'e', title: 'H', description: 'd', acceptance_criteria: ['c'] };
  const map = { 'sdlc-mcp': { repo: 'https://github.com/nigavazquez/sdlc-mcp', base_branch: 'main' } };

  async function componenteDe(settings: Record<string, unknown>, component?: { name: string; repo: string }) {
    const { pages } = fakeNotion();
    const a = build(settings);
    const epic = await a.createEpic({ project_key: '', title: 'E', description: '' }, ctx);
    const story = await a.createStory(
      { ...base, epic_id: epic.external_id, ...(component ? { component } : {}) },
      ctx,
    );
    return { props: pages.get(story.external_id)!.props, item: await a.getItem(story.external_id, ctx) };
  }

  it('usa la clave de component_map cuyo repo coincide, aunque el repo venga como otra URL', async () => {
    const r = await componenteDe(
      { component_map: map },
      { name: 'otro-nombre', repo: 'github.com/nigavazquez/sdlc-mcp.git' },
    );
    expect(r.props['Componente']).toEqual({ type: 'select', select: { name: 'sdlc-mcp' } });
    expect(r.item.components).toEqual(['sdlc-mcp']);
  });

  it('con dos claves al mismo repo prefiere la del nombre del componente, y si no, la primera', async () => {
    const repo = 'https://github.com/nigavazquez/sdlc-mcp';
    const dos = {
      component_map: { primero: { repo, base_branch: 'main' }, segundo: { repo, base_branch: 'main' } },
    };
    expect((await componenteDe(dos, { name: 'segundo', repo })).item.components).toEqual(['segundo']);
    expect((await componenteDe(dos, { name: 'tercero', repo })).item.components).toEqual(['primero']);
    // El nombre es clave pero de otro repo: no gana por el nombre.
    const otra = { component_map: { ...dos.component_map, tercero: { repo: 'https://github.com/x/y', base_branch: 'main' } } };
    expect((await componenteDe(otra, { name: 'tercero', repo })).item.components).toEqual(['primero']);
  });

  it('sin coincidencia en component_map deja el nombre del componente', async () => {
    const r = await componenteDe(
      { component_map: map },
      { name: 'infra-tf', repo: 'https://github.com/nigavazquez/otro' },
    );
    expect(r.item.components).toEqual(['infra-tf']);
  });

  it('sin component_map también deja el nombre; sin componente no completa la propiedad', async () => {
    expect((await componenteDe({}, { name: 'x', repo: 'r' })).item.components).toEqual(['x']);
    expect((await componenteDe({})).props['Componente']).toBeUndefined();
  });
});

describe('transition', () => {
  it('usa state_map y deja la página en la opción mapeada', async () => {
    const { pages } = fakeNotion();
    const a = build({ state_map: { in_progress: 'En curso', merged: 'Listo' } });
    const r = await a.createEpic({ project_key: '', title: 'E', description: '' }, ctx);
    await a.transition(r.external_id, 'in_progress', ctx);
    expect(pages.get(r.external_id)!.props['Estado'].status.name).toBe('En curso');
    await a.transition(r.external_id, 'Pendiente', ctx); // sin mapa: el nombre tal cual
    expect(pages.get(r.external_id)!.props['Estado'].status.name).toBe('Pendiente');
  });

  it('si la opción no existe, el error lista las válidas y no escribe nada', async () => {
    const { calls, pages } = fakeNotion();
    const a = build({ state_map: { qa_passed: 'En QA' } });
    const r = await a.createEpic({ project_key: '', title: 'E', description: '' }, ctx);
    const before = calls.filter((c) => c.method !== 'GET').length;
    const err = await a.transition(r.external_id, 'qa_passed', ctx).catch((e) => e);
    expect(err).toBeInstanceOf(NotionStatusOptionError);
    expect(err.message).toContain('"En QA"');
    expect(err.message).toContain('"Pendiente", "En curso", "Listo"');
    expect(calls.filter((c) => c.method !== 'GET').length).toBe(before);
    expect(pages.get(r.external_id)!.props['Estado'].status.name).toBe('Pendiente');
  });
});

describe('annotate', () => {
  const marker = annotationMarker('qa:story-1');
  const annotation = { labels: ['qa-passed'], body: `QA aprobado\n\n${marker}` };

  it('repetir con el mismo marcador no agrega un segundo comentario y la etiqueta queda una vez', async () => {
    const { pages } = fakeNotion();
    const a = build();
    const r = await a.createEpic(
      { project_key: '', title: 'E', description: '', labels: ['otra'] },
      ctx,
    );
    await a.annotate(r.external_id, annotation, ctx);
    await a.annotate(r.external_id, annotation, ctx);
    const p = pages.get(r.external_id)!;
    expect(p.comments).toHaveLength(1);
    expect(p.comments[0]!.rich_text.map((t) => t.plain_text).join('')).toContain(marker);
    expect(p.props['Etiquetas'].multi_select).toEqual([{ name: 'otra' }, { name: 'qa-passed' }]);
  });

  const textsOf = (pages: Map<string, FakePage>, id: string) =>
    pages.get(id)!.comments.map((c) => c.rich_text.map((t) => t.plain_text).join(''));

  it('sin body suma las etiquetas y no publica comentario', async () => {
    const { pages, calls } = fakeNotion();
    const a = build();
    const r = await a.createEpic({ project_key: '', title: 'E', description: '', labels: ['otra'] }, ctx);
    await a.annotate(r.external_id, { labels: ['qa-passed'], body: '' }, ctx);
    const p = pages.get(r.external_id)!;
    expect(p.props['Etiquetas'].multi_select).toEqual([{ name: 'otra' }, { name: 'qa-passed' }]);
    expect(p.comments).toHaveLength(0);
    expect(calls.some((c) => c.path.startsWith('/v1/comments'))).toBe(false);
  });

  it('falla, pasa, vuelve a fallar con el mismo texto: el último veredicto queda vigente; un reintento igual al último no repite', async () => {
    const { pages, calls } = fakeNotion();
    const a = build();
    const r = await a.createEpic({ project_key: '', title: 'E', description: '' }, ctx);
    const failed = { labels: [], body: `QA falló\n\n${marker}` };
    const passed = { labels: [], body: `QA aprobado\n\n${marker}` };
    await a.annotate(r.external_id, failed, ctx);
    await a.annotate(r.external_id, passed, ctx);
    await a.annotate(r.external_id, failed, ctx); // igual a uno anterior que no es el último
    expect(textsOf(pages, r.external_id)).toHaveLength(1);
    expect(textsOf(pages, r.external_id)[0]).toContain('QA falló');
    const writes = calls.filter((c) => c.path.startsWith('/v1/comments') && c.method !== 'GET').length;
    await a.annotate(r.external_id, failed, ctx); // reintento igual al último
    expect(calls.filter((c) => c.path.startsWith('/v1/comments') && c.method !== 'GET')).toHaveLength(writes);
  });

  it('si Notion rechaza editar el comentario, el veredicto distinto se agrega como comentario nuevo (falla, pasa, falla = 3; reintento no repite)', async () => {
    const { pages } = fakeNotion({ editableComments: false });
    const a = build();
    const r = await a.createEpic({ project_key: '', title: 'E', description: '' }, ctx);
    const failed = { labels: [], body: `QA falló\n\n${marker}` };
    const passed = { labels: [], body: `QA aprobado\n\n${marker}` };
    await a.annotate(r.external_id, failed, ctx);
    await a.annotate(r.external_id, passed, ctx);
    await a.annotate(r.external_id, failed, ctx);
    await a.annotate(r.external_id, failed, ctx);
    const texts = textsOf(pages, r.external_id);
    expect(texts).toHaveLength(3);
    expect(texts[0]).toContain('QA falló');
    expect(texts[1]).toContain('QA aprobado');
    expect(texts[2]).toContain('QA falló');
  });

  it('un error del edit fuera de 400/403/404/405 (500) se propaga y no deja un comentario duplicado', async () => {
    const { pages } = fakeNotion({ patchStatus: 500 });
    const a = build();
    const r = await a.createEpic({ project_key: '', title: 'E', description: '' }, ctx);
    await a.annotate(r.external_id, { labels: [], body: `QA falló\n\n${marker}` }, ctx);
    await expect(
      a.annotate(r.external_id, { labels: [], body: `QA aprobado\n\n${marker}` }, ctx),
    ).rejects.toMatchObject({ name: 'NotionUnavailableError' });
    expect(textsOf(pages, r.external_id)).toHaveLength(1);
    expect(textsOf(pages, r.external_id)[0]).toContain('QA falló');
  });

  it('un emoji en el borde de 2000 unidades queda entero en un solo ítem', async () => {
    const { calls } = fakeNotion();
    const a = build();
    const r = await a.createEpic({ project_key: '', title: 'E', description: '' }, ctx);
    await a.annotate(r.external_id, { labels: [], body: `${'x'.repeat(1999)}😀${'y'.repeat(10)}\n${marker}` }, ctx);
    const post = calls.find((c) => c.path === '/v1/comments' && c.method === 'POST')!;
    const items = (post.body.rich_text as Array<{ text: { content: string } }>).map((i) => i.text.content);
    expect(items.every((c) => c.length <= 2000)).toBe(true);
    expect(items.some((c) => c.includes('😀'))).toBe(true);
    expect(items.every((c) => !/[\ud800-\udbff]$/.test(c) && !/^[\udc00-\udfff]/.test(c))).toBe(true);
    expect(items.slice(0, -1).join('')).toBe(`${'x'.repeat(1999)}😀${'y'.repeat(10)}`);
  });

  it('el encabezado de criterios sale de spec.criteria_headings y los criterios de varias líneas no pierden texto', async () => {
    const { pages } = fakeNotion();
    const a = build({ spec: { criteria_headings: ['Acceptance criteria'] } });
    const epic = await a.createEpic({ project_key: '', title: 'E', description: '' }, ctx);
    const story = await a.createStory(
      {
        project_key: '',
        epic_id: epic.external_id,
        title: 'H',
        description: 'Desc',
        acceptance_criteria: ['Primero\ncontinúa acá', 'Segundo'],
      },
      ctx,
    );
    const md = pages.get(story.external_id)!.markdown;
    expect(md).toContain('## Acceptance criteria');
    expect(md).not.toContain('Criterios de aceptación');
    expect(criteriaOf(md, ['Acceptance criteria'])).toEqual(['Primero continúa acá', 'Segundo']);
  });

  it('otro marcador agrega otro comentario; sin marcador, uno por llamada', async () => {
    const { pages } = fakeNotion();
    const a = build();
    const r = await a.createEpic({ project_key: '', title: 'E', description: '' }, ctx);
    await a.annotate(r.external_id, annotation, ctx);
    await a.annotate(
      r.external_id,
      { labels: [], body: `Review\n\n${annotationMarker('review:1')}` },
      ctx,
    );
    await a.annotate(r.external_id, { labels: [], body: 'libre' }, ctx);
    await a.annotate(r.external_id, { labels: [], body: 'libre' }, ctx);
    expect(pages.get(r.external_id)!.comments).toHaveLength(4);
  });

  it('un comentario largo se parte en ítems de <= 2000 caracteres y el marcador va aparte', async () => {
    const { calls } = fakeNotion();
    const a = build();
    const r = await a.createEpic({ project_key: '', title: 'E', description: '' }, ctx);
    await a.annotate(r.external_id, { labels: [], body: `${'x'.repeat(4500)}\n${marker}` }, ctx);
    const post = calls.find((c) => c.path === '/v1/comments' && c.method === 'POST')!;
    const items = post.body.rich_text as Array<{ text: { content: string } }>;
    expect(items.every((i) => i.text.content.length <= 2000)).toBe(true);
    expect(items.at(-1)!.text.content).toBe(marker);
  });

  it('el token y la descripción no salen en logs ni errores de escritura', async () => {
    const logs: NotionLogRecord[] = [];
    fakeNotion();
    const a = build({}, logs);
    const r = await a.createEpic({ project_key: '', title: 'E', description: DESC }, ctx);
    await a.annotate(r.external_id, { labels: ['x'], body: `${DESC} ${marker}` }, ctx);
    const err = await a.transition(r.external_id, 'No existe', ctx).catch((e) => e);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ code: 'validation_error', message: `${DESC} ${TOKEN}` }, 400)),
    );
    const bad = await build({}, logs)
      .createEpic({ project_key: '', title: 'E', description: DESC }, ctx)
      .catch((e) => e);
    const dump = JSON.stringify([err.message, bad.message, logs]);
    expect(dump).not.toContain(TOKEN);
    expect(dump).not.toContain(DESC);
    expect(logs.length).toBeGreaterThan(0);
  });
});
