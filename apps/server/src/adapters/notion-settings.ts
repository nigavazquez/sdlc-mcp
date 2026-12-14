import { z } from 'zod';
import { TicketSettings } from './ticket-settings.js';

// ---------------------------------------------------------------------------
// Settings de Notion y esquema de la base (RFC task-system-clickup-notion)
// ---------------------------------------------------------------------------

/** Id de Notion: 32 hex, o UUID con guiones. */
export const NOTION_ID_RE =
  /^[0-9a-f]{32}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const NotionSettings = TicketSettings.extend({
  data_source_id: z
    .string()
    .regex(NOTION_ID_RE, 'el id de la base (data source) de Notion: 32 hex o UUID'),
  properties: z
    .object({
      /** title */
      title: z.string().min(1).default('Name'),
      /** select: epic | story | subtask */
      type: z.string().min(1).default('Tipo'),
      /** status */
      status: z.string().min(1).default('Estado'),
      /** relation a la misma base */
      parent: z.string().min(1).default('Padre'),
      /** select */
      component: z.string().min(1).default('Componente'),
      /** relation a la misma base */
      blocked_by: z.string().min(1).default('Bloqueado por'),
      /** multi_select */
      labels: z.string().min(1).default('Etiquetas'),
      /** number */
      estimate: z.string().min(1).optional(),
    })
    .default({}),
  type_values: z
    .object({
      epic: z.string().min(1).default('Épica'),
      story: z.string().min(1).default('Historia'),
      subtask: z.string().min(1).default('Subtarea'),
    })
    .default({}),
  /** Estado sdlc -> opción de status en Notion. */
  state_map: z.record(z.string()).default({}),
  capabilities: z
    .array(z.enum(['read', 'create', 'transition', 'comment']))
    .min(1)
    .refine((c) => c.includes('read'), 'debe incluir read')
    .default(['read', 'create', 'transition', 'comment']),
  blocked_by_link: z
    .object({ type: z.string().min(1), label: z.string().min(1) })
    .default({ type: 'Bloqueado por', label: 'is blocked by' }),
});
export type NotionSettings = z.infer<typeof NotionSettings>;

export interface NotionSettingsError {
  path: string;
  allowed: string;
  message: string;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Claves que el esquema no conoce, en `settings`, `properties` y `type_values`: zod las descarta
 * sin avisar, y una propiedad mal escrita (`statuss`) dejaría el default sin que nadie se entere.
 */
function unknownKeys(settings: Record<string, unknown>): NotionSettingsError[] {
  const out: NotionSettingsError[] = [];
  const scan = (path: string[], value: unknown, allowed: string[]): void => {
    if (!isObject(value)) return;
    for (const key of Object.keys(value)) {
      if (allowed.includes(key)) continue;
      const full = [...path, key].join('.');
      out.push({
        path: full,
        allowed: allowed.join(' | '),
        message: `${full}: clave desconocida. Valor permitido: ${allowed.join(' | ')}.`,
      });
    }
  };
  const root = ['task_system', 'settings'];
  scan(root, settings, Object.keys(NotionSettings.shape));
  scan([...root, 'properties'], settings['properties'], Object.keys(NotionSettings.shape.properties.removeDefault().shape));
  scan([...root, 'type_values'], settings['type_values'], Object.keys(NotionSettings.shape.type_values.removeDefault().shape));
  return out;
}

/** Valida los settings de Notion al guardar la config, con el mismo formato de error que Jira. */
export function validateNotionSettings(settings: Record<string, unknown>): NotionSettingsError[] {
  const unknown = unknownKeys(settings);
  const parsed = NotionSettings.safeParse(settings);
  if (!parsed.success) {
    return [
      ...unknown,
      ...parsed.error.issues.map((issue) => {
        const path = ['task_system', 'settings', ...issue.path].join('.');
        // Un tipo equivocado sale en español; el resto ya trae el texto que escribió el esquema.
        const allowed =
          issue.code === 'invalid_type' ? `${issue.expected} (llegó ${issue.received})` : issue.message;
        return { path, allowed, message: `${path}: valor permitido: ${allowed}.` };
      }),
    ];
  }
  if (unknown.length > 0) return unknown;
  if (parsed.data.qa_comment && !parsed.data.capabilities.includes('comment')) {
    return [
      {
        path: 'task_system.settings.qa_comment',
        allowed: 'false, o capabilities con "comment"',
        message:
          'task_system.settings.qa_comment: exige que capabilities incluya "comment". Valor permitido: false, o capabilities con "comment".',
      },
    ];
  }
  return [];
}

// ---------------------------------------------------------------------------
// Esquema de la base
// ---------------------------------------------------------------------------

export type StatusCategory = 'todo' | 'in_progress' | 'done';

export interface NotionSchema {
  /** Tipo de cada propiedad por nombre (`title`, `select`, `status`...). */
  types: Map<string, string>;
  /** id de propiedad por nombre (para `filter_properties`). */
  ids: Map<string, string>;
  /** Categoría de cada opción de status, por nombre de opción. */
  statusCategory: Map<string, StatusCategory>;
  /** Opciones de status, para el mensaje de error de `transition`. */
  statusOptions: string[];
}

interface RawProperty {
  id?: string;
  type?: string;
  status?: {
    options?: Array<{ id: string; name: string }>;
    groups?: Array<{ name: string; option_ids?: string[] }>;
  };
}

/** Los grupos de status de Notion (To-do / In progress / Complete) a la categoría del contrato. */
export function groupCategory(name: string): StatusCategory {
  const n = name.toLowerCase().replace(/[\s_-]+/g, '');
  if (n === 'complete' || n === 'completed' || n === 'done') return 'done';
  if (n === 'inprogress') return 'in_progress';
  return 'todo';
}

/** Arma el esquema desde la respuesta de `GET /v1/data_sources/{id}`. */
export function parseSchema(raw: { properties?: Record<string, RawProperty> }): NotionSchema {
  const schema: NotionSchema = {
    types: new Map(),
    ids: new Map(),
    statusCategory: new Map(),
    statusOptions: [],
  };
  for (const [name, prop] of Object.entries(raw.properties ?? {})) {
    if (typeof prop.type === 'string') schema.types.set(name, prop.type);
    if (typeof prop.id === 'string') schema.ids.set(name, prop.id);
    if (prop.type !== 'status' || !prop.status) continue;
    const byId = new Map((prop.status.options ?? []).map((o) => [o.id, o.name]));
    for (const o of prop.status.options ?? []) {
      schema.statusOptions.push(o.name);
      schema.statusCategory.set(o.name, 'todo');
    }
    for (const g of prop.status.groups ?? []) {
      for (const id of g.option_ids ?? []) {
        const opt = byId.get(id);
        if (opt !== undefined) schema.statusCategory.set(opt, groupCategory(g.name));
      }
    }
  }
  return schema;
}

export interface NotionSchemaProblem {
  property: string;
  expected: string;
  found: string | undefined;
}

/** Propiedades que el adapter lee y su tipo de Notion. */
export function expectedProperties(s: NotionSettings): Array<[string, string]> {
  const p = s.properties;
  return [
    [p.title, 'title'],
    [p.type, 'select'],
    [p.status, 'status'],
    [p.parent, 'relation'],
    [p.component, 'select'],
    [p.blocked_by, 'relation'],
    [p.labels, 'multi_select'],
    ...(p.estimate ? ([[p.estimate, 'number']] as Array<[string, string]>) : []),
  ];
}

/** Propiedades que faltan o tienen otro tipo en la base. Lista vacía = el esquema sirve. */
export function schemaProblems(schema: NotionSchema, s: NotionSettings): NotionSchemaProblem[] {
  const out: NotionSchemaProblem[] = [];
  for (const [property, expected] of expectedProperties(s)) {
    const found = schema.types.get(property);
    if (found !== expected) out.push({ property, expected, found });
  }
  return out;
}

export function describeProblems(problems: NotionSchemaProblem[]): string {
  return problems
    .map((p) =>
      p.found === undefined
        ? `falta la propiedad "${p.property}" (${p.expected})`
        : `"${p.property}" es ${p.found}, se esperaba ${p.expected}`,
    )
    .join('; ');
}
