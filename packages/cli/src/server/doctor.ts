import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ServerState } from './files.js';
import { CONFIG_FILE, CONFIG_FILE_MODE, diagramsEnabled, inspectConfigYaml, localPort } from './files.js';
import { checkWorkspaces, readWorkspaces, type CheckResult, type CheckStatus } from './doctor-workspaces.js';
import type { DockerOps } from './types.js';

/**
 * `sdlc server doctor` (RFC cli-sdlc-server, historia C6): chequea una instancia sin
 * tocarla. Sale 0 si todo está bien (las advertencias no cuentan) y 2 si algún chequeo
 * falla, nombrándolo. Los chequeos lentos corren en paralelo y cada uno tiene timeout.
 *
 * Los timeouts tienen margen para máquinas chicas: en una e2-micro (1 GB de RAM)
 * `docker compose ps` tardó más de 3 s y `migrate --check` más de 8 s con la instancia
 * sana. `--timeout S` los sube para máquinas todavía más lentas.
 */

export const EXIT_DOCTOR_FAILED = 2;
export const CHECK_TIMEOUT_MS = 10_000;
/** `run --rm migrate --check` levanta un contenedor: tiene más margen que el resto. */
export const MIGRATE_TIMEOUT_MS = 30_000;
const BACKUP_MAX_AGE_DAYS = 30;

export type { CheckResult, CheckStatus };

export interface DoctorDeps {
  home: string;
  name: string;
  root?: string;
  docker: DockerOps;
  fetch: typeof fetch;
  log: (line: string) => void;
  now?: () => Date;
  /** `--timeout S`: el tiempo de espera de cada chequeo; migrate usa el mayor entre este y el suyo. */
  timeoutMs?: number;
}

/** Un chequeo que no respondió a tiempo: falla, pero puede ser la máquina y no la instancia. */
class CheckTimeout extends Error {}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new CheckTimeout(`${what}: no respondió en ${ms / 1000} s`)), ms);
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e: unknown) => (clearTimeout(t), reject(e instanceof Error ? e : new Error(String(e)))),
    );
  });
}

const mode = (p: string) => statSync(p).mode & 0o777;
const octal = (m: number) => m.toString(8).padStart(4, '0');

function envOf(env: string, key: string): string | undefined {
  const v = new RegExp(`^${key}=(.*)$`, 'm').exec(env)?.[1];
  return v?.replace(/^'(.*)'$/, '$1');
}

/**
 * Permisos: directorio 0700, archivos 0600 (tienen secretos o los describen). La excepción
 * es el sdlc.config.yaml, que va 0644: el contenedor lo lee como `node` (uid 1000), que en un
 * host Linux no es quien corrió `init`, y el YAML sólo tiene referencias a secretos, no secretos.
 */
export function checkPermissions(dir: string): CheckResult {
  const wrong: string[] = [];
  if (mode(dir) !== 0o700) wrong.push(`${dir} ${octal(mode(dir))} (esperado 0700)`);
  for (const f of ['.env', 'state.json', 'compose.yml', 'Caddyfile']) {
    const p = join(dir, f);
    if (existsSync(p) && mode(p) !== 0o600) wrong.push(`${f} ${octal(mode(p))} (esperado 0600)`);
  }
  const cfg = join(dir, CONFIG_FILE);
  if (existsSync(cfg) && mode(cfg) !== CONFIG_FILE_MODE) {
    wrong.push(`${CONFIG_FILE} ${octal(mode(cfg))} (esperado 0644: el contenedor lo lee como uid 1000)`);
  }
  const backups = join(dir, 'backups');
  if (existsSync(backups)) {
    if (mode(backups) !== 0o700) wrong.push(`backups/ ${octal(mode(backups))} (esperado 0700)`);
  }
  return wrong.length === 0
    ? { name: 'permisos', status: 'ok', detail: 'directorio 0700, archivos 0600 (sdlc.config.yaml 0644)' }
    : { name: 'permisos', status: 'fail', detail: `${wrong.join('; ')}. Arreglo: chmod 700 ${dir} && chmod 600 ${dir}/.env ${dir}/state.json ${dir}/compose.yml && chmod 644 ${dir}/${CONFIG_FILE}` };
}

/** https fuera de localhost: el login OIDC no anda sin TLS. */
export function checkHttps(publicUrl: string): CheckResult {
  if (localPort(publicUrl) !== undefined) return { name: 'https', status: 'ok', detail: `${publicUrl} es local: no hace falta` };
  if (publicUrl.startsWith('https://')) return { name: 'https', status: 'ok', detail: 'Caddy termina TLS' };
  return {
    name: 'https',
    status: 'fail',
    detail: `${publicUrl} es pública y sin https: el login no anda (la cookie es Secure) y los tokens viajan en claro. Recreá la instancia con https://{dominio}.`,
  };
}

/** El `sdlc.config.yaml` de la instancia: si hay, que sea válido, esté montado y cuántos workspaces declara. */
export function checkConfig(dir: string): CheckResult {
  const name = CONFIG_FILE;
  const path = join(dir, CONFIG_FILE);
  if (!existsSync(path)) {
    return { name, status: 'ok', detail: `sin ${CONFIG_FILE}: la estructura se arma en el panel (se suma con \`sdlc server init --config\`)` };
  }
  const inspected = inspectConfigYaml(readFileSync(path, 'utf8'));
  if (!inspected.ok) return { name, status: 'fail', detail: `${CONFIG_FILE} inválido: ${inspected.error}` };
  const n = inspected.workspaces;
  const composePath = join(dir, 'compose.yml');
  if (existsSync(composePath) && !readFileSync(composePath, 'utf8').includes(`./${CONFIG_FILE}:/app/${CONFIG_FILE}`)) {
    return { name, status: 'warn', detail: `hay ${CONFIG_FILE} (${n} ${n === 1 ? 'workspace' : 'workspaces'}) pero compose.yml no está montado: el server no lo lee` };
  }
  return { name, status: 'ok', detail: `montado en el server, declara ${n} ${n === 1 ? 'workspace' : 'workspaces'}` };
}

export function checkBackups(state: ServerState, now: Date): CheckResult {
  const last = state.backups[state.backups.length - 1];
  if (!last) return { name: 'backups', status: 'warn', detail: 'todavía no hay backups (el primero lo hace `sdlc server upgrade`)' };
  const days = (now.getTime() - Date.parse(last.at)) / 86_400_000;
  if (days > BACKUP_MAX_AGE_DAYS) {
    return { name: 'backups', status: 'warn', detail: `el último backup tiene ${Math.floor(days)} días (backups/${last.file})` };
  }
  return { name: 'backups', status: 'ok', detail: `último: backups/${last.file}` };
}

export async function runServerDoctor(deps: DoctorDeps): Promise<{ exitCode: number; results: CheckResult[] }> {
  const { log, docker } = deps;
  const now = deps.now ?? (() => new Date());
  const checkMs = deps.timeoutMs ?? CHECK_TIMEOUT_MS;
  const migrateMs = Math.max(deps.timeoutMs ?? 0, MIGRATE_TIMEOUT_MS);
  const started = Date.now();
  const timeoutHint = (err: unknown) =>
    err instanceof CheckTimeout ? `. Si la máquina es lenta, probá: sdlc server doctor --name ${deps.name} --timeout 60` : '';
  const dir = join(deps.root ?? join(deps.home, '.sdlc', 'servers'), deps.name);
  if (!existsSync(join(dir, 'state.json')) || !existsSync(join(dir, '.env'))) {
    log(`✗ No existe la instancia "${deps.name}" (${dir}).`);
    return { exitCode: 1, results: [] };
  }
  const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as ServerState;
  const env = readFileSync(join(dir, '.env'), 'utf8');
  const port = Number(envOf(env, 'SDLC_PORT') ?? 3100);
  const publicUrl = envOf(env, 'PUBLIC_URL') ?? state.public_url;

  const dockerCheck = async (): Promise<CheckResult> => {
    const v = await withTimeout(docker.composeVersion(), checkMs, 'docker');
    return v
      ? { name: 'docker', status: 'ok', detail: `compose ${v}` }
      : { name: 'docker', status: 'fail', detail: 'no encontré `docker compose`' };
  };

  const containersCheck = async (): Promise<CheckResult> => {
    const r = await withTimeout(docker.compose(dir, ['ps', '--all', '--format', 'json']), checkMs, 'docker compose ps');
    if (r.code !== 0) return { name: 'contenedores', status: 'fail', detail: r.output.trim().split('\n').pop() ?? 'docker compose ps falló' };
    // compose imprime un JSON por línea (v2.21+) o un array (versiones anteriores).
    const text = r.output.trim();
    const rows = (text.startsWith('[') ? (JSON.parse(text) as unknown[]) : text.split('\n').filter(Boolean).map((l) => JSON.parse(l) as unknown)) as Array<{
      Service: string;
      State: string;
      Health?: string;
    }>;
    const profiles = (envOf(env, 'COMPOSE_PROFILES') ?? '').split(',');
    const expected = [
      'postgres',
      'server',
      ...(diagramsEnabled(state) ? ['diagrams'] : []),
      ...(profiles.includes('tls') ? ['caddy'] : []),
    ];
    const rowOf = (svc: string) => rows.find((x) => x.Service === svc);
    // `starting` es el start_period del healthcheck (justo después de un up o un
    // upgrade): no es una falla todavía.
    const starting = expected.filter((svc) => rowOf(svc)?.State === 'running' && rowOf(svc)?.Health === 'starting');
    const bad = expected.filter((svc) => {
      const row = rowOf(svc);
      if (!row || row.State !== 'running') return true;
      return row.Health !== undefined && row.Health !== '' && row.Health !== 'healthy' && row.Health !== 'starting';
    });
    if (bad.length > 0) {
      return { name: 'contenedores', status: 'fail', detail: `sin correr o no healthy: ${bad.join(', ')}. Mirá: docker compose -p sdlc-${deps.name} ps` };
    }
    if (starting.length > 0) {
      return { name: 'contenedores', status: 'warn', detail: `arrancando: ${starting.join(', ')}. Volvé a correr doctor en unos segundos.` };
    }
    return { name: 'contenedores', status: 'ok', detail: `${expected.join(', ')} corriendo` };
  };

  const healthCheck = async (): Promise<CheckResult[]> => {
    let h: { ok?: boolean; version?: string; setup?: Record<string, boolean> };
    try {
      const r = await withTimeout(deps.fetch(`http://127.0.0.1:${port}/health`), checkMs, '/health');
      if (!r.ok) return [{ name: 'health', status: 'fail', detail: `/health respondió ${r.status}` }];
      h = (await r.json()) as typeof h;
    } catch (err) {
      return [{ name: 'health', status: 'fail', detail: `/health en 127.0.0.1:${port}: ${(err as Error).message}${timeoutHint(err)}` }];
    }
    const out: CheckResult[] = [
      h.ok ? { name: 'health', status: 'ok', detail: `127.0.0.1:${port}/health ok` } : { name: 'health', status: 'fail', detail: '/health no dice ok' },
      h.version === state.current
        ? { name: 'versión', status: 'ok', detail: state.current }
        : {
            name: 'versión',
            status: 'fail',
            detail: `/health dice ${h.version ?? '?'} y state.json ${state.current}. Corré \`sdlc server upgrade ${state.current} --name ${deps.name}\` o \`rollback\`.`,
          },
    ];
    const setup = h.setup ?? {};
    const missing = (['oidc', 'docstore', 'pr_provider'] as const).filter((k) => setup[k] === false);
    out.push(
      missing.length === 0
        ? { name: 'configuración', status: 'ok', detail: 'login, doc store y PRs configurados' }
        : {
            name: 'configuración',
            status: missing.includes('oidc') ? 'fail' : 'warn',
            detail: `falta: ${missing.join(', ')}. ${missing.includes('oidc') ? 'Sin login nadie entra: `sdlc server credentials google`. ' : ''}Doc store y PRs se configuran en el panel.`,
          },
    );
    return out;
  };

  const migrationsCheck = async (): Promise<CheckResult> => {
    const r = await withTimeout(
      docker.compose(dir, ['--profile', 'migrate', 'run', '--rm', '--no-deps', 'migrate', 'node', 'dist/state/migrate-cli.js', '--check']),
      migrateMs,
      'migrate --check',
    );
    if (r.code === 0) return { name: 'migraciones', status: 'ok', detail: 'sin pendientes' };
    if (r.code === 3) {
      const pending = r.output
        .split('\n')
        .map((l) => /^\s*-\s+(\S+)/.exec(l)?.[1])
        .filter((x): x is string => Boolean(x));
      return {
        name: 'migraciones',
        status: 'fail',
        detail: `pendientes: ${pending.join(', ') || '(ver la salida de migrate --check)'}. Corré: docker compose -p sdlc-${deps.name} --profile migrate run --rm migrate`,
      };
    }
    return { name: 'migraciones', status: 'fail', detail: `migrate --check salió con ${r.code}: ${r.output.trim().split('\n').pop() ?? ''}` };
  };

  const settle = async (name: string, f: () => Promise<CheckResult | CheckResult[]>): Promise<CheckResult[]> => {
    try {
      const r = await f();
      return Array.isArray(r) ? r : [r];
    } catch (err) {
      return [{ name, status: 'fail', detail: `${(err as Error).message}${timeoutHint(err)}` }];
    }
  };

  const groups = await Promise.all([
    settle('docker', dockerCheck),
    settle('contenedores', containersCheck),
    settle('health', healthCheck),
    settle('migraciones', migrationsCheck),
  ]);
  const results: CheckResult[] = [
    ...groups.flat(),
    checkHttps(publicUrl),
    checkPermissions(dir),
    checkBackups(state, now()),
    checkConfig(dir),
    ...(await settle('workspaces', async () =>
      checkWorkspaces(await withTimeout(readWorkspaces(docker, dir), checkMs, 'workspaces'), { env, fetch: deps.fetch, withTimeout, checkMs }),
    )),
  ];

  const icon: Record<CheckStatus, string> = { ok: '✓', warn: '!', fail: '✗' };
  log(`Instancia "${deps.name}" (${dir})`);
  for (const r of results) log(`${icon[r.status]} ${r.name}: ${r.detail}`);
  const failed = results.filter((r) => r.status === 'fail');
  log('');
  if (publicUrl.startsWith('https://') || state.image) {
    log(`Provenance de la imagen: gh attestation verify oci://${state.image}:${state.current} --owner nigavazquez`);
  }
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  if (failed.length > 0) {
    log(`✗ ${failed.length} chequeo(s) con falla: ${failed.map((f) => f.name).join(', ')} (${secs} s)`);
    return { exitCode: EXIT_DOCTOR_FAILED, results };
  }
  log(`✓ Todo en orden (${secs} s)`);
  return { exitCode: 0, results };
}
