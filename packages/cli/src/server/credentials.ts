import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { lineDiff } from '../init/diff.js';
import { JIRA_WRITE_PERMISSIONS, secretEnvName } from './secrets.js';
import { maskEnv, maskSecret } from './files.js';
import type { Docker, ServerPrompter } from './types.js';

/**
 * Pasos guiados de las credenciales externas (RFC cli-sdlc-server, historia C4): el
 * login con Google, Drive y GitHub. Los usa `init` (cada uno se puede saltear) y
 * `sdlc server credentials google|drive|github|jira|notion`, que lo re-ejecuta sobre una instancia.
 */

export type CredentialKind = 'google' | 'drive' | 'github' | 'jira' | 'notion';
export const CREDENTIAL_KINDS: readonly CredentialKind[] = ['google', 'drive', 'github', 'jira', 'notion'];

/** Puerto fijo del redirect de Drive: el navegador corre en el host y el script en el contenedor. */
export const DRIVE_AUTH_PORT = 8765;

export interface StepContext {
  dir: string;
  publicUrl: string;
  prompter: ServerPrompter;
  docker: Docker;
  fetch: typeof fetch;
  log: (line: string) => void;
  /** Respuestas de Jira por flag (modo sin preguntas). */
  jira?: JiraFlags;
  /** Respuestas de Notion por flag (modo sin preguntas). */
  notion?: NotionFlags;
}

/** Un paso que no puede seguir: el comando sale con error y no escribe nada. */
export class StepFailed extends Error {}

/** Lo que el paso deja en el `.env`, o `null` si la persona lo salteó. */
export type StepResult = Record<string, string> | null;

/** Login de las personas: client OAuth "Web application" con el redirect exacto. */
export async function googleStep(ctx: StepContext): Promise<StepResult> {
  const { log, prompter } = ctx;
  log('');
  log('Login con Google (OIDC):');
  log('  1. https://console.cloud.google.com/apis/credentials → Crear credenciales → ID de cliente de OAuth');
  log('  2. Tipo "Aplicación web". URI de redireccionamiento autorizado, exacto:');
  log(`       ${ctx.publicUrl}/oauth/callback`);
  log('  Dejá el client id vacío para saltear y completarlo con `sdlc server credentials google`.');
  const id = (await prompter.ask('Google client id', '')).trim();
  if (!id) return null;
  const secret = (await prompter.secret('Google client secret')).trim();
  if (!secret) {
    log('  Sin client secret: salteado.');
    return null;
  }
  log(`  client secret: ${maskSecret(secret)}`);
  return { GOOGLE_CLIENT_ID: id, GOOGLE_CLIENT_SECRET: secret };
}

/**
 * Drive en "Mi unidad": la credencial `authorized_user` con scope `drive.file` (el server
 * sólo ve lo que crea). La saca el script de la imagen; acá sólo se captura su stdout.
 */
export async function driveStep(ctx: StepContext): Promise<StepResult> {
  const { log, prompter } = ctx;
  log('');
  log('Documentos en Google Drive ("Mi unidad"), scope drive.file (sólo lo que crea el server):');
  log('  1. En la misma consola, otro ID de cliente de OAuth de tipo "App de escritorio".');
  log('     No hace falta registrar redirect: el script escucha en http://127.0.0.1:' + DRIVE_AUTH_PORT + '.');
  log('  Dejá el client id vacío para saltear y completarlo con `sdlc server credentials drive`.');
  const id = (await prompter.ask('Client id de escritorio para Drive', '')).trim();
  if (!id) return null;
  const secret = (await prompter.secret('Client secret de Drive')).trim();
  if (!secret) {
    log('  Sin client secret: salteado.');
    return null;
  }
  log('  Abrí la URL que aparece abajo e iniciá sesión con la cuenta dueña de los documentos.');
  const r = await ctx.docker.composeAuth(
    ctx.dir,
    [
      'run', '--rm', '--no-deps',
      '-p', `127.0.0.1:${DRIVE_AUTH_PORT}:${DRIVE_AUTH_PORT}`,
      '-e', `DRIVE_AUTH_PORT=${DRIVE_AUTH_PORT}`,
      '-e', 'DRIVE_AUTH_HOST=0.0.0.0',
      // Sin valor: docker los toma del entorno del proceso, no de la línea de comandos.
      '-e', 'GOOGLE_DRIVE_CLIENT_ID',
      '-e', 'GOOGLE_DRIVE_CLIENT_SECRET',
      'server', 'node', 'dist/scripts/google-drive-auth.js', '-',
    ],
    { GOOGLE_DRIVE_CLIENT_ID: id, GOOGLE_DRIVE_CLIENT_SECRET: secret },
  );
  const cred = r.stdout.trim();
  let parsed: { type?: string; refresh_token?: string } | undefined;
  try {
    parsed = JSON.parse(cred) as typeof parsed;
  } catch {
    parsed = undefined;
  }
  if (r.code !== 0 || parsed?.type !== 'authorized_user' || !parsed.refresh_token) {
    log('  ✗ No se obtuvo la credencial de Drive. Reintentá con `sdlc server credentials drive`.');
    return null;
  }
  log(`  ✓ Credencial de Drive (refresh token ${maskSecret(parsed.refresh_token)})`);
  log('  En el panel, el doc store google-drive va con secret_ref aws-sm://gdrive-user y settings.rootFolderId=root.');
  return { SECRET_GDRIVE_USER: JSON.stringify(parsed) };
}

/** GitHub: un PAT fine-grained con lo mínimo para issues y PRs. */
export async function githubStep(ctx: StepContext): Promise<StepResult> {
  const { log, prompter } = ctx;
  log('');
  log('GitHub (issues como sistema de tareas y PRs):');
  log('  1. https://github.com/settings/personal-access-tokens/new (fine-grained)');
  log('  2. Repository access: sólo los repos del proyecto.');
  log('  3. Permisos: Issues → Read and write; Pull requests → Read and write; Metadata → Read (automático).');
  log('  Dejalo vacío para saltear y completarlo con `sdlc server credentials github`.');
  const token = (await prompter.secret('Token de GitHub')).trim();
  if (!token) return null;
  try {
    const r = await ctx.fetch('https://api.github.com/user', {
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'sdlc-cli' },
    });
    if (r.status === 401) {
      log('  ✗ GitHub rechazó el token (401). Salteado.');
      return null;
    }
    if (r.ok) {
      const { login } = (await r.json()) as { login?: string };
      log(`  ✓ Token de ${login ?? '?'} (${maskSecret(token)})`);
    } else {
      log(`  ! GitHub respondió ${r.status}; se guarda igual (${maskSecret(token)}).`);
    }
  } catch {
    log(`  ! No pude validar el token contra GitHub; se guarda igual (${maskSecret(token)}).`);
  }
  log('  En el panel, task_system y pr_provider github van con secret_ref aws-sm://github-token.');
  return { SECRET_GITHUB_TOKEN: token };
}

export interface JiraFlags {
  site?: string;
  project?: string;
  email?: string;
  workspace?: string;
  /** El API token, leído de stdin con `--token-stdin`. */
  token?: string;
}

/** `acme`, `acme.atlassian.net` o `https://acme.atlassian.net/` → `acme.atlassian.net`. */
export function normalizeJiraSite(site: string): string {
  const host = site.trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase();
  return host.includes('.') ? host : `${host}.atlassian.net`;
}

/** El `secret_ref` que va en el panel: `prj` → `aws-sm://jira-prj`. */
export function jiraSecretRef(workspace: string): string {
  return `aws-sm://jira-${workspace.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
}

/**
 * Nombre de la variable del `.env` de un workspace: `prj` → `SECRET_JIRA_PRJ`. Se deriva del
 * `secret_ref` con la regla del resolver del server (apps/server/src/secrets/env.ts), así
 * ambos nunca divergen.
 */
export function jiraSecretKey(workspace: string): string {
  return secretEnvName(jiraSecretRef(workspace));
}

/**
 * Jira Cloud (sólo lectura): valida el token con `myself`, `project` y `mypermissions`
 * antes de guardar nada. El secreto es `email:api_token` (Basic). El token no se imprime.
 */
export async function jiraStep(ctx: StepContext): Promise<StepResult> {
  const { log, prompter } = ctx;
  const flags = ctx.jira ?? {};
  log('');
  log('Jira Cloud (tickets como origen de los flows, sólo lectura):');
  log('  1. Un usuario de servicio con permiso "Browse projects" en el proyecto (no uno personal con permisos de escritura).');
  log('  2. https://id.atlassian.com/manage-profile/security/api-tokens → Crear token de API.');
  const siteRaw = flags.site ?? (await prompter.ask('Sitio de Jira (ej. acme.atlassian.net)', '')).trim();
  if (!siteRaw) throw new StepFailed('Falta el sitio de Jira (--site).');
  const site = normalizeJiraSite(siteRaw);
  const project = (flags.project ?? (await prompter.ask('Clave del proyecto (ej. PRJ)', ''))).trim().toUpperCase();
  if (!project) throw new StepFailed('Falta la clave del proyecto (--project).');
  const email = (flags.email ?? (await prompter.ask('Email del usuario de servicio', ''))).trim();
  if (!email) throw new StepFailed('Falta el email del usuario (--email).');
  const workspace = (flags.workspace ?? (await prompter.ask('Workspace de sdlc-mcp', project.toLowerCase()))).trim();
  if (!workspace) throw new StepFailed('Falta el workspace (--workspace).');
  const token = (flags.token ?? (await prompter.secret('API token de Jira'))).trim();
  if (!token) throw new StepFailed('Falta el API token (por --token-stdin o en el prompt).');

  const base = `https://${site}/rest/api/3`;
  const headers = {
    authorization: `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`,
    accept: 'application/json',
    'user-agent': 'sdlc-cli',
  };
  const get = async (path: string): Promise<Response> => {
    try {
      return await ctx.fetch(`${base}${path}`, { headers });
    } catch {
      throw new StepFailed(`No pude conectar con ${site}. Revisá el sitio (--site) y la red.`);
    }
  };

  const me = await get('/myself');
  if (me.status === 401 || me.status === 403) {
    throw new StepFailed(`Jira rechazó las credenciales (${me.status}). Revisá el email y generá un API token nuevo.`);
  }
  if (!me.ok) throw new StepFailed(`Jira respondió ${me.status} en /myself. Revisá el sitio (--site).`);
  const who = ((await me.json().catch(() => ({}))) as { displayName?: string }).displayName ?? email;

  const proj = await get(`/project/${encodeURIComponent(project)}`);
  if (proj.status === 404 || proj.status === 401 || proj.status === 403) {
    throw new StepFailed(`El usuario ${email} no ve el proyecto ${project}. Dale "Browse projects" en ese proyecto.`);
  }
  if (!proj.ok) throw new StepFailed(`Jira respondió ${proj.status} en /project/${project}.`);

  const perms = await get(
    `/mypermissions?projectKey=${encodeURIComponent(project)}&permissions=BROWSE_PROJECTS,${JIRA_WRITE_PERMISSIONS.join(',')}`,
  );
  if (!perms.ok) throw new StepFailed(`Jira respondió ${perms.status} en /mypermissions.`);
  const granted = ((await perms.json().catch(() => ({}))) as {
    permissions?: Record<string, { havePermission?: boolean }>;
  }).permissions ?? {};
  if (!granted.BROWSE_PROJECTS?.havePermission) {
    throw new StepFailed(`El usuario ${email} no tiene "Browse projects" en ${project}. Sin eso el server no puede leer tickets.`);
  }
  log(`  ✓ Token de ${who} (${maskSecret(token)}), proyecto ${project} visible.`);
  const writes = JIRA_WRITE_PERMISSIONS.filter((p) => granted[p]?.havePermission);
  if (writes.length > 0) {
    log(`  ! Este usuario también puede escribir (${writes.join(', ')}). La integración sólo lee`);
    log('    (comentar es opcional): conviene un usuario de servicio con sólo "Browse projects".');
  }
  log(`  En el panel, el backlog jira de "${workspace}" va con secret_ref ${jiraSecretRef(workspace)}`);
  log(`  y settings.site=${site}, settings.project_key=${project}.`);
  return { [jiraSecretKey(workspace)]: `${email}:${token}` };
}

export interface NotionFlags {
  workspace?: string;
  /** Id de la base (data source): si se pasa, se confirma que está compartida con la integración. */
  dataSource?: string;
  /** El token de la integración, leído de stdin con `--token-stdin`. */
  token?: string;
}

/** Versión de la API de Notion que usa el server (apps/server/src/adapters/notion-task-system.ts). */
export const NOTION_VERSION = '2026-12-01';
const NOTION_ID_RE = /^[0-9a-f]{32}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** El `secret_ref` que va en el panel: `prj` → `aws-sm://notion-prj`. */
export function notionSecretRef(workspace: string): string {
  return `aws-sm://notion-${workspace.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
}

/** Nombre de la variable del `.env` de un workspace: `prj` → `SECRET_NOTION_PRJ`. */
export function notionSecretKey(workspace: string): string {
  return secretEnvName(notionSecretRef(workspace));
}

/**
 * Notion: valida el token con `GET /v1/users/me` (responde con una integración sin la capability
 * de información de usuarios) y, si se pasa `--data-source`, que la base esté compartida con la
 * integración. No guarda nada si algo falla. El token no se imprime.
 */
export async function notionStep(ctx: StepContext): Promise<StepResult> {
  const { log, prompter } = ctx;
  const flags = ctx.notion ?? {};
  log('');
  log('Notion (backlog y tickets como origen de los flows):');
  log('  1. https://www.notion.so/profile/integrations → + New connection → Authentication method "API token".');
  log('  2. Pestaña Configuration: copiá el API token. Capabilities: Read, Update e Insert content; Read e Insert comments; "No user information".');
  log('  3. Pestaña Content access → Edit access: marcá sólo la base del backlog → Save.');
  const workspace = (flags.workspace ?? (await prompter.ask('Workspace de sdlc-mcp', ''))).trim();
  if (!workspace) throw new StepFailed('Falta el workspace (--workspace).');
  const dataSource = (flags.dataSource ?? '').trim();
  if (dataSource && !NOTION_ID_RE.test(dataSource)) {
    throw new StepFailed('--data-source: tiene que ser el id de la base (32 hex o UUID).');
  }
  const token = (flags.token ?? (await prompter.secret('Token de la integración de Notion'))).trim();
  if (!token) throw new StepFailed('Falta el token (por --token-stdin o en el prompt).');

  const headers = { authorization: `Bearer ${token}`, 'notion-version': NOTION_VERSION, accept: 'application/json', 'user-agent': 'sdlc-cli' };
  const get = async (path: string): Promise<Response> => {
    try {
      return await ctx.fetch(`https://api.notion.com${path}`, { headers });
    } catch {
      throw new StepFailed('No pude conectar con Notion. Revisá la red.');
    }
  };

  const me = await get('/v1/users/me');
  if (me.status === 401) {
    throw new StepFailed('Notion rechazó el token (401). Copiá el token de la integración interna (Configuration → API token) y reintentá.');
  }
  if (!me.ok) throw new StepFailed(`Notion respondió ${me.status} en /v1/users/me.`);
  const who = ((await me.json().catch(() => ({}))) as { name?: string }).name ?? 'la integración';
  log(`  ✓ Token de ${who} (${maskSecret(token)}).`);

  if (dataSource) {
    const ds = await get(`/v1/data_sources/${encodeURIComponent(dataSource)}`);
    if (ds.status === 404) {
      throw new StepFailed(
        `La base ${dataSource} no está compartida con la integración, o el id está mal. En la conexión de Notion: Content access → Edit access → marcá la base. El id es el de la fuente de datos (Manage data sources → Copy data source ID), no el de la URL.`,
      );
    }
    if (ds.status === 403) {
      throw new StepFailed(`La integración no puede leer la base ${dataSource} (403): activá la capability "Read content" en la integración.`);
    }
    if (!ds.ok) throw new StepFailed(`Notion respondió ${ds.status} en /v1/data_sources/${dataSource}.`);
    log(`  ✓ La base ${dataSource} está compartida con la integración.`);
  } else {
    log('  Sin --data-source: no se verificó que la base esté compartida (doctor lo chequea después).');
  }
  log(`  En el panel, el backlog notion de "${workspace}" va con secret_ref ${notionSecretRef(workspace)}`);
  log('  y settings.data_source_id (ver docs/runbook-credenciales.md § Notion).');
  return { [notionSecretKey(workspace)]: token };
}

export const STEPS: Record<CredentialKind, (ctx: StepContext) => Promise<StepResult>> = {
  google: googleStep,
  drive: driveStep,
  github: githubStep,
  jira: jiraStep,
  notion: notionStep,
};

function envLine(key: string, value: string): string {
  const v = value === '' || /^[A-Za-z0-9_.,:/@+-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
  return `${key}=${v}`;
}

/** Cambia (o agrega al final) las claves del `.env`, sin tocar el resto. */
export function setEnvKeys(env: string, updates: Record<string, string>): string {
  const lines = env.replace(/\n$/, '').split('\n');
  for (const [key, value] of Object.entries(updates)) {
    const i = lines.findIndex((l) => l.startsWith(`${key}=`));
    if (i === -1) lines.push(envLine(key, value));
    else lines[i] = envLine(key, value);
  }
  return `${lines.join('\n')}\n`;
}

export interface CredentialsDeps extends Omit<StepContext, 'dir' | 'publicUrl'> {
  home: string;
  kind: string;
  name: string;
  root?: string;
  yes?: boolean;
  waitHealthy: (dir: string) => Promise<boolean>;
}

/** `sdlc server credentials google|drive|github|jira|notion --name N`. */
export async function runServerCredentials(deps: CredentialsDeps): Promise<number> {
  const { log } = deps;
  if (!(CREDENTIAL_KINDS as readonly string[]).includes(deps.kind)) {
    log(`✗ Credencial desconocida "${deps.kind}": google, drive, github, jira o notion.`);
    return 1;
  }
  const dir = join(deps.root ?? join(deps.home, '.sdlc', 'servers'), deps.name);
  const envPath = join(dir, '.env');
  if (!existsSync(envPath)) {
    log(`✗ No existe la instancia "${deps.name}" (${dir}). Creala con \`sdlc server init\`.`);
    return 1;
  }
  const env = readFileSync(envPath, 'utf8');
  const publicUrl = /^PUBLIC_URL=(.*)$/m.exec(env)?.[1]?.replace(/^'(.*)'$/, '$1') ?? '';
  let updates: StepResult;
  try {
    updates = await STEPS[deps.kind as CredentialKind]({ ...deps, dir, publicUrl });
  } catch (e) {
    if (!(e instanceof StepFailed)) throw e;
    log(`✗ ${e.message}`);
    log('No se escribió nada.');
    return 1;
  }
  if (!updates) {
    log('Sin cambios.');
    return 0;
  }
  return applyEnvUpdates({ ...deps, dir, env, updates });
}

/** Muestra el diff tapado, pide confirmación, escribe el `.env` (0600) y recrea el server. */
export async function applyEnvUpdates(input: {
  dir: string;
  env: string;
  updates: Record<string, string>;
  prompter: ServerPrompter;
  docker: Docker;
  log: (line: string) => void;
  yes?: boolean;
  waitHealthy: (dir: string) => Promise<boolean>;
}): Promise<number> {
  const { dir, env, updates, log } = input;
  const next = setEnvKeys(env, updates);
  log(`\n--- .env`);
  for (const line of lineDiff(maskEnv(env), maskEnv(next))) log(line);
  if (!input.yes && !(await input.prompter.confirm('¿Guardar en el .env y reiniciar el server?'))) {
    log('Cancelado: el .env no cambió.');
    return 1;
  }
  const envPath = join(dir, '.env');
  writeFileSync(envPath, next, { mode: 0o600 });
  chmodSync(envPath, 0o600);
  // El env_file cambió: hace falta recrear el contenedor, no sólo reiniciarlo.
  const r = await input.docker.compose(dir, ['up', '-d', '--force-recreate', '--no-deps', 'server']);
  if (r.code !== 0) {
    log(r.output.trim().split('\n').slice(-15).join('\n'));
    log('✗ No pude recrear el server.');
    return 1;
  }
  if (!(await input.waitHealthy(dir))) {
    log('✗ El server no volvió healthy después del cambio.');
    return 1;
  }
  log('✓ Guardado y server reiniciado.');
  return 0;
}
