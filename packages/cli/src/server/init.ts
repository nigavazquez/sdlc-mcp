import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { lineDiff } from '../init/diff.js';
import { applyEnvUpdates, driveStep, githubStep, googleStep } from './credentials.js';
import {
  CONFIG_FILE,
  CONFIG_FILE_MODE,
  DEFAULT_IMAGE,
  DIAGRAMS_IMAGE,
  NAME_RE,
  composeVersionOk,
  initialState,
  inspectConfigYaml,
  latestSemver,
  composeProject,
  maskEnv,
  renderCaddyfile,
  renderCompose,
  urlPlan,
  renderEnv,
  type ServerState,
} from './files.js';

/**
 * `sdlc server init` (RFC cli-sdlc-server, historia C3): crea una instancia local del
 * server en `~/.sdlc/servers/{nombre}/` y la levanta con docker compose.
 *
 * Con `http://localhost:{puerto}` el server queda en loopback; con `https://{dominio}`
 * se suma Caddy (Let's Encrypt) en 80/443; una URL pública sin https exige --insecure.
 * Las credenciales de Google, Drive y GitHub se guían acá y cada una se puede saltear y
 * completar después con `sdlc server credentials` (historia C4).
 */

/** Ruta entre comillas simples para pegarla en una shell, aunque tenga espacios. */
function shq(p: string): string {
  return `'${p.replace(/'/g, `'\\''`)}'`;
}

export type { Docker, ServerPrompter } from './types.js';
import type { Docker, ServerPrompter } from './types.js';

export interface ServerInitFlags {
  name?: string;
  publicUrl?: string;
  admins?: string[];
  version?: string;
  /** Raíz de las instancias; default `~/.sdlc/servers`. */
  root?: string;
  /** Para levantar una URL pública sin https. */
  insecure?: boolean;
  /** Con https: puerto de loopback del server (para el health); default 3100. */
  port?: number;
  /** Contacto ACME de Let's Encrypt; default, el primer admin. */
  tlsEmail?: string;
  /** Ruta a un `sdlc.config.yaml` para montar en el server (workspaces, grupos, dominios). */
  config?: string;
  /** Diagramas mermaid como imagen: suma la imagen de diagramas (~600 MB). Default no. */
  diagrams?: boolean;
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

  // 2a. Un volumen de Postgres de una instancia anterior con el mismo nombre tiene otra
  // contraseña: las migraciones fallarían con 28P01. Se corta antes de escribir nada.
  // Si Docker no responde a la consulta, se sigue como siempre.
  const project = composeProject(name);
  const pgVolume = `${project}_pg-data`;
  if ((await docker.volumeExists?.(pgVolume).catch(() => undefined)) === true) {
    log(`✗ Ya existe el volumen de Docker ${pgVolume}: tiene los datos de una instancia anterior llamada "${name}" y una contraseña de Postgres que esta init no conoce.`);
    log('  Para seguir, elegí uno de los dos caminos:');
    log(`    - docker volume rm ${pgVolume}   (BORRA esos datos de forma permanente; hacelo sólo si no los necesitás)`);
    log('    - usar otro nombre: --name <otro>');
    log('  No se escribió ningún archivo ni se corrió docker compose.');
    return EXIT.error;
  }

  // 2b. YAML de estructura (opcional). Se valida ahora, antes de preguntar el resto o
  // tocar disco o docker: un archivo malo no deja una instancia a medias.
  const configPath =
    flags.config ?? (flags.yes ? '' : (await prompter.ask(`Ruta a un ${CONFIG_FILE} (Enter para no usar uno)`)).trim());
  let configText: string | undefined;
  let configWorkspaces = 0;
  if (configPath) {
    const abs = resolve(configPath);
    if (!existsSync(abs)) return fail(`No encontré ${abs}. Pasá la ruta a un ${CONFIG_FILE} o dejá --config afuera.`);
    if (!statSync(abs).isFile()) return fail(`${abs} no es un archivo.`);
    configText = readFileSync(abs, 'utf8');
    const inspected = inspectConfigYaml(configText);
    if (!inspected.ok) return fail(`${abs} no sirve como ${CONFIG_FILE}: ${inspected.error}`);
    configWorkspaces = inspected.workspaces;
    log(`Config: ${abs} (${configWorkspaces} ${configWorkspaces === 1 ? 'workspace' : 'workspaces'})`);
  }

  // 3. URL pública: localhost, https con Caddy, o http público con --insecure.
  const publicUrl = (flags.publicUrl ?? (await prompter.ask('URL pública', 'http://localhost:3100'))).trim().replace(/\/$/, '');
  const plan = urlPlan(publicUrl, flags.insecure === true);
  if ('error' in plan) return fail(plan.error);
  if (flags.port !== undefined && plan.mode === 'tls') {
    if (!Number.isInteger(flags.port) || flags.port < 1 || flags.port > 65535) return fail(`Puerto inválido: ${flags.port}`);
    plan.port = flags.port;
  }
  const port = plan.port;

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

  let tlsEmail: string | undefined;
  if (plan.mode === 'tls') {
    tlsEmail = (flags.tlsEmail ?? (flags.yes ? admins[0]! : await prompter.ask("Email de contacto para Let's Encrypt", admins[0]))).trim();
    if (!EMAIL_RE.test(tlsEmail)) return fail(`"${tlsEmail}" no es un email.`);
    log('');
    log(`https con Caddy: el DNS de ${plan.domain} tiene que apuntar a este host y los puertos 80 y 443 estar abiertos.`);
  }
  if (plan.mode === 'insecure') {
    log('');
    log(`! --insecure: el server queda en 0.0.0.0:${port} sin TLS. Los tokens viajan en claro y el login de Google no acepta este redirect.`);
  }

  // Diagramas como imagen: es la imagen más pesada (Chromium), así que es opt-in. Sin ella
  // el server publica el mermaid como código.
  const diagrams =
    flags.diagrams ??
    (flags.yes ? false : await prompter.confirm('¿Dibujar los diagramas como imagen en los documentos? Baja ~600 MB más; si no, van como código'));

  // 6. Google OAuth (opcional acá: sin esto el server arranca, pero nadie puede entrar).
  const stepCtx = { dir, publicUrl, prompter, docker, fetch: deps.fetch, log };
  const google = flags.yes ? null : await googleStep(stepCtx);

  // 7. Archivos.
  const env = renderEnv({
    SDLC_IMAGE: DEFAULT_IMAGE,
    SDLC_DIAGRAMS_IMAGE: DIAGRAMS_IMAGE,
    SDLC_VERSION: version,
    PUBLIC_URL: publicUrl,
    SDLC_PORT: String(port),
    SDLC_BIND: plan.bind,
    ...(plan.mode === 'tls' ? { SDLC_DOMAIN: plan.domain, SDLC_TLS_EMAIL: tlsEmail! } : {}),
    diagrams,
    ADMIN_EMAILS: admins.join(','),
    POSTGRES_PASSWORD: random(32),
    OAUTH_SIGNING_SECRET: random(32),
    ADMIN_SESSION_SECRET: random(32),
    GOOGLE_CLIENT_ID: google?.GOOGLE_CLIENT_ID ?? '',
    GOOGLE_CLIENT_SECRET: google?.GOOGLE_CLIENT_SECRET ?? '',
  });
  const compose = renderCompose(name, { config: configText !== undefined });
  const state: ServerState = initialState({ name, image: DEFAULT_IMAGE, version, publicUrl, diagrams, now: now() });
  const files: Array<{ file: string; content: string; shown: string }> = [
    { file: 'compose.yml', content: compose, shown: compose },
    // Del .env se muestra la versión con los secretos tapados, nunca la real.
    { file: '.env', content: env, shown: maskEnv(env) },
    { file: 'state.json', content: `${JSON.stringify(state, null, 2)}\n`, shown: `${JSON.stringify(state, null, 2)}\n` },
    ...(configText !== undefined ? [{ file: CONFIG_FILE, content: configText, shown: configText }] : []),
    ...(plan.mode === 'tls' ? [{ file: 'Caddyfile', content: renderCaddyfile(), shown: renderCaddyfile() }] : []),
  ];

  log('');
  log(`Se crea ${dir} (0700) con:`);
  for (const f of files) {
    log(`\n--- ${f.file} (nuevo, ${f.file === CONFIG_FILE ? '0644' : '0600'})`);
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
    const fileMode = f.file === CONFIG_FILE ? CONFIG_FILE_MODE : 0o600;
    writeFileSync(path, f.content, { mode: fileMode });
    chmodSync(path, fileMode);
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
      if (args.includes('migrate') && /28P01|password authentication failed/i.test(r.output)) {
        log('');
        log(`! 28P01: la contraseña de POSTGRES_PASSWORD del .env no coincide con la del volumen ${pgVolume}, que viene de una instancia anterior.`);
        log('  Si no necesitás esos datos (se borran):');
        log(`    docker compose -p ${project} down -v && rm -rf ${shq(dir)}   y volvé a correr init con el mismo --name.`);
        log('  Si los necesitás:');
        log(`    poné en ${join(dir, '.env')} la POSTGRES_PASSWORD original de esa instancia y corré (el compose.yml está en ese directorio):`);
        log(`    cd ${shq(dir)} && docker compose -p ${project} --profile migrate run --rm migrate && docker compose -p ${project} up -d`);
      }
      return fail(`${label} falló (docker compose ${args.join(' ')}). Los archivos quedan en ${dir}.`);
    }
  }

  // 9. Healthy.
  const health = await waitHealthy({ fetch: deps.fetch, port, now, sleep, timeoutMs: deps.healthTimeoutMs ?? 90_000 });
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

  // 10. Drive y GitHub, con el server ya arriba (el script de Drive corre en su imagen).
  if (!flags.yes) {
    const extra: Record<string, string> = {};
    for (const step of [driveStep, githubStep]) Object.assign(extra, (await step(stepCtx)) ?? {});
    if (Object.keys(extra).length > 0) {
      const envNow = readFileSync(join(dir, '.env'), 'utf8');
      await applyEnvUpdates({
        dir, env: envNow, updates: extra, prompter, docker, log,
        waitHealthy: async () => (await waitHealthy({ fetch: deps.fetch, port, now, sleep, timeoutMs: deps.healthTimeoutMs ?? 90_000 }))?.ok === true,
      });
    }
  }
  if (!diagrams) {
    log('Los diagramas van como código en los documentos. Para dibujarlos como imagen, mirá "Diagramas" en el runbook.');
  }
  if (plan.mode === 'tls') {
    log(`Cuando el DNS apunte acá, Caddy saca el certificado solo. Probá: curl ${publicUrl}/health`);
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

/** Espera a que `/health` en loopback responda ok. */
export async function waitHealthy(input: {
  fetch: typeof fetch;
  port: number;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  timeoutMs: number;
}): Promise<{ ok?: boolean; version?: string; setup?: Record<string, boolean> } | undefined> {
  const deadline = input.now().getTime() + input.timeoutMs;
  while (input.now().getTime() < deadline) {
    try {
      const r = await input.fetch(`http://127.0.0.1:${input.port}/health`);
      if (r.ok) {
        const h = (await r.json()) as { ok?: boolean; version?: string; setup?: Record<string, boolean> };
        if (h.ok) return h;
      }
    } catch {
      // Todavía arrancando.
    }
    await input.sleep(2_000);
  }
  return undefined;
}
