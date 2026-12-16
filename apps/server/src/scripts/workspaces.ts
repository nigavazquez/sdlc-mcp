#!/usr/bin/env node
/**
 * Unión de workspaces desde la línea de comandos (RFC unificar-workspaces). Es el script que
 * corre `sdlc server workspaces merge` dentro del contenedor del server y el que se usa a mano
 * en una instancia desde el repo (`docker compose run --rm --no-deps server node dist/scripts/workspaces.js ...`).
 *
 *   node dist/scripts/workspaces.js plan  --from A,B --into C [--copy-members] [--tenant T] [--json]
 *   node dist/scripts/workspaces.js merge --from A,B --into C [--copy-members] [--tenant T] [--json] --yes
 *
 * Necesita DATABASE_URL. El tenant sale de --tenant, de TENANT_ID o es `default`.
 *
 * Salida: 0 bien, 1 hay problemas o falló la unión (la base queda como estaba), 2 uso incorrecto.
 * `plan` corre en una transacción de sólo lectura. `merge` repite las validaciones dentro de la
 * transacción, con las tablas bloqueadas para escritura, y compara huellas antes y después:
 * si algo difiere, rollback completo. Sin `--yes`, `merge` no hace nada y sale 2.
 *
 * Con `--json` se escribe un solo objeto en stdout (contrato que usa el CLI del host):
 *   {
 *     "command": "plan" | "merge",
 *     "ok": boolean,                       // sin problemas (plan) / unión confirmada (merge)
 *     "merged": boolean,                   // sólo merge: la transacción se confirmó
 *     "tenant": string, "from": string[], "into": string, "copy_members": boolean,
 *     "problems": [{ "code": ProblemCode, "message": string, "workspace"?: string, "items"?: string[] }],
 *     "counts"?: { flows, flows_by_workspace, stories, flow_events, flow_approvals, gate_events, gate_leases,
 *                 release_approvals, eval_runs, leases_to_revoke, eval_tokens_to_revoke,
 *                 refresh_tokens_to_revoke, integrations_to_delete, oauth_codes_to_delete,
 *                 members_to_delete, members_to_copy },
 *     "members"?: [{ "email": "n***@dominio", "roles": string[], "from": string[] }],
 *     "duration_ms": number,                // también en plan
 *     "verification_failures"?: string[],   // si la verificación de huellas obligó al rollback
 *     "error"?: string                      // excepción (trigger, lock_timeout, conexión): sin datos; ok=false, salida 1
 *   }
 * `counts` y `members` faltan cuando no hubo resultado (excepción, DATABASE_URL ausente o inválida): quien lee
 * mira `error` primero y los trata como opcionales.
 * Ante una excepción con --json se escribe igual un solo objeto (ok=false, error con el tipo y el código
 * de Postgres, nunca el mensaje ni valores) y se sale 1. Flags desconocidos, repetidos, sin valor, o con un
 * valor que empieza con `--`, salen 2 antes de abrir la base. Los avisos (NOTICE) de Postgres van a stderr.
 * Códigos de problema: source_not_found, target_not_found, target_is_source, already_merged
 * (un workspace ya unido a otro, o un origen que ya recibió workspaces: no se encadenan uniones; un destino
 * que ya recibió otros sí puede recibir más),
 * open_flows, target_without_integration, release_approval_conflict, ticket_anchor_conflict, other_tenant_rows (hay filas de un origen con otro tenant_id).
 * Eventos de log (una línea JSON en stderr): workspaces.merged y workspaces.merge_rejected.
 */
import { pathToFileURL } from 'node:url';
import postgres from 'postgres';
import { planMerge, runMerge, type MergeOptions, type MergeResult, type PlanResult } from '../workspaces/merge.js';

export interface ScriptIo {
  out: (line: string) => void;
  err: (line: string) => void;
  /** Evento estructurado de log (una línea JSON en stderr en el proceso real). */
  log?: (event: Record<string, unknown>) => void;
  env: NodeJS.ProcessEnv;
}

const USAGE = [
  'Uso: workspaces <plan|merge> --from A,B --into C [--copy-members] [--tenant T] [--json] [--yes]',
  '  plan   valida y muestra lo que se movería; no cambia nada',
  '  merge  une los workspaces en una sola transacción; exige --yes',
];

const VALUE_FLAGS = ['--from', '--into', '--tenant'];
const BOOL_FLAGS = ['--copy-members', '--json'];

interface ParsedArgs {
  values: Record<string, string>;
  flags: Set<string>;
}

/** Parseo estricto: un flag desconocido, repetido o sin valor es un error de uso. */
export function parseArgs(cmd: 'plan' | 'merge', rest: string[]): ParsedArgs | string {
  const values: Record<string, string> = {};
  const flags = new Set<string>();
  const boolFlags = cmd === 'merge' ? [...BOOL_FLAGS, '--yes'] : BOOL_FLAGS;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (VALUE_FLAGS.includes(a)) {
      const v = rest[i + 1];
      if (v === undefined || v.startsWith('--')) return `Falta el valor de ${a}.`;
      if (a in values) return `${a} está repetido.`;
      values[a] = v;
      i++;
    } else if (boolFlags.includes(a)) {
      if (flags.has(a)) return `${a} está repetido.`;
      flags.add(a);
    } else {
      return `Argumento desconocido para ${cmd}: ${a}`;
    }
  }
  return { values, flags };
}

function render(command: 'plan' | 'merge', opts: MergeOptions, r: PlanResult | MergeResult): string[] {
  const lines: string[] = [];
  const c = r.counts;
  const by = Object.entries(c.flows_by_workspace).map(([ws, n]) => `${ws} ${n}`).join(', ');
  lines.push(`Unir ${opts.from.join(', ')} → ${opts.into}`);
  lines.push(`  flows           ${c.flows}${by ? `   (${by})` : ''}`);
  lines.push(`  stories         ${c.stories}`);
  lines.push(`  eventos         ${c.flow_events}`);
  lines.push(`  aprobaciones    ${c.flow_approvals} de flows, ${c.release_approvals} de release`);
  lines.push(`  gate            ${c.gate_events} eventos, ${c.gate_leases} leases (${c.leases_to_revoke} se revocan)`);
  lines.push(`  evals           ${c.eval_runs} corridas, ${c.eval_tokens_to_revoke} tokens se revocan`);
  lines.push(`  integraciones   ${c.integrations_to_delete} se borran (quedan en la auditoría)`);
  const people = r.members.length;
  lines.push(
    `  miembros        ${people} ${people === 1 ? 'persona' : 'personas'}` +
      (opts.copyMembers ? ` (se copian ${c.members_to_copy} nuevas al destino)` : ' (no se copian: falta --copy-members)'),
  );
  for (const m of r.members) lines.push(`    ${m.email}  ${m.roles.join(', ') || '(sin roles en el destino)'}  [${m.from.join(', ')}]`);
  lines.push(`  sesiones        ${c.refresh_tokens_to_revoke} refresh tokens se revocan, ${c.oauth_codes_to_delete} códigos se borran`);
  if (r.problems.length) {
    lines.push('Problemas:');
    for (const p of r.problems) {
      lines.push(`  [${p.code}] ${p.message}`);
      for (const it of p.items ?? []) lines.push(`    - ${it}`);
    }
  }
  const failures = 'verification_failures' in r ? r.verification_failures : undefined;
  if (failures?.length) {
    lines.push('La verificación de huellas falló; se revirtió todo:');
    for (const f of failures) lines.push(`  - ${f}`);
  }
  if (command === 'plan') lines.push(r.ok ? 'Sin problemas. No se cambió nada.' : 'No se cambió nada.');
  else if ('merged' in r && r.merged) lines.push(`Unión confirmada en ${r.duration_ms} ms.`);
  else lines.push('No se cambió nada.');
  return lines;
}

export async function runWorkspaces(
  argv: string[],
  io: ScriptIo,
  openDb: () => { sql: postgres.Sql; close: () => Promise<void> },
): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd !== 'plan' && cmd !== 'merge') {
    for (const l of USAGE) io.err(l);
    return 2;
  }
  const parsed = parseArgs(cmd, rest);
  if (typeof parsed === 'string') {
    io.err(parsed);
    for (const l of USAGE) io.err(l);
    return 2;
  }
  const from = (parsed.values['--from'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const into = parsed.values['--into']?.trim();
  if (from.length === 0 || !into) {
    io.err('Faltan --from y --into.');
    for (const l of USAGE) io.err(l);
    return 2;
  }
  if (cmd === 'merge' && !parsed.flags.has('--yes')) {
    io.err('merge cambia datos de producción: confirmalo con --yes (corré plan antes).');
    return 2;
  }
  const json = parsed.flags.has('--json');
  const opts: MergeOptions = {
    tenantId: parsed.values['--tenant'] ?? io.env.TENANT_ID ?? 'default',
    from,
    into,
    copyMembers: parsed.flags.has('--copy-members'),
    actor: 'workspaces-merge-script',
  };

  const started = Date.now();
  let conn: { sql: postgres.Sql; close: () => Promise<void> } | undefined;
  try {
    conn = openDb();
    const result: PlanResult | MergeResult = cmd === 'plan' ? await planMerge(conn.sql, opts) : await runMerge(conn.sql, opts);
    const merged = 'merged' in result && result.merged;
    const ok = cmd === 'plan' ? result.ok : merged;
    if (cmd === 'merge') {
      if (merged) {
        io.log?.({
          event: 'workspaces.merged',
          from: opts.from,
          into: opts.into,
          counts: result.counts,
          duration_ms: (result as MergeResult).duration_ms,
        });
      } else {
        io.log?.({
          event: 'workspaces.merge_rejected',
          from: opts.from,
          into: opts.into,
          codes: result.problems.map((p) => p.code),
          ...('verification_failures' in result && result.verification_failures ? { verification_failures: result.verification_failures } : {}),
        });
      }
    }
    if (json) {
      io.out(
        JSON.stringify({
          command: cmd,
          ok,
          ...(cmd === 'merge' ? { merged } : {}),
          tenant: opts.tenantId,
          from: opts.from,
          into: opts.into,
          copy_members: opts.copyMembers,
          problems: result.problems,
          counts: result.counts,
          members: result.members,
          duration_ms: 'duration_ms' in result ? result.duration_ms : Date.now() - started,
          ...('verification_failures' in result && result.verification_failures ? { verification_failures: result.verification_failures } : {}),
        }),
      );
    } else {
      for (const l of render(cmd, opts, result)) io.out(l);
    }
    return ok ? 0 : 1;
  } catch (err) {
    // Sin datos: el tipo y el código de Postgres, nunca el mensaje (puede traer valores).
    const code = (err as { code?: unknown } | null)?.code;
    const error = `${err instanceof Error ? err.constructor.name : typeof err}${typeof code === 'string' ? ` (${code})` : ''}`;
    io.log?.({ event: 'workspaces.merge_failed', error });
    if (json) {
      io.out(
        JSON.stringify({
          command: cmd, ok: false, ...(cmd === 'merge' ? { merged: false } : {}), tenant: opts.tenantId, from: opts.from,
          into: opts.into, copy_members: opts.copyMembers, problems: [], duration_ms: Date.now() - started, error,
        }),
      );
    } else {
      io.err(`workspaces falló: ${error}. La base quedó como estaba.`);
    }
    return 1;
  } finally {
    await conn?.close();
  }
}

/** Conexión del script: los avisos de Postgres (NOTICE) van a stderr, nunca a stdout (rompen --json). */
export function openPostgres(databaseUrl: string, io: Pick<ScriptIo, 'err'>): { sql: postgres.Sql; close: () => Promise<void> } {
  const sql = postgres(databaseUrl, { max: 2, onnotice: (n) => io.err(`aviso de Postgres: ${n.message ?? ''}`) });
  return { sql, close: () => sql.end({ timeout: 5 }) };
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('DATABASE_URL es obligatorio.');
    // Con --json el contrato es un solo objeto en stdout, también acá.
    if (argv.includes('--json')) {
      const cmd = argv[0] === 'plan' || argv[0] === 'merge' ? argv[0] : undefined;
      console.log(JSON.stringify({ ...(cmd ? { command: cmd } : {}), ok: false, problems: [], error: 'DATABASE_URL ausente' }));
    }
    return 1;
  }
  const io: ScriptIo = {
    out: (l) => console.log(l),
    err: (l) => console.error(l),
    log: (e) => console.error(JSON.stringify({ level: 'info', time: new Date().toISOString(), ...e })),
    env: process.env,
  };
  return runWorkspaces(argv, io, () => openPostgres(databaseUrl, io));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error('workspaces falló:', err instanceof Error ? err.message : err);
      process.exit(1);
    },
  );
}
