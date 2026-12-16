/**
 * Unión de workspaces (RFC unificar-workspaces, historia #632).
 *
 * `planMerge` valida en una transacción de sólo lectura. `runMerge` repite las validaciones
 * adentro de la transacción de unión, con las tablas bloqueadas para escritura, mueve los
 * datos y compara huellas (filas y md5 por tabla) antes y después: si algo difiere, la
 * transacción se revierte entera y la base queda como estaba.
 *
 * Los flows conservan su id: `flows.project` pasa al destino y `flows.merged_from` guarda el
 * origen (el flow queda como historial de sólo lectura). Todo lo demás cuelga de `flow_id`.
 */
import type postgres from 'postgres';

type Sql = postgres.Sql;

/** Qué hace la unión con cada tabla. Una tabla nueva sin entrada acá hace fallar la suite. */
export interface MergeTableRule {
  /** Columnas que nombran un workspace: la unión las trata (o las deja a propósito). */
  workspaceColumns: string[];
  /** Columnas que la unión cambia a propósito: no entran a la huella. */
  changed: string[];
  /** Qué hace la unión con la tabla (documentación y mensajes). */
  action: string;
}

export const MERGE_TABLES: Record<string, MergeTableRule> = {
  tenants: { workspaceColumns: [], changed: [], action: 'sin cambios' },
  flows: {
    workspaceColumns: ['project'],
    changed: ['project', 'merged_from'],
    action: 'project pasa al destino y merged_from al origen',
  },
  stories: { workspaceColumns: [], changed: [], action: 'sin cambios (cuelgan de flow_id)' },
  flow_events: { workspaceColumns: [], changed: [], action: 'sin cambios (cuelgan de flow_id)' },
  flow_approvals: { workspaceColumns: [], changed: [], action: 'sin cambios (cuelgan de flow_id)' },
  approval_requests: { workspaceColumns: [], changed: [], action: 'sin cambios (cuelgan de flow_id)' },
  gate_events: { workspaceColumns: ['workspace_id'], changed: ['workspace_id'], action: 'workspace_id pasa al destino' },
  gate_leases: {
    workspaceColumns: ['workspace_id'],
    changed: ['workspace_id', 'revoked_at'],
    action: 'workspace_id pasa al destino y los leases vigentes se revocan',
  },
  release_approvals: { workspaceColumns: ['workspace_id'], changed: ['workspace_id'], action: 'workspace_id pasa al destino' },
  release_approval_requests: {
    workspaceColumns: ['workspace_id'],
    changed: ['workspace_id'],
    action: 'workspace_id pasa al destino',
  },
  eval_runs: { workspaceColumns: ['workspace_id'], changed: ['workspace_id'], action: 'workspace_id pasa al destino' },
  eval_report_tokens: {
    workspaceColumns: ['workspace_id'],
    changed: ['revoked_at'],
    action: 'se revocan; no se mueven',
  },
  workspace_settings_audit: {
    workspaceColumns: ['workspace_id'],
    changed: [],
    action: 'las filas viejas quedan; se agrega una por origen',
  },
  tenant_integrations: {
    workspaceColumns: ['project'],
    changed: [],
    action: 'se borran las de los orígenes (respaldadas en la auditoría)',
  },
  workspace_members: {
    workspaceColumns: ['workspace_id'],
    changed: [],
    action: 'se borran los de los orígenes; con --copy-members se suman al destino',
  },
  oauth_refresh_tokens: {
    workspaceColumns: ['workspaces'],
    changed: [],
    action: 'se revocan los de miembros de algún origen y los que listan un origen en su claim',
  },
  oauth_codes: {
    workspaceColumns: ['workspaces'],
    changed: [],
    action: 'se borran los de miembros de algún origen y los que listan un origen en su claim',
  },
  workspaces: {
    workspaceColumns: ['workspace_id'],
    changed: ['merged_into', 'merged_at'],
    action: 'los orígenes quedan con merged_into y merged_at',
  },
  // Sin columna de workspace ni tratamiento: identidad y claves del tenant.
  groups: { workspaceColumns: [], changed: [], action: 'sin cambios' },
  tenant_members: { workspaceColumns: [], changed: [], action: 'sin cambios' },
  tenant_api_keys: { workspaceColumns: [], changed: [], action: 'sin cambios' },
  oauth_clients: { workspaceColumns: [], changed: [], action: 'sin cambios' },
  catalog_claims: { workspaceColumns: [], changed: [], action: 'sin cambios (por tenant y persona)' },
};

/** Tablas de la base que no son del modelo (las crea el runner de migraciones). */
export const MERGE_IGNORED_TABLES = ['_sdlc_migrations'];

/** Una columna que nombra un workspace, según el nombre. */
export const WORKSPACE_COLUMN_PATTERN = /workspace|project/i;

/**
 * Revisa un esquema (tabla -> columnas) contra `MERGE_TABLES`. Devuelve un mensaje por cada tabla
 * que la unión no conoce o que tiene una columna de workspace sin tratar; vacío si todo está cubierto.
 * Lo usan los tests con el esquema de drizzle, el de las migraciones y el de una base real.
 */
export function untreatedWorkspaceColumns(schema: Record<string, string[]>, opts: { checkMissing?: boolean } = {}): string[] {
  const out: string[] = [];
  for (const [table, columns] of Object.entries(schema)) {
    if (MERGE_IGNORED_TABLES.includes(table)) continue;
    const rule = MERGE_TABLES[table];
    if (!rule) {
      out.push(`La tabla "${table}" no está en MERGE_TABLES: decidí qué hace la unión con ella.`);
      continue;
    }
    for (const col of columns.filter((c) => WORKSPACE_COLUMN_PATTERN.test(c))) {
      if (!rule.workspaceColumns.includes(col)) {
        out.push(`La tabla "${table}" tiene la columna de workspace "${col}" que la unión no contempla.`);
      }
    }
    for (const col of opts.checkMissing === false ? [] : [...rule.workspaceColumns, ...rule.changed]) {
      if (!columns.includes(col)) out.push(`MERGE_TABLES nombra "${table}.${col}", que ya no existe.`);
    }
  }
  for (const table of opts.checkMissing === false ? [] : Object.keys(MERGE_TABLES)) {
    if (!(table in schema)) out.push(`MERGE_TABLES nombra la tabla "${table}", que ya no existe.`);
  }
  return out;
}

export type ProblemCode =
  | 'source_not_found'
  | 'target_not_found'
  | 'target_is_source'
  | 'already_merged'
  | 'open_flows'
  | 'target_without_integration'
  | 'release_approval_conflict'
  | 'ticket_anchor_conflict'
  /** Hay filas de un origen con otro tenant_id: la unión es por tenant y las dejaría atrás. */
  | 'other_tenant_rows';

export interface MergeProblem {
  code: ProblemCode;
  message: string;
  /** Workspace al que se refiere, si aplica. */
  workspace?: string;
  /** Flows (o claves, según el código) que explican el problema. */
  items?: string[];
}

export interface MergeOptions {
  tenantId: string;
  from: string[];
  into: string;
  copyMembers: boolean;
  /** Quién corre la unión, para la auditoría. */
  actor?: string;
}

export interface MemberPlan {
  /** Email enmascarado: la salida no lleva emails completos. */
  email: string;
  /** Roles que quedan en el destino después de la unión. */
  roles: string[];
  /** Orígenes en los que la persona es miembro. */
  from: string[];
}

export interface MergeCounts {
  flows: number;
  flows_by_workspace: Record<string, number>;
  stories: number;
  flow_events: number;
  flow_approvals: number;
  gate_events: number;
  gate_leases: number;
  release_approvals: number;
  eval_runs: number;
  /** Lo que se revoca o se borra. */
  leases_to_revoke: number;
  eval_tokens_to_revoke: number;
  refresh_tokens_to_revoke: number;
  integrations_to_delete: number;
  oauth_codes_to_delete: number;
  members_to_delete: number;
  members_to_copy: number;
}

export interface PlanResult {
  ok: boolean;
  problems: MergeProblem[];
  counts: MergeCounts;
  members: MemberPlan[];
}

export interface TableFingerprint {
  rows: number;
  md5: string;
}
export type Fingerprints = Record<string, TableFingerprint>;

export interface MergeResult extends PlanResult {
  merged: boolean;
  duration_ms: number;
  /** Huellas de antes (las de después son iguales o la unión no se confirma). */
  fingerprints?: Fingerprints;
  /** Si la unión se revirtió por una diferencia de huella o conteo: qué difirió. */
  verification_failures?: string[];
}

/** Ganchos de prueba: se llaman dentro de la transacción, antes de las huellas de después. */
export interface MergeHooks {
  afterMutations?: (tx: Sql) => Promise<void>;
}

/** La verificación de huellas falló: la transacción se revierte. */
class VerificationError extends Error {
  constructor(
    readonly failures: string[],
    readonly plan: PlanResult,
  ) {
    super(`La verificación falló: ${failures.join('; ')}`);
  }
}

/** Plan con problemas dentro de la transacción de unión: se revierte sin tocar nada. */
class ProblemsError extends Error {
  constructor(readonly plan: PlanResult) {
    super('El plan tiene problemas');
  }
}

export function maskEmail(email: string): string {
  const [user = '', domain = ''] = email.split('@');
  return `${user.slice(0, 1)}***@${domain}`;
}

/**
 * Sesiones OAuth que la unión invalida: las de personas miembro de algún origen (por email) y las
 * que todavía listan un origen en su claim `workspaces` (también las de ex miembros). Es la única
 * definición: la usan los conteos, la huella, la revocación y la verificación.
 */
function sessionMatch(sql: Sql, emails: string[], sources: string[]) {
  const lowered = emails.map((e) => e.toLowerCase());
  return sql`(lower(email) IN ${sql(lowered.length ? lowered : [NONE])} OR workspaces ?| ${sql.array(sources, 25)}::text[])`;
}

/** Valor que no coincide con nada, para un IN con lista vacía. */
const NONE = '\u0001sin-valores';
const uniq = (xs: string[]): string[] => [...new Set(xs)];
const sorted = (xs: string[]): string[] => [...xs].sort();

function rolesOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((r): r is string => typeof r === 'string') : [];
}

/** Roles del destino después de sumar los del origen, sin repetir y con orden estable. */
export function unionRoles(a: string[], b: string[]): string[] {
  return uniq([...a, ...b]);
}

interface MemberRow {
  email: string;
  workspace_id: string;
  roles: unknown;
}

/** Validaciones y conteos del plan (lectura). Corre en `plan` y de nuevo dentro de `merge`. */
async function buildPlan(sql: Sql, opts: MergeOptions): Promise<PlanResult & { affectedEmails: string[]; expectedTarget: Map<string, string[]> }> {
  const from = uniq(opts.from);
  const { into, tenantId } = opts;
  const problems: MergeProblem[] = [];

  const known = await sql<{ workspace_id: string; merged_into: string | null }[]>`
    SELECT workspace_id, merged_into FROM workspaces WHERE workspace_id IN ${sql([...from, into])}`;
  const byId = new Map(known.map((r) => [r.workspace_id, r]));

  for (const ws of from) {
    if (!byId.has(ws)) problems.push({ code: 'source_not_found', workspace: ws, message: `El workspace de origen "${ws}" no existe.` });
  }
  if (!byId.has(into)) problems.push({ code: 'target_not_found', workspace: into, message: `El workspace destino "${into}" no existe.` });
  if (from.includes(into)) {
    problems.push({ code: 'target_is_source', workspace: into, message: `El destino "${into}" está en la lista de orígenes.` });
  }
  for (const ws of [...from, into]) {
    const row = byId.get(ws);
    if (row?.merged_into) {
      problems.push({
        code: 'already_merged',
        workspace: ws,
        message: `El workspace "${ws}" ya se unió a "${row.merged_into}".`,
      });
    }
  }

  const sources = from.filter((ws) => ws !== into);
  // No se encadenan uniones: un origen que ya recibió workspaces dejaría el alias de éstos apuntando
  // a un workspace unido y pisaría el `merged_from` real de sus flows. Un destino que ya recibió sí puede recibir más.
  if (sources.length) {
    const received = await sql<{ received_by: string; sources: string[] }[]>`
      SELECT received_by, array_agg(DISTINCT src ORDER BY src) AS sources FROM (
        SELECT merged_into AS received_by, workspace_id AS src FROM workspaces WHERE merged_into IN ${sql(sources)}
        UNION
        SELECT project, merged_from FROM flows
        WHERE tenant_id = ${tenantId} AND project IN ${sql(sources)} AND merged_from IS NOT NULL
      ) r GROUP BY received_by ORDER BY received_by`;
    for (const r of received) {
      problems.push({
        code: 'already_merged',
        workspace: r.received_by,
        message: `El workspace "${r.received_by}" ya recibió a ${r.sources.map((x) => `"${x}"`).join(', ')}: no se encadenan uniones. Usá "${r.received_by}" como destino de la unión.`,
      });
    }
  }
  const scope = [...sources, into];

  // Flows abiertos en los orígenes: ni merged ni aborted.
  const open = sources.length
    ? await sql<{ flow_id: string; status: string }[]>`
        SELECT flow_id, status FROM flows
        WHERE tenant_id = ${tenantId} AND project IN ${sql(sources)} AND status NOT IN ('merged', 'aborted')
        ORDER BY flow_id`
    : [];
  if (open.length) {
    problems.push({
      code: 'open_flows',
      message: `Hay ${open.length} flows abiertos en los orígenes: cerralos o abortalos antes de unir.`,
      items: open.map((f) => `${f.flow_id} (${f.status})`),
    });
  }

  // El destino necesita sistema de tareas: sin esto el server usaría el de memoria.
  const integ = await sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM tenant_integrations
    WHERE tenant_id = ${tenantId} AND project = ${into}
      AND task_system IS NOT NULL AND jsonb_typeof(task_system) <> 'null'`;
  if (byId.has(into) && (integ[0]?.n ?? 0) === 0) {
    problems.push({
      code: 'target_without_integration',
      workspace: into,
      message: `El destino "${into}" no tiene sistema de tareas configurado.`,
    });
  }

  // Dos workspaces aprobaron el mismo repo y tag.
  const rel = await sql<{ repo: string; tag: string; workspaces: string[] }[]>`
    SELECT repo, tag, array_agg(DISTINCT workspace_id ORDER BY workspace_id) AS workspaces
    FROM release_approvals
    WHERE tenant_id = ${tenantId} AND workspace_id IN ${sql(scope)}
    GROUP BY repo, tag HAVING count(DISTINCT workspace_id) > 1
    ORDER BY repo, tag`;
  if (rel.length) {
    problems.push({
      code: 'release_approval_conflict',
      message: 'Dos workspaces aprobaron el mismo repo y tag.',
      items: rel.map((r) => `${r.repo}@${r.tag} (${r.workspaces.join(', ')})`),
    });
  }

  // Dos flows vivos con el mismo ticket ancla: el destino los tendría juntos (flows_live_spec_anchor_uq).
  const anchors = await sql<{ anchor: string; flows: string[] }[]>`
    SELECT spec_ref->>'external_id' AS anchor, array_agg(flow_id ORDER BY flow_id) AS flows
    FROM flows
    WHERE tenant_id = ${tenantId} AND project IN ${sql(scope)}
      AND origin = 'ticket' AND status <> 'aborted' AND spec_ref IS NOT NULL
    GROUP BY spec_ref->>'external_id' HAVING count(*) > 1
    ORDER BY 1`;
  if (anchors.length) {
    problems.push({
      code: 'ticket_anchor_conflict',
      message: 'Dos flows vivos comparten ticket ancla en el destino.',
      items: anchors.map((a) => `${a.anchor} (${a.flows.join(', ')})`),
    });
  }

  // Filas de un origen con otro tenant_id: la unión es por tenant, así que quedarían atrás sin aviso.
  if (sources.length) {
    const strays: string[] = [];
    for (const [table, col] of [
      ['flows', 'project'], ['gate_events', 'workspace_id'], ['gate_leases', 'workspace_id'], ['release_approvals', 'workspace_id'],
      ['release_approval_requests', 'workspace_id'], ['eval_runs', 'workspace_id'], ['eval_report_tokens', 'workspace_id'],
      ['tenant_integrations', 'project'],
    ] as const) {
      const rows = await sql<{ tenant_id: string; n: number }[]>`
        SELECT tenant_id, count(*)::int AS n FROM ${sql(table)}
        WHERE ${sql(col)} IN ${sql(sources)} AND tenant_id <> ${tenantId} GROUP BY tenant_id ORDER BY tenant_id`;
      for (const r of rows) strays.push(`${table}: ${r.n} filas del tenant "${r.tenant_id}"`);
    }
    if (strays.length) {
      problems.push({
        code: 'other_tenant_rows',
        message: `Los orígenes tienen filas de otro tenant que la unión (tenant "${tenantId}") no mueve: resolvelas antes de unir (no se unen a medias).`,
        items: strays,
      });
    }
  }

  // Conteos de lo que se mueve.
  const n = async (q: Promise<{ n: number }[]>): Promise<number> => (await q)[0]?.n ?? 0;
  const src = sources.length ? sources : [NONE];
  const byWs = await sql<{ project: string; n: number }[]>`
    SELECT project, count(*)::int AS n FROM flows WHERE tenant_id = ${tenantId} AND project IN ${sql(src)} GROUP BY project`;
  const flowsByWorkspace: Record<string, number> = {};
  for (const ws of sources) flowsByWorkspace[ws] = byWs.find((r) => r.project === ws)?.n ?? 0;

  const members = await sql<MemberRow[]>`
    SELECT email, workspace_id, roles FROM workspace_members
    WHERE workspace_id IN ${sql([...src, into])} ORDER BY email, workspace_id`;
  const originMembers = members.filter((m) => m.workspace_id !== into);
  const affectedEmails = uniq(originMembers.map((m) => m.email));
  const expectedTarget = new Map<string, string[]>();
  for (const m of members.filter((x) => x.workspace_id === into)) expectedTarget.set(m.email, rolesOf(m.roles));
  const plannedMembers: MemberPlan[] = [];
  for (const email of affectedEmails) {
    const rows = originMembers.filter((m) => m.email === email);
    const roles = rows.reduce((acc, r) => unionRoles(acc, rolesOf(r.roles)), [] as string[]);
    const existing = expectedTarget.get(email) ?? [];
    plannedMembers.push({
      email: maskEmail(email),
      roles: opts.copyMembers ? unionRoles(existing, roles) : existing,
      from: sorted(rows.map((r) => r.workspace_id)),
    });
    if (opts.copyMembers) expectedTarget.set(email, unionRoles(existing, roles));
  }
  const sessions = sessionMatch(sql, affectedEmails, sources.length ? sources : [NONE]);

  const counts: MergeCounts = {
    flows: Object.values(flowsByWorkspace).reduce((a, b) => a + b, 0),
    flows_by_workspace: flowsByWorkspace,
    stories: await n(sql`
      SELECT count(*)::int AS n FROM stories s JOIN flows f ON f.flow_id = s.flow_id
      WHERE f.tenant_id = ${tenantId} AND f.project IN ${sql(src)}`),
    flow_events: await n(sql`
      SELECT count(*)::int AS n FROM flow_events e JOIN flows f ON f.flow_id = e.flow_id
      WHERE f.tenant_id = ${tenantId} AND f.project IN ${sql(src)}`),
    flow_approvals: await n(sql`
      SELECT count(*)::int AS n FROM flow_approvals a JOIN flows f ON f.flow_id = a.flow_id
      WHERE f.tenant_id = ${tenantId} AND f.project IN ${sql(src)}`),
    gate_events: await n(sql`SELECT count(*)::int AS n FROM gate_events WHERE tenant_id = ${tenantId} AND workspace_id IN ${sql(src)}`),
    gate_leases: await n(sql`SELECT count(*)::int AS n FROM gate_leases WHERE tenant_id = ${tenantId} AND workspace_id IN ${sql(src)}`),
    release_approvals: await n(sql`SELECT count(*)::int AS n FROM release_approvals WHERE tenant_id = ${tenantId} AND workspace_id IN ${sql(src)}`),
    eval_runs: await n(sql`SELECT count(*)::int AS n FROM eval_runs WHERE tenant_id = ${tenantId} AND workspace_id IN ${sql(src)}`),
    leases_to_revoke: await n(sql`
      SELECT count(*)::int AS n FROM gate_leases WHERE tenant_id = ${tenantId} AND workspace_id IN ${sql(src)} AND revoked_at IS NULL`),
    eval_tokens_to_revoke: await n(sql`
      SELECT count(*)::int AS n FROM eval_report_tokens WHERE tenant_id = ${tenantId} AND workspace_id IN ${sql(src)} AND revoked_at IS NULL`),
    refresh_tokens_to_revoke: await n(sql`
      SELECT count(*)::int AS n FROM oauth_refresh_tokens WHERE ${sessions} AND revoked_at IS NULL`),
    integrations_to_delete: await n(sql`
      SELECT count(*)::int AS n FROM tenant_integrations WHERE tenant_id = ${tenantId} AND project IN ${sql(src)}`),
    oauth_codes_to_delete: await n(sql`SELECT count(*)::int AS n FROM oauth_codes WHERE ${sessions}`),
    members_to_delete: originMembers.length,
    members_to_copy: opts.copyMembers ? affectedEmails.filter((e) => !members.some((m) => m.workspace_id === into && m.email === e)).length : 0,
  };

  return { ok: problems.length === 0, problems, counts, members: plannedMembers, affectedEmails, expectedTarget };
}

/** Plan en una transacción de sólo lectura: no cambia nada. */
export async function planMerge(sql: Sql, opts: MergeOptions): Promise<PlanResult> {
  const plan = await sql.begin('read only', (tx) => buildPlan(tx as unknown as Sql, opts));
  const { affectedEmails: _a, expectedTarget: _e, ...rest } = plan;
  return rest;
}

/** Tablas del modelo que existen en la base (menos las del runner). */
async function modelTables(sql: Sql): Promise<string[]> {
  const rows = await sql<{ table_name: string }[]>`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`;
  return rows.map((r) => r.table_name).filter((t) => !MERGE_IGNORED_TABLES.includes(t));
}

/** Filas que la unión no toca a propósito, por tabla: la huella se calcula sólo sobre ellas. */
function stableFilter(
  sql: Sql,
  table: string,
  opts: MergeOptions & { affectedEmails: string[]; auditMaxId: number },
) {
  const sources = uniq(opts.from);
  const sessions = sessionMatch(sql, opts.affectedEmails, sources);
  switch (table) {
    case 'tenant_integrations':
      return sql`WHERE NOT (tenant_id = ${opts.tenantId} AND project IN ${sql(sources)})`;
    case 'workspace_members':
      return sql`WHERE workspace_id NOT IN ${sql(uniq([...sources, opts.into]))}`;
    case 'oauth_codes':
    case 'oauth_refresh_tokens':
      // Sólo las sesiones ajenas: cualquier cambio en ellas (incluido un revoked_at) cambia la huella.
      return sql`WHERE NOT ${sessions}`;
    case 'workspace_settings_audit':
      return sql`WHERE id <= ${opts.auditMaxId}`;
    default:
      return sql``;
  }
}

async function fingerprintAll(
  sql: Sql,
  tables: string[],
  opts: MergeOptions & { affectedEmails: string[]; auditMaxId: number },
): Promise<Fingerprints> {
  const out: Fingerprints = {};
  for (const table of tables) {
    const excluded = MERGE_TABLES[table]?.changed ?? [];
    const [row] = await sql<{ n: number; h: string }[]>`
      SELECT count(*)::int AS n, md5(coalesce(string_agg(j, '|' ORDER BY j), '')) AS h
      FROM (
        SELECT (to_jsonb(t) - ${sql.array(excluded, 25)}::text[])::text AS j
        FROM ${sql(table)} t ${stableFilter(sql, table, opts)}
      ) x`;
    out[table] = { rows: row?.n ?? 0, md5: row?.h ?? '' };
  }
  return out;
}

function diffFingerprints(before: Fingerprints, after: Fingerprints): string[] {
  const failures: string[] = [];
  for (const table of Object.keys(before)) {
    const a = before[table]!;
    const b = after[table];
    if (!b) failures.push(`${table}: sin huella posterior`);
    else if (a.rows !== b.rows) failures.push(`${table}: conteo ${a.rows} -> ${b.rows}`);
    else if (a.md5 !== b.md5) failures.push(`${table}: la huella cambió`);
  }
  return failures;
}

const LOCK_TABLES_TIMEOUT = '30s';

/**
 * Une los workspaces. Devuelve `merged: false` con los problemas si el plan no pasa (la base no
 * cambia). Si la verificación de huellas falla, la transacción se revierte completa y devuelve
 * `merged: false` con `verification_failures`; sólo lanza ante un error de la base (trigger, lock_timeout).
 */
export async function runMerge(sql: Sql, opts: MergeOptions, hooks: MergeHooks = {}): Promise<MergeResult> {
  const started = Date.now();
  const from = uniq(opts.from);
  const { into, tenantId } = opts;
  const actor = opts.actor ?? 'workspaces-merge';

  try {
    return await sql.begin(async (txRaw) => {
      const tx = txRaw as unknown as Sql;
      await tx.unsafe(`SET LOCAL lock_timeout = '${LOCK_TABLES_TIMEOUT}'`);
      const tables = await modelTables(tx);
      // Bloqueo de escritura (se puede leer): otra sesión no escribe durante el corte.
      await tx.unsafe(`LOCK TABLE ${tables.map((t) => `"${t}"`).join(', ')} IN SHARE ROW EXCLUSIVE MODE`);

      const plan = await buildPlan(tx, opts);
      const { affectedEmails, expectedTarget, ...planOut } = plan;
      if (!plan.ok) throw new ProblemsError(planOut);

      const [{ max } = { max: 0 }] = await tx<{ max: number }[]>`SELECT coalesce(max(id), 0)::int AS max FROM workspace_settings_audit`;
      const fpOpts = { ...opts, from, affectedEmails, auditMaxId: max };
      const before = await fingerprintAll(tx, tables, fpOpts);
      const archivedBefore = await tx<{ flow_id: string; merged_from: string }[]>`
        SELECT flow_id, merged_from FROM flows WHERE merged_from IS NOT NULL ORDER BY flow_id`;
      const flowsBefore = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM flows WHERE tenant_id = ${tenantId} AND project IN ${tx(from)}`;
      const flowsIntoBefore = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM flows WHERE tenant_id = ${tenantId} AND project = ${into}`;
      const counted = async (table: string): Promise<number> =>
        (await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM ${tx(table)} WHERE tenant_id = ${tenantId} AND workspace_id = ${into}`)[0]!.n;
      const movedTables = ['gate_events', 'gate_leases', 'release_approvals', 'release_approval_requests', 'eval_runs'];
      const intoBefore: Record<string, number> = {};
      const originBefore: Record<string, number> = {};
      for (const t of movedTables) {
        intoBefore[t] = await counted(t);
        originBefore[t] = (
          await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM ${tx(t)} WHERE tenant_id = ${tenantId} AND workspace_id IN ${tx(from)}`
        )[0]!.n;
      }

      const leaseHashes = (
        await tx<{ lease_hash: string }[]>`SELECT lease_hash FROM gate_leases WHERE tenant_id = ${tenantId} AND workspace_id IN ${tx(from)}`
      ).map((r) => r.lease_hash);

      // --- Mutaciones ---------------------------------------------------------------------------
      // Auditoría: una fila por origen con la integración anterior (sólo referencias a secretos).
      for (const ws of from) {
        const [integ] = await tx<{ task_system: unknown; doc_store: unknown; pr_provider: unknown; process: unknown }[]>`
          SELECT task_system, doc_store, pr_provider, process FROM tenant_integrations
          WHERE tenant_id = ${tenantId} AND project = ${ws}`;
        const oldValue = integ ?? {};
        await tx`
          INSERT INTO workspace_settings_audit (workspace_id, setting, old_value, new_value, actor)
          VALUES (${ws}, 'merged_into', ${tx.json(oldValue as never)}, ${tx.json({ merged_into: into })}, ${actor})`;
      }
      await tx`UPDATE flows SET merged_from = project, project = ${into} WHERE tenant_id = ${tenantId} AND project IN ${tx(from)}`;
      await tx`UPDATE gate_leases SET revoked_at = now() WHERE tenant_id = ${tenantId} AND workspace_id IN ${tx(from)} AND revoked_at IS NULL`;
      for (const t of movedTables) {
        await tx`UPDATE ${tx(t)} SET workspace_id = ${into} WHERE tenant_id = ${tenantId} AND workspace_id IN ${tx(from)}`;
      }
      await tx`UPDATE eval_report_tokens SET revoked_at = now() WHERE tenant_id = ${tenantId} AND workspace_id IN ${tx(from)} AND revoked_at IS NULL`;
      await tx`DELETE FROM tenant_integrations WHERE tenant_id = ${tenantId} AND project IN ${tx(from)}`;
      if (opts.copyMembers) {
        for (const [email, roles] of expectedTarget) {
          if (!affectedEmails.includes(email)) continue;
          await tx`
            INSERT INTO workspace_members (email, workspace_id, roles) VALUES (${email}, ${into}, ${tx.json(roles)})
            ON CONFLICT (email, workspace_id) DO UPDATE SET roles = EXCLUDED.roles`;
        }
      }
      await tx`DELETE FROM workspace_members WHERE workspace_id IN ${tx(from)}`;
      const sessions = sessionMatch(tx, affectedEmails, from);
      await tx`UPDATE oauth_refresh_tokens SET revoked_at = now() WHERE ${sessions} AND revoked_at IS NULL`;
      await tx`DELETE FROM oauth_codes WHERE ${sessions}`;
      await tx`UPDATE workspaces SET merged_into = ${into}, merged_at = now() WHERE workspace_id IN ${tx(from)}`;

      if (hooks.afterMutations) await hooks.afterMutations(tx);

      // --- Verificación -------------------------------------------------------------------------
      const after = await fingerprintAll(tx, tables, fpOpts);
      const failures = diffFingerprints(before, after);
      const one = async (q: Promise<{ n: number }[]>): Promise<number> => (await q)[0]?.n ?? 0;

      // Defensa: un flow que ya era historial conserva su origen real.
      const archivedAfter = await tx<{ flow_id: string; merged_from: string }[]>`
        SELECT flow_id, merged_from FROM flows WHERE flow_id IN ${tx(archivedBefore.length ? archivedBefore.map((f) => f.flow_id) : [NONE])} ORDER BY flow_id`;
      if (JSON.stringify(archivedAfter.map((f) => [f.flow_id, f.merged_from])) !== JSON.stringify(archivedBefore.map((f) => [f.flow_id, f.merged_from]))) {
        failures.push('flows: cambió el merged_from de un flow que ya era historial');
      }
      const movedFlows = await one(tx`SELECT count(*)::int AS n FROM flows WHERE tenant_id = ${tenantId} AND project = ${into}`);
      if (movedFlows !== flowsIntoBefore[0]!.n + flowsBefore[0]!.n) failures.push('flows: no todos pasaron al destino');
      const leftFlows = await one(tx`SELECT count(*)::int AS n FROM flows WHERE tenant_id = ${tenantId} AND project IN ${tx(from)}`);
      if (leftFlows !== 0) failures.push('flows: quedaron flows en los orígenes');
      const merged = await one(
        tx`SELECT count(*)::int AS n FROM flows WHERE tenant_id = ${tenantId} AND project = ${into} AND merged_from IN ${tx(from)}`,
      );
      if (merged !== flowsBefore[0]!.n) failures.push('flows: merged_from no quedó en todos los movidos');
      for (const t of movedTables) {
        const left = await one(tx`SELECT count(*)::int AS n FROM ${tx(t)} WHERE tenant_id = ${tenantId} AND workspace_id IN ${tx(from)}`);
        const now = await counted(t);
        if (left !== 0) failures.push(`${t}: quedaron filas en los orígenes`);
        if (now !== intoBefore[t]! + originBefore[t]!) failures.push(`${t}: conteo del destino ${now}, esperado ${intoBefore[t]! + originBefore[t]!}`);
      }
      const liveLeases = await one(
        tx`SELECT count(*)::int AS n FROM gate_leases WHERE lease_hash IN ${tx(leaseHashes.length ? leaseHashes : [NONE])} AND revoked_at IS NULL`,
      );
      if (liveLeases !== 0) failures.push('gate_leases: quedaron leases vigentes de los orígenes');
      const liveTokens = await one(
        tx`SELECT count(*)::int AS n FROM eval_report_tokens WHERE tenant_id = ${tenantId} AND workspace_id IN ${tx(from)} AND revoked_at IS NULL`,
      );
      if (liveTokens !== 0) failures.push('eval_report_tokens: quedaron tokens vigentes');
      const integLeft = await one(tx`SELECT count(*)::int AS n FROM tenant_integrations WHERE tenant_id = ${tenantId} AND project IN ${tx(from)}`);
      if (integLeft !== 0) failures.push('tenant_integrations: quedaron integraciones en los orígenes');
      const membersLeft = await one(tx`SELECT count(*)::int AS n FROM workspace_members WHERE workspace_id IN ${tx(from)}`);
      if (membersLeft !== 0) failures.push('workspace_members: quedaron miembros en los orígenes');
      const targetMembers = await tx<MemberRow[]>`SELECT email, workspace_id, roles FROM workspace_members WHERE workspace_id = ${into}`;
      const got = new Map(targetMembers.map((m) => [m.email, sorted(rolesOf(m.roles))]));
      const want = new Map([...expectedTarget].map(([e, r]) => [e, sorted(r)]));
      if (JSON.stringify([...got].sort()) !== JSON.stringify([...want].sort())) failures.push('workspace_members: los miembros del destino no son los esperados');
      const audit = await one(
        tx`SELECT count(*)::int AS n FROM workspace_settings_audit WHERE id > ${max} AND setting = 'merged_into' AND workspace_id IN ${tx(from)}`,
      );
      if (audit !== from.length) failures.push('workspace_settings_audit: falta la fila de auditoría de algún origen');
      const marks = await one(
        tx`SELECT count(*)::int AS n FROM workspaces WHERE workspace_id IN ${tx(from)} AND merged_into = ${into} AND merged_at IS NOT NULL`,
      );
      if (marks !== from.length) failures.push('workspaces: algún origen no quedó marcado');
      const liveRt = await one(tx`SELECT count(*)::int AS n FROM oauth_refresh_tokens WHERE ${sessions} AND revoked_at IS NULL`);
      if (liveRt !== 0) failures.push('oauth_refresh_tokens: quedaron tokens vigentes');
      const codes = await one(tx`SELECT count(*)::int AS n FROM oauth_codes WHERE ${sessions}`);
      if (codes !== 0) failures.push('oauth_codes: quedaron códigos');

      if (failures.length) throw new VerificationError(failures, planOut);
      return { ...planOut, merged: true, duration_ms: Date.now() - started, fingerprints: before };
    });
  } catch (err) {
    if (err instanceof ProblemsError) {
      return { ...err.plan, merged: false, duration_ms: Date.now() - started };
    }
    if (err instanceof VerificationError) {
      return { ...err.plan, ok: false, merged: false, duration_ms: Date.now() - started, verification_failures: err.failures };
    }
    throw err;
  }
}
