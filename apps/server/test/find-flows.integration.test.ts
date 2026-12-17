import { readFile, readdir } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe } from 'vitest';
import postgres from 'postgres';
import { PostgresFlowStore } from '../src/state/postgres.js';
import { findFlowsSuite } from './helpers/find-flows-suite.js';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const describeIfDb = TEST_DATABASE_URL ? describe : describe.skip;
const MIGRATIONS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../migrations');

/** Historia #659: la misma suite que el store en memoria, contra Postgres y sin migración nueva. */
describeIfDb('find_flows (Postgres)', () => {
  let store: PostgresFlowStore;
  let sql: ReturnType<typeof postgres>;

  beforeAll(async () => {
    sql = postgres(TEST_DATABASE_URL!, { max: 1 });
    for (const file of (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort()) {
      await sql.unsafe(await readFile(join(MIGRATIONS_DIR, file), 'utf8'));
    }
    store = new PostgresFlowStore({ databaseUrl: TEST_DATABASE_URL! });
  });

  afterAll(async () => {
    if (store) await store.close();
    if (sql) await sql.end({ timeout: 5 });
  });

  findFlowsSuite('Postgres', async () => {
    await sql`TRUNCATE TABLE flow_events, flows, stories, workspaces CASCADE`;
    return {
      store,
      archive: async (flowId, from, into) => {
        await sql`INSERT INTO workspaces (workspace_id, name, merged_into) VALUES (${from}, ${from}, ${into}), (${into}, ${into}, NULL) ON CONFLICT (workspace_id) DO UPDATE SET merged_into = EXCLUDED.merged_into WHERE workspaces.workspace_id = ${from}`;
        await sql`UPDATE flows SET project = ${into}, merged_from = ${from} WHERE flow_id = ${flowId}`;
      },
      setUpdatedAt: async (flowId, iso) => {
        await sql`UPDATE flows SET updated_at = ${iso} WHERE flow_id = ${flowId}`;
      },
    };
  });
});
