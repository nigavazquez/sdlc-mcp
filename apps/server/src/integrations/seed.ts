import { z } from 'zod';
import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { tenant_integrations, workspaces } from '../state/schema.js';
import { ProcessConfig, type DocStoreConfig, type IntegrationConfig, type IntegrationRef } from './types.js';
import { validateIntegrationConfig } from './validate.js';

export const IntegrationRefSchema = z.object({
  kind: z.string().min(1),
  secret_ref: z.string().min(1).optional(),
  settings: z.record(z.unknown()).default({}),
});

/** `doc_store`: un destino o una lista (el primero es el principal). */
export const DocStoreSchema = z.union([IntegrationRefSchema, z.array(IntegrationRefSchema).min(1)]);

const ProjectSchema = z
  .object({
    project: z.string().min(1),
    task_system: IntegrationRefSchema.optional(),
    doc_store: DocStoreSchema.optional(),
    pr_provider: IntegrationRefSchema.optional(),
    process: ProcessConfig.optional(),
  })
  .refine((p) => p.task_system ?? p.doc_store ?? p.pr_provider, {
    message: 'project must define at least one of task_system, doc_store, or pr_provider',
  })
  .superRefine((p, ctx) => {
    for (const e of validateIntegrationConfig(p as unknown as IntegrationConfig)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: e.message, path: e.path.split('.') });
    }
  });

export const IntegrationsConfigSchema = z.object({
  tenants: z
    .array(
      z.object({
        tenant_id: z.string().min(1),
        projects: z.array(ProjectSchema).min(1),
      }),
    )
    .min(1),
});

export type IntegrationsConfig = z.infer<typeof IntegrationsConfigSchema>;

/** Validates raw (parsed-JSON) input. Throws ZodError on any problem. */
export function parseIntegrationsConfig(raw: unknown): IntegrationsConfig {
  return IntegrationsConfigSchema.parse(raw);
}

export interface SeedResult {
  created: string[];
  updated: string[];
}

/** Un workspace del archivo se unió a otro: no se escribe nada (RFC unificar-workspaces). */
export class MergedWorkspaceError extends Error {
  constructor(public readonly merged: Array<{ workspace: string; into: string }>) {
    super(
      merged.map((m) => `el workspace "${m.workspace}" se unió a "${m.into}" y no admite cambios de integración`).join('; '),
    );
    this.name = 'MergedWorkspaceError';
  }
}

/** Workspaces del archivo que ya se unieron a otro (con el destino). */
export async function findMergedProjects(
  db: PostgresJsDatabase,
  config: IntegrationsConfig,
): Promise<Array<{ workspace: string; into: string }>> {
  const ids = [...new Set(config.tenants.flatMap((t) => t.projects.map((p) => p.project)))];
  if (ids.length === 0) return [];
  const rows = await db
    .select({ workspace: workspaces.workspace_id, into: workspaces.merged_into })
    .from(workspaces)
    .where(and(inArray(workspaces.workspace_id, ids), isNotNull(workspaces.merged_into)));
  return rows.map((r) => ({ workspace: r.workspace, into: r.into! }));
}

/**
 * Upserts one `tenant_integrations` row per (tenant, project) in the config.
 * The file is canonical for each row: omitted refs are written as NULL.
 * Returns which `tenant/project` labels were created vs updated.
 */
export async function seedIntegrations(
  db: PostgresJsDatabase,
  config: IntegrationsConfig,
): Promise<SeedResult> {
  const created: string[] = [];
  const updated: string[] = [];

  // Antes de escribir nada: un workspace unido rechaza todo el archivo, sin cambios parciales.
  const merged = await findMergedProjects(db, config);
  if (merged.length > 0) throw new MergedWorkspaceError(merged);

  // Classify created vs updated by checking existing keys first.
  for (const tenant of config.tenants) {
    for (const proj of tenant.projects) {
      const label = `${tenant.tenant_id}/${proj.project}`;
      const existing = await db
        .select({ p: tenant_integrations.project })
        .from(tenant_integrations)
        .where(
          and(
            eq(tenant_integrations.tenant_id, tenant.tenant_id),
            eq(tenant_integrations.project, proj.project),
          ),
        )
        .limit(1);

      const values = {
        tenant_id: tenant.tenant_id,
        project: proj.project,
        task_system: (proj.task_system as IntegrationRef | undefined) ?? null,
        doc_store: (proj.doc_store as DocStoreConfig | undefined) ?? null,
        pr_provider: (proj.pr_provider as IntegrationRef | undefined) ?? null,
        process: proj.process ?? null,
      };

      await db
        .insert(tenant_integrations)
        .values(values)
        .onConflictDoUpdate({
          target: [tenant_integrations.tenant_id, tenant_integrations.project],
          set: {
            task_system: values.task_system,
            doc_store: values.doc_store,
            pr_provider: values.pr_provider,
            process: values.process,
            updated_at: new Date(),
          },
        });

      if (existing[0]) updated.push(label);
      else created.push(label);
    }
  }

  return { created, updated };
}
