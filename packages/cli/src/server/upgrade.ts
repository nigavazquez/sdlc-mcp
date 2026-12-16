import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { setEnvKeys } from './credentials.js';
import { DEFAULT_IMAGE, DIAGRAMS_IMAGE, diagramsEnabled, type ServerState } from './files.js';
import { resolveLatestVersion, waitHealthy } from './init.js';
import type { DockerOps, ServerPrompter } from './types.js';

/**
 * `sdlc server upgrade` y `sdlc server rollback` (RFC cli-sdlc-server, historia C5).
 *
 * upgrade: pull de la versión nueva (si falla, la instancia queda igual), backup de la
 * base, cambio de versión en el `.env`, migraciones, recreación del server y espera a
 * healthy con la versión nueva. Si no llega, ofrece rollback y sale con 3.
 *
 * rollback: vuelve a la versión `previous` de state.json cambiando sólo el tag de la
 * imagen (sin rebuild). Con `--restore-db` restaura además un backup, con confirmación.
 */

export const EXIT_UPGRADE_UNHEALTHY = 3;
const MAX_BACKUPS = 5;
const MAX_HISTORY = 20;

export interface OpsDeps {
  home: string;
  name: string;
  root?: string;
  prompter: ServerPrompter;
  docker: DockerOps;
  fetch: typeof fetch;
  log: (line: string) => void;
  yes?: boolean;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  healthTimeoutMs?: number;
}

export interface Instance {
  dir: string;
  state: ServerState;
  env: string;
  port: number;
}

export function loadInstance(deps: OpsDeps): Instance | string {
  const dir = join(deps.root ?? join(deps.home, '.sdlc', 'servers'), deps.name);
  const statePath = join(dir, 'state.json');
  if (!existsSync(statePath) || !existsSync(join(dir, '.env'))) {
    return `No existe la instancia "${deps.name}" (${dir}). Creala con \`sdlc server init\`.`;
  }
  const state = JSON.parse(readFileSync(statePath, 'utf8')) as ServerState;
  const env = readFileSync(join(dir, '.env'), 'utf8');
  const port = Number(/^SDLC_PORT=(\d+)$/m.exec(env)?.[1] ?? 3100);
  return { dir, state, env, port };
}

export function writePrivate(path: string, content: string | Buffer): void {
  writeFileSync(path, content, { mode: 0o600 });
  chmodSync(path, 0o600);
}

export function saveState(dir: string, state: ServerState): void {
  writePrivate(join(dir, 'state.json'), `${JSON.stringify(state, null, 2)}\n`);
}

function imagesFor(state: ServerState, version: string): Record<string, string> {
  return {
    SDLC_IMAGE: `${state.image || DEFAULT_IMAGE}:${version}`,
    SDLC_DIAGRAMS_IMAGE: `${DIAGRAMS_IMAGE}:${version}`,
  };
}

/** Las imágenes que hay que bajar: la de diagramas sólo si la instancia la usa. */
function imagesToPull(state: ServerState, version: string): string[] {
  const images = imagesFor(state, version);
  return diagramsEnabled(state) ? Object.values(images) : [images.SDLC_IMAGE!];
}

/**
 * Los servicios que upgrade y rollback recrean. Nombrar `diagrams` en `up` lo levanta
 * aunque su profile esté apagado, así que va sólo si la instancia lo usa.
 */
export function appServices(state: ServerState): string[] {
  return diagramsEnabled(state) ? ['server', 'diagrams'] : ['server'];
}

function pushHistory(state: ServerState, entry: ServerState['history'][number]): void {
  state.history = [...state.history, entry].slice(-MAX_HISTORY);
}

async function healthyAt(deps: OpsDeps, port: number, version: string): Promise<boolean> {
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const h = await waitHealthy({ fetch: deps.fetch, port, now, sleep, timeoutMs: deps.healthTimeoutMs ?? 90_000 });
  return h?.ok === true && (h.version === undefined || h.version === version);
}

/** Dump de la base (plain, con --clean) a backups/{fecha}-{versión}.sql.gz, 0600. */
export async function backupDatabase(
  deps: OpsDeps,
  inst: Instance,
  /** Verificación opcional del archivo escrito: si falla, se borra y no se registra ni se rota (no cuesta un backup bueno). */
  verify?: (path: string) => Promise<string | undefined>,
): Promise<string | undefined> {
  const now = deps.now ?? (() => new Date());
  const r = await deps.docker.composeCapture(inst.dir, [
    'exec', '-T', 'postgres', 'pg_dump', '-U', 'sdlc', '-d', 'sdlc', '--clean', '--if-exists', '--no-owner',
  ]);
  if (r.code !== 0 || r.stdout.length === 0) {
    deps.log(r.stderr.trim().split('\n').slice(-5).join('\n'));
    return undefined;
  }
  const backups = join(inst.dir, 'backups');
  mkdirSync(backups, { recursive: true, mode: 0o700 });
  chmodSync(backups, 0o700);
  const at = now();
  const file = `${at.toISOString().replace(/[:.]/g, '-')}-${inst.state.current}.sql.gz`;
  writePrivate(join(backups, file), gzipSync(r.stdout));
  if (verify) {
    const bad = await verify(join(backups, file));
    if (bad) {
      rmSync(join(backups, file), { force: true });
      deps.log(`El backup no pasó la verificación: ${bad}`);
      return undefined;
    }
  }
  inst.state.backups = [...inst.state.backups, { file, version: inst.state.current, at: at.toISOString() }];
  // Se quedan los últimos 5: los viejos se borran del disco también.
  while (inst.state.backups.length > MAX_BACKUPS) {
    const old = inst.state.backups.shift()!;
    rmSync(join(backups, old.file), { force: true });
  }
  return file;
}

export interface UpgradeDeps extends OpsDeps {
  version?: string;
}

export async function runServerUpgrade(deps: UpgradeDeps): Promise<number> {
  const { log, docker } = deps;
  const now = deps.now ?? (() => new Date());
  const started = now().getTime();
  const inst = loadInstance(deps);
  if (typeof inst === 'string') {
    log(`✗ ${inst}`);
    return 1;
  }
  const from = inst.state.current;
  let to = deps.version;
  if (!to) {
    try {
      to = await resolveLatestVersion(deps.fetch, inst.state.image || DEFAULT_IMAGE);
    } catch (err) {
      log(`✗ No pude resolver la última versión: ${(err as Error).message}. Pasala como argumento.`);
      return 1;
    }
  }
  if (!/^\d+\.\d+\.\d+$/.test(to)) {
    log(`✗ Versión inválida "${to}" (formato X.Y.Z).`);
    return 1;
  }
  if (to === from) {
    log(`La instancia "${deps.name}" ya está en ${from}.`);
    return 0;
  }

  // 1. Pull. Si falla, no se tocó nada.
  for (const image of imagesToPull(inst.state, to)) {
    log(`… Bajando ${image}`);
    const r = await docker.pull(image);
    if (r.code !== 0) {
      log(r.output.trim().split('\n').slice(-5).join('\n'));
      log(`✗ No pude bajar ${image}. La instancia sigue en ${from}, sin cambios.`);
      return 1;
    }
  }

  // 2. Backup de la base.
  log('… Backup de la base');
  const backup = await backupDatabase(deps, inst);
  if (!backup) {
    log(`✗ El backup falló. No se actualizó nada: la instancia sigue en ${from}.`);
    return 1;
  }
  log(`✓ Backup: backups/${backup}`);

  // 3. Versión nueva en el .env y migraciones con la imagen nueva.
  const envPath = join(inst.dir, '.env');
  writePrivate(envPath, setEnvKeys(inst.env, imagesFor(inst.state, to)));
  log('… Aplicando migraciones');
  const mig = await docker.compose(inst.dir, ['--profile', 'migrate', 'run', '--rm', 'migrate']);
  if (mig.code !== 0) {
    writePrivate(envPath, inst.env);
    saveState(inst.dir, inst.state);
    log(mig.output.trim().split('\n').slice(-10).join('\n'));
    log(`✗ Las migraciones fallaron. El .env volvió a ${from} y el server no se tocó. Backup: backups/${backup}`);
    return 1;
  }

  // 4. Recrear server (y diagrams, si la instancia lo usa) con la versión nueva.
  log('… Recreando el server');
  const up = await docker.compose(inst.dir, ['up', '-d', ...appServices(inst.state)]);
  const ok = up.code === 0 && (await healthyAt(deps, inst.port, to));
  const ms = now().getTime() - started;
  if (!ok) {
    pushHistory(inst.state, { op: 'upgrade', from, to, ok: false, ms, at: now().toISOString() });
    // La instancia quedó en la versión nueva aunque no ande: state lo refleja, y
    // previous apunta a la que andaba para que rollback sepa a dónde volver.
    inst.state.previous = from;
    inst.state.current = to;
    saveState(inst.dir, inst.state);
    log(`✗ El server no llegó a healthy con ${to}.`);
    if (deps.yes || (await deps.prompter.confirm(`¿Volver a ${from} ahora (rollback)?`))) {
      await runServerRollback({ ...deps, restoreDb: undefined });
    } else {
      log(`Para volver: sdlc server rollback --name ${deps.name}`);
    }
    return EXIT_UPGRADE_UNHEALTHY;
  }
  inst.state.previous = from;
  inst.state.current = to;
  pushHistory(inst.state, { op: 'upgrade', from, to, ok: true, ms, at: now().toISOString() });
  saveState(inst.dir, inst.state);
  log(`✓ "${deps.name}" actualizada de ${from} a ${to} en ${Math.round(ms / 1000)} s`);
  return 0;
}

export interface RollbackDeps extends OpsDeps {
  /** Archivo de backups/ a restaurar, o "latest". */
  restoreDb: string | undefined;
}

export async function runServerRollback(deps: RollbackDeps): Promise<number> {
  const { log, docker } = deps;
  const now = deps.now ?? (() => new Date());
  const started = now().getTime();
  const inst = loadInstance(deps);
  if (typeof inst === 'string') {
    log(`✗ ${inst}`);
    return 1;
  }
  const from = inst.state.current;
  const to = inst.state.previous;
  if (!to) {
    log(`✗ "${deps.name}" no tiene versión anterior a la que volver.`);
    return 1;
  }

  let restore: Buffer | undefined;
  let restoreFile: string | undefined;
  if (deps.restoreDb !== undefined) {
    const entry =
      deps.restoreDb === 'latest'
        ? inst.state.backups[inst.state.backups.length - 1]
        : inst.state.backups.find((b) => b.file === deps.restoreDb);
    if (!entry || !existsSync(join(inst.dir, 'backups', entry.file))) {
      const disponibles = existsSync(join(inst.dir, 'backups')) ? readdirSync(join(inst.dir, 'backups')) : [];
      log(`✗ No encontré el backup "${deps.restoreDb}". Disponibles: ${disponibles.join(', ') || 'ninguno'}`);
      return 1;
    }
    log(`! Restaurar backups/${entry.file} (de ${entry.version}, ${entry.at}) borra todo lo que pasó en la base después.`);
    // Pide confirmación siempre, aun con --yes: es la única operación que pierde datos.
    const typed = (await deps.prompter.ask(`Para confirmar, escribí el nombre de la instancia (${deps.name})`)).trim();
    if (typed !== deps.name) {
      log('Cancelado: no se tocó nada.');
      return 1;
    }
    // `pg_dump --clean` sólo borra lo que está en el dump: las tablas que creó una
    // versión posterior (y sus datos) quedarían. Se vacía el schema antes, en la
    // misma corrida de psql, así la base queda exactamente como en el backup.
    restore = Buffer.concat([
      Buffer.from('DROP SCHEMA IF EXISTS public CASCADE;\nCREATE SCHEMA public;\n'),
      gunzipSync(readFileSync(join(inst.dir, 'backups', entry.file))),
    ]);
    restoreFile = entry.file;
  }

  const envPath = join(inst.dir, '.env');
  writePrivate(envPath, setEnvKeys(inst.env, imagesFor(inst.state, to)));

  if (restore) {
    log('… Frenando el server para restaurar');
    await docker.compose(inst.dir, ['stop', 'server']);
    log(`… Restaurando backups/${restoreFile}`);
    const r = await docker.composeInput(
      inst.dir,
      ['exec', '-T', 'postgres', 'psql', '-U', 'sdlc', '-d', 'sdlc', '-v', 'ON_ERROR_STOP=1', '-q'],
      restore,
    );
    if (r.code !== 0) {
      log(r.output.trim().split('\n').slice(-10).join('\n'));
      log('✗ La restauración falló. El server quedó frenado; revisá la base antes de levantarlo.');
      return 1;
    }
  }

  log(`… Volviendo a ${to}`);
  const up = await docker.compose(inst.dir, ['up', '-d', ...appServices(inst.state)]);
  const ok = up.code === 0 && (await healthyAt(deps, inst.port, to));
  const ms = now().getTime() - started;
  inst.state.current = to;
  inst.state.previous = from;
  pushHistory(inst.state, { op: 'rollback', from, to, ok, ms, at: now().toISOString() });
  saveState(inst.dir, inst.state);
  if (!ok) {
    log(`✗ El server no llegó a healthy con ${to}. Mirá: docker compose -p sdlc-${deps.name} logs server`);
    return 1;
  }
  log(`✓ "${deps.name}" volvió de ${from} a ${to}${restoreFile ? ` con la base de backups/${restoreFile}` : ''}`);
  return 0;
}
