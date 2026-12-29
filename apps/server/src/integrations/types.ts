import { z } from 'zod';
import { FlowCreation, RoleId } from '@sdlc/core';
import { isValidGlob } from './glob-valid.js';
import { adoRepoIdentity, githubRepoIdentity, repoKey } from '../repos/identity.js';

/** A single integration's config: which adapter kind, which secret, and adapter-specific settings. */
export interface IntegrationRef {
  kind: string;
  secret_ref?: string;
  settings: Record<string, unknown>;
}

export const ReviewLevel = z.enum(['quick', 'standard', 'deep']);
export type ReviewLevel = z.infer<typeof ReviewLevel>;

/**
 * Identidad owner/repo (GitHub) u org/project/repo (Azure DevOps) de una clave de `review.by_repo`, la
 * misma que usa el server para comparar contra el PR (`prRepoIdentity`). Acepta la URL del repo, la
 * forma corta `owner/repo` y `org/project/repo`; `null` si no se puede interpretar.
 */
export function reviewRepoKey(raw: string): string | null {
  const id = githubRepoIdentity(raw) ?? adoRepoIdentity(raw);
  if (id) return id;
  const plain = raw.trim().replace(/\/+$/, '');
  return /^[^/\s:@.]+\/[^/\s:@]+\/[^/\s:@]+$/.test(plain) ? plain.toLowerCase() : null;
}

/**
 * Un `record` cuyas claves son repos: se guardan en minúsculas y dos claves que son el mismo repo
 * (mayúsculas, `acme/app` y `github.com/acme/app`) se rechazan (mismo criterio para `review.by_repo` y `gate.by_repo`).
 */
function repoKeyed<T extends z.ZodTypeAny>(value: T, normalize: (key: string) => string = (k) => k.toLowerCase()) {
  return z
    .record(z.string(), value)
    .default({})
    .superRefine((rec, ctx) => {
      const seen = new Map<string, string>();
      for (const key of Object.keys(rec)) {
        const canonical = repoKey(key);
        const prev = seen.get(canonical);
        if (prev !== undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: `las claves "${prev}" y "${key}" son el mismo repo (mayúsculas, URL o forma corta); usá una sola`,
          });
        }
        seen.set(canonical, key);
      }
    })
    .transform((rec) => Object.fromEntries(Object.entries(rec).map(([k, v]) => [normalize(k), v])) as Record<string, z.output<T>>);
}

/**
 * Configuración del review del workspace (RFC reviewer-busca-bugs). Las claves de `by_repo` son la
 * identidad del repo (`owner/repo`, `org/project/repo`) y se guardan en minúsculas, igual que la
 * comparación de repos/identity.ts; dos claves que son el mismo repo (mayúsculas, URL o forma corta) se rechazan.
 */
export const ReviewConfig = z.object({
  enabled: z.boolean().default(false),
  inline: z.boolean().default(true),
  level: ReviewLevel.default('standard'),
  // Al leer no se rechaza nada: una clave que no se puede interpretar queda en minúsculas, para que un
  // `process` ya guardado no se descarte entero. El rechazo es de validateIntegrationConfig, al guardar.
  by_repo: repoKeyed(ReviewLevel, (k) => reviewRepoKey(k) ?? k.toLowerCase()),
});

/**
 * Puertas opcionales del gate (RFC playbook-metricas-evals-puertas). Todo apagado por defecto:
 * `process.gate` vacío es el comportamiento de siempre. Esta historia sólo define la config y su
 * transporte; las puertas las aplica el hook del CLI (historias 12, 13 y 15).
 */
export const ProtectedPath = z.object({
  /** Glob relativo a la raíz del repo, ej. `apps/server/migrations/**`. */
  path: z.string().min(1).refine(isValidGlob, { message: 'glob inválido (¿un rango invertido en una clase `[...]`?)' }),
  reason: z.string().min(1).max(300),
  /** Cómo pedir la excepción. */
  exception: z.string().max(300).optional(),
});
export type ProtectedPath = z.infer<typeof ProtectedPath>;

export const ReleaseGate = z.object({
  /** Globs de tags: `cli-v*`, `server-v*`. */
  tag_patterns: z.array(z.string().min(1)).min(1),
  approver_roles: z.array(RoleId).min(1).default(['tech-lead']),
  /** Sin valor, rige el `self_signoff` del workspace. */
  self_signoff: z.boolean().optional(),
});
export type ReleaseGate = z.infer<typeof ReleaseGate>;

export const GateRepo = z.object({
  protected_paths: z.array(ProtectedPath).max(100).default([]),
  release: ReleaseGate.optional(),
});
export type GateRepo = z.infer<typeof GateRepo>;

export const GateProcess = z.object({
  lock_repro_tests: z.boolean().default(false),
  /** Hook `reference-transaction` de git (RFC gate-valida-desde-git): off no consulta, observe registra sin negar. */
  git_hook: z.enum(['off', 'observe', 'enforce']).default('off'),
  /** Auditoría de commits sin registrar al pedir el review. */
  audit: z.enum(['off', 'warn', 'enforce']).default('off'),
  /** Binarios que cuentan como agente al recorrer el árbol de procesos. */
  agents: z
    .array(z.string().regex(/^[a-z0-9-]+$/))
    .default(['claude', 'opencode', 'codex', 'cursor-agent']),
  /** Committers que la auditoría ignora, ej. `web-flow` (botón "Update branch" de GitHub). */
  audit_ignore_committers: z.array(z.string()).max(20).default([]),
  /** Clave = repo normalizado (minúsculas), igual que `review.by_repo`. */
  by_repo: repoKeyed(GateRepo),
});
export type GateProcess = z.infer<typeof GateProcess>;

/** Excepción por repo a quién crea las tareas. `external` es del flow entero y no va por repo. */
export const CreationRepo = z.object({ mode: z.enum(['managed', 'none']) });
export type CreationRepo = z.infer<typeof CreationRepo>;

/**
 * Los tres ejes del proceso de un workspace (RFC jira-y-flujo-configurable). Nula/ausente es el
 * comportamiento de siempre: origen estándar, `managed` y el doc_store de hoy.
 */
export const ProcessConfig = z.object({
  flow_origins: z.array(z.enum(['standard', 'ticket'])).min(1).default(['standard']),
  default_origin: z.enum(['standard', 'ticket']).default('standard'),
  creation: z
    .object({
      default: FlowCreation.default('managed'),
      allow_override: z.boolean().default(false),
      // Opcional y sin default: sin `by_repo` la config queda igual que antes. Claves como en `gate.by_repo`.
      by_repo: repoKeyed(CreationRepo).optional(),
    })
    .default({}),
  docs: z.object({ allow_override: z.boolean().default(false) }).default({}),
  functional_qa: z.enum(['off', 'optional', 'required']).default('off'),
  review: ReviewConfig.default({}),
  gate: GateProcess.default({}),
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
  /**
   * Lee la config del workspace (vacía si no hay fila), la pasa a `compute` y escribe lo que
   * devuelve, todo como una sola operación: nada se escribe entre la lectura y la escritura
   * (Postgres: transacción con lock del workspace; memoria: sin `await` en medio). Si `compute`
   * devuelve `null` no se escribe y la fila queda como estaba. Devuelve la fila escrita o `null`.
   */
  mergeIntegration(
    tenantId: string,
    project: string,
    compute: (current: IntegrationConfig) => IntegrationConfig | null,
  ): Promise<IntegrationRow | null>;
}
