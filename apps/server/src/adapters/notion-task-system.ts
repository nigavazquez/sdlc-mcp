import { createHash } from 'node:crypto';
import {
  CapabilityNotSupportedError,
  findAnnotationMarker,
  type Annotation,
  type EpicInput,
  type ExternalRef,
  type StoryInput,
  type SubtaskInput,
  type TaskItem,
  type TaskLink,
  type TaskQuery,
  type TaskSystemAdapter,
  type TaskSystemCapability,
  type TenantCtx,
} from '@sdlc/adapters-contracts';
import { supports } from './capabilities.js';
import { sameRepo } from '../repos/identity.js';
import {
  NotionClient,
  NotionInvalidInputError,
  NotionResponseError,
  NotionUnavailableError,
  type NotionClientOptions,
} from './notion-client.js';
import {
  NOTION_ID_RE,
  describeProblems,
  parseSchema,
  schemaProblems,
  type NotionSchema,
  type NotionSchemaProblem,
  type NotionSettings,
  type StatusCategory,
} from './notion-settings.js';

// ---------------------------------------------------------------------------
// Adapter Notion: lectura (#454) y escritura (#455) (RFC task-system-clickup-notion)
//
// - getItem / getItems: página + markdown (v2) + hijos por relación. external_id = id de la
//   página en 32 hex (ADR 0001).
// - search: por padre, estado y texto del título, recorriendo todas las páginas de resultados.
//   Devuelve ítems "livianos" (sin descripción, hijos ni links): para el detalle, getItems.
// - createEpic / createStory / createSubtask: POST /pages con `markdown` (v2) para la descripción.
//   PATCH /pages/{id}/markdown NO se usa: la API lo tiene en tres modos (insert_content,
//   update_content y replace_content, este último reemplaza todo); sólo se escribe markdown al
//   crear, así que nunca se pisa el contenido de una página existente.
// - transition: state_map[status] ?? status contra las opciones del esquema; no crea opciones.
// - annotate: suma etiquetas (sin duplicar) y comenta una sola vez por marcador.
// ---------------------------------------------------------------------------

/** Máximo de ítems leyéndose a la vez en `getItems` (RFC: concurrencia 3). */
export const NOTION_CONCURRENCY = 3;
const SEARCH_PAGE_SIZE = 50;
const MAX_QUERY_PAGES = 100;
/** Condiciones por filtro `or` de la query de hijos. */
const CHILDREN_BATCH = 50;
/** Notion acepta hasta 2000 caracteres por ítem de rich_text. */
const RICH_TEXT_MAX = 2000;
const MAX_COMMENT_PAGES = 20;
const CRITERIA_HEADING = 'Criterios de aceptación';

/** El esquema de la base no tiene las propiedades que el adapter necesita. */
export class NotionSchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotionSchemaError';
  }
}

/** La transición pide una opción de estado que la base no tiene. No se crea ninguna. */
export class NotionStatusOptionError extends Error {
  constructor(
    public readonly status: string,
    public readonly valid: string[],
  ) {
    super(
      `La base de Notion no tiene la opción de estado "${status}". Opciones válidas: ` +
        `${valid.map((o) => `"${o}"`).join(', ') || '(ninguna)'}. ` +
        'Agregala en la base o mapeala en task_system.settings.state_map. No se cambió nada.',
    );
    this.name = 'NotionStatusOptionError';
  }
}

/** Id de propiedad para la query string: Notion lo devuelve ya codificado, no se codifica dos veces. */
function propParam(id: string): string {
  try {
    return encodeURIComponent(decodeURIComponent(id));
  } catch {
    return encodeURIComponent(id);
  }
}

/** Id de una página que devolvió Notion (no input del usuario): mismo formato, otro mensaje. */
function notionReturnedId(id: unknown): string {
  if (typeof id !== 'string' || !NOTION_ID_RE.test(id)) {
    throw new NotionResponseError(
      'Notion devolvió un id de página con formato inesperado (se esperaba 32 hex o UUID).',
    );
  }
  return id.replace(/-/g, '').toLowerCase();
}

/** Devuelve el id de una página en 32 hex minúscula, o tira `NotionInvalidInputError`. */
export function normalizeNotionId(id: string): string {
  if (typeof id !== 'string' || !NOTION_ID_RE.test(id)) {
    throw new NotionInvalidInputError(
      'Id de Notion inválido: se espera un id de página (32 hex o UUID). No se hizo ningún request.',
    );
  }
  return id.replace(/-/g, '').toLowerCase();
}

/** sha256 del markdown con fin de línea `\n`, sin espacios finales por línea ni líneas finales. */
export function markdownSha256(markdown: string): string {
  const normalized = markdown
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\n+$/, '');
  return createHash('sha256').update(normalized).digest('hex');
}

export interface NotionAdapterOptions extends NotionClientOptions {
  settings: NotionSettings;
  /** Items leyéndose a la vez; sólo para los tests. */
  concurrency?: number;
}

interface PageProp {
  type?: string;
  title?: Array<{ plain_text?: string }>;
  select?: { name?: string } | null;
  status?: { name?: string } | null;
  relation?: Array<{ id: string }>;
  multi_select?: Array<{ name?: string }>;
}
interface NotionPage {
  id: string;
  url?: string;
  properties?: Record<string, PageProp>;
}
interface QueryResult {
  results?: NotionPage[];
  has_more?: boolean;
  next_cursor?: string | null;
}

export class NotionTaskSystemAdapter implements TaskSystemAdapter {
  readonly kind = 'notion' as const;
  readonly capabilities: ReadonlySet<TaskSystemCapability>;
  /** `settings.qa_comment`: el server comenta el resultado de QA en el ítem. */
  readonly qaComment: boolean;

  private readonly settings: NotionSettings;
  private readonly client: NotionClient;
  private readonly concurrency: number;
  private schemaPromise: Promise<NotionSchema> | undefined;
  /** Páginas que ya devolvió una query de hijos, por id (32 hex). */
  private readonly pageCache = new Map<string, NotionPage>();

  constructor(opts: NotionAdapterOptions) {
    const { settings, concurrency, ...clientOpts } = opts;
    this.settings = settings;
    this.client = new NotionClient(clientOpts);
    this.concurrency = concurrency ?? NOTION_CONCURRENCY;
    this.capabilities = new Set(settings.capabilities as TaskSystemCapability[]);
    this.qaComment = settings.qa_comment;
  }

  // -- Esquema ---------------------------------------------------------------

  /** El esquema de la base, leído una vez por instancia (una por tool). */
  schema(): Promise<NotionSchema> {
    this.schemaPromise ??= this.loadSchema();
    return this.schemaPromise;
  }

  /**
   * Diagnóstico para `integrations check`: lee la base y devuelve cada propiedad que falta o es
   * de otro tipo, y cada opción de `state_map` que la base no tiene. No tira por problemas del
   * esquema (los reporta); sí tira `NotionUnavailableError` si la base no se puede leer (404:
   * no está compartida con la integración o el id está mal; 401: token inválido).
   */
  async inspect(): Promise<{
    problems: NotionSchemaProblem[];
    missingStates: Array<{ state: string; option: string }>;
    /** `forbidden`: la integración no tiene las capabilities de comentarios (403). `unknown`: no se pudo probar. */
    comments: 'ok' | 'forbidden' | 'unknown';
  }> {
    const raw = await this.client.json<Parameters<typeof parseSchema>[0]>(
      'get_schema',
      this.settings.data_source_id,
      `/v1/data_sources/${this.settings.data_source_id}`,
    );
    const schema = parseSchema(raw);
    const hasStatus = schema.types.get(this.settings.properties.status) === 'status';
    const missingStates = hasStatus
      ? Object.entries(this.settings.state_map)
          .filter(([, option]) => !schema.statusOptions.includes(option))
          .map(([state, option]) => ({ state, option }))
      : [];
    return {
      problems: schemaProblems(schema, this.settings),
      missingStates,
      comments: this.settings.capabilities.includes('comment') ? await this.probeComments() : 'unknown',
    };
  }

  /** Lista los comentarios de una página de la base: 403 = faltan "Read comments"/"Insert comments". */
  private async probeComments(): Promise<'ok' | 'forbidden' | 'unknown'> {
    try {
      const res = await this.client.json<QueryResult>(
        'probe_page',
        this.settings.data_source_id,
        `/v1/data_sources/${this.settings.data_source_id}/query`,
        'POST',
        { page_size: 1 },
      );
      const first = res.results?.[0];
      if (!first) return 'unknown';
      const id = notionReturnedId(first.id);
      await this.client.json('probe_comments', id, `/v1/comments?block_id=${id}&page_size=1`);
      return 'ok';
    } catch (err) {
      return (err as { status?: unknown }).status === 403 ? 'forbidden' : 'unknown';
    }
  }

  private async loadSchema(): Promise<NotionSchema> {
    const raw = await this.client.json<Parameters<typeof parseSchema>[0]>(
      'get_schema',
      this.settings.data_source_id,
      `/v1/data_sources/${this.settings.data_source_id}`,
    );
    const schema = parseSchema(raw);
    const problems = schemaProblems(schema, this.settings);
    if (problems.length > 0) {
      throw new NotionSchemaError(
        `La base de Notion no tiene el esquema esperado: ${describeProblems(problems)}. ` +
          'Corregí las propiedades de la base o task_system.settings.properties.',
      );
    }
    return schema;
  }

  // -- Lecturas --------------------------------------------------------------

  async getItem(id: string, ctx: TenantCtx): Promise<TaskItem> {
    this.require('read', 'getItem');
    const [item] = await this.readItems([normalizeNotionId(id)], ctx);
    return item!;
  }

  /** Falla si algún id no existe (igual que `getItemsOneByOne`); respeta el orden pedido. */
  async getItems(ids: string[], ctx: TenantCtx): Promise<TaskItem[]> {
    this.require('read', 'getItems');
    return this.readItems(ids.map(normalizeNotionId), ctx);
  }

  async search(query: TaskQuery, _ctx: TenantCtx): Promise<TaskItem[]> {
    this.require('read', 'search');
    const schema = await this.schema();
    const p = this.settings.properties;
    const and: unknown[] = [];
    if (query.parent_id !== undefined) {
      and.push({
        property: p.parent,
        relation: { contains: normalizeNotionId(query.parent_id) },
      });
    }
    if (query.status !== undefined)
      and.push({ property: p.status, status: { equals: query.status } });
    if (query.text !== undefined) and.push({ property: p.title, title: { contains: query.text } });
    const limit = query.limit !== undefined ? Math.max(query.limit, 1) : Infinity;
    const pages = await this.queryAll(
      'search',
      this.settings.data_source_id,
      and.length === 0 ? undefined : and.length === 1 ? and[0] : { and },
      limit,
    );
    return pages.map((page) => this.toItem(page, schema));
  }

  // -- Escrituras --------------------------------------------------------------

  async createEpic(input: EpicInput, _ctx: TenantCtx): Promise<ExternalRef> {
    this.require('create', 'createEpic');
    return this.createPage('create_epic', 'epic', {
      title: input.title,
      markdown: input.description,
      ...(input.labels ? { labels: input.labels } : {}),
    });
  }

  async createStory(input: StoryInput, _ctx: TenantCtx): Promise<ExternalRef> {
    this.require('create', 'createStory');
    return this.createPage('create_story', 'story', {
      title: input.title,
      markdown: withCriteria(
        input.description,
        input.acceptance_criteria,
        this.settings.spec?.criteria_headings?.[0] ?? CRITERIA_HEADING,
      ),
      parent: normalizeNotionId(input.epic_id),
      ...(input.labels ? { labels: input.labels } : {}),
      ...(input.estimate !== undefined ? { estimate: input.estimate } : {}),
      ...(input.component ? { component: this.componentName(input.component) } : {}),
    });
  }

  /** Clave de `component_map` cuyo repo coincide (la del propio nombre si coincide; si no, la primera); sin ninguna, el nombre. */
  private componentName(c: { name: string; repo: string }): string {
    const map = this.settings.component_map ?? {};
    const own = map[c.name];
    if (own && sameRepo(own.repo, c.repo)) return c.name;
    const key = Object.entries(map).find(([, t]) => sameRepo(t.repo, c.repo))?.[0];
    return key ?? c.name;
  }

  async createSubtask(input: SubtaskInput, _ctx: TenantCtx): Promise<ExternalRef> {
    this.require('create', 'createSubtask');
    return this.createPage('create_subtask', 'subtask', {
      title: input.title,
      markdown: input.description ?? '',
      parent: normalizeNotionId(input.parent_story_id),
    });
  }

  async linkChildToParent(parentId: string, childId: string, _ctx: TenantCtx): Promise<void> {
    this.require('create', 'linkChildToParent');
    const parent = normalizeNotionId(parentId);
    const child = normalizeNotionId(childId);
    await this.client.json('link_parent', child, `/v1/pages/${child}`, 'PATCH', {
      properties: { [this.settings.properties.parent]: { relation: [{ id: parent }] } },
    });
  }

  async transition(id: string, status: string, _ctx: TenantCtx): Promise<void> {
    this.require('transition', 'transition');
    const page = normalizeNotionId(id);
    const schema = await this.schema();
    const target = this.settings.state_map[status] ?? status;
    if (!schema.statusOptions.includes(target)) {
      throw new NotionStatusOptionError(target, schema.statusOptions);
    }
    await this.client.json('transition', page, `/v1/pages/${page}`, 'PATCH', {
      properties: { [this.settings.properties.status]: { status: { name: target } } },
    });
  }

  async annotate(id: string, annotation: Annotation, _ctx: TenantCtx): Promise<void> {
    this.require('comment', 'annotate');
    const page = normalizeNotionId(id);
    // Las etiquetas se suman aunque no haya texto que comentar.
    await this.addLabels(page, annotation.labels);
    if (!annotation.body) return;
    const marker = findAnnotationMarker(annotation.body);
    const rich_text = commentRichText(annotation.body, marker);
    if (marker) {
      // El comentario vigente de un marcador es el último. Un reintento igual al último no hace
      // nada; un veredicto distinto lo actualiza (Notion acepta PATCH /v1/comments/{id}, probado
      // contra la base real el 2026-12-14, Notion-Version 2026-12-01). Un veredicto igual a uno
      // anterior que no es el último (falla, pasa, vuelve a fallar con el mismo texto) también
      // se publica. Si el edit se rechaza (400/403/404/405), se agrega un comentario nuevo.
      // Si no se pudo ubicar el último (id ausente o más de MAX_COMMENT_PAGES páginas), no se edita
      // a ciegas: se agrega uno nuevo.
      const last = await this.lastComment(page, marker);
      const visible = visibleBody(annotation.body, marker);
      if (last && last.visible === visible) return;
      if (last?.id && (await this.editComment(page, last.id, rich_text))) return;
    }
    await this.client.json('add_comment', page, '/v1/comments', 'POST', {
      parent: { page_id: page },
      rich_text,
    });
  }

  // -- Internos --------------------------------------------------------------

  private require(capability: TaskSystemCapability, op: string): void {
    if (capability !== 'read') this.pageCache.clear(); // una escritura invalida lo leído
    if (!supports(this, capability))
      throw new CapabilityNotSupportedError(capability, this.kind, op);
  }

  private async createPage(
    op: string,
    type: 'epic' | 'story' | 'subtask',
    f: {
      title: string;
      markdown: string;
      parent?: string;
      labels?: string[];
      estimate?: number;
      component?: string;
    },
  ): Promise<ExternalRef> {
    await this.schema(); // falla antes de escribir si la base no tiene las propiedades
    const p = this.settings.properties;
    const properties: Record<string, unknown> = {
      [p.title]: { title: [{ text: { content: f.title } }] },
      [p.type]: { select: { name: this.settings.type_values[type] } },
    };
    if (f.parent !== undefined) properties[p.parent] = { relation: [{ id: f.parent }] };
    if (f.labels && f.labels.length > 0)
      properties[p.labels] = { multi_select: f.labels.map((name) => ({ name })) };
    if (f.estimate !== undefined && p.estimate) properties[p.estimate] = { number: f.estimate };
    if (f.component !== undefined) properties[p.component] = { select: { name: f.component } };
    const page = await this.client.json<NotionPage>(
      op,
      this.settings.data_source_id,
      '/v1/pages',
      'POST',
      {
        parent: { type: 'data_source_id', data_source_id: this.settings.data_source_id },
        properties,
        ...(f.markdown.trim() !== '' ? { markdown: f.markdown, markdown_version: 'v2' } : {}),
      },
    );
    const external_id = notionReturnedId(page.id);
    return { external_id, url: page.url ?? `https://www.notion.so/${external_id}` };
  }

  /** Suma etiquetas a las que ya tiene la página (multi_select acepta opciones nuevas). */
  private async addLabels(page: string, wanted: string[]): Promise<void> {
    const labels = [...new Set(wanted.filter((l) => l !== ''))];
    if (labels.length === 0) return;
    const schema = await this.schema();
    const prop = this.settings.properties.labels;
    const id = schema.ids.get(prop);
    const current = await this.client.json<NotionPage>(
      'get_labels',
      page,
      `/v1/pages/${page}${id ? `?filter_properties=${propParam(id)}` : ''}`,
    );
    const have = (current.properties?.[prop]?.multi_select ?? []).flatMap((o) =>
      o.name ? [o.name] : [],
    );
    const add = labels.filter((l) => !have.includes(l));
    if (add.length === 0) return;
    await this.client.json('add_labels', page, `/v1/pages/${page}`, 'PATCH', {
      properties: { [prop]: { multi_select: [...have, ...add].map((name) => ({ name })) } },
    });
  }

  /** Edita un comentario. `false` si Notion rechaza el edit (el caller agrega uno nuevo). */
  private async editComment(page: string, commentId: string, rich_text: unknown[]): Promise<boolean> {
    try {
      await this.client.json('edit_comment', page, `/v1/comments/${commentId}`, 'PATCH', { rich_text });
      return true;
    } catch (err) {
      if (err instanceof NotionUnavailableError && [400, 403, 404, 405].includes(err.status as number)) {
        return false;
      }
      throw err;
    }
  }

  /** El último comentario de la página con el marcador (el vigente), con su texto visible. Recorre todas las páginas. */
  private async lastComment(
    page: string,
    marker: string,
  ): Promise<{ id: string | undefined; visible: string } | undefined> {
    let found: { id: string | undefined; visible: string } | undefined;
    let cursor: string | undefined;
    for (let n = 0; n < MAX_COMMENT_PAGES; n++) {
      const qs = `block_id=${page}&page_size=100${cursor ? `&start_cursor=${encodeURIComponent(cursor)}` : ''}`;
      const res = await this.client.json<{
        results?: Array<{ id?: string; rich_text?: Array<{ plain_text?: string }> }>;
        has_more?: boolean;
        next_cursor?: string | null;
      }>('list_comments', page, `/v1/comments?${qs}`);
      for (const c of res.results ?? []) {
        const text = (c.rich_text ?? []).map((t) => t.plain_text ?? '').join('');
        if (findAnnotationMarker(text) === marker) {
          found = { id: c.id, visible: visibleBody(text, marker) };
        }
      }
      if (!res.has_more || !res.next_cursor) return found;
      cursor = res.next_cursor;
    }
    return undefined; // más páginas de las que se recorren: el último no es confiable
  }

  /** Lee los ítems con sus hijos y los links con la categoría del destino. `ids` ya son 32 hex. */
  private async readItems(ids: string[], _ctx: TenantCtx): Promise<TaskItem[]> {
    const schema = await this.schema();
    // Página y markdown de cada ítem son dos tareas del mismo pool: nunca hay más de
    // `concurrency` requests en vuelo (RFC: 3).
    // Los hijos que ya vinieron en la query de hijos (con las propiedades que lee toItem, ver
    // wantedProperties) no
    // se vuelven a pedir: leer un ancla con 50 hijos ahorra 50 requests. El caché vive en esta
    // instancia (una por tool), no entre tools.
    const tasks = ids.flatMap((id) => [
      ...(this.pageCache.has(id) ? [] : [{ id, kind: 'page' as const }]),
      { id, kind: 'markdown' as const },
    ]);
    const fetched = await mapPool<(typeof tasks)[number], unknown>(tasks, this.concurrency, (t) =>
      t.kind === 'page'
        ? this.client.json<NotionPage>('get_page', t.id, `/v1/pages/${t.id}`)
        : this.client.json<{ markdown?: string }>(
            'get_markdown',
            t.id,
            `/v1/pages/${t.id}/markdown`,
          ),
    );
    const fetchedPage = new Map<string, NotionPage>();
    const fetchedMd = new Map<string, string>();
    tasks.forEach((t, i) => {
      if (t.kind === 'page') fetchedPage.set(t.id, fetched[i] as NotionPage);
      else fetchedMd.set(t.id, (fetched[i] as { markdown?: string }).markdown ?? '');
    });
    const loaded = ids.map((id) => ({
      page: (fetchedPage.get(id) ?? this.pageCache.get(id))!,
      markdown: fetchedMd.get(id) ?? '',
    }));
    const children = await this.childrenOf(ids);
    const categories = await this.blockerCategories(
      loaded.map((l) => l.page),
      schema,
    );
    return loaded.map(({ page, markdown }, i) =>
      this.toItem(page, schema, { markdown, children: children.get(ids[i]!) ?? [], categories }),
    );
  }

  /** Hijos por relación de todos los ids, en pocas queries (un `or` por lote). */
  private async childrenOf(ids: string[]): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>();
    const parent = this.settings.properties.parent;
    for (let i = 0; i < ids.length; i += CHILDREN_BATCH) {
      const chunk = ids.slice(i, i + CHILDREN_BATCH);
      const conds = chunk.map((id) => ({ property: parent, relation: { contains: id } }));
      const pages = await this.queryAll(
        'get_children',
        chunk[0]!,
        conds.length === 1 ? conds[0] : { or: conds },
        Infinity,
      );
      for (const page of pages) {
        const childId = notionReturnedId(page.id);
        this.pageCache.set(childId, page);
        for (const rel of page.properties?.[parent]?.relation ?? []) {
          const pid = notionReturnedId(rel.id);
          if (!chunk.includes(pid)) continue;
          out.set(pid, [...(out.get(pid) ?? []), childId]);
        }
      }
    }
    return out;
  }

  /** Categoría de estado de cada ítem que bloquea a los leídos (una lectura por bloqueo). */
  private async blockerCategories(
    pages: NotionPage[],
    schema: NotionSchema,
  ): Promise<Map<string, StatusCategory>> {
    const own = this.settings.properties;
    const out = new Map<string, StatusCategory>();
    const statusId = schema.ids.get(own.status);
    const targets = new Set<string>();
    for (const page of pages) {
      for (const rel of page.properties?.[own.blocked_by]?.relation ?? []) {
        targets.add(notionReturnedId(rel.id));
      }
    }
    for (const page of pages) {
      const id = notionReturnedId(page.id);
      if (targets.has(id)) out.set(id, this.statusCategory(page, schema));
    }
    const missing = [...targets].filter((t) => !out.has(t));
    await mapPool(missing, this.concurrency, async (id) => {
      const qs = statusId ? `?filter_properties=${propParam(statusId)}` : '';
      const page = await this.client.json<NotionPage>('get_blocker', id, `/v1/pages/${id}${qs}`);
      out.set(id, this.statusCategory(page, schema));
    });
    return out;
  }

  /** Las propiedades que lee `toItem`: las únicas que piden las queries (`filter_properties[]`). */
  private wantedProperties(): Array<string | undefined> {
    const p = this.settings.properties;
    return [p.title, p.type, p.status, p.parent, p.component, p.blocked_by, p.labels, p.estimate];
  }

  /** Recorre todas las páginas de resultados de una query (hasta `limit` ítems). */
  private async queryAll(
    op: string,
    key: string,
    filter: unknown,
    limit: number,
  ): Promise<NotionPage[]> {
    const pages: NotionPage[] = [];
    let cursor: string | undefined;
    // POST /query devuelve sólo la propiedad title salvo que se pidan las demás con
    // filter_properties[] (ids del esquema): sin esto no hay padre, tipo, estado ni etiquetas.
    const schema = await this.schema();
    const qs = this.wantedProperties()
      .flatMap((name) => {
        const id = name === undefined ? undefined : schema.ids.get(name);
        return id === undefined ? [] : [`filter_properties[]=${propParam(id)}`];
      })
      .join('&');
    for (let n = 0; n < MAX_QUERY_PAGES && pages.length < limit; n++) {
      const body: Record<string, unknown> = {
        page_size: Math.min(SEARCH_PAGE_SIZE, limit),
        ...(filter !== undefined ? { filter } : {}),
        ...(cursor !== undefined ? { start_cursor: cursor } : {}),
      };
      const res = await this.client.json<QueryResult>(
        op,
        key,
        `/v1/data_sources/${this.settings.data_source_id}/query${qs ? `?${qs}` : ''}`,
        'POST',
        body,
      );
      pages.push(...(res.results ?? []));
      if (!res.has_more || !res.next_cursor) break;
      cursor = res.next_cursor;
    }
    return pages.slice(0, limit);
  }

  private statusCategory(page: NotionPage, schema: NotionSchema): StatusCategory {
    const name = page.properties?.[this.settings.properties.status]?.status?.name;
    return (name !== undefined ? schema.statusCategory.get(name) : undefined) ?? 'todo';
  }

  private toItem(
    page: NotionPage,
    schema: NotionSchema,
    detail?: { markdown: string; children: string[]; categories: Map<string, StatusCategory> },
  ): TaskItem {
    const markdown = detail?.markdown ?? '';
    const categories = detail?.categories;
    const children = detail?.children ?? [];
    const own = this.settings.properties;
    const props = page.properties ?? {};
    const id = notionReturnedId(page.id);
    const typeName = props[own.type]?.select?.name;
    const tv = this.settings.type_values;
    const type: TaskItem['type'] =
      typeName === undefined
        ? 'task'
        : typeName === tv.epic
          ? 'epic'
          : typeName === tv.story
            ? 'story'
            : typeName === tv.subtask
              ? 'subtask'
              : 'task';
    const parent = props[own.parent]?.relation?.[0];
    const component = props[own.component]?.select?.name;
    const link = this.settings.blocked_by_link;
    const links: TaskLink[] | undefined = categories
      ? (props[own.blocked_by]?.relation ?? []).map((rel) => {
          const target = notionReturnedId(rel.id);
          return {
            type: link.type,
            label: link.label,
            direction: 'inward',
            target,
            target_status_category: categories.get(target) ?? 'todo',
          };
        })
      : undefined;
    const light = categories === undefined;
    return {
      external_id: id,
      url: page.url ?? `https://www.notion.so/${id}`,
      title: (props[own.title]?.title ?? []).map((t) => t.plain_text ?? '').join(''),
      description: markdown,
      ...(light
        ? {}
        : { description_markdown: markdown, description_sha256: markdownSha256(markdown) }),
      status: props[own.status]?.status?.name ?? '',
      status_category: this.statusCategory(page, schema),
      type,
      ...(parent ? { parent_id: notionReturnedId(parent.id) } : {}),
      labels: (props[own.labels]?.multi_select ?? []).flatMap((o) => (o.name ? [o.name] : [])),
      components: component ? [component] : [],
      // Sin `links` (ítem liviano de search): `[]` se leería como "sin bloqueos".
      ...(links ? { links } : {}),
      ...(light ? {} : { children }),
    };
  }
}

/**
 * Corre `fn` sobre `items` con a lo sumo `limit` en vuelo; conserva el orden. Si una falla, no
 * arranca las que faltan y devuelve ese primer error.
 */
async function mapPool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        out[i] = await fn(items[i]!);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  });
  await Promise.all(workers);
  return out;
}

/** Descripción + sección de criterios como lista (una línea por criterio), para `criteriaOf`. */
function withCriteria(description: string, criteria: string[], heading: string): string {
  // Un criterio por ítem de lista, en una línea: `criteriaOf` lee sólo la primera línea de cada
  // ítem, así que las líneas de un criterio de varias líneas se unen con espacio para no perder texto.
  const items = criteria.map((c) => c.replace(/\s*\n\s*/g, ' ').trim()).filter((c) => c !== '');
  if (items.length === 0) return description;
  const head = description.trim() === '' ? '' : `${description.trimEnd()}\n\n`;
  return `${head}## ${heading}\n\n${items.map((c) => `- ${c}`).join('\n')}\n`;
}

/** El texto del comentario sin el marcador, sin espacios de más: lo que se compara entre reintentos. */
function visibleBody(body: string, marker: string): string {
  return body.split(marker).join('').trim();
}

/** Parte `text` en trozos de hasta `max` unidades UTF-16 sin separar un par sustituto. */
function chunkText(text: string, max: number): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    let end = Math.min(i + max, text.length);
    if (end < text.length) {
      const c = text.charCodeAt(end - 1);
      if (c >= 0xd800 && c <= 0xdbff) end--; // el par quedaría partido: el alto va al ítem siguiente
    }
    out.push(text.slice(i, end));
    i = end;
  }
  return out;
}

/** rich_text del comentario en ítems de <= 2000 unidades; el marcador va aparte, en gris. */
function commentRichText(body: string, marker: string | undefined): unknown[] {
  const visible = marker ? visibleBody(body, marker) : body.trim();
  const out: unknown[] = chunkText(visible, RICH_TEXT_MAX).map((content) => ({ text: { content } }));
  if (marker) {
    for (const content of chunkText(marker, RICH_TEXT_MAX)) {
      out.push({ text: { content }, annotations: { color: 'gray' } });
    }
  }
  return out;
}
