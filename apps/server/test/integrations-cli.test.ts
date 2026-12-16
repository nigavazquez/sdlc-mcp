import { describe, expect, it, vi } from 'vitest';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { checkWorkspace } from '../src/integrations/check.js';
import { diffIntegrations, exportIntegrations, formatDiff, validateConfigInput } from '../src/integrations/config-io.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { runIntegrations, type ScriptIo } from '../src/scripts/integrations.js';

const JIRA = {
  kind: 'jira',
  secret_ref: 'aws-sm://jira-prj',
  settings: {
    site: 'acme.atlassian.net',
    project_key: 'PRJ',
    component_map: { backoffice: { repo: 'acme/backoffice', base_branch: 'release' } },
  },
};
const VALID = {
  tenants: [
    {
      tenant_id: 'default',
      projects: [
        {
          project: 'prj',
          task_system: JIRA,
          pr_provider: { kind: 'github', secret_ref: 'aws-sm://gh', settings: {} },
          process: { flow_origins: ['ticket'], default_origin: 'ticket', creation: { default: 'external' } },
        },
      ],
    },
  ],
};

/** Una "base" que sólo sabe devolver filas de tenant_integrations (lo que usan export y diff). */
function fakeDb(rows: Array<Record<string, unknown>>): PostgresJsDatabase {
  return { select: () => ({ from: () => ({ orderBy: async () => rows, where: async () => [] }) }) } as unknown as PostgresJsDatabase;
}
const row = (project: string, extra: Record<string, unknown>) => ({
  tenant_id: 'default',
  project,
  task_system: null,
  doc_store: null,
  pr_provider: null,
  process: null,
  ...extra,
});

function makeIo(over: Partial<ScriptIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: ScriptIo = {
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    readStdin: async () => '',
    readFile: async () => '',
    writeFile: async () => {},
    confirm: async () => true,
    isTty: false,
    env: {},
    ...over,
  };
  return { io, out, err };
}
const noDb = () => {
  throw new Error('validate no debe abrir la base');
};

describe('validate', () => {
  it('lista los errores por ruta y no abre la base', async () => {
    const bad = JSON.parse(JSON.stringify(VALID));
    bad.tenants[0].projects[0].process.default_origin = 'standard';
    bad.tenants[0].projects[0].process.creation.default = 'managed';
    const { io, err } = makeIo({ readStdin: async () => JSON.stringify(bad) });
    expect(await runIntegrations(['validate', '-'], io, noDb)).toBe(1);
    const text = err.join('\n');
    expect(text).toContain('[default/prj]');
    expect(text).toContain('process.default_origin');
    expect(text).toContain('process.creation.default');
  });

  it('un archivo válido sale 0', async () => {
    const { io, out } = makeIo({ readFile: async () => JSON.stringify(VALID) });
    expect(await runIntegrations(['validate', 'x.json'], io, noDb)).toBe(0);
    expect(out.join('\n')).toContain('1 workspace(s) válidos');
  });

  it('un JSON roto sale 2 con el motivo', async () => {
    const { io, err } = makeIo({ readFile: async () => '{no' });
    expect(await runIntegrations(['validate', 'x.json'], io, noDb)).toBe(2);
    expect(err.join('\n')).toContain('no es un JSON válido');
  });

  it('validateConfigInput ubica el workspace del error', () => {
    const r = validateConfigInput({ tenants: [{ tenant_id: 't', projects: [{ project: 'p' }] }] });
    expect(r.problems[0]!.where).toBe('t/p');
  });
});

describe('export y diff', () => {
  // Lo guardado es lo que salió del parseo (con los defaults), no el JSON crudo.
  const parsed = validateConfigInput(VALID).config!.tenants[0]!.projects[0]!;
  const stored = [row('prj', { task_system: parsed.task_system, pr_provider: parsed.pr_provider, process: parsed.process })];

  it('export omite campos nulos y filtra por workspace', async () => {
    const all = await exportIntegrations(fakeDb([...stored, row('otro', { doc_store: { kind: 'github-repo', settings: {} } })]));
    expect(all.tenants[0]!.projects.map((p) => p.project)).toEqual(['prj', 'otro']);
    expect(all.tenants[0]!.projects[0]).not.toHaveProperty('doc_store');
    const one = await exportIntegrations(fakeDb([...stored, row('otro', { doc_store: { kind: 'repo', settings: {} } })]), { workspace: 'otro' });
    expect(one.tenants[0]!.projects).toHaveLength(1);
  });

  it('el export vuelve a validar y su diff contra la base es vacío (respaldo = estado anterior)', async () => {
    const db = fakeDb(stored);
    const backup = await exportIntegrations(db);
    const { config, problems } = validateConfigInput(JSON.parse(JSON.stringify(backup)));
    expect(problems).toEqual([]);
    const diffs = await diffIntegrations(db, config!);
    expect(diffs.every((d) => d.kind === 'same')).toBe(true);
  });

  it('el diff muestra lo que cambia por workspace', async () => {
    const changed = JSON.parse(JSON.stringify(VALID));
    changed.tenants[0].projects[0].process.functional_qa = 'optional';
    changed.tenants[0].projects.push({ project: 'nuevo', doc_store: { kind: 'github-repo', settings: {} } });
    const { config } = validateConfigInput(changed);
    const lines = formatDiff(await diffIntegrations(fakeDb(stored), config!)).join('\n');
    expect(lines).toContain('default/prj (cambia)');
    expect(lines).toContain('~ process.functional_qa: "off" → "optional"');
    expect(lines).toContain('default/nuevo (nuevo)');
  });

  it('apply sin --yes y sin terminal no aplica', async () => {
    const { io, err } = makeIo({ readFile: async () => JSON.stringify(VALID) });
    const code = await runIntegrations(['apply', 'x.json'], io, () => ({
      db: fakeDb([]),
      databaseUrl: 'postgres://x',
      close: async () => {},
    }));
    expect(code).toBe(2);
    expect(err.join('\n')).toContain('--yes');
  });
});

describe('diff --exit-code y apply', () => {
  const parsed = validateConfigInput(VALID).config!.tenants[0]!.projects[0]!;
  const same = row('prj', { task_system: parsed.task_system, pr_provider: parsed.pr_provider, process: parsed.process });
  const conn = (rows: Array<Record<string, unknown>>) => () => ({ db: fakeDb(rows), databaseUrl: 'postgres://x', close: async () => {} });

  it('diff --exit-code sale 3 con cambios y 0 sin ellos; sin la flag siempre 0', async () => {
    const { io } = makeIo({ readStdin: async () => JSON.stringify(VALID) });
    expect(await runIntegrations(['diff', '-', '--exit-code'], io, conn([]))).toBe(3);
    expect(await runIntegrations(['diff', '-', '--exit-code'], io, conn([same]))).toBe(0);
    expect(await runIntegrations(['diff', '-'], io, conn([]))).toBe(0);
  });

  it('apply: imprime el diff una vez, no marca ~ updated los que no cambian y emite integrations.applied', async () => {
    const two = JSON.parse(JSON.stringify(VALID));
    two.tenants[0].projects.push({ project: 'nuevo', doc_store: { kind: 'github-repo', settings: {} } });
    const events: Array<Record<string, unknown>> = [];
    const { io, out } = makeIo({ readStdin: async () => JSON.stringify(two), log: (e) => events.push(e) });
    // db con inserts: el workspace `prj` ya está igual, `nuevo` es nuevo
    const written: unknown[] = [];
    const db = {
      ...(fakeDb([same]) as object),
      insert: () => ({ values: (v: unknown) => ({ onConflictDoUpdate: async () => void written.push(v) }) }),
      select: () => ({ from: () => ({ orderBy: async () => [same], where: () => Object.assign(Promise.resolve([] as unknown[]), { limit: async () => [] }) }) }),
    } as unknown as PostgresJsDatabase;
    const code = await runIntegrations(['apply', '-', '--yes'], io, () => ({ db, databaseUrl: 'x', close: async () => {} }));
    expect(code).toBe(0);
    const text = out.join('\n');
    expect(text.match(/default\/nuevo \(nuevo\)/g)).toHaveLength(1);
    expect(text).not.toContain('~ updated default/prj');
    expect(events).toEqual([expect.objectContaining({ evt: 'integrations.applied', workspaces: ['default/nuevo'] })]);
  });

  it('apply --no-diff no imprime el diff', async () => {
    const { io, out } = makeIo({ readStdin: async () => JSON.stringify(VALID) });
    const db = {
      ...(fakeDb([]) as object),
      insert: () => ({ values: () => ({ onConflictDoUpdate: async () => {} }) }),
      select: () => ({ from: () => ({ orderBy: async () => [], where: () => Object.assign(Promise.resolve([] as unknown[]), { limit: async () => [] }) }) }),
    } as unknown as PostgresJsDatabase;
    await runIntegrations(['apply', '-', '--yes', '--no-diff'], io, () => ({ db, databaseUrl: 'x', close: async () => {} }));
    expect(out.join('\n')).not.toContain('(nuevo)');
  });
});

describe('check', () => {
  const ctxDeps = (store: InMemoryIntegrationConfigStore) => ({ configStore: store, resolveSecret: async () => 'secreto' });

  it('Jira lee el proyecto, el repo existe y el doc store publica y borra', async () => {
    const store = new InMemoryIntegrationConfigStore();
    await store.upsertIntegration({
      tenant_id: 'default',
      project: 'prj',
      config: {
        task_system: JIRA as never,
        pr_provider: { kind: 'github', secret_ref: 'aws-sm://gh', settings: {} },
        doc_store: [
          { kind: 'google-drive', secret_ref: 'x', settings: {} },
          { kind: 'github-repo', secret_ref: 'y', settings: {} },
        ],
      },
    });
    const calls: string[] = [];
    const mkDoc = (kind: string) => ({
      kind,
      publish: vi.fn(async () => {
        calls.push(`publish ${kind}`);
        return { id: 'p', url: 'u' };
      }),
      fetch: vi.fn(),
      remove: vi.fn(async () => {
        calls.push(`remove ${kind}`);
      }),
    });
    const lines = await checkWorkspace('default', 'prj', {
      ...ctxDeps(store),
      taskSystemProvider: { resolve: async () => ({ kind: 'jira', search: async () => [{ external_id: 'PRJ-1' }] }) as never },
      docStoreProvider: { resolve: async () => ({ primary: mkDoc('google-drive'), secondaries: [mkDoc('github-repo')] }) as never },
      fetch: (async (url: string) => ({ ok: url.includes('acme/backoffice'), status: 200 })) as never,
    });
    expect(lines.map((l) => l.status)).toEqual(['ok', 'ok', 'ok', 'ok']);
    expect(lines[0]!.name).toContain('jira proyecto');
    expect(lines[1]!.detail).toContain('acme/backoffice');
    expect(calls).toEqual(['publish google-drive', 'remove google-drive', 'publish github-repo', 'remove github-repo']);
  });

  it('reporta uno por uno lo que falla: repo que el token no ve, publicación y borrado', async () => {
    const store = new InMemoryIntegrationConfigStore();
    await store.upsertIntegration({
      tenant_id: 'default',
      project: 'prj',
      config: {
        task_system: JIRA as never,
        pr_provider: { kind: 'github', secret_ref: 'aws-sm://gh', settings: {} },
        doc_store: { kind: 'github-repo', secret_ref: 'y', settings: {} },
      },
    });
    const lines = await checkWorkspace('default', 'prj', {
      ...ctxDeps(store),
      taskSystemProvider: { resolve: async () => ({ kind: 'jira', search: async () => { throw new Error('Jira rechazó el token (401)'); } }) as never },
      docStoreProvider: {
        resolve: async () =>
          ({
            primary: { kind: 'github-repo', publish: async () => ({ id: 'p', url: 'u' }), fetch: vi.fn(), remove: async () => { throw new Error('403'); } },
            secondaries: [],
          }) as never,
      },
      fetch: (async () => ({ ok: false, status: 404 })) as never,
    });
    expect(lines.map((l) => l.status)).toEqual(['fail', 'fail', 'fail']);
    expect(lines[0]!.detail).toContain('401');
    expect(lines[1]!.detail).toContain('404');
    expect(lines[2]!.detail).toContain('no pudo borrar');
  });
});
