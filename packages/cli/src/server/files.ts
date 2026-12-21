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

/** El YAML opcional de estructura (workspaces, grupos) que la instancia monta en el server. */
export const CONFIG_FILE = 'sdlc.config.yaml';
/**
 * 0644 y no 0600: el contenedor lo lee como `node` (uid 1000), y en un host Linux eso no es quien
 * corrió `init`. No tiene secretos (sólo referencias `aws-sm://…`) y la carpeta de la instancia es 0700.
 */
export const CONFIG_FILE_MODE = 0o644;
const CONFIG_MAX_BYTES = 256 * 1024;
const CONFIG_KEYS = ['tenantId', 'labels', 'adminEmails', 'auth', 'groups', 'workspaces'];

export type ConfigInspection = { ok: true; workspaces: number } | { ok: false; error: string };

/**
 * Claves de primer nivel de un mapping flow en una línea (`{ id: demo, name: "A, B" }`). Respeta
 * comillas y anidado (`{}`/`[]`): las comas y llaves dentro de un valor no cortan. No es un parser YAML.
 */
function flowMappingKeys(src: string): string[] {
  const keys: string[] = [];
  let depth = 0;
  let quote: string | undefined;
  let entry = '';
  const flush = () => {
    const k = /^\s*(?:["']?)([A-Za-z][\w-]*)(?:["']?)\s*:/.exec(entry);
    if (k) keys.push(k[1]!);
    entry = '';
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quote) {
      if (c === '\\' && quote === '"') entry += c + (src[++i] ?? '');
      else {
        if (c === quote) quote = undefined;
        entry += c;
      }
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === '{' || c === '[') {
      depth++;
      if (depth === 1) continue;
    } else if (c === '}' || c === ']') {
      depth--;
      if (depth === 0) break;
    } else if (c === ',' && depth === 1) {
      flush();
      continue;
    } else if (c === '#' && /\s/.test(src[i - 1] ?? ' ')) break;
    entry += c;
  }
  flush();
  return keys;
}

/**
 * Validación liviana de un `sdlc.config.yaml` (el CLI no trae parser de YAML): claves de
 * primer nivel conocidas y sin repetir (el server ignora en silencio una clave mal
 * escrita), sin tabs, y cada workspace con `id` y `name`. Cuenta los workspaces. La
 * validación completa es la del server (apps/server/src/config/file-config.ts) al arrancar.
 */
export function inspectConfigYaml(text: string): ConfigInspection {
  if (Buffer.byteLength(text) > CONFIG_MAX_BYTES) return { ok: false, error: 'el archivo pesa más de 256 KB.' };
  const lines = text.split(/\r?\n/);
  const seen = new Set<string>();
  let section: string | undefined;
  let count = 0;
  let sawContent = false;
  let item: { n: number; keys: Set<string>; indent: number } | undefined;
  const items: NonNullable<typeof item>[] = [];
  for (const [i, raw] of lines.entries()) {
    if (/^\s*(#.*)?$/.test(raw) || raw.trim() === '---') continue;
    if (/^\s*\t/.test(raw) || /^ *\t/.test(raw)) return { ok: false, error: `línea ${i + 1}: YAML no admite tabs para indentar.` };
    sawContent = true;
    if (!/^\s/.test(raw)) {
      const m = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(raw);
      if (!m) return { ok: false, error: `línea ${i + 1}: se esperaba "clave: valor" y hay "${raw.trim().slice(0, 40)}".` };
      const [, key, rest] = m as unknown as [string, string, string];
      if (!CONFIG_KEYS.includes(key)) {
        return { ok: false, error: `línea ${i + 1}: clave desconocida "${key}" (el server la ignoraría en silencio). Válidas: ${CONFIG_KEYS.join(', ')}.` };
      }
      if (seen.has(key)) return { ok: false, error: `línea ${i + 1}: clave repetida "${key}".` };
      seen.add(key);
      section = key;
      item = undefined;
      const value = rest.replace(/\s+#.*$/, '').trim();
      if (key === 'workspaces' && value !== '') {
        if (!value.startsWith('[')) return { ok: false, error: `línea ${i + 1}: "workspaces" tiene que ser una lista.` };
        count += value === '[]' ? 0 : (value.match(/\{/g) ?? []).length;
      }
      continue;
    }
    if (section !== 'workspaces') continue;
    const indent = raw.length - raw.trimStart().length;
    const dash = /^(\s*)-\s+(.*)$/.exec(raw);
    if (dash && (!item || indent <= item.indent)) {
      item = { n: ++count, keys: new Set(), indent };
      items.push(item);
      if (dash[2]!.startsWith('{')) {
        for (const key of flowMappingKeys(dash[2]!)) item.keys.add(key);
      } else {
        const k = /^([A-Za-z][\w-]*):/.exec(dash[2]!);
        if (k) item.keys.add(k[1]!);
      }
    } else if (item) {
      const k = /^([A-Za-z][\w-]*):/.exec(raw.trim());
      if (k && indent === item.indent + 2) item.keys.add(k[1]!);
    }
  }
  if (!sawContent) return { ok: false, error: 'el archivo está vacío: no declara nada.' };
  for (const it of items) {
    for (const required of ['id', 'name']) {
      if (!it.keys.has(required)) return { ok: false, error: `el workspace #${it.n} no tiene "${required}".` };
    }
  }
  return { ok: true, workspaces: count };
}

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
  /** Diagramas mermaid como imagen: el servicio `diagrams` (~600 MB) va detrás de un profile. */
  diagrams?: boolean;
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
  /** Si la instancia levanta el servicio de diagramas. Ausente = sí (instancias anteriores a #126). */
  diagrams?: boolean;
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

/** Las fijas de `SECRET_KEYS` y las `SECRET_JIRA_{WORKSPACE}` y `SECRET_NOTION_{WORKSPACE}`, una por workspace. */
export function isSecretKey(key: string): boolean {
  return (SECRET_KEYS as readonly string[]).includes(key) || /^SECRET_(JIRA|NOTION)_[A-Z0-9_]+$/.test(key);
}

/** El `.env` con los secretos tapados: es lo único del `.env` que se muestra en pantalla. */
export function maskEnv(env: string): string {
  return env
    .split('\n')
    .map((line) => {
      const m = /^([A-Z0-9_]+)=(.*)$/.exec(line);
      if (!m || !(isSecretKey(m[1]!))) return line;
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

/** Las instancias creadas antes de #126 no tienen el campo y siempre levantaron diagramas. */
export function diagramsEnabled(state: Pick<ServerState, 'diagrams'>): boolean {
  return state.diagrams !== false;
}

export function renderEnv(v: EnvValues): string {
  const profiles = [...(v.SDLC_DOMAIN ? ['tls'] : []), ...(v.diagrams ? ['diagrams'] : [])];
  return [
    '# Instancia del server sdlc. Generado por `sdlc server init`. Permisos 0600: tiene secretos.',
    '# No rotar OAUTH_SIGNING_SECRET ni ADMIN_SESSION_SECRET sin avisar: invalidan tokens y sesiones.',
    `SDLC_IMAGE=${envValue(`${v.SDLC_IMAGE}:${v.SDLC_VERSION}`)}`,
    `SDLC_DIAGRAMS_IMAGE=${envValue(`${v.SDLC_DIAGRAMS_IMAGE}:${v.SDLC_VERSION}`)}`,
    `PUBLIC_URL=${envValue(v.PUBLIC_URL)}`,
    `SDLC_PORT=${envValue(v.SDLC_PORT)}`,
    `SDLC_BIND=${envValue(v.SDLC_BIND)}`,
    ...(profiles.length > 0 ? [`COMPOSE_PROFILES=${profiles.join(',')}`] : []),
    ...(v.diagrams
      ? ['# Diagramas mermaid como imagen en los documentos.', 'DIAGRAMS_URL=http://diagrams:3100']
      : [
          '# Sin diagramas como imagen: los documentos llevan el mermaid como código. Para prenderlos,',
          '# sumá diagrams a COMPOSE_PROFILES, DIAGRAMS_URL=http://diagrams:3100 y "diagrams": true',
          '# en state.json, y corré docker compose up -d (baja ~600 MB).',
        ]),
    ...(v.SDLC_DOMAIN
      ? [
          '# https: Caddy saca el certificado (Let\'s Encrypt) y necesita los puertos 80 y 443.',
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
export function renderCompose(name: string, opts: { config?: boolean } = {}): string {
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
      # Vacío = sin renderer: el server publica los diagramas como código.
      DIAGRAMS_URL: \${DIAGRAMS_URL:-}${
        opts.config ? `\n      SDLC_CONFIG: /app/${CONFIG_FILE}` : ''
      }${
        opts.config ? `\n    volumes:\n      - ./${CONFIG_FILE}:/app/${CONFIG_FILE}:ro` : ''
      }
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

  # Diagramas como imagen (Chromium, ~600 MB), sólo con COMPOSE_PROFILES=diagrams en .env.
  diagrams:
    image: \${SDLC_DIAGRAMS_IMAGE:?falta SDLC_DIAGRAMS_IMAGE en .env}
    profiles: ["diagrams"]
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
  diagrams: boolean;
  now: Date;
}): ServerState {
  return {
    version: 1,
    name: input.name,
    image: input.image,
    current: input.version,
    public_url: input.publicUrl,
    diagrams: input.diagrams,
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
