import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { exportIntegrations } from '../src/integrations/config-io.js';
import { MergedWorkspaceError, seedIntegrations } from '../src/integrations/seed.js';
import { runIntegrations, type ScriptIo } from '../src/scripts/integrations.js';
import { PostgresAdminStore } from '../src/admin/postgres.js';
import { applyMigrations, createPostgresDriver } from '../src/state/migrate.js';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const describeIfDb = TEST_DATABASE_URL ? describe : describe.skip;
const MIGRATIONS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../migrations');

const file = (project: string) => ({
  tenants: [{ tenant_id: 'default', projects: [{ project, pr_provider: { kind: 'github', settings: {} } }] }],
});

/** Criterio 2 (#631): `integrations apply` y el seed rechazan un workspace unido, sin cambios en la base. */
describeIfDb('workspace unido: integraciones por apply y seed (integración)', () => {
  const DB = 'sdlc_workspace_merged_integrations_test';
  let admin: ReturnType<typeof postgres>;
  let sql: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle>;

  beforeAll(async () => {
    admin = postgres(TEST_DATABASE_URL!, { max: 1 });
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DB}`);
    await admin.unsafe(`CREATE DATABASE ${DB}`);
    const u = new URL(TEST_DATABASE_URL!);
    u.pathname = `/${DB}`;
    sql = postgres(u.toString(), { max: 2 });
    db = drizzle(sql);
    await applyMigrations({ dir: MIGRATIONS_DIR, driver: createPostgresDriver(sql), log: () => {} });
    await sql`INSERT INTO workspaces (workspace_id, name) VALUES ('viejo', 'Viejo'), ('nuevo', 'Nuevo')`;
    await sql`UPDATE workspaces SET merged_into = 'nuevo', merged_at = now() WHERE workspace_id = 'viejo'`;
  }, 60_000);

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
    if (admin) {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
      await admin.end({ timeout: 5 });
    }
  });

  const run = async (argv: string[], files: Record<string, string>) => {
    const out: string[] = [];
    const io: ScriptIo = {
      out: (l) => out.push(l),
      err: (l) => out.push(l),
      readStdin: async () => '',
      readFile: async (p) => files[p]!,
      writeFile: async () => {},
      confirm: async () => true,
      isTty: false,
      env: {},
    };
    const code = await runIntegrations(argv, io, () => ({ db, databaseUrl: TEST_DATABASE_URL!, close: async () => {} }));
    return { code, out: out.join('\n') };
  };

  it('apply sobre el workspace unido sale 1, nombra el destino y no escribe nada', async () => {
    const res = await run(['apply', 'a.json', '--yes'], { 'a.json': JSON.stringify(file('viejo')) });
    expect(res.code).toBe(1);
    expect(res.out).toContain('"viejo" se unió a "nuevo"');
    expect((await exportIntegrations(db)).tenants).toEqual([]);
  });

  it('un archivo con un workspace unido y otro vigente no aplica ninguno', async () => {
    const mixed = {
      tenants: [{ tenant_id: 'default', projects: [...file('viejo').tenants[0]!.projects, ...file('nuevo').tenants[0]!.projects] }],
    };
    const res = await run(['apply', 'm.json', '--yes'], { 'm.json': JSON.stringify(mixed) });
    expect(res.code).toBe(1);
    expect((await exportIntegrations(db)).tenants).toEqual([]);
  });

  it('el seed (pnpm seed:integrations) lanza MergedWorkspaceError antes de escribir', async () => {
    await expect(seedIntegrations(db, file('viejo') as never)).rejects.toBeInstanceOf(MergedWorkspaceError);
    expect((await exportIntegrations(db)).tenants).toEqual([]);
  });

  it('apply sobre el destino sigue andando', async () => {
    const res = await run(['apply', 'n.json', '--yes'], { 'n.json': JSON.stringify(file('nuevo')) });
    expect(res.code).toBe(0);
    expect((await exportIntegrations(db)).tenants[0]?.projects.map((p) => p.project)).toEqual(['nuevo']);
  });

  it('el store del panel expone merged_into', async () => {
    const store = new PostgresAdminStore({ databaseUrl: new URL(`/${DB}`, TEST_DATABASE_URL!).toString() });
    try {
      expect((await store.getWorkspace('viejo'))?.merged_into).toBe('nuevo');
      expect((await store.getWorkspace('nuevo'))?.merged_into).toBeUndefined();
    } finally {
      await store.close();
    }
  });
});
