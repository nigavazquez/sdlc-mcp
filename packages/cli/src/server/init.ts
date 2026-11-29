import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { lineDiff } from '../init/diff.js';
import {
  DEFAULT_IMAGE,
  DIAGRAMS_IMAGE,
  NAME_RE,
  composeVersionOk,
  initialState,
  latestSemver,
  localPort,
  maskEnv,
  maskSecret,
  renderCompose,
  renderEnv,
  type ServerState,
} from './files.js';

/**
 * `sdlc server init` (RFC cli-sdlc-server, historia C3): crea una instancia local del
 * server en `~/.sdlc/servers/{nombre}/` y la levanta con docker compose.
 *
 * Esta versión levanta sólo URLs localhost. El https con Caddy y los pasos guiados de
 * Drive y GitHub son la historia C4 (`sdlc server credentials`).
 */

export interface ServerPrompter {
  ask(question: string, defaultValue?: string): Promise<string>;
  /** Entrada con eco apagado. */
  secret(question: string): Promise<string>;
  confirm(question: string): Promise<boolean>;
}

export interface Docker {
  /** `docker compose version --short`, o undefined si no hay docker/compose. */
  composeVersion(): Promise<string | undefined>;
  /** `docker compose <args>` con cwd en el directorio de la instancia. */
  compose(dir: string, args: string[]): Promise<{ code: number; output: string }>;
}

export interface ServerInitFlags {
  name?: string;
  publicUrl?: string;
  admins?: string[];
  version?: string;
  /** Raíz de las instancias; default `~/.sdlc/servers`. */
  root?: string;
  yes?: boolean;
}

export interface ServerInitDeps {
  home: string;
  flags: ServerInitFlags;
  prompter: ServerPrompter;
  docker: Docker;
  fetch: typeof fetch;
  log: (line: string) => void;
  random?: (bytes: number) => string;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** Cuánto espera a que el server responda healthy. */
  healthTimeoutMs?: number;
}

export const EXIT = { ok: 0, error: 1 } as const;

const EMAIL_RE = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/;

/** ¿Hay un `.git` en `dir` o en alguno de sus padres (o en el primero que exista)? */
export function insideGitRepo(dir: string): boolean {
  let d = resolve(dir);
  for (;;) {
    if (existsSync(join(d, '.git'))) return true;
    const parent = dirname(d);
    if (parent === d) return false;
    d = parent;
  }
}

/** La última versión semver publicada en GHCR, con el token anónimo de pull. */
export async function resolveLatestVersion(f: typeof fetch, image = DEFAULT_IMAGE): Promise<string> {
  const repo = image.replace(/^ghcr\.io\//, '');
  const tok = await f(`https://ghcr.io/token?scope=repository:${repo}:pull`);
  if (!tok.ok) throw new Error(`GHCR no dio token de lectura (${tok.status})`);
  const { token } = (await tok.json()) as { token: string };
  const res = await f(`https://ghcr.io/v2/${repo}/tags/list`, { headers: { authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`GHCR no listó los tags (${res.status})`);
  const { tags } = (await res.json()) as { tags?: string[] };
  const latest = latestSemver(tags ?? []);
  if (!latest) throw new Error(`${image} no tiene versiones publicadas`);
  return latest;
}

export async function runServerInit(deps: ServerInitDeps): Promise<number> {
  const { flags, prompter, docker, log } = deps;
  const random = deps.random ?? ((n: number) => randomBytes(n).toString('hex'));
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const started = now().getTime();
  const fail = (msg: string) => {
    log(`✗ ${msg}`);
    return EXIT.error;
  };

  // 1. Docker con compose v2.20+ (por `include`, `--wait` y profiles estables).
  const composeV = await docker.composeVersion();
  if (!composeV) return fail('No encontré `docker compose`. Instalá Docker con compose v2.20 o mayor.');
  if (!composeVersionOk(composeV)) return fail(`docker compose ${composeV} es viejo: hace falta v2.20 o mayor.`);

  // 2. Nombre y directorio.
  const name = (flags.name ?? (await prompter.ask('Nombre de la instancia', 'sdlc'))).trim();
  if (!NAME_RE.test(name)) return fail(`Nombre inválido "${name}": minúsculas, números y guiones (máx. 31).`);
  const root = flags.root ?? join(deps.home, '.sdlc', 'servers');
  const dir = join(root, name);
  if (existsSync(dir)) {
    log(`La instancia "${name}" ya existe en ${dir}.`);
    log(`Para cambiar de versión: sdlc server upgrade --name ${name}`);
    return EXIT.error;
  }
  if (insideGitRepo(dir)) {
    return fail(`${dir} queda adentro de un repo git: los secretos de la instancia terminarían versionados. Usá otro --root.`);
  }

  // 3. URL pública: en esta versión, sólo localhost.
  const publicUrl = (flags.publicUrl ?? (await prompter.ask('URL pública', 'http://localhost:3100'))).trim().replace(/\/$/, '');
  const port = localPort(publicUrl);
  if (port === undefined) {
    return fail(`"${publicUrl}" no es una URL http://localhost:{puerto}. Por ahora init levanta sólo instancias locales; https llega con \`sdlc server credentials\`.`);
  }

  // 4. Administradores.
  const adminsRaw = flags.admins ?? (await prompter.ask('Emails de administradores (separados por coma)')).split(',');
  const admins = adminsRaw.map((a) => a.trim().toLowerCase()).filter(Boolean);
  if (admins.length === 0) return fail('Hace falta al menos un email de administrador.');
  const bad = admins.find((a) => !EMAIL_RE.test(a));
  if (bad) return fail(`"${bad}" no es un email.`);

  // 5. Versión de la imagen.
  let version = flags.version;
  if (!version) {
    try {
      version = await resolveLatestVersion(deps.fetch);
    } catch (err) {
      return fail(`No pude resolver la última versión: ${(err as Error).message}. Pasala con --version.`);
    }
  }
  if (!/^\d+\.\d+\.\d+$/.test(version)) return fail(`Versión inválida "${version}" (formato X.Y.Z).`);

  // 6. Google OAuth (opcional acá: sin esto el server arranca, pero nadie puede entrar).
  log('');
  log('Login con Google: creá un client OAuth "Web application" con este redirect URI:');
  log(`  ${publicUrl}/oauth/callback`);
  log('Dejalo vacío para configurarlo después.');
  const googleId = flags.yes ? '' : (await prompter.ask('Google client id', '')).trim();
  const googleSecret = googleId ? (await prompter.secret('Google client secret')).trim() : '';
  if (googleSecret) log(`  client secret: ${maskSecret(googleSecret)}`);

  // 7. Archivos.
  const env = renderEnv({
    SDLC_IMAGE: DEFAULT_IMAGE,
    SDLC_DIAGRAMS_IMAGE: DIAGRAMS_IMAGE,
    SDLC_VERSION: version,
    PUBLIC_URL: publicUrl,
    SDLC_PORT: String(port),
    ADMIN_EMAILS: admins.join(','),
    POSTGRES_PASSWORD: random(32),
    OAUTH_SIGNING_SECRET: random(32),
    ADMIN_SESSION_SECRET: random(32),
    GOOGLE_CLIENT_ID: googleId,
    GOOGLE_CLIENT_SECRET: googleSecret,
  });
  const compose = renderCompose(name);
  const state: ServerState = initialState({ name, image: DEFAULT_IMAGE, version, publicUrl, now: now() });
  const files: Array<{ file: string; content: string; shown: string }> = [
    { file: 'compose.yml', content: compose, shown: compose },
    // Del .env se muestra la versión con los secretos tapados, nunca la real.
    { file: '.env', content: env, shown: maskEnv(env) },
    { file: 'state.json', content: `${JSON.stringify(state, null, 2)}\n`, shown: `${JSON.stringify(state, null, 2)}\n` },
  ];

  log('');
  log(`Se crea ${dir} (0700) con:`);
  for (const f of files) {
    log(`\n--- ${f.file} (nuevo, 0600)`);
    for (const line of lineDiff(undefined, f.shown)) log(line);
  }
  log('');
  if (!flags.yes && !(await prompter.confirm('¿Crear la instancia y levantarla?'))) {
    log('Cancelado: no se escribió nada.');
    return EXIT.error;
  }

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  for (const f of files) {
    const path = join(dir, f.file);
    writeFileSync(path, f.content, { mode: 0o600 });
    chmodSync(path, 0o600);
  }
  log(`✓ Archivos escritos en ${dir}`);

  // 8. Pull, migraciones y arranque.
  const steps: Array<[string, string[]]> = [
    ['Bajando las imágenes', ['pull', '--quiet']],
    ['Aplicando migraciones', ['--profile', 'migrate', 'run', '--rm', 'migrate']],
    ['Levantando la instancia', ['up', '-d']],
  ];
  for (const [label, args] of steps) {
    log(`… ${label}`);
    const r = await docker.compose(dir, args);
    if (r.code !== 0) {
      await record(dir, state, { ok: false, version, ms: now().getTime() - started, at: now() });
      log(r.output.trim().split('\n').slice(-15).join('\n'));
      return fail(`${label} falló (docker compose ${args.join(' ')}). Los archivos quedan en ${dir}.`);
    }
  }

  // 9. Healthy.
  const deadline = now().getTime() + (deps.healthTimeoutMs ?? 90_000);
  let health: { ok?: boolean; version?: string; setup?: Record<string, boolean> } | undefined;
  while (now().getTime() < deadline) {
    try {
      const r = await deps.fetch(`http://127.0.0.1:${port}/health`);
      if (r.ok) {
        health = (await r.json()) as typeof health;
        if (health?.ok) break;
      }
    } catch {
      // Todavía arrancando.
    }
    await sleep(2_000);
  }
  const ms = now().getTime() - started;
  if (!health?.ok) {
    await record(dir, state, { ok: false, version, ms, at: now() });
    return fail(`La instancia no respondió healthy en http://127.0.0.1:${port}/health. Mirá: docker compose -p sdlc-${name} logs server`);
  }
  await record(dir, state, { ok: true, version, ms, at: now() });

  log(`✓ Instancia "${name}" healthy (versión ${health.version ?? version}) en ${Math.round(ms / 1000)} s`);
  if (health.version && health.version !== version) {
    log(`! /health dice versión ${health.version} y se pidió ${version}`);
  }
  if (!health.setup?.oidc) {
    log('! Falta el login con Google: sin GOOGLE_CLIENT_ID/SECRET en el .env nadie puede entrar al panel.');
  }
  log('');
  log(`Panel: ${publicUrl}/admin`);
  log(`Para conectar un repo: npx @nigav/sdlc init --server ${publicUrl}`);
  return EXIT.ok;
}

async function record(
  dir: string,
  state: ServerState,
  r: { ok: boolean; version: string; ms: number; at: Date },
): Promise<void> {
  state.history = [...state.history, { op: 'init' as const, to: r.version, ok: r.ok, ms: r.ms, at: r.at.toISOString() }].slice(-20);
  writeFileSync(join(dir, 'state.json'), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}
