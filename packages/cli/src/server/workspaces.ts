import { createReadStream } from 'node:fs';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { waitHealthy } from './init.js';
import {
  EXIT_UPGRADE_UNHEALTHY,
  appServices,
  backupDatabase,
  loadInstance,
  saveState,
  type Instance,
  type OpsDeps,
} from './upgrade.js';

/**
 * `sdlc server workspaces merge` (RFC unificar-workspaces, "CLI"). El trabajo lo hace
 * `dist/scripts/workspaces.js` dentro de la imagen del server (`docker compose run --rm --no-deps`),
 * igual que `integrations`. Orden: plan, confirmación, backup (verificado), frenar el server, unir y
 * volver a levantarlo. El RFC pone el backup antes de la confirmación; acá va después, para que no envejezca
 * esperando y para no dejar un backup sin uso si se cancela.
 *
 * Pase lo que pase después de frenarlo, el server se vuelve a levantar; si no llega a estar sano, el mensaje
 * dice con qué comando levantarlo. Los errores al escribir en la terminal (cerrada, EPIPE, EIO) no cortan el
 * comando mientras el server está frenado.
 */

export const MIN_SERVER_VERSION = '0.3.0';
export const WORKSPACES_USAGE =
  'Uso: sdlc server workspaces merge --from A,B --into C [--copy-members] [--tenant T] [--dry-run] [--yes] [--name N] [--root DIR]';

export interface WorkspacesMergeDeps extends OpsDeps {
  from: string[];
  into: string;
  copyMembers?: boolean;
  dryRun?: boolean;
  tenant?: string;
  /** Registra el manejo de Ctrl+C / SIGTERM mientras el server está frenado; devuelve cómo quitarlo. */
  onInterrupt?: (handler: () => void) => () => void;
}

/** Lo que el script escribe con `--json` (contrato en el encabezado de apps/server/src/scripts/workspaces.ts). */
interface ScriptJson {
  ok?: boolean;
  merged?: boolean;
  problems?: Array<{ code?: string; message?: string; workspace?: string; items?: string[] }>;
  counts?: Record<string, unknown> & { flows_by_workspace?: Record<string, number> };
  members?: Array<{ email?: string; roles?: string[]; from?: string[] }>;
  duration_ms?: number;
  verification_failures?: string[];
  error?: string;
}

type ScriptOutcome =
  | { kind: 'missing' }
  | { kind: 'failed'; detail: string }
  | { kind: 'json'; code: number; data: ScriptJson };

const MISSING_SCRIPT = /Cannot find module|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND/;

const tail = (text: string, n = 5) => text.trim().split('\n').slice(-n).join('\n');
/** Las líneas de progreso de `docker compose` (`Container x Creating`) no son el error. */
const DOCKER_PROGRESS = /^\s*(Container|Network|Volume)\s+\S+\s+(Creat|Start|Runn|Stopp|Stop|Remov|Heal|Wait|Recreat|Built|Pull)/i;
const errorTail = (text: string, n = 5) => tail(text.split('\n').filter((l) => !DOCKER_PROGRESS.test(l)).join('\n'), n);

/** Mira `error` primero, tolera stdout vacío o que no sea JSON y reconoce la imagen sin el script. */
export function interpretScript(r: { code: number; stdout: Buffer; stderr: string }): ScriptOutcome {
  const text = r.stdout.toString('utf8').trim();
  if (text !== '') {
    try {
      const data = JSON.parse(text) as unknown;
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        const d = data as ScriptJson;
        if (typeof d.error === 'string' && d.error !== '') return { kind: 'failed', detail: d.error };
        return { kind: 'json', code: r.code, data: d };
      }
    } catch {
      // Cae al detalle de abajo.
    }
  }
  if (MISSING_SCRIPT.test(r.stderr)) return { kind: 'missing' };
  const detail = errorTail(r.stderr);
  return {
    kind: 'failed',
    detail: detail !== '' ? detail : r.code === 0 ? 'el script no devolvió un resultado legible' : `salió con código ${r.code}`,
  };
}

const num = (v: unknown): number => (typeof v === 'number' ? v : 0);

function renderPlan(d: ScriptJson, from: string[], into: string, copyMembers: boolean): string[] {
  const c = d.counts;
  const lines = [`Unir ${from.join(', ')} → ${into}`];
  if (c) {
    const by = Object.entries(c.flows_by_workspace ?? {}).map(([ws, n]) => `${ws} ${n}`).join(', ');
    lines.push(`  flows           ${num(c.flows)}${by ? `   (${by})` : ''}`);
    lines.push(`  stories         ${num(c.stories)}`);
    lines.push(`  eventos         ${num(c.flow_events)}`);
    lines.push(`  aprobaciones    ${num(c.flow_approvals)} de flows, ${num(c.release_approvals)} de release`);
    lines.push(`  gate            ${num(c.gate_events)} eventos, ${num(c.gate_leases)} leases (${num(c.leases_to_revoke)} se revocan)`);
    lines.push(`  evals           ${num(c.eval_runs)} corridas, ${num(c.eval_tokens_to_revoke)} tokens se revocan`);
    lines.push(`  integraciones   ${num(c.integrations_to_delete)} se borran (quedan en la auditoría)`);
    lines.push(
      `  sesiones        ${num(c.refresh_tokens_to_revoke)} refresh tokens se revocan, ${num(c.oauth_codes_to_delete)} códigos se borran`,
    );
  }
  const members = d.members ?? [];
  lines.push(
    `  miembros        ${members.length} ${members.length === 1 ? 'persona' : 'personas'}` +
      (copyMembers ? (c ? ` (se copian ${num(c.members_to_copy)} nuevas al destino)` : '') : ' (no se copian: falta --copy-members)'),
  );
  for (const m of members) {
    lines.push(`    ${m.email ?? '?'}  ${(m.roles ?? []).join(', ') || '(sin roles en el destino)'}  [${(m.from ?? []).join(', ')}]`);
  }
  return lines;
}

/** Los códigos que el CLI no conoce (como `other_tenant_rows`) se muestran igual. */
function renderProblems(d: ScriptJson): string[] {
  const out: string[] = [];
  for (const p of d.problems ?? []) {
    out.push(`  [${p.code ?? 'desconocido'}] ${p.message ?? '(sin detalle)'}`);
    for (const it of p.items ?? []) out.push(`    - ${it}`);
  }
  for (const f of d.verification_failures ?? []) out.push(`  [verificación] ${f}`);
  return out;
}

/**
 * El volcado tiene que haber quedado completo antes de tocar nada. En streaming: un volcado sano de varios GB no
 * entra en un string ni se carga entero en memoria.
 */
export async function verifyBackupFile(path: string): Promise<string | undefined> {
  let bytes = 0;
  let tables = false;
  let dumpTail = '';
  let carry = '';
  try {
    await pipeline(
      createReadStream(path),
      createGunzip(),
      new Writable({
        write(chunk: Buffer, _enc, cb) {
          bytes += chunk.length;
          const text = chunk.toString('latin1');
          if (!tables && /CREATE TABLE/.test(carry + text)) tables = true;
          carry = text.slice(-16);
          dumpTail = (dumpTail + text).slice(-400);
          cb();
        },
      }),
    );
  } catch (e) {
    return `no se pudo leer: ${(e as Error).message}`;
  }
  if (bytes === 0) return 'el archivo está vacío';
  if (!tables) return 'el volcado no tiene tablas';
  if (!/PostgreSQL database dump complete/.test(dumpTail)) return 'el volcado está cortado (falta el cierre de pg_dump)';
  return undefined;
}

/** Errores de escritura en la terminal (cerrada, EPIPE, EIO) no cortan el comando con el server frenado. */
function safe(write: (line: string) => void): (line: string) => void {
  return (line) => {
    try {
      write(line);
    } catch {
      // Sin terminal: se sigue igual, lo importante es volver a levantar el server.
    }
  };
}

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export async function runServerWorkspacesMerge(deps: WorkspacesMergeDeps): Promise<number> {
  const { docker } = deps;
  const log = safe(deps.log);
  deps = { ...deps, log };
  if (deps.from.length === 0 || !deps.into) {
    log('✗ Faltan --from y --into.');
    log(WORKSPACES_USAGE);
    return 1;
  }
  if (deps.from.includes(deps.into)) {
    log(`✗ El destino "${deps.into}" no puede estar entre los orígenes.`);
    return 1;
  }
  const inst = loadInstance(deps);
  if (typeof inst === 'string') {
    log(`✗ ${inst}`);
    return 1;
  }
  const updateMsg = () =>
    `✗ La imagen del server no trae el comando de unión: hace falta ${MIN_SERVER_VERSION} o mayor (la instancia está en ${inst.state.current}). ` +
    `Actualizá con \`sdlc server upgrade --name ${deps.name}\`. No se tocó nada.`;
  const cur = /^(\d+)\.(\d+)\.(\d+)$/.exec(inst.state.current);
  if (cur && versionLess([Number(cur[1]), Number(cur[2]), Number(cur[3])], [0, 3, 0])) {
    log(updateMsg());
    return 1;
  }

  const composeBase = `docker compose --project-directory ${q(inst.dir)} -f ${q(join(inst.dir, 'compose.yml'))}`;
  const script = async (sub: 'plan' | 'merge'): Promise<ScriptOutcome> =>
    interpretScript(
      await docker.composeCapture(inst.dir, [
        'run', '--rm', '--no-deps', '-T', 'server', 'node', 'dist/scripts/workspaces.js', sub,
        '--from', deps.from.join(','), '--into', deps.into,
        ...(deps.copyMembers ? ['--copy-members'] : []),
        ...(deps.tenant ? ['--tenant', deps.tenant] : []),
        '--json',
        ...(sub === 'merge' ? ['--yes'] : []),
      ]),
    );

  // 1. Plan (sólo lee). Sin cambios si hay problemas.
  log('… Plan de la unión');
  let plan: ScriptOutcome;
  try {
    plan = await script('plan');
  } catch (e) {
    log(`✗ No pude correr el plan: ${(e as Error).message}. No se tocó nada.`);
    return 1;
  }
  if (plan.kind === 'missing') {
    log(updateMsg());
    return 1;
  }
  if (plan.kind === 'failed') {
    log(`✗ El plan falló: ${plan.detail}`);
    if (/is not running|no such service|No such container|connection|ECONNREFUSED/i.test(plan.detail)) {
      log('  ¿Está levantada la base? Probá `docker compose up -d` en la instancia.');
    }
    log('No se tocó nada.');
    return 1;
  }
  for (const l of renderPlan(plan.data, deps.from, deps.into, deps.copyMembers === true)) log(l);
  if (plan.data.ok !== true || plan.code !== 0) {
    log('Problemas:');
    const lines = renderProblems(plan.data);
    for (const l of lines.length ? lines : [`  el script salió con código ${plan.code} sin detalle`]) log(l);
    log('✗ No se cambió nada.');
    return 1;
  }
  if (deps.dryRun) {
    log('Sin problemas. Es --dry-run: no se frenó el server, no se hizo backup y no se cambió nada.');
    return 0;
  }

  // 2. Confirmación: se escribe el nombre del destino (o --yes). Va antes del backup: así el backup no
  // envejece con el server vivo mientras la persona decide, y cancelar no deja un backup sin uso.
  if (!deps.yes) {
    let typed: string;
    try {
      typed = (await deps.prompter.ask(`Para confirmar la unión, escribí el nombre del destino (${deps.into})`)).trim();
    } catch {
      log('✗ Hace falta una terminal para confirmar: corré el comando en una terminal o pasá --yes. No se cambió nada.');
      return 1;
    }
    if (typed !== deps.into) {
      log('Cancelado: el nombre no coincide. No se cambió nada.');
      return 1;
    }
  }

  // 3. Backup, verificado antes de frenar nada y justo antes de frenar: la vuelta atrás pierde lo menos posible.
  log('… Backup de la base');
  let file: string | undefined;
  try {
    file = await backupDatabase(deps, inst, verifyBackupFile);
  } catch (e) {
    log(`✗ El backup falló: ${(e as Error).message}`);
  }
  if (!file) {
    log('✗ El backup falló. No se frenó el server ni se cambió nada.');
    return 1;
  }
  const backupPath = join(inst.dir, 'backups', file);
  saveState(inst.dir, inst.state);
  log(`✓ Backup verificado: ${backupPath}`);

  const backupNote = (): void => {
    log(`Backup: ${backupPath}`);
    log('Para volver atrás (se pierde lo registrado después de la unión):');
    log(`  1. ${composeBase} stop server`);
    // Primero se guarda el estado actual, por si hubo trabajo nuevo. Con umask 077: el volcado trae todos los datos.
    log(
      `  2. (umask 077; ${composeBase} exec -T postgres pg_dump -U sdlc sdlc | gzip > ${q(join(inst.dir, 'backups', 'antes-de-volver.sql.gz'))})`,
    );
    // Sin --single-transaction: si el corte llega a mitad (Ctrl+C), psql vería el fin de la entrada y confirmaría
    // lo recibido. Con BEGIN al principio y COMMIT sólo si gunzip terminó bien, sin el volcado completo no hay COMMIT.
    // `gunzip -t` hace que un .gz cortado falle sin tocar la base; la marca de cierre de pg_dump (en las últimas
    // líneas: pg_dump puede escribir algo después) atrapa un volcado válido pero cortado en un límite de sentencia.
    // `tail` lee todo el volcado, así que `grep -q` no le corta el pipe a gunzip.
    log(
      `  3. gunzip -t ${q(backupPath)} && gunzip -c ${q(backupPath)} | tail -n 20 | grep -q 'PostgreSQL database dump complete' && ` +
        `(echo 'BEGIN; DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;'; gunzip -c ${q(backupPath)} && echo 'COMMIT;') | ` +
        `${composeBase} exec -T postgres psql -U sdlc -d sdlc -v ON_ERROR_STOP=1 -q`,
    );
    log(`  4. (sólo si el 3 terminó bien) ${composeBase} up -d server`);
    const sessions = (cols: string) =>
      `${composeBase} exec -T postgres psql -U sdlc -d sdlc -c "SELECT ${cols} FROM pg_stat_activity WHERE datname = 'sdlc' AND application_name = 'psql' AND state <> 'idle' AND pid <> pg_backend_pid()"`;
    log(
      '  Si cortás el paso 3 con Ctrl+C no se confirma nada, pero el psql del contenedor puede quedar vivo con la transacción abierta ' +
        '(idle in transaction, idle in transaction (aborted) o active en un COPY) y trabar todo. Con el server frenado, antes de reintentar:',
    );
    log(`  - ver cuáles: ${sessions('pid, state, wait_event, left(query, 45)')}`);
    log(`  - cerrarlas (las mismas; cierra cualquier psql no inactivo de esa base, no las del server ni pg_dump): ${sessions('pg_terminate_backend(pid)')}`);
    log(
      `  (\`sdlc server rollback --name ${deps.name} --restore-db ${file}\` también lo restaura, pero exige una versión anterior registrada y además cambia la imagen a esa versión.)`,
    );
  };

  // 4. Frenar, unir, volver a levantar. Desde acá, el server se levanta pase lo que pase.
  let interrupted = false;
  const off = deps.onInterrupt?.(() => {
    interrupted = true;
    log('! Interrumpido: termino el paso en curso y vuelvo a levantar el server.');
  });
  let code = 1;
  let merged = false;
  try {
    log('… Frenando el server');
    const stop = await docker.compose(inst.dir, ['stop', 'server']);
    if (stop.code !== 0) {
      log(tail(stop.output, 10));
      log('✗ No pude frenar el server. No se hizo la unión.');
    } else if (interrupted) {
      log('✗ Interrumpido antes de unir: no se cambió nada.');
    } else {
      log('… Uniendo');
      const out = await script('merge');
      if (out.kind === 'missing') {
        log(updateMsg());
      } else if (out.kind === 'failed') {
        log(`✗ La unión falló: ${out.detail}`);
        log(`No se sabe si la transacción se confirmó: si no, la base quedó como estaba. Verificalo con --dry-run${interrupted ? ' (la unión se interrumpió)' : ''}.`);
      } else if (out.data.merged === true) {
        // `merged` manda sobre el código de salida: el script ya confirmó la transacción.
        merged = true;
        code = 0;
        log(`✓ Unión confirmada${typeof out.data.duration_ms === 'number' ? ` en ${out.data.duration_ms} ms` : ''}.`);
        if (out.code !== 0 || out.data.ok !== true) {
          log(`! El script salió con código ${out.code} después de confirmar: la unión está hecha igual.`);
        }
      } else if (out.data.merged === false && ((out.data.problems?.length ?? 0) > 0 || (out.data.verification_failures?.length ?? 0) > 0)) {
        // El script revierte todo (rollback) cuando rechaza la unión o falla la verificación de huellas.
        log('✗ El server rechazó la unión; la base quedó como estaba.');
        for (const l of renderProblems(out.data)) log(l);
      } else {
        log('✗ La unión no devolvió un resultado claro: no se sabe si se confirmó. Verificalo con --dry-run.');
      }
    }
  } catch (e) {
    log(`✗ Error inesperado: ${(e as Error).message}. No se sabe si la transacción se confirmó: verificalo con --dry-run.`);
  } finally {
    const healthy = await restartServer(deps, inst);
    off?.();
    if (!healthy) {
      log(`✗ El server no quedó sano. Levantalo con: ${composeBase} up -d ${appServices(inst.state).join(' ')}`);
      log(`  Para ver por qué: docker compose -p sdlc-${deps.name} logs server`);
      code = EXIT_UPGRADE_UNHEALTHY;
    } else {
      log('✓ El server está levantado.');
    }
  }
  backupNote();
  if (merged) {
    log(`Siguiente: dejá sólo "${deps.into}" en sdlc.config.yaml, avisá que hay que volver a iniciar sesión y corré \`sdlc init --workspace ${deps.into}\` en cada repo.`);
  }
  return code;
}

async function restartServer(deps: OpsDeps, inst: Instance): Promise<boolean> {
  try {
    const up = await deps.docker.compose(inst.dir, ['up', '-d', ...appServices(inst.state)]);
    if (up.code !== 0) {
      deps.log(tail(up.output, 10));
      return false;
    }
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const h = await waitHealthy({
      fetch: deps.fetch,
      port: inst.port,
      now: deps.now ?? (() => new Date()),
      sleep,
      timeoutMs: deps.healthTimeoutMs ?? 90_000,
    });
    return h?.ok === true;
  } catch (e) {
    deps.log(`  ${(e as Error).message}`);
    return false;
  }
}

function versionLess(a: number[], b: number[]): boolean {
  for (let i = 0; i < 3; i++) {
    if (a[i]! !== b[i]!) return a[i]! < b[i]!;
  }
  return false;
}

/** Banderas del comando; una desconocida, repetida o sin valor es un error (como en el script). */
export function parseWorkspacesArgs(
  rest: string[],
): { sub: string; from: string[]; into: string; copyMembers: boolean; dryRun: boolean; yes: boolean; tenant?: string; name: string; root?: string } | string {
  const [sub, ...flags] = rest;
  if (sub !== 'merge') return `Subcomando desconocido "${sub ?? ''}".`;
  const values: Record<string, string> = {};
  const bools = new Set<string>();
  for (let i = 0; i < flags.length; i++) {
    const a = flags[i]!;
    if (['--from', '--into', '--tenant', '--name', '--root'].includes(a)) {
      const v = flags[i + 1];
      if (v === undefined || v.startsWith('--')) return `Falta el valor de ${a}.`;
      if (a in values) return `${a} está repetido.`;
      values[a] = v;
      i++;
    } else if (['--copy-members', '--dry-run', '--yes'].includes(a)) {
      if (bools.has(a)) return `${a} está repetido.`;
      bools.add(a);
    } else {
      return `Argumento desconocido: ${a}`;
    }
  }
  const from = (values['--from'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const into = values['--into']?.trim() ?? '';
  if (from.length === 0 || !into) return 'Faltan --from y --into.';
  return {
    sub, from, into, copyMembers: bools.has('--copy-members'), dryRun: bools.has('--dry-run'), yes: bools.has('--yes'),
    ...(values['--tenant'] ? { tenant: values['--tenant'] } : {}),
    name: values['--name'] ?? 'sdlc',
    ...(values['--root'] ? { root: values['--root'] } : {}),
  };
}
