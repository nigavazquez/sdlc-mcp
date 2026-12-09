import { z } from 'zod';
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
import { adfSha256, adfToMarkdown } from './jira-adf.js';
import { markdownToAdf } from './jira-markdown-adf.js';
import { otelJiraMetrics, type JiraMetrics } from './jira-metrics.js';

// ---------------------------------------------------------------------------
// Adapter Jira Cloud de sólo lectura (RFC jira-y-flujo-configurable)
//
// - Lee con REST v3: GET /issue/{key} y POST /search/jql (hasta 50 claves por llamada).
// - Basic con `email:api_token`; el secreto se resuelve en cada request y nunca se loguea.
// - `getItems` consulta en lote: puede omitir las claves que no existen (quien llama compara
//   por `external_id`).
// - Las capacidades `create` y `transition` no se implementan en esta entrega: los métodos
//   de escritura tiran `CapabilityNotSupportedError`. La única escritura es `comment`.
// ---------------------------------------------------------------------------

export const JIRA_KEY_RE = /^[A-Z][A-Z0-9_]+-\d+$/;
const JIRA_PROJECT_RE = /^[A-Z][A-Z0-9_]+$/;
const SITE_RE =
  /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*\.atlassian\.net$/i;

export const JIRA_TIMEOUT_MS = 4000;
const MAX_RETRY_AFTER_S = 2;
const BATCH_SIZE = 50;
const MAX_COMMENT_PAGES = 50;
const MAX_PROPERTY_LOOKUPS = 100;
const MARKER_PROPERTY = 'sdlc-annotation';
const FIELDS = [
  'summary',
  'description',
  'status',
  'components',
  'issuelinks',
  'subtasks',
  'parent',
  'issuetype',
  'project',
  'labels',
  'updated',
];

/** Jira no respondió bien: timeout, red, o cualquier status que no sea 2xx (salvo el 429 reintentado). */
export class JiraUnavailableError extends Error {
  constructor(
    public readonly status: number | 'timeout' | 'network_error',
    public readonly key: string,
    detail?: string,
  ) {
    super(
      `Jira no disponible (status ${status}) leyendo ${key}${detail ? `: ${detail}` : ''}. ` +
        (typeof status === 'number' && status < 500 && status !== 429
          ? 'Revisá el site, el secret_ref y el permiso "Browse projects" (el error no es transitorio).'
          : 'Reintentá en unos minutos; si sigue, revisá el site, el secret_ref y el permiso "Browse projects".'),
    );
    this.name = 'JiraUnavailableError';
  }
}

/** Una clave o un site que no pasan la validación: se rechazan antes de hacer el request. */
export class JiraInvalidInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JiraInvalidInputError';
  }
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

const ComponentTarget = z.object({
  repo: z.string().min(1),
  base_branch: z.string().min(1),
  kind: z.enum(['app', 'infra']).optional(),
});

export const JiraSettings = z.object({
  site: z
    .string()
    .refine(isJiraSite, 'un host *.atlassian.net sin esquema ni path (empresa.atlassian.net)'),
  project_key: z.string().regex(JIRA_PROJECT_RE, 'una clave de proyecto en mayúsculas (PRJ)'),
  capabilities: z
    .array(z.enum(['read', 'comment']))
    .min(1)
    .refine((c) => c.includes('read'), 'debe incluir read')
    .default(['read']),
  children: z
    .object({
      subtasks: z.boolean().default(true),
      link_types: z.array(z.string().min(1)).default(['Relates', 'Blocks']),
    })
    .default({}),
  blocked_by_link: z
    .object({ type: z.string().min(1), label: z.string().min(1) })
    .default({ type: 'Blocks', label: 'is blocked by' }),
  component_map: z.record(ComponentTarget).optional(),
  /** Campo que guarda el "Component": el estándar `components` o un campo custom (`customfield_10334`). */
  component_field: z
    .string()
    .regex(
      /^(components|customfield_\d+)$/,
      "'components' o 'customfield_' seguido de dígitos (customfield_10334)",
    )
    .default('components'),
  spec: z
    .object({
      scope_headings: z.array(z.string()).optional(),
      criteria_headings: z.array(z.string()).optional(),
      pending_marker: z.string().optional(),
    })
    .optional(),
  qa_comment: z.boolean().default(false),
});
export type JiraSettings = z.infer<typeof JiraSettings>;

export function isJiraSite(site: string): boolean {
  return SITE_RE.test(site);
}

export interface JiraSettingsError {
  path: string;
  allowed: string;
  message: string;
}

/**
 * Valida los settings de Jira al guardar la config (los usa `validateIntegrationConfig`).
 * Rechaza `create` y `transition` en `capabilities` y `qa_comment` sin `comment`.
 */
export function validateJiraSettings(settings: Record<string, unknown>): JiraSettingsError[] {
  const errors: JiraSettingsError[] = [];
  const caps = settings.capabilities;
  if (Array.isArray(caps)) {
    for (const c of caps) {
      if (c === 'create' || c === 'transition') {
        errors.push({
          path: 'task_system.settings.capabilities',
          allowed: 'read | comment',
          message: `task_system.settings.capabilities: "${c}" no se admite con Jira en esta entrega. Valor permitido: read | comment.`,
        });
      }
    }
  }
  const parsed = JiraSettings.safeParse(settings);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const path = ['task_system', 'settings', ...issue.path].join('.');
      if (errors.some((e) => e.path === path)) continue;
      errors.push({
        path,
        allowed: issue.message,
        message: `${path}: se esperaba ${issue.message}.`,
      });
    }
  } else if (parsed.data.qa_comment && !parsed.data.capabilities.includes('comment')) {
    errors.push({
      path: 'task_system.settings.qa_comment',
      allowed: 'false, o capabilities con "comment"',
      message:
        'task_system.settings.qa_comment: exige que capabilities incluya "comment". Valor permitido: false, o capabilities con "comment".',
    });
  }
  return errors;
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

export interface JiraLogRecord {
  evt: 'jira.request';
  tenant_id?: string;
  workspace_id?: string;
  flow_id?: string;
  external_id: string;
  host: string;
  op: string;
  status: string;
  ms: number;
}

export interface JiraAdapterOptions {
  /** `email:api_token`. */
  credential: string;
  settings: JiraSettings;
  metrics?: JiraMetrics;
  /** Un registro por request: host, operación, status y latencia. Nunca credenciales ni descripciones. */
  log?: (record: JiraLogRecord) => void;
  /**
   * Logger estilo pino (`info(obj, msg)`). Sin `log` ni `logger` el adapter no escribe nada:
   * en el server stdio stdout es el canal MCP y cualquier línea suelta corrompe el JSON-RPC.
   */
  logger?: { info(obj: Record<string, unknown>, msg?: string): void };
  /** Identifica el flow en cada registro (el ctx del adapter no lo trae). */
  logContext?: { tenant_id: string; workspace_id: string; flow_id: string };
  /** Para los tests: espera del reintento por 429. */
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
}

interface JiraIssue {
  key: string;
  fields?: {
    summary?: string;
    description?: unknown;
    status?: { name?: string; statusCategory?: { key?: string } };
    components?: Array<{ name: string }>;
    [custom: `customfield_${number}`]: unknown;
    issuelinks?: Array<{
      type?: { name?: string; inward?: string; outward?: string };
      inwardIssue?: JiraLinkedIssue;
      outwardIssue?: JiraLinkedIssue;
    }>;
    subtasks?: Array<{ key: string }>;
    parent?: { key: string };
    issuetype?: { name?: string; subtask?: boolean };
    project?: { key?: string };
    labels?: string[];
  };
}
interface JiraLinkedIssue {
  key: string;
  fields?: { status?: { statusCategory?: { key?: string } } };
}

function category(key: string | undefined): 'todo' | 'in_progress' | 'done' {
  if (key === 'done') return 'done';
  if (key === 'indeterminate') return 'in_progress';
  return 'todo';
}

function assertKey(key: string): void {
  if (!JIRA_KEY_RE.test(key)) {
    throw new JiraInvalidInputError(
      `Clave de Jira inválida: debe cumplir ${JIRA_KEY_RE.source}. No se hizo ningún request.`,
    );
  }
}

export class JiraTaskSystemAdapter implements TaskSystemAdapter {
  readonly kind = 'jira' as const;
  readonly capabilities: ReadonlySet<TaskSystemCapability>;
  /** `settings.qa_comment`: el server comenta el resultado de QA en el ticket (RFC, "QA publicado en Jira"). */
  readonly qaComment: boolean;

  private readonly base: string;
  private readonly host: string;
  private readonly settings: JiraSettings;
  private readonly credential: string;
  private readonly metrics: JiraMetrics;
  private readonly log: (record: JiraLogRecord) => void;
  private readonly logContext: Partial<NonNullable<JiraAdapterOptions['logContext']>>;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;

  constructor(opts: JiraAdapterOptions) {
    if (!opts.credential) throw new Error('jira adapter: missing credential (secret_ref)');
    if (!isJiraSite(opts.settings.site)) {
      throw new JiraInvalidInputError(
        `jira adapter: site "${opts.settings.site}" no es un host *.atlassian.net. No se hizo ningún request.`,
      );
    }
    this.settings = opts.settings;
    this.credential = opts.credential;
    this.host = opts.settings.site.toLowerCase();
    this.base = `https://${this.host}`;
    this.capabilities = new Set(opts.settings.capabilities as TaskSystemCapability[]);
    this.qaComment = opts.settings.qa_comment;
    this.metrics = opts.metrics ?? otelJiraMetrics;
    const logger = opts.logger;
    this.logContext = opts.logContext ?? {};
    this.log = opts.log ?? (logger ? (r) => logger.info({ ...r }, 'jira.request') : () => {});
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.timeoutMs = opts.timeoutMs ?? JIRA_TIMEOUT_MS;
  }

  // -- Lecturas --------------------------------------------------------------

  async getItem(id: string, _ctx: TenantCtx): Promise<TaskItem> {
    this.require('read', 'getItem');
    assertKey(id);
    const res = await this.request(
      'get_issue',
      id,
      `/rest/api/3/issue/${id}?fields=${this.fields().join(',')}`,
    );
    return this.toItem(await this.readJson<JiraIssue>(res, id));
  }

  async getItems(ids: string[], _ctx: TenantCtx): Promise<TaskItem[]> {
    this.require('read', 'getItems');
    ids.forEach(assertKey);
    const found = new Map<string, TaskItem>();
    for (let i = 0; i < ids.length; i += BATCH_SIZE) {
      const chunk = ids.slice(i, i + BATCH_SIZE);
      let items: TaskItem[];
      try {
        items = await this.searchJql(
          'get_issues',
          `key in (${chunk.join(',')})`,
          chunk.length,
          chunk.join(','),
        );
      } catch (err) {
        // Jira Cloud responde 400 si alguna clave no existe o no se ve: se lee de a una y se omiten esas.
        if (!(err instanceof JiraUnavailableError) || err.status !== 400) throw err;
        items = [];
        for (const key of chunk) {
          try {
            const res = await this.request(
              'get_issue',
              key,
              `/rest/api/3/issue/${key}?fields=${this.fields().join(',')}`,
            );
            items.push(this.toItem(await this.readJson<JiraIssue>(res, key)));
          } catch (e) {
            if (e instanceof JiraUnavailableError && (e.status === 400 || e.status === 404))
              continue;
            throw e;
          }
        }
      }
      for (const item of items) found.set(item.external_id, item);
    }
    // Sólo vuelven los que existen, en el orden pedido.
    return ids.flatMap((id) => (found.has(id) ? [found.get(id)!] : []));
  }

  /** Sólo por proyecto y/o padre: ningún texto libre llega al JQL. */
  async search(query: TaskQuery, _ctx: TenantCtx): Promise<TaskItem[]> {
    this.require('read', 'search');
    if (query.text !== undefined || query.status !== undefined) {
      throw new JiraInvalidInputError(
        'jira adapter: search sólo admite project_key y parent_id (sin texto libre).',
      );
    }
    const clauses: string[] = [];
    const project = query.project_key ?? this.settings.project_key;
    if (!JIRA_PROJECT_RE.test(project))
      throw new JiraInvalidInputError('jira adapter: project_key inválido.');
    clauses.push(`project = ${project}`);
    if (query.parent_id !== undefined) {
      assertKey(query.parent_id);
      clauses.push(`parent = ${query.parent_id}`);
    }
    const limit = Math.min(Math.max(query.limit ?? BATCH_SIZE, 1), BATCH_SIZE);
    return this.searchJql('search', clauses.join(' AND '), limit, project);
  }

  // -- Escrituras: sólo `comment` --------------------------------------------

  async annotate(id: string, annotation: Annotation, _ctx: TenantCtx): Promise<void> {
    this.require('comment', 'annotate');
    assertKey(id);
    if (!annotation.body) return;
    const marker = findAnnotationMarker(annotation.body);
    // El marcador no se ve en el comentario: viaja como propiedad del comentario.
    const visible = marker ? annotation.body.split(marker).join('') : annotation.body;
    const payload: Record<string, unknown> = {
      body: markdownToAdf(visible),
      ...(marker ? { properties: [{ key: MARKER_PROPERTY, value: { marker } }] } : {}),
    };
    if (marker) {
      const existing = await this.findCommentByMarker(id, marker);
      if (existing) {
        // notifyUsers=false: reenviar el mismo QA no vuelve a avisarle a los watchers.
        await this.request(
          'update_comment',
          id,
          `/rest/api/3/issue/${id}/comment/${existing}?notifyUsers=false`,
          'PUT',
          payload,
        );
        return;
      }
    }
    await this.request('add_comment', id, `/rest/api/3/issue/${id}/comment`, 'POST', payload);
  }

  /**
   * Recorre todas las páginas de comentarios: con más de 100 el marcador puede estar en cualquiera.
   *
   * Si Jira no devuelve `properties` en el listado (la expansión no siempre viene), el marcador
   * no se puede ver ahí y, como el cuerpo visible no lo lleva, reenviar duplicaría el comentario.
   * Para esos comentarios se consultan las propiedades, los más nuevos y
   * hasta `MAX_PROPERTY_LOOKUPS`, en una sola llamada en lote (si un ticket tiene más, se prefiere duplicar a un loop largo).
   */
  private async findCommentByMarker(id: string, marker: string): Promise<string | undefined> {
    const pageSize = 100;
    const unverified: string[] = [];
    let found: string | undefined;
    for (let startAt = 0, page = 0; page < MAX_COMMENT_PAGES; page++) {
      const res = await this.request(
        'list_comments',
        id,
        `/rest/api/3/issue/${id}/comment?maxResults=${pageSize}&startAt=${startAt}&expand=properties`,
      );
      const data = await this.readJson<{
        comments?: Array<{
          id: string;
          body?: unknown;
          properties?: Array<{ key?: string; value?: { marker?: string } }>;
        }>;
        total?: number;
      }>(res, id);
      const comments = data.comments ?? [];
      // Si hay duplicados se queda con el más nuevo (Jira lista de más viejo a más nuevo).
      for (const c of comments) {
        if (
          c.properties?.some((p) => p.key === MARKER_PROPERTY && p.value?.marker === marker) ||
          JSON.stringify(c.body ?? '').includes(marker)
        )
          found = c.id;
      }
      for (const c of comments) if (c.properties === undefined) unverified.push(c.id);
      startAt += comments.length;
      if (comments.length === 0 || startAt >= (data.total ?? 0)) break;
    }
    // Una sola llamada en lote (POST /comment/list con expand=properties) en vez de un GET por
    // comentario: con muchos comentarios eso eran decenas de requests (y de 404 esperados).
    // Los sin propiedades más nuevos que el acierto del listado también pueden ser el comentario vigente.
    const ids = unverified
      .slice(-MAX_PROPERTY_LOOKUPS)
      .filter((c) => /^\d+$/.test(c) && (!found || Number(c) > Number(found)));
    if (ids.length === 0) return found;
    const res = await this.request(
      'list_comments_by_id',
      id,
      '/rest/api/3/comment/list?expand=properties',
      'POST',
      { ids: ids.map(Number) },
    );
    const data = await this.readJson<{
      values?: Array<{
        id: string;
        properties?: Array<{ key?: string; value?: { marker?: string } }>;
      }>;
    }>(res, id);
    const hits = (data.values ?? [])
      .filter((c) =>
        c.properties?.some((p) => p.key === MARKER_PROPERTY && p.value?.marker === marker),
      )
      .map((c) => c.id)
      .concat(found ? [found] : []);
    // El id numérico más alto es el comentario más nuevo.
    return hits.sort((a, b) => Number(b) - Number(a))[0];
  }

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

  // -- Internos --------------------------------------------------------------

  private require(capability: TaskSystemCapability, op: string): void {
    if (!supports(this, capability))
      throw new CapabilityNotSupportedError(capability, this.kind, op);
  }

  private unsupported(capability: TaskSystemCapability, op: string): Promise<never> {
    return Promise.reject(new CapabilityNotSupportedError(capability, this.kind, op));
  }

  private async searchJql(
    op: string,
    jql: string,
    max: number,
    keyForErrors: string,
  ): Promise<TaskItem[]> {
    const res = await this.request(op, keyForErrors, '/rest/api/3/search/jql', 'POST', {
      jql,
      fields: this.fields(),
      maxResults: max,
    });
    const data = await this.readJson<{ issues?: JiraIssue[] }>(res, keyForErrors);
    return (data.issues ?? []).map((i) => this.toItem(i));
  }

  /** Leer el body también puede colgarse o cortarse: sale como JiraUnavailableError. */
  private async readJson<T>(res: Response, key: string): Promise<T> {
    try {
      return (await res.json()) as T;
    } catch (err) {
      const timedOut =
        err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      throw new JiraUnavailableError(
        timedOut ? 'timeout' : 'network_error',
        key,
        timedOut ? `leyendo el body, más de ${this.timeoutMs} ms` : 'body ilegible',
      );
    }
  }

  private async request(
    op: string,
    key: string,
    path: string,
    method = 'GET',
    body?: unknown,
  ): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const started = Date.now();
      let res: Response;
      try {
        res = await fetch(`${this.base}${path}`, {
          method,
          redirect: 'error',
          signal: AbortSignal.timeout(this.timeoutMs),
          headers: {
            Authorization: `Basic ${Buffer.from(this.credential).toString('base64')}`,
            Accept: 'application/json',
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
      } catch (err) {
        const timedOut =
          err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
        const status = timedOut ? 'timeout' : 'network_error';
        this.record(op, status, started, key);
        throw new JiraUnavailableError(
          status,
          key,
          timedOut ? `más de ${this.timeoutMs} ms` : undefined,
        );
      }
      this.record(op, String(res.status), started, key);
      if (res.ok) return res;
      if (res.status === 429 && attempt === 0) {
        const wait = Number(res.headers.get('Retry-After'));
        if (Number.isFinite(wait) && wait >= 0 && wait <= MAX_RETRY_AFTER_S) {
          await this.sleep(wait * 1000);
          continue;
        }
      }
      throw new JiraUnavailableError(res.status, key);
    }
  }

  private record(op: string, status: string, started: number, key: string): void {
    const ms = Date.now() - started;
    this.metrics.request({ op, status }, ms);
    this.log({
      evt: 'jira.request',
      ...this.logContext,
      external_id: key,
      host: this.host,
      op,
      status,
      ms,
    });
  }

  private fields(): string[] {
    const field = this.settings.component_field;
    return field === 'components' ? FIELDS : [...FIELDS, field];
  }

  private toItem(issue: JiraIssue): TaskItem {
    const f = issue.fields ?? {};
    const type: TaskItem['type'] = f.issuetype?.subtask
      ? 'subtask'
      : f.issuetype?.name === 'Epic'
        ? 'epic'
        : f.issuetype?.name === 'Story'
          ? 'story'
          : 'task';
    const linkTypes = new Set(this.settings.children.link_types);
    const links: TaskLink[] = [];
    for (const l of f.issuelinks ?? []) {
      if (!l.type?.name || !linkTypes.has(l.type.name)) continue;
      const inward = l.inwardIssue !== undefined;
      const other = l.inwardIssue ?? l.outwardIssue;
      if (!other) continue;
      links.push({
        type: l.type.name,
        label: (inward ? l.type.inward : l.type.outward) ?? l.type.name,
        direction: inward ? 'inward' : 'outward',
        target: other.key,
        target_status_category: category(other.fields?.status?.statusCategory?.key),
      });
    }
    const markdown = adfToMarkdown(f.description);
    return {
      external_id: issue.key,
      url: `${this.base}/browse/${issue.key}`,
      title: f.summary ?? '',
      description: markdown,
      description_markdown: markdown,
      description_sha256: adfSha256(f.description),
      status: f.status?.name ?? '',
      status_category: category(f.status?.statusCategory?.key),
      type,
      ...(f.parent?.key ? { parent_id: f.parent.key } : {}),
      labels: f.labels ?? [],
      ...(f.project?.key ? { project_key: f.project.key } : {}),
      components: componentNames(
        this.settings.component_field === 'components'
          ? f.components
          : f[this.settings.component_field as `customfield_${number}`],
      ),
      links,
      children: this.settings.children.subtasks ? (f.subtasks ?? []).map((s) => s.key) : [],
    };
  }
}

/**
 * Normaliza el valor de un campo de Component a una lista de nombres: el estándar (`[{name}]`),
 * una opción múltiple (`[{value}]`), una opción única (`{value}`), el campo Team de Atlassian
 * (`{id, name, title}`), texto o vacío (`[]`).
 */
export function componentNames(raw: unknown): string[] {
  const one = (v: unknown): string[] => {
    if (typeof v === 'string') return v.trim() === '' ? [] : [v.trim()];
    if (v && typeof v === 'object') {
      const o = v as { name?: unknown; value?: unknown };
      const n = typeof o.name === 'string' ? o.name : typeof o.value === 'string' ? o.value : '';
      return n.trim() === '' ? [] : [n.trim()];
    }
    return [];
  };
  if (raw === null || raw === undefined) return [];
  return Array.isArray(raw) ? raw.flatMap(one) : one(raw);
}
