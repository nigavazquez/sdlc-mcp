import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { registerAdminRoutes } from '../src/admin/routes.js';
import { InMemoryAdminStore } from '../src/admin/in-memory.js';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { InMemoryDirectoryStore } from '../src/oauth/directory-in-memory.js';
import { SESSION_COOKIE, createSession } from '../src/admin/auth.js';
import { DEFAULT_LABELS } from '../src/config/labels.js';

const SECRET = 'test-secret';
const TENANT = 'default';
const cookie = `${SESSION_COOKIE}=${createSession(SECRET, undefined, Date.now(), { email: 'admin@example.com' })}`;

async function makeApp(logStream?: { write: (l: string) => void }) {
  const app = logStream ? Fastify({ logger: { level: 'info', stream: logStream } }) : Fastify();
  const adminStore = new InMemoryAdminStore();
  const flowStore = new InMemoryFlowStore();
  const integrations = new InMemoryIntegrationConfigStore();
  registerAdminRoutes(app, {
    adminStore,
    flowStore,
    integrations,
    directory: new InMemoryDirectoryStore(),
    tenantId: TENANT,
    sessionSecret: SECRET,
    labels: DEFAULT_LABELS,
  });
  await app.ready();
  await app.inject({
    method: 'POST',
    url: '/admin/api/workspaces',
    headers: { cookie },
    payload: { workspace_id: 'platform', name: 'Platform' },
  });
  return { app, flowStore, integrations };
}

const jira = { kind: 'jira', secret_ref: 'aws-sm://jira', settings: { site: 'x.atlassian.net', project_key: 'KAN', component_map: { web: { repo: 'org/web', base_branch: 'main' } } } };
const ado = { kind: 'azure-devops', secret_ref: 'aws-sm://pat', settings: { project: 'Demo' } };
const gdrive = { kind: 'gdrive', settings: {} };
const github = { kind: 'github', settings: {} };
const url = '/admin/api/workspaces/platform/integration';

type App = Awaited<ReturnType<typeof makeApp>>['app'];
const patch = (app: App, payload: unknown, u = url, headers: Record<string, string> = { cookie }) =>
  app.inject({ method: 'PATCH', url: u, headers, payload: payload as object });
const row = async (i: InMemoryIntegrationConfigStore) =>
  structuredClone((await i.listIntegrations(TENANT)).find((r) => r.project === 'platform'));

async function seeded() {
  const ctx = await makeApp();
  const put = await ctx.app.inject({
    method: 'PUT',
    url,
    headers: { cookie },
    payload: {
      task_system: jira,
      doc_store: gdrive,
      pr_provider: github,
      process: {
        flow_origins: ['standard', 'ticket'],
        creation: { default: 'external', allow_override: true },
        functional_qa: 'required',
        gate: { by_repo: {} },
      },
    },
  });
  expect(put.statusCode, put.body).toBe(200);
  return ctx;
}

describe('PATCH /admin/api/workspaces/:id/integration', () => {
  it('cambia sólo la sección enviada y deja el resto de la fila idéntico', async () => {
    const { app, integrations } = await seeded();
    const before = (await row(integrations))!;
    const sections: Array<[string, unknown]> = [
      ['task_system', { ...jira, secret_ref: 'aws-sm://otro' }],
      ['doc_store', { kind: 'gdrive', settings: { folderId: 'abc' } }],
      ['pr_provider', { kind: 'github', settings: { owner: 'x' } }],
    ];
    for (const [key, value] of sections) {
      const res = await patch(app, { [key]: value });
      expect(res.statusCode).toBe(200);
      const after = await row(integrations);
      const expected = structuredClone(before);
      (expected.config as Record<string, unknown>)[key] = value;
      expect(after).toEqual(expected);
      expect(res.json().integration).toEqual(after);
      await integrations.upsertIntegration(structuredClone(before));
    }
    const res = await patch(app, { process: { review: { enabled: true, level: 'standard', inline: true } } });
    expect(res.statusCode).toBe(200);
    const after = (await row(integrations))!;
    expect(after.config.task_system).toEqual(before.config.task_system);
    expect(after.config.doc_store).toEqual(before.config.doc_store);
    expect(after.config.pr_provider).toEqual(before.config.pr_provider);
    expect(after.config.process!.review).toMatchObject({ enabled: true, level: 'standard' });
    for (const k of ['flow_origins', 'default_origin', 'creation', 'docs', 'functional_qa', 'gate'] as const) {
      expect(after.config.process![k]).toEqual(before.config.process![k]);
    }
    expect(after.config.process!.functional_qa).toBe('required');
    expect(after.config.process!.creation.default).toBe('external');
  });

  it('null en una clave de primer nivel la borra', async () => {
    const { app, integrations } = await seeded();
    const r1 = await patch(app, { pr_provider: null });
    expect(r1.statusCode, r1.body).toBe(200);
    const after = (await row(integrations))!;
    expect(after.config.pr_provider).toBeUndefined();
    expect(after.config.task_system).toBeDefined();
    expect(after.config.process).toBeDefined();
    // con Jira el default de creación exige process; con azure-devops no
    const r2 = await patch(app, { task_system: ado, process: null });
    expect(r2.statusCode, r2.body).toBe(200);
    expect((await row(integrations))!.config.process).toBeUndefined();
  });

  it('sin fila previa parte de una config vacía', async () => {
    const { app, integrations } = await makeApp();
    const res = await patch(app, { task_system: ado });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().warnings).toEqual([]);
    expect((await row(integrations))!.config).toEqual({ task_system: ado });
  });

  it('404 si el workspace no existe', async () => {
    const { app, integrations } = await makeApp();
    const res = await patch(app, { task_system: jira }, '/admin/api/workspaces/nope/integration');
    expect(res.statusCode).toBe(404);
    expect(await integrations.listIntegrations(TENANT)).toEqual([]);
  });

  it('400 con issues y sin escribir si el resultado combinado no valida', async () => {
    const { app, integrations } = await seeded();
    const before = await row(integrations);
    const cases = [
      { process: { functional_qa: 'siempre' } },
      { task_system: { kind: 'jira' } },
      { pr_provider: null, task_system: null, doc_store: null },
      { desconocida: 1 },
      { process: { otra: 1 } },
      {},
    ];
    for (const payload of cases) {
      const res = await patch(app, payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(res.json().issues).toBeDefined();
      expect(await row(integrations)).toEqual(before);
    }
  });

  it('responde ok, integration y los warnings de integrationConfigWarnings', async () => {
    const { app } = await makeApp();
    const res = await patch(app, {
      task_system: { ...ado, settings: { project: 'Demo', owner: 'org', repo: 'web' } },
      process: { gate: { by_repo: { 'org/otro': {} } } },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ ok: true, integration: { project: 'platform' } });
    expect(body.warnings).toHaveLength(1);
    expect(body.warnings[0]).toContain('org/otro');
    expect(body.warnings[0]).toContain('org/web');
  });

  it('401 sin sesión y no escribe', async () => {
    const { app, integrations } = await makeApp();
    const res = await patch(app, { task_system: jira }, url, {});
    expect(res.statusCode).toBe(401);
    expect(await integrations.listIntegrations(TENANT)).toEqual([]);
  });

  it('el log registra workspace y claves, no settings ni secret_ref', async () => {
    const lines: string[] = [];
    const { app } = await makeApp({ write: (l) => void lines.push(l) });
    expect((await patch(app, { task_system: ado })).statusCode).toBe(200);
    const log = lines.join('');
    expect(log).toContain('workspace.integration.patch');
    expect(log).not.toContain('aws-sm://pat');
    expect(log).not.toContain('Demo');
  });

  it('PUT y DELETE siguen igual: PUT reemplaza la fila entera', async () => {
    const { app, integrations } = await seeded();
    const put = await app.inject({ method: 'PUT', url, headers: { cookie }, payload: { pr_provider: github } });
    expect(put.json()).toEqual({ ok: true });
    expect((await row(integrations))!.config).toEqual({ pr_provider: github });
    expect((await app.inject({ method: 'DELETE', url, headers: { cookie } })).statusCode).toBe(200);
  });
});

describe('GET /admin/api/workspaces: active_flows y missing_config', () => {
  it('cuenta flows activos (sin merged ni aborted) y lista lo que falta, ordenado', async () => {
    const { app, flowStore, integrations } = await makeApp();
    await app.inject({
      method: 'POST',
      url: '/admin/api/workspaces',
      headers: { cookie },
      payload: { workspace_id: 'otro', name: 'Otro' },
    });
    integrations.seed(TENANT, 'platform', { task_system: jira as never, pr_provider: github as never });
    const mk = (project: string, slug: string) => flowStore.createFlow({ tenant_id: TENANT, project, slug, title: slug });
    const a = await mk('platform', 'a');
    await mk('platform', 'b');
    const c = await mk('platform', 'c');
    await mk('otro', 'd');
    await flowStore.updateFlowStatus(a.flow_id, { status: 'merged' }, []);
    await flowStore.updateFlowStatus(c.flow_id, { status: 'aborted' }, []);
    const res = await app.inject({ method: 'GET', url: '/admin/api/workspaces', headers: { cookie } });
    const ws = Object.fromEntries(res.json().workspaces.map((w: { workspace_id: string }) => [w.workspace_id, w]));
    expect(ws.platform).toMatchObject({ active_flows: 1, missing_config: ['doc_store'] });
    expect(ws.otro).toMatchObject({ active_flows: 1, missing_config: ['task_system', 'doc_store', 'pr_provider'] });
  });
});

describe('creation: none y by_repo por la API admin (historias-sin-tickets)', () => {
  const put = (app: App, payload: object) => app.inject({ method: 'PUT', url, headers: { cookie }, payload });
  const creation = { default: 'none', by_repo: { 'org/web': { mode: 'managed' } } };

  it('criterio 1 y 4: PUT y PATCH guardan none y by_repo y avisan una clave que no es repo del workspace', async () => {
    const { app, integrations } = await makeApp();
    const task_system = { ...ado, settings: { project: 'Demo', owner: 'org', repo: 'web' } };
    const res = await put(app, { task_system, process: { creation } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect((await row(integrations))?.config.process?.creation).toMatchObject(creation);

    const patched = await patch(app, { process: { creation: { default: 'none', by_repo: { 'org/wbe': { mode: 'none' } } } } });
    expect(patched.statusCode, patched.body).toBe(200);
    expect(patched.json().warnings).toEqual([expect.stringContaining('process.creation.by_repo.org/wbe')]);
    const again = await put(app, { task_system, process: { creation: { by_repo: { 'org/wbe': { mode: 'none' } } } } });
    expect(again.json().warnings).toEqual([expect.stringContaining('process.creation.by_repo.org/wbe')]);
  });

  it('criterio 1 y 2: claves repetidas y managed con Jira son 400 con el campo, sin escribir', async () => {
    const { app, integrations } = await makeApp();
    const dup = { by_repo: { 'org/web': { mode: 'none' }, 'https://github.com/org/web': { mode: 'none' } } };
    expect((await put(app, { task_system: ado, process: { creation: dup } })).statusCode).toBe(400);
    const res = await put(app, { task_system: jira, process: { creation } });
    expect(res.statusCode).toBe(400);
    expect(res.json().issues.map((i: { path: string }) => i.path)).toEqual(['process.creation.by_repo.org/web.mode']);
    expect(await integrations.listIntegrations(TENANT)).toEqual([]);
  });
});
