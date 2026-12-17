import { readFile, readdir } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { PostgresFlowStore } from '../src/state/postgres.js';
import { makeFindFlowsTool } from '../src/mcp/tools/find-flows.js';
import { testCtx } from './helpers/tenant-ctx.js';

/**
 * Prueba de carga de `find_flows` (RFC, § Performance): 1.000 flows y 5.000 historias en Postgres;
 * falla si el p95 de 50 búsquedas pasa los 500 ms. No corre en el CI ni en `pnpm test` común: pide
 * TEST_DATABASE_URL (una base descartable, se vacía) y FIND_FLOWS_LOAD=1. Cómo correrla, con una base
 * descartable y recién creada (las migraciones no se repiten sobre una base usada):
 * `FIND_FLOWS_LOAD=1 TEST_DATABASE_URL=postgresql://... pnpm --filter @sdlc/server exec vitest run test/find-flows.load.test.ts`.
 */
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const enabled = Boolean(TEST_DATABASE_URL) && process.env.FIND_FLOWS_LOAD === '1';
const describeLoad = enabled ? describe : describe.skip;
const MIGRATIONS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../migrations');

const FLOWS = 1000;
const STORIES_PER_FLOW = 5;
const SEARCHES = 50;
const P95_BUDGET_MS = 500;
const WORKSPACES = 10;

describeLoad('find_flows, prueba de carga (Postgres)', () => {
  let store: PostgresFlowStore;
  let sql: ReturnType<typeof postgres>;

  beforeAll(async () => {
    sql = postgres(TEST_DATABASE_URL!, { max: 4 });
    for (const file of (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort()) {
      await sql.unsafe(await readFile(join(MIGRATIONS_DIR, file), 'utf8'));
    }
    await sql`TRUNCATE TABLE flow_events, flows, stories, workspaces CASCADE`;
    store = new PostgresFlowStore({ databaseUrl: TEST_DATABASE_URL! });
    for (let start = 0; start < FLOWS; start += 50) {
      await Promise.all(
        Array.from({ length: Math.min(50, FLOWS - start) }, async (_, k) => {
          const i = start + k;
          const f = await store.createFlow({
            tenant_id: 't1',
            project: `ws${i % WORKSPACES}`,
            slug: `flow-${i}-reporte-${i % 17}`,
            title: `Reporte número ${i} de facturación y cobranzas ${i % 17}`,
          });
          for (let s = 0; s < STORIES_PER_FLOW; s++) {
            await store.createStory({
              flow_id: f.flow_id,
              external_id: `PRJ-${i * STORIES_PER_FLOW + s}`,
              external_url: `https://example.com/PRJ-${i * STORIES_PER_FLOW + s}`,
              title: 'Historia',
              acceptance_criteria: ['a'],
            });
          }
        }),
      );
    }
  }, 300_000);

  afterAll(async () => {
    if (store) await store.close();
    if (sql) await sql.end({ timeout: 5 });
  });

  it(`${SEARCHES} búsquedas con ${FLOWS} flows y ${FLOWS * STORIES_PER_FLOW} historias: p95 menor a ${P95_BUDGET_MS} ms`, async () => {
    const [{ n: nFlows }] = await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM flows`;
    const [{ n: nStories }] = await sql<Array<{ n: number }>>`SELECT count(*)::int AS n FROM stories`;
    expect(nFlows).toBe(FLOWS);
    expect(nStories).toBe(FLOWS * STORIES_PER_FLOW);

    const tool = makeFindFlowsTool(store);
    const ctx = testCtx({ tenantId: 't1', workspaces: Array.from({ length: WORKSPACES }, (_, i) => `ws${i}`) });
    const queries = Array.from({ length: SEARCHES }, (_, i) =>
      [`PRJ-${i * 97}`, `reporte ${i * 13}`, `facturacion cobranzas ${i % 17}`, `${i * 7}`, 'reporte'][i % 5]!,
    );
    const times: number[] = [];
    for (const query of queries) {
      const t0 = performance.now();
      const res = (await tool.handler({ query }, ctx)) as { ok: boolean; data?: { total: number } };
      times.push(performance.now() - t0);
      expect(res.ok).toBe(true);
    }
    times.sort((a, b) => a - b);
    const p95 = times[Math.ceil(0.95 * times.length) - 1]!;
    console.log(`find_flows carga: p50=${times[Math.floor(times.length / 2)]!.toFixed(1)} ms, p95=${p95.toFixed(1)} ms, max=${times.at(-1)!.toFixed(1)} ms`);
    expect(p95).toBeLessThan(P95_BUDGET_MS);
  }, 120_000);
});
