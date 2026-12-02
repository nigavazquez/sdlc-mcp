import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { diffIntegrations, exportIntegrations, validateConfigInput } from '../src/integrations/config-io.js';
import { runIntegrations, type ScriptIo } from '../src/scripts/integrations.js';

const url = process.env.TEST_DATABASE_URL;
const maybe = url ? describe : describe.skip;

const TENANT = 'cli-it';
const original = {
  tenants: [
    {
      tenant_id: TENANT,
      projects: [
        {
          project: 'prj',
          task_system: { kind: 'azure-devops', secret_ref: 'aws-sm://ado', settings: { org: 'o', project: 'P' } },
          doc_store: { kind: 'google-drive', secret_ref: 'aws-sm://drive', settings: { rootFolderId: 'root' } },
        },
      ],
    },
  ],
};
const changed = {
  tenants: [
    {
      tenant_id: TENANT,
      projects: [
        {
          project: 'prj',
          task_system: original.tenants[0]!.projects[0]!.task_system,
          doc_store: [
            { kind: 'google-drive', secret_ref: 'aws-sm://drive', settings: { rootFolderId: 'root' } },
            { kind: 'github-repo', secret_ref: 'aws-sm://gh', settings: { owner: 'o', repo: 'r' } },
          ],
          process: { functional_qa: 'optional' },
        },
      ],
    },
  ],
};

maybe('sdlc server integrations (integration)', () => {
  const client = postgres(url!, { max: 2 });
  const db = drizzle(client);
  const wipe = () => client`DELETE FROM tenant_integrations WHERE tenant_id = ${TENANT}`;
  beforeAll(wipe);
  afterAll(async () => {
    await wipe();
    await client.end({ timeout: 5 });
  });

  const run = async (argv: string[], files: Record<string, string>) => {
    const out: string[] = [];
    const io: ScriptIo = {
      out: (l) => out.push(l),
      err: (l) => out.push(l),
      readStdin: async () => files['-'] ?? '',
      readFile: async (p) => files[p]!,
      writeFile: async () => {},
      confirm: async () => true,
      isTty: false,
      env: {},
    };
    const code = await runIntegrations(argv, io, () => ({ db, databaseUrl: url!, close: async () => {} }));
    return { code, out: out.join('\n') };
  };

  it('apply, export y apply del respaldo dejan la configuración como estaba', async () => {
    expect((await run(['apply', 'a.json', '--yes'], { 'a.json': JSON.stringify(original) })).code).toBe(0);
    const backup = await exportIntegrations(db, { tenant: TENANT });

    const diff = await run(['diff', 'b.json'], { 'b.json': JSON.stringify(changed) });
    expect(diff.out).toContain('+ doc_store[1].kind');
    expect((await run(['apply', 'b.json', '--yes'], { 'b.json': JSON.stringify(changed) })).code).toBe(0);
    expect(await exportIntegrations(db, { tenant: TENANT })).not.toEqual(backup);

    expect((await run(['apply', 'r.json', '--yes'], { 'r.json': JSON.stringify(backup) })).code).toBe(0);
    expect(await exportIntegrations(db, { tenant: TENANT })).toEqual(backup);
    const { config } = validateConfigInput(backup);
    expect((await diffIntegrations(db, config!)).every((d) => d.kind === 'same')).toBe(true);
  });

  it('un archivo inválido no toca la base', async () => {
    const before = await exportIntegrations(db, { tenant: TENANT });
    const bad = JSON.parse(JSON.stringify(changed));
    bad.tenants[0].projects[0].process = { flow_origins: ['ticket'] };
    const r = await run(['apply', 'x.json', '--yes'], { 'x.json': JSON.stringify(bad) });
    expect(r.code).toBe(1);
    expect(await exportIntegrations(db, { tenant: TENANT })).toEqual(before);
  });
});
