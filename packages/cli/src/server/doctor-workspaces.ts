import type { DockerOps } from './types.js';

export type CheckStatus = 'ok' | 'warn' | 'fail';
export interface CheckResult {
  name: string;
  status: CheckStatus;
  detail: string;
}

/**
 * Chequeos de `sdlc server doctor` por workspace con configuración nueva (RFC
 * jira-y-flujo-configurable, "Diagnóstico de la instancia"): Jira como task_system, `process`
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
  process?: { flow_origins?: string[] } | null;
}

export const JIRA_WRITE_PERMISSIONS = ['ADD_COMMENTS', 'CREATE_ISSUES', 'EDIT_ISSUES', 'TRANSITION_ISSUES'] as const;

const SQL =
  "select coalesce(json_agg(json_build_object('tenant_id',tenant_id,'project',project,'task_system',task_system,'doc_store',doc_store,'process',process) order by tenant_id, project),'[]'::json) from tenant_integrations";

/** Mismo mapeo que el resolver del server (apps/server/src/secrets/env.ts): `aws-sm://jira-prj` → `SECRET_JIRA_PRJ`. */
export function secretEnvName(ref: string): string {
  const noScheme = ref.includes('://') ? ref.slice(ref.indexOf('://') + 3) : ref;
  const name = noScheme.split('#')[0]!;
  return `SECRET_${name.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
}

/** El valor de una clave del `.env`, sin las comillas simples con las que lo escribe `credentials`. */
export function envValue(env: string, key: string): string | undefined {
  const raw = new RegExp(`^${key}=(.*)$`, 'm').exec(env)?.[1];
  if (raw === undefined) return undefined;
  return raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2 ? raw.slice(1, -1).replace(/'\\''/g, "'") : raw;
}

export async function readWorkspaces(docker: DockerOps, dir: string): Promise<WorkspaceRow[]> {
  try {
    const r = await docker.compose(dir, ['exec', '-T', 'postgres', 'psql', '-U', 'sdlc', '-d', 'sdlc', '-tA', '-c', SQL]);
    if (r.code !== 0) return [];
    const line = r.output.trim().split('\n').filter(Boolean).pop();
    if (!line) return [];
    const rows = JSON.parse(line) as unknown;
    return Array.isArray(rows) ? (rows as WorkspaceRow[]) : [];
  } catch {
    return [];
  }
}

const docList = (d: WorkspaceRow['doc_store']): Ref[] => (!d ? [] : Array.isArray(d) ? d : [d]);
const label = (w: WorkspaceRow) => (w.project === '' ? 'workspace (por defecto)' : `workspace ${w.project}`);
const str = (v: unknown): v is string => typeof v === 'string' && v !== '';

/** ¿Tiene configuración de los tres ejes? Si no, el doctor no dice nada de él. */
export function hasNewConfig(w: WorkspaceRow): boolean {
  return w.task_system?.kind === 'jira' || Boolean(w.process) || Array.isArray(w.doc_store);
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

export async function checkWorkspaces(rows: WorkspaceRow[], ctx: WorkspaceCheckCtx): Promise<CheckResult[]> {
  const out: CheckResult[] = [];
  for (const w of rows.filter(hasNewConfig)) {
    if (w.task_system?.kind === 'jira') out.push(...(await checkJira(w, ctx)));

    if (w.process?.flow_origins?.includes('ticket')) {
      const map = w.task_system?.settings?.component_map;
      const ok = typeof map === 'object' && map !== null && !Array.isArray(map) && Object.keys(map).length > 0;
      if (w.task_system?.kind !== 'jira') {
        out.push({ name: `${label(w)}: flow_origins`, status: 'fail', detail: 'process.flow_origins incluye ticket pero task_system.kind no es jira.' });
      } else if (!ok) {
        out.push({
          name: `${label(w)}: component_map`,
          status: 'fail',
          detail: 'task_system.settings.component_map: está vacío y process.flow_origins incluye ticket. Mapeá cada Component de Jira a { repo, base_branch }.',
        });
      } else {
        out.push({ name: `${label(w)}: component_map`, status: 'ok', detail: `${Object.keys(map as object).length} component(s) mapeados` });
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
