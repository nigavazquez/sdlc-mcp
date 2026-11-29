/**
 * Archivos de una instancia del server (RFC cli-sdlc-server). Funciones puras: lo que
 * se escribe en `~/.sdlc/servers/{nombre}/` sale de acá, así se testea sin Docker.
 */

export const DEFAULT_IMAGE = 'ghcr.io/nigavazquez/sdlc-mcp';
export const DIAGRAMS_IMAGE = 'ghcr.io/nigavazquez/sdlc-diagrams';

/** Claves del `.env` cuyo valor es secreto: nunca se imprimen completas. */
export const SECRET_KEYS = [
  'POSTGRES_PASSWORD',
  'OAUTH_SIGNING_SECRET',
  'ADMIN_SESSION_SECRET',
  'GOOGLE_CLIENT_SECRET',
  'SECRET_GDRIVE_USER',
  'SECRET_GITHUB_TOKEN',
] as const;

export interface EnvValues {
  SDLC_IMAGE: string;
  SDLC_DIAGRAMS_IMAGE: string;
  SDLC_VERSION: string;
  PUBLIC_URL: string;
  SDLC_PORT: string;
  /** Interfaz donde publica el server: 127.0.0.1 salvo con --insecure. */
  SDLC_BIND: string;
  /** Con https: el dominio y el contacto ACME de Caddy. */
  SDLC_DOMAIN?: string;
  SDLC_TLS_EMAIL?: string;
  ADMIN_EMAILS: string;
  POSTGRES_PASSWORD: string;
  OAUTH_SIGNING_SECRET: string;
  ADMIN_SESSION_SECRET: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
}

export interface ServerState {
  version: 1;
  name: string;
  image: string;
  current: string;
  previous?: string;
  public_url: string;
  created_at: string;
  backups: { file: string; version: string; at: string }[];
  history: { op: 'init' | 'upgrade' | 'rollback'; from?: string; to: string; ok: boolean; ms: number; at: string }[];
}

/** Nombre de instancia: también es parte del proyecto de compose, así que va acotado. */
export const NAME_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;

export function composeProject(name: string): string {
  return `sdlc-${name}`;
}

/** Los últimos 4 caracteres, para mostrar que el valor está sin mostrarlo. */
export function maskSecret(value: string): string {
  if (value === '') return '(vacío)';
  return `…${value.slice(-4)}`;
}

/** El `.env` con los secretos tapados: es lo único del `.env` que se muestra en pantalla. */
export function maskEnv(env: string): string {
  return env
    .split('\n')
    .map((line) => {
      const m = /^([A-Z0-9_]+)=(.*)$/.exec(line);
      if (!m || !(SECRET_KEYS as readonly string[]).includes(m[1]!)) return line;
      const raw = m[2]!.replace(/^'(.*)'$/, '$1');
      return `${m[1]}=${maskSecret(raw)}`;
    })
    .join('\n');
}

/** Un valor del `.env` entre comillas simples si hace falta (JSON, espacios). */
function envValue(v: string): string {
  if (v === '' || /^[A-Za-z0-9_.,:/@+-]+$/.test(v)) return v;
  return `'${v.replace(/'/g, "'\\''")}'`;
}

export function renderEnv(v: EnvValues): string {
  return [
    '# Instancia del server sdlc. Generado por `sdlc server init`. Permisos 0600: tiene secretos.',
    '# No rotar OAUTH_SIGNING_SECRET ni ADMIN_SESSION_SECRET sin avisar: invalidan tokens y sesiones.',
    `SDLC_IMAGE=${envValue(`${v.SDLC_IMAGE}:${v.SDLC_VERSION}`)}`,
    `SDLC_DIAGRAMS_IMAGE=${envValue(`${v.SDLC_DIAGRAMS_IMAGE}:${v.SDLC_VERSION}`)}`,
    `PUBLIC_URL=${envValue(v.PUBLIC_URL)}`,
    `SDLC_PORT=${envValue(v.SDLC_PORT)}`,
    `SDLC_BIND=${envValue(v.SDLC_BIND)}`,
    ...(v.SDLC_DOMAIN
      ? [
          '# https: Caddy saca el certificado (Let\'s Encrypt) y necesita los puertos 80 y 443.',
          'COMPOSE_PROFILES=tls',
          `SDLC_DOMAIN=${envValue(v.SDLC_DOMAIN)}`,
          `SDLC_TLS_EMAIL=${envValue(v.SDLC_TLS_EMAIL ?? '')}`,
        ]
      : []),
    `ADMIN_EMAILS=${envValue(v.ADMIN_EMAILS)}`,
    `POSTGRES_PASSWORD=${envValue(v.POSTGRES_PASSWORD)}`,
    `OAUTH_SIGNING_SECRET=${envValue(v.OAUTH_SIGNING_SECRET)}`,
    `ADMIN_SESSION_SECRET=${envValue(v.ADMIN_SESSION_SECRET)}`,
    '# Login con Google: client OAuth "Web application", redirect URI = PUBLIC_URL/oauth/callback.',
    `GOOGLE_CLIENT_ID=${envValue(v.GOOGLE_CLIENT_ID)}`,
    `GOOGLE_CLIENT_SECRET=${envValue(v.GOOGLE_CLIENT_SECRET)}`,
    '# Integraciones (secret_ref aws-sm://<name> → SECRET_<NAME>). Las completa',
    '# `sdlc server credentials drive|github`.',
    '',
  ].join('\n');
}

/**
 * El compose de la instancia local. La imagen sale del `.env` (cambia en `upgrade`);
 * Postgres no publica puertos y el server sólo escucha en loopback.
 */
export function renderCompose(name: string): string {
  const project = composeProject(name);
  return `# Instancia ${name} del server sdlc. Generado por \`sdlc server init\`.
# docker compose --project-directory . -f compose.yml ...
name: ${project}

x-logging: &logging
  driver: json-file
  options:
    max-size: "10m"
    max-file: "5"

services:
  postgres:
    image: postgres:16-alpine
    restart: unless-stopped
    environment:
      POSTGRES_USER: sdlc
      POSTGRES_DB: sdlc
      POSTGRES_PASSWORD: \${POSTGRES_PASSWORD:?falta POSTGRES_PASSWORD en .env}
    volumes:
      - pg-data:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U sdlc -d sdlc"]
      interval: 5s
      timeout: 5s
      retries: 20
    logging: *logging

  migrate:
    image: \${SDLC_IMAGE:?falta SDLC_IMAGE en .env}
    profiles: ["migrate"]
    restart: "no"
    command: ["node", "dist/state/migrate-cli.js"]
    environment:
      DATABASE_URL: postgresql://sdlc:\${POSTGRES_PASSWORD}@postgres:5432/sdlc
    depends_on:
      postgres:
        condition: service_healthy
    logging: *logging

  server:
    image: \${SDLC_IMAGE:?falta SDLC_IMAGE en .env}
    restart: unless-stopped
    read_only: true
    tmpfs:
      - /tmp
    security_opt:
      - no-new-privileges:true
    env_file: .env
    environment:
      PORT: 3000
      HOST: 0.0.0.0
      NODE_ENV: production
      SECRETS_BACKEND: env
      DATABASE_URL: postgresql://sdlc:\${POSTGRES_PASSWORD}@postgres:5432/sdlc
      DIAGRAMS_URL: http://diagrams:3100
    ports:
      - "\${SDLC_BIND:-127.0.0.1}:\${SDLC_PORT:-3100}:3000"
    depends_on:
      postgres:
        condition: service_healthy
    healthcheck:
      test:
        - CMD
        - node
        - -e
        - "fetch('http://127.0.0.1:3000/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
      interval: 10s
      timeout: 5s
      retries: 3
      start_period: 30s
    logging: *logging

  diagrams:
    image: \${SDLC_DIAGRAMS_IMAGE:?falta SDLC_DIAGRAMS_IMAGE en .env}
    restart: unless-stopped
    logging: *logging

  # TLS, sólo con PUBLIC_URL https (COMPOSE_PROFILES=tls en .env). El login OIDC exige
  # https en el redirect fuera de localhost.
  caddy:
    image: caddy:2-alpine
    profiles: ["tls"]
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
    environment:
      SDLC_DOMAIN: \${SDLC_DOMAIN:-}
      SDLC_TLS_EMAIL: \${SDLC_TLS_EMAIL:-}
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy-data:/data
      - caddy-config:/config
    depends_on:
      - server
    logging: *logging

volumes:
  pg-data:
  # El certificado: si se borra, Let's Encrypt lo vuelve a emitir, pero hay rate limits.
  caddy-data:
  caddy-config:
`;
}

/** El Caddyfile de la instancia con https: un solo upstream, el server. */
export function renderCaddyfile(): string {
  return `# Terminación TLS de la instancia. Generado por \`sdlc server init\`.
# El puerto 80 tiene que estar abierto: el desafío ACME HTTP-01 entra por ahí.
{
\temail {$SDLC_TLS_EMAIL}
}

{$SDLC_DOMAIN} {
\tencode gzip
\treverse_proxy server:3000
\tlog {
\t\toutput stdout
\t\tformat json
\t}
}
`;
}

export function initialState(input: {
  name: string;
  image: string;
  version: string;
  publicUrl: string;
  now: Date;
}): ServerState {
  return {
    version: 1,
    name: input.name,
    image: input.image,
    current: input.version,
    public_url: input.publicUrl,
    created_at: input.now.toISOString(),
    backups: [],
    history: [],
  };
}

export type UrlPlan =
  | { mode: 'local'; port: number; bind: '127.0.0.1' }
  | { mode: 'tls'; port: number; bind: '127.0.0.1'; domain: string }
  | { mode: 'insecure'; port: number; bind: '0.0.0.0' };

/**
 * Qué levanta init según la URL pública:
 * - `http://localhost:{p}`: el server en loopback, sin TLS.
 * - `https://{dominio}`: Caddy en 80/443 y el server en loopback (3100) para el health.
 * - `http://{otro host}`: sólo con `--insecure` (el login OIDC exige https), en 0.0.0.0.
 */
export function urlPlan(publicUrl: string, insecure = false): UrlPlan | { error: string } {
  let u: URL;
  try {
    u = new URL(publicUrl);
  } catch {
    return { error: `"${publicUrl}" no es una URL.` };
  }
  if (u.pathname !== '/' || u.search || u.hash || u.username) {
    return { error: `"${publicUrl}" no puede tener path, query ni usuario: tiene que ser la raíz del server.` };
  }
  const local = localPort(publicUrl);
  if (local !== undefined) return { mode: 'local', port: local, bind: '127.0.0.1' };
  if (u.protocol === 'https:') {
    if (u.port && u.port !== '443') return { error: `Con https, Caddy atiende en el 443: sacale el puerto ${u.port} a la URL.` };
    return { mode: 'tls', port: 3100, bind: '127.0.0.1', domain: u.hostname };
  }
  if (u.protocol === 'http:') {
    if (!insecure) {
      return {
        error: `"${publicUrl}" es pública y sin https: el login quedaría expuesto. Usá https://{dominio} (Caddy saca el certificado) o, si sabés lo que hacés, --insecure.`,
      };
    }
    return { mode: 'insecure', port: u.port ? Number(u.port) : 80, bind: '0.0.0.0' };
  }
  return { error: `Protocolo no soportado en "${publicUrl}".` };
}

/** `http://localhost:{puerto}` o `http://127.0.0.1:{puerto}`. */
export function localPort(publicUrl: string): number | undefined {
  let u: URL;
  try {
    u = new URL(publicUrl);
  } catch {
    return undefined;
  }
  if (u.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(u.hostname)) return undefined;
  if (u.pathname !== '/' || u.search || u.hash) return undefined;
  return u.port ? Number(u.port) : 80;
}

/** Comparación de versiones `X.Y.Z` (sin prerelease), para elegir la última de GHCR. */
export function latestSemver(tags: string[]): string | undefined {
  const semver = tags.filter((t) => /^\d+\.\d+\.\d+$/.test(t));
  semver.sort((a, b) => {
    const pa = a.split('.').map(Number);
    const pb = b.split('.').map(Number);
    for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i]! - pb[i]!;
    return 0;
  });
  return semver[semver.length - 1];
}

/** `docker compose version --short` → ¿es 2.20 o mayor? */
export function composeVersionOk(short: string): boolean {
  const m = /^v?(\d+)\.(\d+)/.exec(short.trim());
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major > 2 || (major === 2 && minor >= 20);
}
