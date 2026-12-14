import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PostgresIntegrationConfigStore } from '../src/integrations/postgres.js';
import { PostgresFlowStore } from '../src/state/postgres.js';

const url = process.env.TEST_DATABASE_URL;
const maybe = url ? describe : describe.skip;
const MIGRATIONS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../migrations');

maybe('mergeIntegration y countActiveFlowsByProject (Postgres)', () => {
  let sql: ReturnType<typeof postgres>;
  let integrations: PostgresIntegrationConfigStore;
  let flows: PostgresFlowStore;

  beforeAll(async () => {
    sql = postgres(url!, { max: 2 });
    for (const f of (await readdir(MIGRATIONS_DIR)).filter((n) => n.endsWith('.sql')).sort()) {
      // Otros archivos de integración migran la misma base en paralelo: tolerar "ya existe".
      await sql.unsafe(await readFile(join(MIGRATIONS_DIR, f), 'utf8')).catch((e: { code?: string }) => {
        if (!['42P07', '42710', '42701', '23505'].includes(e.code ?? '')) throw e;
      });
    }
    integrations = new PostgresIntegrationConfigStore({ databaseUrl: url! });
    flows = new PostgresFlowStore({ databaseUrl: url! });
  });

  afterAll(async () => {
    await integrations?.close();
    await flows?.close();
    await sql?.end({ timeout: 5 });
  });

  beforeEach(async () => {
    await sql`DELETE FROM tenant_integrations WHERE tenant_id = 'merge-it'`;
    await sql`DELETE FROM flows WHERE tenant_id = 'count-it'`;
  });

  it('mergeIntegration lee la fila (vacía si no existe), escribe el resultado y no escribe con null', async () => {
    const seen: unknown[] = [];
    const a = await integrations.mergeIntegration('merge-it', 'ws', (cur) => {
      seen.push(cur);
      return { pr_provider: { kind: 'github', settings: {} } };
    });
    expect(seen[0]).toEqual({});
    expect(a?.config.pr_provider?.kind).toBe('github');
    const skipped = await integrations.mergeIntegration('merge-it', 'ws', () => null);
    expect(skipped).toBeNull();
    const rows = (await integrations.listIntegrations('merge-it')).filter((r) => r.project === 'ws');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.config.pr_provider?.kind).toBe('github');
  });

  it('merges concurrentes sobre el mismo workspace no se pisan', async () => {
    const keys = ['a', 'b', 'c', 'd', 'e', 'f'];
    await Promise.all(
      keys.map((k) =>
        integrations.mergeIntegration('merge-it', 'ws', (cur) => ({
          ...cur,
          task_system: { kind: 'azure-devops', settings: { ...(cur.task_system?.settings ?? {}), [k]: 1 } },
        })),
      ),
    );
    const [row] = await integrations.listIntegrations('merge-it');
    expect(Object.keys(row!.config.task_system!.settings).sort()).toEqual(keys);
  });

  it('countActiveFlowsByProject agrupa por workspace y excluye merged y aborted', async () => {
    const mk = (project: string, slug: string) =>
      flows.createFlow({ tenant_id: 'count-it', project, slug, title: slug });
    const a = await mk('p1', 'a');
    await mk('p1', 'b');
    const c = await mk('p1', 'c');
    await mk('p2', 'd');
    await flows.updateFlowStatus(a.flow_id, { status: 'merged' }, []);
    await flows.updateFlowStatus(c.flow_id, { status: 'aborted' }, []);
    const counts = await flows.countActiveFlowsByProject('count-it');
    expect(Object.fromEntries(counts)).toEqual({ p1: 1, p2: 1 });
    expect((await flows.countActiveFlowsByProject('otro-tenant')).size).toBe(0);
  });
});
