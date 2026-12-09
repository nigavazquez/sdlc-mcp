import { z } from 'zod';

/** A single integration's config: which adapter kind, which secret, and adapter-specific settings. */
export interface IntegrationRef {
  kind: string;
  secret_ref?: string;
  settings: Record<string, unknown>;
}

export const ReviewLevel = z.enum(['quick', 'standard', 'deep']);
export type ReviewLevel = z.infer<typeof ReviewLevel>;

/**
 * Configuración del review del workspace (RFC reviewer-busca-bugs). Las claves de `by_repo` son la
 * identidad del repo (`owner/repo`, `org/project/repo`) y se guardan en minúsculas, igual que la
 * comparación de repos/identity.ts; dos claves que difieren sólo en mayúsculas se rechazan.
 */
export const ReviewConfig = z.object({
  enabled: z.boolean().default(false),
  inline: z.boolean().default(true),
  level: ReviewLevel.default('standard'),
  by_repo: z
    .record(z.string(), ReviewLevel)
    .default({})
    .superRefine((rec, ctx) => {
      const seen = new Map<string, string>();
      for (const key of Object.keys(rec)) {
        const lower = key.toLowerCase();
        const prev = seen.get(lower);
        if (prev !== undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: `las claves "${prev}" y "${key}" difieren sólo en mayúsculas; usá una sola`,
          });
        }
        seen.set(lower, key);
      }
    })
    .transform((rec) => Object.fromEntries(Object.entries(rec).map(([k, v]) => [k.toLowerCase(), v]))),
});

/**
 * Los tres ejes del proceso de un workspace (RFC jira-y-flujo-configurable). Nula/ausente es el
 * comportamiento de siempre: origen estándar, `managed` y el doc_store de hoy.
 */
export const ProcessConfig = z.object({
  flow_origins: z.array(z.enum(['standard', 'ticket'])).min(1).default(['standard']),
  default_origin: z.enum(['standard', 'ticket']).default('standard'),
  creation: z
    .object({
      default: z.enum(['managed', 'external']).default('managed'),
      allow_override: z.boolean().default(false),
    })
    .default({}),
  docs: z.object({ allow_override: z.boolean().default(false) }).default({}),
  functional_qa: z.enum(['off', 'optional', 'required']).default('off'),
  review: ReviewConfig.default({}),
});
export type ProcessConfig = z.infer<typeof ProcessConfig>;

/**
 * Lee un `process` guardado. Si no valida (por ejemplo, editado a mano en SQL) no tira: loguea
 * y cae a los defaults, para no romper start_flow ni el endpoint del gate.
 */
export function parseStoredProcess(raw: unknown, where = ''): ProcessConfig {
  const r = ProcessConfig.safeParse(raw);
  if (r.success) return r.data;
  console.warn(
    `[integrations] process guardado inválido${where ? ` (${where})` : ''}; uso los defaults: ${r.error.issues
      .map((i) => `${i.path.join('.')}: ${i.message}`)
      .join('; ')}`,
  );
  return ProcessConfig.parse({});
}

export type DocStoreConfig = IntegrationRef | IntegrationRef[];

/** Full per-(tenant, project) integration config. Each field is optional; unset → default. */
export interface IntegrationConfig {
  task_system?: IntegrationRef;
  /** Uno o varios destinos; el primero es el principal. */
  doc_store?: DocStoreConfig;
  pr_provider?: IntegrationRef;
  process?: ProcessConfig;
}

/** El destino principal de documentos: el objeto, o el primero de la lista. */
export function primaryDocStore(
  docStore: DocStoreConfig | null | undefined,
): IntegrationRef | undefined {
  if (!docStore) return undefined;
  return Array.isArray(docStore) ? docStore[0] : docStore;
}

/** Todos los destinos de documentos, el principal primero. */
export function docStoreList(docStore: DocStoreConfig | null | undefined): IntegrationRef[] {
  if (!docStore) return [];
  return Array.isArray(docStore) ? docStore : [docStore];
}

export const DEFAULT_TASK_SYSTEM: IntegrationRef = { kind: 'in-memory', settings: {} };

/**
 * Per-(tenant, project) integration config. Resolution always succeeds:
 * exact match → tenant default (project="") → hard-coded default.
 */
export interface IntegrationConfigStore {
  getTaskSystemConfig(tenantId: string, project: string): Promise<IntegrationRef>;
  /** El destino principal de documentos (el primero si hay varios). */
  getDocStoreConfig(tenantId: string, project: string): Promise<IntegrationRef | undefined>;
  /** Todos los destinos de documentos, el principal primero. Vacío si no hay ninguno. */
  getDocStoreConfigs(tenantId: string, project: string): Promise<IntegrationRef[]>;
  /** Los tres ejes del workspace; `undefined` si no configuró `process` (comportamiento de hoy). */
  getProcessConfig(tenantId: string, project: string): Promise<ProcessConfig | undefined>;
  getPrProviderConfig(tenantId: string, project: string): Promise<IntegrationRef | undefined>;
}

/** Fila completa de tenant_integrations, como la ve/edita el panel admin. */
export interface IntegrationRow {
  tenant_id: string;
  project: string;
  config: IntegrationConfig;
}

/** Write path del panel admin. Ambas impls (in-memory y Postgres) lo implementan. */
export interface IntegrationConfigAdmin {
  listIntegrations(tenantId: string): Promise<IntegrationRow[]>;
  /** La fila es canónica: providers omitidos quedan NULL (no merge). */
  upsertIntegration(row: IntegrationRow): Promise<void>;
  deleteIntegration(tenantId: string, project: string): Promise<boolean>;
}
