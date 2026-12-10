import { asc } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { tenant_integrations } from '../state/schema.js';
import { integrationConfigWarnings } from './validate.js';
import { IntegrationsConfigSchema, seedIntegrations, type IntegrationsConfig, type SeedResult } from './seed.js';

/**
 * Entrada y salida de la config de integraciones de los workspaces, compartida por
 * `sdlc server integrations` (validate, apply, export, check) y `seed:integrations`: un solo
 * archivo, un solo camino de escritura (`seedIntegrations`), así la config queda igual venga
 * de donde venga.
 */

type Project = IntegrationsConfig['tenants'][number]['projects'][number];
const FIELDS = ['task_system', 'doc_store', 'pr_provider', 'process'] as const;

export interface ConfigProblem {
  /** `tenant/workspace` al que apunta el error, o `archivo` si no se puede ubicar. */
  where: string;
  message: string;
}

/** Valida el archivo entero y devuelve todos los errores juntos (vacío si es válido). No toca la base. */
export function validateConfigInput(raw: unknown): { config?: IntegrationsConfig; problems: ConfigProblem[] } {
  const parsed = IntegrationsConfigSchema.safeParse(raw);
  if (parsed.success) return { config: parsed.data, problems: [] };
  const tenants = (raw as { tenants?: Array<{ tenant_id?: string; projects?: Array<{ project?: string }> }> } | null)
    ?.tenants;
  const problems = parsed.error.issues.map((issue): ConfigProblem => {
    const [root, ti, sub, pi, ...rest] = issue.path;
    let where = 'archivo';
    let field = issue.path.join('.');
    if (root === 'tenants' && typeof ti === 'number' && tenants?.[ti]) {
      const t = tenants[ti]!;
      if (sub === 'projects' && typeof pi === 'number' && t.projects?.[pi]) {
        where = `${t.tenant_id ?? ti}/${t.projects[pi]!.project ?? pi}`;
        field = rest.join('.');
      } else {
        where = `${t.tenant_id ?? ti}`;
        field = [sub, pi, ...rest].filter((p) => p !== undefined).join('.');
      }
    }
    // Los errores de validateIntegrationConfig ya traen su ruta y el valor permitido en el mensaje.
    const message = field && !issue.message.startsWith(field) ? `${field}: ${issue.message}` : issue.message;
    return { where, message };
  });
  return { problems };
}

/** El JSON vigente en el formato del archivo de entrada (`infra/integrations.example.json`). */
export async function exportIntegrations(
  db: PostgresJsDatabase,
  opts: { workspace?: string; tenant?: string } = {},
): Promise<IntegrationsConfig> {
  const rows = await db
    .select()
    .from(tenant_integrations)
    .orderBy(asc(tenant_integrations.tenant_id), asc(tenant_integrations.project));
  const byTenant = new Map<string, Project[]>();
  for (const r of rows) {
    if (opts.workspace !== undefined && r.project !== opts.workspace) continue;
    if (opts.tenant !== undefined && r.tenant_id !== opts.tenant) continue;
    const p: Record<string, unknown> = { project: r.project };
    for (const f of FIELDS) if (r[f] !== null && r[f] !== undefined) p[f] = r[f];
    if (Object.keys(p).length === 1) continue; // fila sin ningún campo: no cabe en el formato
    const list = byTenant.get(r.tenant_id) ?? [];
    list.push(p as Project);
    byTenant.set(r.tenant_id, list);
  }
  return { tenants: [...byTenant].map(([tenant_id, projects]) => ({ tenant_id, projects })) };
}

export interface WorkspaceDiff {
  label: string;
  kind: 'created' | 'changed' | 'same';
  /** Una línea por campo que cambia: `~ process.default_origin: "standard" → "ticket"`. */
  lines: string[];
}

function flatten(value: unknown, path: string, out: Map<string, string>): void {
  if (Array.isArray(value)) {
    if (value.length === 0) out.set(path, '[]');
    value.forEach((v, i) => flatten(v, `${path}[${i}]`, out));
  } else if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) out.set(path, '{}');
    for (const [k, v] of entries) flatten(v, path ? `${path}.${k}` : k, out);
  } else {
    out.set(path, JSON.stringify(value));
  }
}

function leaves(p: Partial<Record<(typeof FIELDS)[number], unknown>>): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of FIELDS) if (p[f] !== undefined && p[f] !== null) flatten(p[f], f, out);
  return out;
}

/** Diff por workspace entre lo guardado y el archivo. Los workspaces que no están en el archivo no se tocan. */
export async function diffIntegrations(db: PostgresJsDatabase, config: IntegrationsConfig): Promise<WorkspaceDiff[]> {
  const current = await exportIntegrations(db);
  const stored = new Map<string, Project>();
  for (const t of current.tenants) for (const p of t.projects) stored.set(`${t.tenant_id}/${p.project}`, p);
  const out: WorkspaceDiff[] = [];
  for (const t of config.tenants) {
    for (const p of t.projects) {
      const label = `${t.tenant_id}/${p.project}`;
      const before = stored.get(label);
      const after = leaves(p);
      if (!before) {
        out.push({ label, kind: 'created', lines: [...after].map(([k, v]) => `+ ${k}: ${v}`) });
        continue;
      }
      const prev = leaves(before);
      const lines: string[] = [];
      for (const [k, v] of after) {
        if (!prev.has(k)) lines.push(`+ ${k}: ${v}`);
        else if (prev.get(k) !== v) lines.push(`~ ${k}: ${prev.get(k)} → ${v}`);
      }
      for (const [k, v] of prev) if (!after.has(k)) lines.push(`- ${k}: ${v}`);
      out.push({ label, kind: lines.length > 0 ? 'changed' : 'same', lines });
    }
  }
  return out;
}

export function formatDiff(diffs: WorkspaceDiff[]): string[] {
  const out: string[] = [];
  for (const d of diffs) {
    const head = d.kind === 'created' ? 'nuevo' : d.kind === 'same' ? 'sin cambios' : 'cambia';
    out.push(`${d.label} (${head})`);
    for (const l of d.lines) out.push(`  ${l}`);
  }
  return out;
}

/** El mismo camino de escritura que `seed:integrations`. */
export async function applyIntegrations(db: PostgresJsDatabase, config: IntegrationsConfig): Promise<SeedResult> {
  return seedIntegrations(db, config);
}

/** Avisos del archivo entero (no frenan nada): `tenant/workspace: mensaje`. */
export function configInputWarnings(config: IntegrationsConfig): string[] {
  return config.tenants.flatMap((t) =>
    t.projects.flatMap((p) =>
      integrationConfigWarnings({
        ...(p.task_system ? { task_system: p.task_system as never } : {}),
        ...(p.process ? { process: p.process as never } : {}),
      }).map((w) => `${t.tenant_id}/${p.project}: ${w}`),
    ),
  );
}
