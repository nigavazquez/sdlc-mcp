import { readFile, readdir } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { PostgresFlowStore } from '../src/state/postgres.js';
import { PostgresIntegrationConfigStore } from '../src/integrations/postgres.js';
import { ProcessConfig } from '../src/integrations/types.js';

const url = process.env.TEST_DATABASE_URL;
const describeIfDb = url ? describe : describe.skip;
const MIGRATIONS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../migrations');

describeIfDb('migración 0019 y stores Postgres (integration)', () => {
  let sql: ReturnType<typeof postgres>;
  let flows: PostgresFlowStore;
  let integrations: PostgresIntegrationConfigStore;

  async function applyUpTo(max: string): Promise<void> {
    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();
    for (const f of files) {
      if (f > max) break;
      await sql.unsafe(await readFile(join(MIGRATIONS_DIR, f), 'utf8'));
    }
  }

  async function applyAfter(min: string): Promise<void> {
    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();
    for (const f of files) if (f > min) await sql.unsafe(await readFile(join(MIGRATIONS_DIR, f), 'utf8'));
  }

  beforeAll(async () => {
    sql = postgres(url!, { max: 1 });
    // Base con los datos de 0018 antes de que exista 0019. Si la base ya está migrada (otro test de
    // integración corrió antes), 0019 es idempotente y alcanza con sembrar los datos viejos.
    const [{ exists }] = await sql<{ exists: boolean }[]>`SELECT to_regclass('public.flows') IS NOT NULL AS exists`;
    if (!exists) await applyUpTo('0018_catalog_claims.sql');
    await sql`DELETE FROM flows WHERE tenant_id = 'm19'`;
    await sql`DELETE FROM tenant_integrations WHERE tenant_id = 'm19'`;
    await sql`INSERT INTO flows (flow_id, tenant_id, project, slug, title, status, current_phase)
              VALUES ('m19:p:viejo', 'm19', 'p', 'viejo', 'Viejo', 'draft', 'prd')`;
    await sql`INSERT INTO stories (story_id, flow_id, external_id, external_url, title, acceptance_criteria, status)
              VALUES ('m19:p:viejo::1', 'm19:p:viejo', '1', 'https://x/1', 'S', '["a"]'::jsonb, 'created')`;
    await sql`INSERT INTO tenant_integrations (tenant_id, project, doc_store)
              VALUES ('m19', 'p', '{"kind":"google-drive","settings":{}}'::jsonb)`;
    flows = new PostgresFlowStore({ databaseUrl: url! });
    integrations = new PostgresIntegrationConfigStore({ databaseUrl: url! });
  });

  afterAll(async () => {
    await sql`DELETE FROM flows WHERE tenant_id = 'm19'`;
    await sql`DELETE FROM tenant_integrations WHERE tenant_id = 'm19'`;
    await flows?.close();
    await integrations?.close();
    await sql?.end({ timeout: 5 });
  });

  it('corre sobre una base con datos de 0018 y es idempotente', async () => {
    const ddl = await readFile(join(MIGRATIONS_DIR, '0019_jira_configurable.sql'), 'utf8');
    await sql.unsafe(ddl);
    await sql.unsafe(ddl);
    // El store de hoy lee columnas de migraciones posteriores (0024: flows.merged_from). Sobre una base
    // vacía sólo hay hasta la 0018 + 0019; las posteriores son aditivas e idempotentes y se suman acá.
    await applyAfter('0019_jira_configurable.sql');
    // Los datos viejos siguen y los defaults son los de hoy.
    const old = await flows.getFlow('m19:p:viejo');
    expect(old?.origin).toBeUndefined();
    expect(old?.creation).toBeUndefined();
    expect(old?.doc_stores).toBeUndefined();
    expect((await flows.getStory('m19:p:viejo::1'))?.blocked_by).toBeUndefined();
    // doc_store como objeto sigue leyéndose igual.
    expect((await integrations.getDocStoreConfig('m19', 'p'))?.kind).toBe('google-drive');
    expect(await integrations.getProcessConfig('m19', 'p')).toBeUndefined();
  });

  it('guarda y devuelve los campos nuevos del flow y de la historia', async () => {
    const flow = await flows.createFlow({
      tenant_id: 'm19', project: 'p', slug: 'nuevo', title: 'Nuevo', origin: 'ticket', creation: 'external', doc_stores: ['google-drive', 'github-repo'],
    });
    expect(flow).toMatchObject({ origin: 'ticket', creation: 'external', doc_stores: ['google-drive', 'github-repo'] });
    const spec_ref = { external_id: 'PRJ-1', url: 'https://x/PRJ-1', sha256: 'abc', pending_count: 1 };
    const spec_context = [{ external_id: 'PRJ-0', url: 'https://x/PRJ-0', title: 'C' }];
    await flows.updateFlow(flow.flow_id, { spec_ref, spec_context, functional_qa: { status: 'pending' } });
    expect(await flows.getFlow(flow.flow_id)).toMatchObject({ spec_ref, spec_context, functional_qa: { status: 'pending' } });
    const story = await flows.createStory({
      flow_id: flow.flow_id, external_id: 'PRJ-2', external_url: 'https://x/PRJ-2', title: 'S', acceptance_criteria: ['a'], blocked_by: ['PRJ-1'],
    });
    expect(story.blocked_by).toEqual(['PRJ-1']);
    expect((await flows.getStory(story.story_id))?.blocked_by).toEqual(['PRJ-1']);
  });

  it('el índice único impide dos flows vivos con el mismo ticket ancla', async () => {
    const spec = { external_id: 'PRJ-9', url: 'https://x/PRJ-9', sha256: 'h', pending_count: 0 };
    const a = await flows.createFlow({ tenant_id: 'm19', project: 'p', slug: 'a', title: 'A', origin: 'ticket' });
    const b = await flows.createFlow({ tenant_id: 'm19', project: 'p', slug: 'b', title: 'B', origin: 'ticket' });
    await flows.updateFlow(a.flow_id, { spec_ref: spec });
    await expect(flows.updateFlow(b.flow_id, { spec_ref: spec })).rejects.toThrow();
    // Un flow estándar no participa del índice.
    const c = await flows.createFlow({ tenant_id: 'm19', project: 'p', slug: 'c', title: 'C' });
    await flows.updateFlow(c.flow_id, { spec_ref: spec });
  });

  it('guarda y devuelve process y doc_store como lista', async () => {
    const process = ProcessConfig.parse({ flow_origins: ['standard'], docs: { allow_override: true } });
    const drive = { kind: 'google-drive', settings: {} };
    const repo = { kind: 'github-repo', settings: {} };
    await integrations.upsertIntegration({ tenant_id: 'm19', project: 'q', config: { doc_store: [drive, repo], process } });
    expect(await integrations.getProcessConfig('m19', 'q')).toEqual(process);
    expect((await integrations.getDocStoreConfigs('m19', 'q')).map((d) => d.kind)).toEqual(['google-drive', 'github-repo']);
    expect((await integrations.getDocStoreConfig('m19', 'q'))?.kind).toBe('google-drive');
    const rows = await integrations.listIntegrations('m19');
    expect(rows.find((r) => r.project === 'q')?.config.process).toEqual(process);
  });
});
