import { readFile } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { PostgresFlowStore } from '../src/state/postgres.js';
import { applyMigrations, createPostgresDriver } from '../src/state/migrate.js';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const describeIfDb = TEST_DATABASE_URL ? describe : describe.skip;
const MIGRATIONS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../migrations');

/** Migración 0024 (#630): aditiva e idempotente, y el store lee las columnas nuevas. */
describeIfDb('migración 0024 workspace_merge (integración)', () => {
  const DB = 'sdlc_workspace_merge_test';
  let admin: ReturnType<typeof postgres>;
  let sql: ReturnType<typeof postgres>;
  let store: PostgresFlowStore;
  let url: string;

  // El runner real (una vez cada migración) arma la base; la 0024 se reaplica a mano.
  const applyAll = async () => {
    await applyMigrations({ dir: MIGRATIONS_DIR, driver: createPostgresDriver(sql), log: () => {} });
  };
  const reapply0024 = async () => {
    await sql.unsafe(await readFile(join(MIGRATIONS_DIR, '0024_workspace_merge.sql'), 'utf8'));
  };
  const dump = async () => ({
    flows: await sql`SELECT * FROM flows ORDER BY flow_id`,
    workspaces: await sql`SELECT * FROM workspaces ORDER BY workspace_id`,
  });

  beforeAll(async () => {
    // Base propia: otras suites aplican las migraciones sobre la base común, en paralelo.
    admin = postgres(TEST_DATABASE_URL!, { max: 1 });
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DB}`);
    await admin.unsafe(`CREATE DATABASE ${DB}`);
    const u = new URL(TEST_DATABASE_URL!);
    u.pathname = `/${DB}`;
    url = u.toString();
    sql = postgres(url, { max: 1 });
    await applyAll();
    store = new PostgresFlowStore({ databaseUrl: url });
  }, 60_000);

  afterAll(async () => {
    await store?.close();
    await sql?.end({ timeout: 5 });
    if (admin) {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
      await admin.end({ timeout: 5 });
    }
  });

  it('aplicada dos veces no falla ni cambia ninguna fila', async () => {
    await store.createFlow({ tenant_id: 't630', project: 'ws630-viejo', slug: 'a', title: 'A' });
    await sql`INSERT INTO workspaces (workspace_id, name) VALUES ('ws630-viejo', 'viejo') ON CONFLICT DO NOTHING`;
    const antes = await dump();
    await reapply0024();
    await reapply0024();
    expect(await dump()).toEqual(antes);
  });

  it('los flows y workspaces existentes quedan sin alias ni archivo', async () => {
    const flow = await store.getFlow('t630:ws630-viejo:a');
    expect(flow?.merged_from).toBeUndefined();
    expect(await store.getWorkspaceMergedInto('ws630-viejo')).toBeUndefined();
    expect(await store.getWorkspaceMergedInto('no-existe')).toBeUndefined();
  });

  it('el store lee merged_from y merged_into', async () => {
    await sql`UPDATE workspaces SET merged_into = 'ws630-nuevo', merged_at = now() WHERE workspace_id = 'ws630-viejo'`;
    await sql`UPDATE flows SET project = 'ws630-nuevo', merged_from = 'ws630-viejo' WHERE flow_id = 't630:ws630-viejo:a'`;
    expect(await store.getWorkspaceMergedInto('ws630-viejo')).toBe('ws630-nuevo');
    const flow = await store.getFlow('t630:ws630-viejo:a');
    expect(flow).toMatchObject({ project: 'ws630-nuevo', merged_from: 'ws630-viejo' });
  });
});
