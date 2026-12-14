import { createHash } from 'node:crypto';
import {
  CapabilityNotSupportedError,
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
import {
  NotionClient,
  NotionInvalidInputError,
  type NotionClientOptions,
} from './notion-client.js';
import {
  NOTION_ID_RE,
  describeProblems,
  parseSchema,
  schemaProblems,
  type NotionSchema,
  type NotionSettings,
  type StatusCategory,
} from './notion-settings.js';

// ---------------------------------------------------------------------------
// Adapter Notion, lectura (RFC task-system-clickup-notion, historia #454)
//
// - getItem / getItems: página + markdown (v2) + hijos por relación. external_id = id de la
//   página en 32 hex (ADR 0001).
// - search: por padre, estado y texto del título, recorriendo todas las páginas de resultados.
//   Devuelve ítems "livianos" (sin descripción, hijos ni links): para el detalle, getItems.
// - Las escrituras (create, transition, comment) llegan en las historias siguientes: hoy
//   `capabilities` sólo declara `read` y esos métodos tiran `CapabilityNotSupportedError`.
// ---------------------------------------------------------------------------

/** Lo que el adapter implementa hoy; se ampliará con crear, transicionar y comentar. */
const IMPLEMENTED: ReadonlySet<TaskSystemCapability> = new Set(['read']);

/** Máximo de ítems leyéndose a la vez en `getItems` (RFC: concurrencia 3). */
export const NOTION_CONCURRENCY = 3;
const SEARCH_PAGE_SIZE = 50;
const MAX_QUERY_PAGES = 100;
/** Condiciones por filtro `or` de la query de hijos. */
const CHILDREN_BATCH = 50;

/** El esquema de la base no tiene las propiedades que el adapter necesita. */
export class NotionSchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotionSchemaError';
  }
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

  constructor(opts: NotionAdapterOptions) {
    const { settings, concurrency, ...clientOpts } = opts;
    this.settings = settings;
    this.client = new NotionClient(clientOpts);
    this.concurrency = concurrency ?? NOTION_CONCURRENCY;
    this.capabilities = new Set(
      (settings.capabilities as TaskSystemCapability[]).filter((c) => IMPLEMENTED.has(c)),
    );
    this.qaComment = settings.qa_comment;
  }

  // -- Esquema ---------------------------------------------------------------

  /** El esquema de la base, leído una vez por instancia (una por tool). */
  schema(): Promise<NotionSchema> {
    this.schemaPromise ??= this.loadSchema();
    return this.schemaPromise;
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

  // -- Escrituras: llegan en las historias siguientes --------------------------

  createEpic(_input: EpicInput, _ctx: TenantCtx): Promise<ExternalRef> {
    return this.unsupported('create', 'createEpic');
  }
  createStory(_input: StoryInput, _ctx: TenantCtx): Promise<ExternalRef> {
    return this.unsupported('create', 'createStory');
  }
  createSubtask(_input: SubtaskInput, _ctx: TenantCtx): Promise<ExternalRef> {
    return this.unsupported('create', 'createSubtask');
  }
  linkChildToParent(_parentId: string, _childId: string, _ctx: TenantCtx): Promise<void> {
    return this.unsupported('create', 'linkChildToParent');
  }
  transition(_id: string, _status: string, _ctx: TenantCtx): Promise<void> {
    return this.unsupported('transition', 'transition');
  }
  annotate(_id: string, _annotation: Annotation, _ctx: TenantCtx): Promise<void> {
    return this.unsupported('comment', 'annotate');
  }

  // -- Internos --------------------------------------------------------------

  private require(capability: TaskSystemCapability, op: string): void {
    if (!supports(this, capability))
      throw new CapabilityNotSupportedError(capability, this.kind, op);
  }

  private unsupported(capability: TaskSystemCapability, op: string): Promise<never> {
    return Promise.reject(new CapabilityNotSupportedError(capability, this.kind, op));
  }

  /** Lee los ítems con sus hijos y los links con la categoría del destino. `ids` ya son 32 hex. */
  private async readItems(ids: string[], _ctx: TenantCtx): Promise<TaskItem[]> {
    const schema = await this.schema();
    const loaded = await mapPool(ids, this.concurrency, async (id) => {
      const [page, md] = await Promise.all([
        this.client.json<NotionPage>('get_page', id, `/v1/pages/${id}`),
        this.client.json<{ markdown?: string }>('get_markdown', id, `/v1/pages/${id}/markdown`),
      ]);
      return { page, markdown: md.markdown ?? '' };
    });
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
        const childId = normalizeNotionId(page.id);
        for (const rel of page.properties?.[parent]?.relation ?? []) {
          const pid = normalizeNotionId(rel.id);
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
        targets.add(normalizeNotionId(rel.id));
      }
    }
    for (const page of pages) {
      const id = normalizeNotionId(page.id);
      if (targets.has(id)) out.set(id, this.statusCategory(page, schema));
    }
    const missing = [...targets].filter((t) => !out.has(t));
    await mapPool(missing, this.concurrency, async (id) => {
      const qs = statusId ? `?filter_properties=${encodeURIComponent(statusId)}` : '';
      const page = await this.client.json<NotionPage>('get_blocker', id, `/v1/pages/${id}${qs}`);
      out.set(id, this.statusCategory(page, schema));
    });
    return out;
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
    for (let n = 0; n < MAX_QUERY_PAGES && pages.length < limit; n++) {
      const body: Record<string, unknown> = {
        page_size: Math.min(SEARCH_PAGE_SIZE, limit),
        ...(filter !== undefined ? { filter } : {}),
        ...(cursor !== undefined ? { start_cursor: cursor } : {}),
      };
      const res = await this.client.json<QueryResult>(
        op,
        key,
        `/v1/data_sources/${this.settings.data_source_id}/query`,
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
    const id = normalizeNotionId(page.id);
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
    const links: TaskLink[] = categories
      ? (props[own.blocked_by]?.relation ?? []).map((rel) => {
          const target = normalizeNotionId(rel.id);
          return {
            type: link.type,
            label: link.label,
            direction: 'inward',
            target,
            target_status_category: categories.get(target) ?? 'todo',
          };
        })
      : [];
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
      ...(parent ? { parent_id: normalizeNotionId(parent.id) } : {}),
      labels: (props[own.labels]?.multi_select ?? []).flatMap((o) => (o.name ? [o.name] : [])),
      components: component ? [component] : [],
      links,
      ...(light ? {} : { children }),
    };
  }
}

/** Corre `fn` sobre `items` con a lo sumo `limit` en vuelo; conserva el orden. */
async function mapPool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return out;
}
