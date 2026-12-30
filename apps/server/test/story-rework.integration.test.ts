/** #713: reabrir una historia repite el `external_id` en el flow; los stores en memoria y Postgres se comportan igual. */
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { crearStories } from '../src/mcp/tools/backlog-core.js';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { applyMigrations, createPostgresDriver } from '../src/state/migrate.js';
import { PostgresFlowStore } from '../src/state/postgres.js';
import type { Flow, FlowStore } from '../src/state/store.js';

const url = process.env.TEST_DATABASE_URL;
const MIGRATIONS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../migrations');
const MIGRATION = '0026_story_rework.sql';
const ctx = { tenantId: 'rw', userId: 'dev@x.com' };
const story = { external_id: 'P-1', external_url: 'https://x/P-1', title: 'S', acceptance_criteria: ['a'] };

/** Base propia y vacía: los otros tests de integración comparten (y truncan) la de TEST_DATABASE_URL. */
async function freshDatabase(name: string): Promise<string> {
  const admin = postgres(url!, { max: 1, onnotice: () => {} });
  await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.unsafe(`CREATE DATABASE ${name}`);
  await admin.end({ timeout: 5 });
  const own = new URL(url!);
  own.pathname = `/${name}`;
  return own.toString();
}

async function openPostgres(): Promise<{ store: FlowStore; close: () => Promise<void> }> {
  const own = await freshDatabase('rework_contract');
  const sql = postgres(own, { max: 1, onnotice: () => {} });
  await applyMigrations({ dir: MIGRATIONS_DIR, driver: createPostgresDriver(sql), log: () => {} });
  await sql.end({ timeout: 5 });
  const store = new PostgresFlowStore({ databaseUrl: own });
  return { store, close: () => store.close() };
}

const stores = [
  { name: 'en memoria', skip: false, open: async () => ({ store: new InMemoryFlowStore() as FlowStore, close: async () => {} }) },
  { name: 'Postgres', skip: !url, open: openPostgres },
];

for (const { name, skip, open } of stores) {
  describe.skipIf(skip)(`reapertura de historias (${name})`, () => {
    let opened: { store: FlowStore; close: () => Promise<void> };
    beforeAll(async () => {
      opened = await open();
    });
    afterAll(async () => {
      await opened?.close();
    });

    async function flowWithStory(slug: string) {
      const flow = await opened.store.createFlow({ tenant_id: 'rw', project: 'p', slug, title: slug });
      const first = await opened.store.createStory({ flow_id: flow.flow_id, ...story });
      return { flow, first };
    }

    const reopen = (flow: Flow, rework: number) =>
      crearStories(
        opened.store,
        { adapter: () => Promise.reject(new Error('una reabierta no usa el tablero')), process: undefined },
        flow,
        'EPIC-1',
        [
          {
            story: { title: 'S', description: 'd', acceptance_criteria: ['a'] },
            component: undefined,
            reopen: { external_id: 'P-1', external_url: story.external_url, rework },
          },
        ],
        ctx,
      );

    it('crea las vueltas ~2 y ~3 y conserva las anteriores', async () => {
      const { flow, first } = await flowWithStory('vueltas');
      await opened.store.updateStory(first.story_id, { status: 'merged' });
      await reopen(flow, 2);
      await reopen(flow, 3);
      const all = await opened.store.listStoriesByFlow(flow.flow_id);
      expect(all.map((s) => s.story_id)).toEqual([first.story_id, `${first.story_id}~2`, `${first.story_id}~3`]);
      expect(all.map((s) => s.external_id)).toEqual(['P-1', 'P-1', 'P-1']);
      expect(all.map((s) => s.status)).toEqual(['merged', 'created', 'created']);
    });

    it('sigue rechazando el mismo external_id con la misma vuelta', async () => {
      const { flow } = await flowWithStory('duplicada');
      const insert = (rework?: number) =>
        opened.store.createStory({ flow_id: flow.flow_id, ...story, ...(rework ? { rework } : {}) });
      await expect(insert()).rejects.toThrow();
      await reopen(flow, 2);
      await expect(insert(2)).rejects.toThrow();
      expect(await opened.store.listStoriesByFlow(flow.flow_id)).toHaveLength(2);
    });
  });
}

describe.skipIf(!url)('migración 0026 sobre una base con datos (integration)', () => {
  let sql: ReturnType<typeof postgres>;

  beforeAll(async () => {
    sql = postgres(await freshDatabase('rework_upgrade'), { max: 1, onnotice: () => {} });
    const previous = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql') && f < MIGRATION).sort();
    for (const f of previous) await sql.unsafe(await readFile(join(MIGRATIONS_DIR, f), 'utf8'));
    await sql`INSERT INTO flows (flow_id, tenant_id, project, slug, title, status, current_phase)
              VALUES ('rw:p:viejo', 'rw', 'p', 'viejo', 'Viejo', 'draft', 'prd')`;
    await sql`INSERT INTO stories (story_id, flow_id, external_id, external_url, title, acceptance_criteria, status)
              VALUES ('rw:p:viejo::P-1', 'rw:p:viejo', 'P-1', 'https://x/P-1', 'S', '["a"]'::jsonb, 'merged')`;
  });
  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });

  it('conserva las filas como primera vuelta, reemplaza la restricción y se puede reaplicar', async () => {
    const ddl = await readFile(join(MIGRATIONS_DIR, MIGRATION), 'utf8');
    await sql.unsafe(ddl);
    await sql.unsafe(ddl);
    expect([...(await sql`SELECT story_id, rework FROM stories`)]).toEqual([{ story_id: 'rw:p:viejo::P-1', rework: 0 }]);
    const insert = (id: string, rework: number) =>
      sql`INSERT INTO stories (story_id, flow_id, external_id, external_url, title, acceptance_criteria, status, rework)
          VALUES (${id}, 'rw:p:viejo', 'P-1', 'https://x/P-1', 'S', '["a"]'::jsonb, 'created', ${rework})`;
    await expect(insert('otra-id', 0)).rejects.toThrow(/stories_flow_external_rework_unique/);
    await insert('rw:p:viejo::P-1~2', 2);
    await expect(insert('otra-id-2', 2)).rejects.toThrow(/stories_flow_external_rework_unique/);
  });
});
