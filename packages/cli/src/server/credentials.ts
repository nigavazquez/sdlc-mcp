import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { lineDiff } from '../init/diff.js';
import { maskEnv, maskSecret } from './files.js';
import type { Docker, ServerPrompter } from './types.js';

/**
 * Pasos guiados de las credenciales externas (RFC cli-sdlc-server, historia C4): el
 * login con Google, Drive y GitHub. Los usa `init` (cada uno se puede saltear) y
 * `sdlc server credentials google|drive|github`, que lo re-ejecuta sobre una instancia.
 */

export type CredentialKind = 'google' | 'drive' | 'github';
export const CREDENTIAL_KINDS: readonly CredentialKind[] = ['google', 'drive', 'github'];

/** Puerto fijo del redirect de Drive: el navegador corre en el host y el script en el contenedor. */
export const DRIVE_AUTH_PORT = 8765;

export interface StepContext {
  dir: string;
  publicUrl: string;
  prompter: ServerPrompter;
  docker: Docker;
  fetch: typeof fetch;
  log: (line: string) => void;
}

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

export const STEPS: Record<CredentialKind, (ctx: StepContext) => Promise<StepResult>> = {
  google: googleStep,
  drive: driveStep,
  github: githubStep,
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

/** `sdlc server credentials google|drive|github --name N`. */
export async function runServerCredentials(deps: CredentialsDeps): Promise<number> {
  const { log } = deps;
  if (!(CREDENTIAL_KINDS as readonly string[]).includes(deps.kind)) {
    log(`✗ Credencial desconocida "${deps.kind}": google, drive o github.`);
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
  const updates = await STEPS[deps.kind as CredentialKind]({ ...deps, dir, publicUrl });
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
