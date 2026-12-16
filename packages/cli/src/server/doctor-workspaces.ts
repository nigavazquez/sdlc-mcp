import { envValue, JIRA_WRITE_PERMISSIONS, secretEnvName } from './secrets.js';
import { NOTION_VERSION } from './credentials.js';
import { byRepoIdentity } from './repo-identity.js';
import type { DockerOps } from './types.js';

export type CheckStatus = 'ok' | 'warn' | 'fail';
export interface CheckResult {
  name: string;
  status: CheckStatus;
  detail: string;
}

/**
 * Chequeos de `sdlc server doctor` por workspace con configuración nueva (RFC
 * jira-y-flujo-configurable, "Diagnóstico de la instancia"): Jira o Notion como task_system, `process`
 * o varios destinos de documentos. Un workspace sin nada de eso no suma ninguna línea: la
 * salida de una instancia sin configuración nueva es la de siempre (REQ-19).
 *
 * La config se lee de la base (tenant_integrations) con psql dentro del contenedor, así no
 * hace falta sesión de admin ni clonar el repo. Si la lectura falla, no se suma nada: los
 * chequeos de contenedores y migraciones ya informan una base caída.
 */

interface Ref {
  kind?: string;
  secret_ref?: string;
  settings?: Record<string, unknown>;
}
export interface WorkspaceRow {
  tenant_id?: string;
  project: string;
  task_system?: Ref | null;
  doc_store?: Ref | Ref[] | null;
  process?: { flow_origins?: string[]; review?: { enabled?: boolean; level?: string; by_repo?: Record<string, string> } } | null;
  /** Repos (en minúsculas) de los componentes de los flows del workspace. */
  flow_repos?: string[] | null;
  /** Review del último día; null/ausente = sin eventos de review. */
  review_day?: ReviewDay | null;
  /** La consulta de repos y salud del review falló: el resto de los chequeos sigue, esto se avisa. */
  review_unavailable?: boolean;
}
export interface ReviewDay {
  publish_failed: number;
  firmas: number;
  by_level: { level: string | null; reviews: number; p95_ms: number | null }[];
  candidates: number;
  discarded: number;
}

const SQL_BASE =
  "select coalesce(json_agg(json_build_object('tenant_id',tenant_id,'project',project,'task_system',task_system,'doc_store',doc_store,'process',process) order by tenant_id, project),'[]'::json) from tenant_integrations t";
/** Los workspaces unidos a otro (workspaces.merged_into) no se chequean: ya no tienen integración ni la necesitan. */
const NOT_MERGED = " where not exists (select 1 from workspaces w where w.workspace_id = t.project and w.merged_into is not null)";
const SQL = SQL_BASE + NOT_MERGED;

// Las mismas consultas que docs/runbook-review.md, acotadas al último día y al workspace.
const REVIEW_EVENTS =
  "from flow_events e join flows f on f.flow_id = e.flow_id where f.tenant_id = t.tenant_id and f.project = t.project and e.ts > now() - interval '1 day'";
const REVIEW_BASE =
  "select coalesce(json_agg(json_build_object('tenant_id',tenant_id,'project',project," +
  "'flow_repos',(select coalesce(json_agg(distinct lower(c->>'repo')),'[]'::json) from flows f, jsonb_array_elements(f.components) c where f.tenant_id = t.tenant_id and f.project = t.project and c->>'repo' is not null)," +
  "'review_day',(select case when count(*) = 0 then null else json_build_object(" +
  `'publish_failed',count(*) filter (where e.type = 'review.publish_failed'),` +
  `'firmas',count(*) filter (where e.type = 'review.outcome.submitted' and e.payload ? 'round'),` +
  `'by_level',(select coalesce(json_agg(json_build_object('level',l.level,'reviews',l.n,'p95_ms',l.p95) order by l.level),'[]'::json) from (select e2.payload->>'level' as level, count(*) as n, percentile_cont(0.95) within group (order by (e2.payload->>'duration_ms')::numeric) as p95 from flow_events e2 join flows f2 on f2.flow_id = e2.flow_id where f2.tenant_id = t.tenant_id and f2.project = t.project and e2.type = 'review.outcome.submitted' and e2.payload ? 'duration_ms' and e2.ts > now() - interval '1 day' group by 1) l),` +
  `'candidates',coalesce(sum((select coalesce(sum(v::int),0) from json_each_text((e.payload->'stats'->'candidates')::json) j(k,v))) filter (where e.type = 'review.outcome.submitted' and e.payload ? 'stats'),0),` +
  `'discarded',coalesce(sum((select coalesce(sum(v::int),0) from json_each_text((e.payload->'stats'->'discarded')::json) j(k,v))) filter (where e.type = 'review.outcome.submitted' and e.payload ? 'stats'),0)` +
  `) end ${REVIEW_EVENTS} and e.type in ('review.publish_failed','review.outcome.submitted')))` +
  " order by tenant_id, project),'[]'::json) from tenant_integrations t";

const REVIEW_SQL = REVIEW_BASE + NOT_MERGED;

/** `null`: psql salió con error (por ejemplo, columna inexistente); `undefined`: respondió algo ilegible o vacío. */
async function psql(docker: DockerOps, dir: string, sql: string): Promise<WorkspaceRow[] | undefined | null> {
  try {
    const r = await docker.compose(dir, ['exec', '-T', 'postgres', 'psql', '-U', 'sdlc', '-d', 'sdlc', '-tA', '-c', sql]);
    if (r.code !== 0) return null;
    const line = r.output.trim().split('\n').filter(Boolean).pop();
    if (!line) return undefined;
    const rows = JSON.parse(line) as unknown;
    return Array.isArray(rows) ? (rows as WorkspaceRow[]) : undefined;
  } catch {
    return null;
  }
}

export async function readWorkspaces(docker: DockerOps, dir: string): Promise<WorkspaceRow[]> {
  // Una base anterior a la migración 0024 no tiene merged_into: la consulta falla y se lee sin el filtro.
  const first = await psql(docker, dir, SQL);
  const rows = (first === null ? await psql(docker, dir, SQL_BASE) : first) ?? [];
  if (rows.length === 0) return rows;
  // Consulta aparte: si falla (esquema distinto, timeout), los demás chequeos siguen y se avisa.
  const firstExtra = await psql(docker, dir, REVIEW_SQL);
  const extra = firstExtra === null ? await psql(docker, dir, REVIEW_BASE) : firstExtra;
  const byKey = new Map((extra ?? []).map((e) => [`${e.tenant_id}/${e.project}`, e]));
  return rows.map((w) => {
    const e = byKey.get(`${w.tenant_id}/${w.project}`);
    return extra && e ? { ...w, flow_repos: e.flow_repos ?? [], review_day: e.review_day ?? null } : { ...w, review_unavailable: true };
  });
}

const docList = (d: WorkspaceRow['doc_store']): Ref[] => (!d ? [] : Array.isArray(d) ? d : [d]);
const label = (w: WorkspaceRow) => (w.project === '' ? 'workspace (por defecto)' : `workspace ${w.project}`);
const str = (v: unknown): v is string => typeof v === 'string' && v !== '';

/** ¿Tiene configuración de los tres ejes? Si no, el doctor no dice nada de él. */
export function hasNewConfig(w: WorkspaceRow): boolean {
  return w.task_system?.kind === 'jira' || w.task_system?.kind === 'notion' || Boolean(w.process) || Array.isArray(w.doc_store);
}

/** Por qué un destino de documentos no resolvería (lo que exige el factory del server), o undefined. */
function docStoreProblem(ref: Ref): string | undefined {
  const s = ref.settings ?? {};
  if (ref.kind === 'google-drive') {
    if (!ref.secret_ref) return 'falta secret_ref (las credenciales de Drive)';
    if (str(s.sharedDriveId) === str(s.rootFolderId)) return 'hace falta exactamente uno de settings.sharedDriveId o settings.rootFolderId';
    return undefined;
  }
  if (ref.kind === 'github-repo') {
    if (!ref.secret_ref) return 'falta secret_ref (el token de GitHub)';
    if (!str(s.owner) || !str(s.repo)) return 'faltan settings.owner y settings.repo';
    return undefined;
  }
  return `kind "${ref.kind ?? ''}" desconocido (google-drive o github-repo)`;
}

export interface WorkspaceCheckCtx {
  env: string;
  fetch: typeof fetch;
  withTimeout: <T>(p: Promise<T>, ms: number, what: string) => Promise<T>;
  checkMs: number;
}

async function checkJira(w: WorkspaceRow, ctx: WorkspaceCheckCtx): Promise<CheckResult[]> {
  const ts = w.task_system!;
  const name = `${label(w)}: jira`;
  const s = ts.settings ?? {};
  const out: CheckResult[] = [];
  if (!ts.secret_ref) {
    return [{ name, status: 'fail', detail: 'task_system.secret_ref: falta. Corré `sdlc server credentials jira` y poné el secret_ref que muestra.' }];
  }
  const variable = secretEnvName(ts.secret_ref);
  const secret = envValue(ctx.env, variable);
  if (secret === undefined || secret === '') {
    return [{ name, status: 'fail', detail: `task_system.secret_ref ${ts.secret_ref}: falta ${variable} en el .env. Corré \`sdlc server credentials jira --workspace ${w.project}\`.` }];
  }
  out.push({ name, status: 'ok', detail: `secret_ref ${ts.secret_ref} (${variable} en el .env)` });
  const site = typeof s.site === 'string' ? s.site.trim().toLowerCase() : '';
  const project = typeof s.project_key === 'string' ? s.project_key.trim().toUpperCase() : '';
  if (!/^[a-z0-9-]+\.atlassian\.net$/.test(site)) {
    out.push({ name: `${label(w)}: jira sitio`, status: 'fail', detail: `task_system.settings.site "${site}": tiene que ser {empresa}.atlassian.net.` });
    return out;
  }
  if (!/^[A-Z][A-Z0-9_]*$/.test(project)) {
    out.push({ name: `${label(w)}: jira proyecto`, status: 'fail', detail: `task_system.settings.project_key "${project}": tiene que ser la clave del proyecto (ej. PRJ).` });
    return out;
  }
  const headers = { authorization: `Basic ${Buffer.from(secret).toString('base64')}`, accept: 'application/json', 'user-agent': 'sdlc-cli' };
  const get = (path: string) =>
    ctx.withTimeout(ctx.fetch(`https://${site}/rest/api/3${path}`, { headers, redirect: 'manual' }), ctx.checkMs, `Jira ${path.split('?')[0]}`);
  try {
    const me = await get('/myself');
    if (me.status === 401 || me.status === 403) {
      out.push({ name: `${label(w)}: jira responde`, status: 'fail', detail: `Jira rechazó el token (${me.status}). Generá uno nuevo: \`sdlc server credentials jira --workspace ${w.project}\`.` });
      return out;
    }
    if (!me.ok) {
      out.push({ name: `${label(w)}: jira responde`, status: 'fail', detail: `${site} respondió ${me.status} en /myself. Revisá task_system.settings.site.` });
      return out;
    }
    const proj = await get(`/project/${encodeURIComponent(project)}`);
    if (!proj.ok) {
      out.push({
        name: `${label(w)}: jira proyecto`,
        status: 'fail',
        detail: [401, 403, 404].includes(proj.status)
          ? `el token no ve el proyecto ${project}. Dale "Browse projects" en ese proyecto.`
          : `Jira respondió ${proj.status} en /project/${project}.`,
      });
      return out;
    }
    out.push({ name: `${label(w)}: jira responde`, status: 'ok', detail: `${site} responde y el token ve el proyecto ${project}` });
    const perms = await get(`/mypermissions?projectKey=${encodeURIComponent(project)}&permissions=BROWSE_PROJECTS,${JIRA_WRITE_PERMISSIONS.join(',')}`);
    if (perms.ok) {
      const granted =
        ((await perms.json().catch(() => ({}))) as { permissions?: Record<string, { havePermission?: boolean }> }).permissions ?? {};
      const writes = JIRA_WRITE_PERMISSIONS.filter((p) => granted[p]?.havePermission);
      out.push(
        writes.length > 0
          ? { name: `${label(w)}: jira permisos`, status: 'warn', detail: `el token también puede escribir (${writes.join(', ')}). La integración sólo lee (comentar es opcional): conviene un usuario con sólo "Browse projects".` }
          : { name: `${label(w)}: jira permisos`, status: 'ok', detail: 'el token no tiene permisos de escritura de más' },
      );
    } else {
      out.push({ name: `${label(w)}: jira permisos`, status: 'warn', detail: `no pude revisar los permisos del token (/mypermissions respondió ${perms.status}).` });
    }
  } catch (e) {
    out.push({ name: `${label(w)}: jira responde`, status: 'fail', detail: `no pude conectar con ${site}: ${(e as Error).message}` });
  }
  return out;
}

/** Mismos nombres por default que el adapter del server: apps/server/src/adapters/notion-settings.ts (si cambian allá, cambian acá). */
const NOTION_DEFAULT_PROPS: Record<string, [string, string]> = {
  title: ['Name', 'title'],
  type: ['Tipo', 'select'],
  status: ['Estado', 'status'],
  parent: ['Padre', 'relation'],
  component: ['Componente', 'select'],
  blocked_by: ['Bloqueado por', 'relation'],
  labels: ['Etiquetas', 'multi_select'],
  estimate: ['', 'number'],
};

/** Propiedades que el adapter de Notion necesita, con los nombres de settings.properties o los default. */
function notionExpected(s: Record<string, unknown>): Array<[string, string]> {
  const p = typeof s.properties === 'object' && s.properties !== null ? (s.properties as Record<string, unknown>) : {};
  const out: Array<[string, string]> = [];
  for (const [key, [def, type]] of Object.entries(NOTION_DEFAULT_PROPS)) {
    const name = typeof p[key] === 'string' && p[key] !== '' ? (p[key] as string) : def;
    if (name) out.push([name, type]);
  }
  return out;
}

async function checkNotion(w: WorkspaceRow, ctx: WorkspaceCheckCtx): Promise<CheckResult[]> {
  const ts = w.task_system!;
  const name = `${label(w)}: notion`;
  const s = ts.settings ?? {};
  const cmd = `\`sdlc server credentials notion --workspace ${w.project}\``;
  if (!ts.secret_ref) {
    return [{ name, status: 'fail', detail: `task_system.secret_ref: falta. Corré ${cmd} y poné el secret_ref que muestra.` }];
  }
  const variable = secretEnvName(ts.secret_ref);
  const secret = envValue(ctx.env, variable);
  if (secret === undefined || secret === '') {
    return [{ name, status: 'fail', detail: `task_system.secret_ref ${ts.secret_ref}: falta ${variable} en el .env. Corré ${cmd}.` }];
  }
  const out: CheckResult[] = [{ name, status: 'ok', detail: `secret_ref ${ts.secret_ref} (${variable} en el .env)` }];
  const dsId = typeof s.data_source_id === 'string' ? s.data_source_id.trim() : '';
  if (!/^[0-9a-f]{32}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(dsId)) {
    out.push({ name: `${label(w)}: notion base`, status: 'fail', detail: `task_system.settings.data_source_id "${dsId}": tiene que ser el id de la base (32 hex o UUID).` });
    return out;
  }
  const headers = { authorization: `Bearer ${secret}`, 'notion-version': NOTION_VERSION, accept: 'application/json', 'user-agent': 'sdlc-cli' };
  const get = (path: string) =>
    ctx.withTimeout(ctx.fetch(`https://api.notion.com${path}`, { headers, redirect: 'manual' }), ctx.checkMs, `Notion ${path.split('/').slice(0, 3).join('/')}`);
  // El chequeo que está corriendo: si la red falla a mitad de camino, el fail lleva su nombre.
  let step = 'notion responde';
  try {
    const me = await get('/v1/users/me');
    if (me.status === 401) {
      out.push({ name: `${label(w)}: notion responde`, status: 'fail', detail: `Notion rechazó el token (401). Copiá el token de la integración de nuevo: ${cmd}.` });
      return out;
    }
    if (!me.ok) {
      out.push({ name: `${label(w)}: notion responde`, status: 'fail', detail: `Notion respondió ${me.status} en /v1/users/me.` });
      return out;
    }
    out.push({ name: `${label(w)}: notion responde`, status: 'ok', detail: 'api.notion.com responde y acepta el token' });

    const base = `${label(w)}: notion base`;
    step = 'notion base';
    const ds = await get(`/v1/data_sources/${encodeURIComponent(dsId)}`);
    if (ds.status === 404) {
      out.push({ name: base, status: 'fail', detail: `la base ${dsId} no está compartida con la integración, o el id está mal (404). En la conexión de Notion: Content access → Edit access. El id es el de la fuente de datos (Copy data source ID), no el de la URL.` });
      return out;
    }
    if (ds.status === 403) {
      out.push({ name: base, status: 'fail', detail: `faltan capabilities de la integración para leer la base ${dsId} (403): activá "Read content".` });
      return out;
    }
    if (!ds.ok) {
      out.push({ name: base, status: 'fail', detail: `Notion respondió ${ds.status} en /v1/data_sources/${dsId}.` });
      return out;
    }
    out.push({ name: base, status: 'ok', detail: `la base ${dsId} está compartida con la integración` });

    step = 'notion propiedades';
    const props = ((await ds.json().catch(() => ({}))) as { properties?: Record<string, { type?: string }> }).properties ?? {};
    const problems = notionExpected(s).flatMap(([prop, type]) => {
      const found = props[prop]?.type;
      if (found === undefined) return [`falta "${prop}" (tiene que ser ${type})`];
      return found === type ? [] : [`"${prop}" es ${found} y tiene que ser ${type}`];
    });
    out.push(
      problems.length > 0
        ? { name: `${label(w)}: notion propiedades`, status: 'fail', detail: `${problems.join('; ')}. Corregí la base o settings.properties.` }
        : { name: `${label(w)}: notion propiedades`, status: 'ok', detail: 'todas las propiedades existen con su tipo' },
    );
  } catch (e) {
    out.push({ name: `${label(w)}: ${step}`, status: 'fail', detail: `no pude conectar con Notion: ${(e as Error).message}` });
  }
  return out;
}

/** `standard (deep en org/core)`: el nivel del workspace y los overrides por repo; undefined sin process.review. */
export function reviewLine(w: WorkspaceRow): string | undefined {
  const r = w.process?.review;
  if (!r) return undefined;
  if (r.enabled === false) return 'off';
  const overrides = Object.entries(r.by_repo ?? {}).map(([repo, lvl]) => `${lvl} en ${repo}`);
  return `${r.level ?? 'standard'}${overrides.length > 0 ? ` (${overrides.join(', ')})` : ''}`;
}

/**
 * Un aviso por clave de process.review.by_repo que no coincide con ningún repo de los flows del
 * workspace. Se compara como lo hace el server (identidad owner/repo u org/project/repo en
 * minúsculas): los componentes pueden estar guardados como URL, scp o con .git.
 */
export function byRepoWarnings(w: WorkspaceRow): CheckResult[] {
  const keys = Object.keys(w.process?.review?.by_repo ?? {});
  if (keys.length === 0) return [];
  const repos = new Set((w.flow_repos ?? []).map((r) => byRepoIdentity(r) ?? r.trim().toLowerCase()));
  return keys
    .filter((k) => !repos.has(k.trim().toLowerCase()))
    .map((k) => ({
      name: `${label(w)}: review by_repo`,
      status: 'warn' as const,
      detail: `process.review.by_repo "${k}": ningún flow del workspace tiene componentes en ese repo (¿typo?).`,
    }));
}

/** Resumen del último día del review del workspace; undefined si el review no está prendido. */
export function reviewDayCheck(w: WorkspaceRow): CheckResult | undefined {
  if (!w.process?.review || w.process.review.enabled === false) return undefined;
  const name = `${label(w)}: review último día`;
  const d = w.review_day;
  if (!d) return { name, status: 'ok', detail: 'sin datos del último día (no hubo eventos de review)' };
  const pct = (a: number, b: number) => (b > 0 ? `${Math.round((1000 * a) / b) / 10} %` : 'sin datos');
  const failed = `publish_failed ${d.publish_failed}/${d.firmas} (${pct(d.publish_failed, d.firmas)})`;
  const levels =
    d.by_level.length === 0
      ? 'p95 sin datos'
      : 'p95 ' + d.by_level.map((l) => `${l.level ?? '?'} ${l.p95_ms == null ? 'sin datos' : `${Math.round(l.p95_ms / 6000) / 10} min`} (${l.reviews})`).join(', ');
  const disc = `descartados ${d.discarded}/${d.candidates} (${pct(d.discarded, d.candidates)})`;
  const high = d.firmas > 0 && d.publish_failed / d.firmas > 0.01;
  return { name, status: high ? 'warn' : 'ok', detail: `${failed}; ${levels}; ${disc}` };
}

export async function checkWorkspaces(rows: WorkspaceRow[], ctx: WorkspaceCheckCtx): Promise<CheckResult[]> {
  const out: CheckResult[] = [];
  for (const w of rows.filter(hasNewConfig)) {
    if (w.task_system?.kind === 'jira') out.push(...(await checkJira(w, ctx)));
    if (w.task_system?.kind === 'notion') out.push(...(await checkNotion(w, ctx)));

    if (w.process?.flow_origins?.includes('ticket')) {
      const map = w.task_system?.settings?.component_map;
      const ok = typeof map === 'object' && map !== null && !Array.isArray(map) && Object.keys(map).length > 0;
      if (w.task_system?.kind !== 'jira' && w.task_system?.kind !== 'notion') {
        out.push({ name: `${label(w)}: flow_origins`, status: 'fail', detail: 'process.flow_origins incluye ticket pero task_system.kind no es jira ni notion.' });
      } else if (!ok) {
        out.push({
          name: `${label(w)}: component_map`,
          status: 'fail',
          detail: 'task_system.settings.component_map: está vacío y process.flow_origins incluye ticket. Mapeá cada componente a { repo, base_branch }.',
        });
      } else {
        out.push({ name: `${label(w)}: component_map`, status: 'ok', detail: `${Object.keys(map as object).length} component(s) mapeados` });
      }
    }

    const review = reviewLine(w);
    if (review) out.push({ name: `${label(w)}: review`, status: 'ok', detail: review });
    if (w.process?.review && w.process.review.enabled !== false) {
      if (w.review_unavailable) {
        out.push({ name: `${label(w)}: review último día`, status: 'warn', detail: 'no pude leer los repos de los flows ni los eventos de review (la consulta falló); no se revisó by_repo ni el resumen.' });
      } else {
        out.push(...byRepoWarnings(w));
        const day = reviewDayCheck(w);
        if (day) out.push(day);
      }
    }

    const docs = docList(w.doc_store);
    docs.forEach((ref, i) => {
      const field = Array.isArray(w.doc_store) ? `doc_store[${i}]` : 'doc_store';
      const problem = docStoreProblem(ref);
      const variable = ref.secret_ref ? secretEnvName(ref.secret_ref) : undefined;
      const missingSecret = variable !== undefined && !envValue(ctx.env, variable);
      const dup = docs.findIndex((d) => d.kind === ref.kind) !== i;
      const nm = `${label(w)}: ${field}`;
      if (problem) out.push({ name: nm, status: 'fail', detail: `${field}: ${problem}.` });
      else if (dup) out.push({ name: nm, status: 'fail', detail: `${field}.kind: hay dos destinos con kind "${ref.kind}"; un destino por kind.` });
      else if (missingSecret) out.push({ name: nm, status: 'fail', detail: `${field}.secret_ref ${ref.secret_ref}: falta ${variable} en el .env.` });
      else if (Array.isArray(w.doc_store)) out.push({ name: nm, status: 'ok', detail: `${ref.kind}${i === 0 ? ' (principal)' : ''} resuelve` });
    });
  }
  return out;
}
