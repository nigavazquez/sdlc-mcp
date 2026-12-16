#!/usr/bin/env node
/**
 * Configuración de integraciones de los workspaces desde la línea de comandos. Es el script
 * que corre `sdlc server integrations` dentro del contenedor del server y el que usa
 * `pnpm seed:integrations`, así los dos caminos (CLI e instancia desde el repo) no divergen:
 *
 *   node dist/scripts/integrations.js validate FILE|-          errores por ruta; no toca la base
 *   node dist/scripts/integrations.js diff FILE|- [--exit-code]  diff por workspace contra lo guardado
 *   node dist/scripts/integrations.js apply FILE|- [--yes] [--no-diff] [--backup RUTA]
 *   node dist/scripts/integrations.js export [WORKSPACE] [--tenant T]
 *   node dist/scripts/integrations.js check WORKSPACE [--tenant T]
 *
 * `-` lee el archivo de stdin (así el CLI del host lo pasa sin montar nada). `apply` sin `--yes`
 * pide confirmación en la terminal; sin terminal exige `--yes`. Salida: 0 bien, 1 error de
 * validación o chequeo fallido, 2 uso incorrecto. `diff --exit-code` sale 3 si hay cambios
 * (así el CLI decide sin parsear el texto). `apply --no-diff` no repite el diff que el
 * llamador ya mostró. `apply` emite el evento de log `integrations.applied`.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { pathToFileURL } from 'node:url';
import postgres from 'postgres';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { checkWorkspace } from '../integrations/check.js';
import {
  applyIntegrations,
  diffIntegrations,
  exportIntegrations,
  formatDiff,
  validateConfigInput,
  configInputWarnings,
} from '../integrations/config-io.js';
import { findMergedProjects } from '../integrations/seed.js';
import { PostgresIntegrationConfigStore } from '../integrations/postgres.js';
import { createSecretResolver, type SecretsBackend } from '../secrets/factory.js';

export interface ScriptIo {
  out: (line: string) => void;
  err: (line: string) => void;
  readStdin: () => Promise<string>;
  readFile: (path: string) => Promise<string>;
  writeFile: (path: string, content: string) => Promise<void>;
  confirm: (question: string) => Promise<boolean>;
  isTty: boolean;
  /** Evento estructurado de log (una línea JSON en stderr en el proceso real). */
  log?: (event: Record<string, unknown>) => void;
  env: NodeJS.ProcessEnv;
}

const USAGE = [
  'Uso: integrations <validate|diff|apply|export|check> ...',
  '  validate FILE|-                       lista los errores por ruta; no toca la base',
  '  diff FILE|- [--exit-code]             muestra el diff por workspace; con --exit-code sale 3 si hay cambios',
  '  apply FILE|- [--yes] [--no-diff] [--backup RUTA]  valida, muestra el diff, confirma y guarda',
  '  export [WORKSPACE] [--tenant T]       escribe el JSON vigente (formato de integrations.example.json)',
  '  check WORKSPACE [--tenant T]          prueba cada adapter del workspace',
];

function flagValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function positionals(args: string[], withValue: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (withValue.includes(a)) i++;
    else if (!a.startsWith('--') || a === '-') out.push(a);
  }
  return out;
}

export async function runIntegrations(
  argv: string[],
  io: ScriptIo,
  openDb: () => { db: PostgresJsDatabase; databaseUrl: string; close: () => Promise<void> },
): Promise<number> {
  const [cmd, ...rest] = argv;
  const loadInput = async (file: string | undefined): Promise<unknown | undefined> => {
    if (!file) {
      io.err('Falta el archivo (o `-` para leerlo de stdin).');
      return undefined;
    }
    const text = file === '-' ? await io.readStdin() : await io.readFile(file);
    try {
      return JSON.parse(text);
    } catch (e) {
      io.err(`${file === '-' ? 'stdin' : file}: no es un JSON válido (${(e as Error).message}).`);
      return undefined;
    }
  };
  const reportProblems = (problems: { where: string; message: string }[]): void => {
    io.err(`${problems.length} error(es) en la configuración:`);
    for (const p of problems) io.err(`  [${p.where}] ${p.message}`);
  };

  switch (cmd) {
    case 'validate': {
      const raw = await loadInput(positionals(rest, [])[0]);
      if (raw === undefined) return 2;
      const { config, problems } = validateConfigInput(raw);
      if (!config) {
        reportProblems(problems);
        return 1;
      }
      for (const w of configInputWarnings(config)) io.out(`Aviso: ${w}`);
      const n = config.tenants.reduce((a, t) => a + t.projects.length, 0);
      io.out(`OK: ${n} workspace(s) válidos. No se tocó la base.`);
      return 0;
    }
    case 'diff':
    case 'apply': {
      const raw = await loadInput(positionals(rest, ['--backup'])[0]);
      if (raw === undefined) return 2;
      const { config, problems } = validateConfigInput(raw);
      if (!config) {
        reportProblems(problems);
        return 1;
      }
      for (const w of configInputWarnings(config)) io.out(`Aviso: ${w}`);
      const conn = openDb();
      try {
        if (cmd === 'apply') {
          const merged = await findMergedProjects(conn.db, config);
          if (merged.length > 0) {
            for (const m of merged) {
              io.err(`El workspace "${m.workspace}" se unió a "${m.into}" y no admite cambios de integración: hacelos en "${m.into}".`);
            }
            io.err('No se aplicó nada.');
            return 1;
          }
        }
        const diffs = await diffIntegrations(conn.db, config);
        const unchanged = diffs.every((d) => d.kind === 'same');
        if (cmd === 'diff' || !rest.includes('--no-diff')) for (const l of formatDiff(diffs)) io.out(l);
        if (cmd === 'diff') return rest.includes('--exit-code') && !unchanged ? 3 : 0;
        if (unchanged) {
          io.out('Nada que aplicar: la base ya tiene esta configuración.');
          return 0;
        }
        if (!rest.includes('--yes')) {
          if (!io.isTty || positionals(rest, ['--backup'])[0] === '-') {
            io.err('apply pide confirmación y acá no hay terminal: repetilo con --yes.');
            return 2;
          }
          if (!(await io.confirm('¿Aplicar estos cambios?'))) {
            io.out('No se aplicó nada.');
            return 1;
          }
        }
        const backup = flagValue(rest, '--backup');
        if (backup) {
          await io.writeFile(backup, `${JSON.stringify(await exportIntegrations(conn.db), null, 2)}\n`);
          io.out(`Respaldo guardado en ${backup}.`);
        }
        // Sólo se escriben los workspaces con diferencias: los demás no figuran como `~ updated`.
        const changedLabels = new Set(diffs.filter((d) => d.kind !== 'same').map((d) => d.label));
        const toApply = {
          ...config,
          tenants: config.tenants
            .map((t) => ({ ...t, projects: t.projects.filter((p) => changedLabels.has(`${t.tenant_id}/${p.project}`)) }))
            .filter((t) => t.projects.length > 0),
        };
        const { created, updated } = await applyIntegrations(conn.db, toApply);
        for (const c of created) io.out(`+ created ${c}`);
        for (const u of updated) io.out(`~ updated ${u}`);
        io.out(`done — ${created.length} created, ${updated.length} updated.`);
        io.log?.({ evt: 'integrations.applied', created, updated, workspaces: [...created, ...updated] });
        return 0;
      } finally {
        await conn.close();
      }
    }
    case 'export': {
      const [workspace] = positionals(rest, ['--tenant']);
      const tenant = flagValue(rest, '--tenant');
      const conn = openDb();
      try {
        const cfg = await exportIntegrations(conn.db, {
          ...(workspace ? { workspace } : {}),
          ...(tenant ? { tenant } : {}),
        });
        if (workspace && cfg.tenants.length === 0) {
          io.err(`No hay configuración guardada para el workspace "${workspace}".`);
          return 1;
        }
        io.out(JSON.stringify(cfg, null, 2));
        return 0;
      } finally {
        await conn.close();
      }
    }
    case 'check': {
      const [workspace] = positionals(rest, ['--tenant']);
      if (!workspace) {
        io.err('Falta el workspace: check WORKSPACE');
        return 2;
      }
      const conn = openDb();
      const store = new PostgresIntegrationConfigStore({ databaseUrl: conn.databaseUrl });
      try {
        const exported = await exportIntegrations(conn.db, { workspace, ...(flagValue(rest, '--tenant') ? { tenant: flagValue(rest, '--tenant')! } : {}) });
        if (exported.tenants.length === 0) {
          io.err(`No hay configuración guardada para el workspace "${workspace}". Cargala con \`integrations apply\`.`);
          return 1;
        }
        if (exported.tenants.length > 1) {
          io.err(`El workspace "${workspace}" existe en varios tenants (${exported.tenants.map((t) => t.tenant_id).join(', ')}): elegí uno con --tenant.`);
          return 2;
        }
        const resolver = createSecretResolver((io.env.SECRETS_BACKEND === 'aws' ? 'aws' : 'env') as SecretsBackend);
        const lines = await checkWorkspace(exported.tenants[0]!.tenant_id, workspace, {
          configStore: store,
          resolveSecret: (ref) => resolver.resolve(ref),
        });
        const mark = { ok: 'OK  ', warn: 'AVISO', fail: 'FALLA' } as const;
        for (const l of lines) io.out(`${mark[l.status]} ${l.name}: ${l.detail}`);
        const fails = lines.filter((l) => l.status === 'fail').length;
        io.out(fails === 0 ? 'Todos los chequeos pasaron.' : `${fails} chequeo(s) fallaron.`);
        return fails === 0 ? 0 : 1;
      } finally {
        await store.close();
        await conn.close();
      }
    }
    default:
      for (const l of USAGE) io.err(l);
      return 2;
  }
}

async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(Buffer.from(c as Buffer));
  return Buffer.concat(chunks).toString('utf8');
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const databaseUrl = process.env.DATABASE_URL;
  if (argv[0] !== 'validate' && argv[0] && !databaseUrl) {
    console.error('DATABASE_URL es obligatorio para esta operación.');
    return 1;
  }
  // `pnpm --filter` corre con cwd=apps/server: INIT_CWD es donde el usuario escribió el comando.
  const baseDir = process.env.INIT_CWD ?? process.cwd();
  const io: ScriptIo = {
    out: (l) => console.log(l),
    err: (l) => console.error(l),
    readStdin: () => readAll(process.stdin),
    readFile: (p) => readFile(resolve(baseDir, p), 'utf8'),
    writeFile: (p, c) => writeFile(resolve(baseDir, p), c, { mode: 0o600 }),
    isTty: Boolean(process.stdin.isTTY),
    log: (e) => console.error(JSON.stringify({ level: 'info', time: new Date().toISOString(), ...e })),
    env: process.env,
    confirm: async (q) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return /^(s|si|sí|y|yes)$/i.test((await rl.question(`${q} [s/N] `)).trim());
      } finally {
        rl.close();
      }
    },
  };
  return runIntegrations(argv, io, () => {
    const sql = postgres(databaseUrl!, { max: 2 });
    return { db: drizzle(sql), databaseUrl: databaseUrl!, close: () => sql.end({ timeout: 5 }) };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error('integrations falló:', err instanceof Error ? err.message : err);
      process.exit(1);
    },
  );
}
