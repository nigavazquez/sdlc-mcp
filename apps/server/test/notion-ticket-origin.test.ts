/**
 * Historia #456: origen ticket y validación de integraciones con Notion. Notion de mentira con
 * estado (fetch global stubbeado): nada le pega a Notion real.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import { NotionUnavailableError } from '../src/adapters/notion-client.js';
import { NotionSettings } from '../src/adapters/notion-settings.js';
import { NotionTaskSystemAdapter } from '../src/adapters/notion-task-system.js';
import { singleDocStore, type DocStoreProvider } from '../src/adapters/doc-store-provider.js';
import type { TaskSystemProvider } from '../src/adapters/task-system-provider.js';
import { isRetryableTaskSystemError, notionPageId, ticketSourceFor } from '../src/adapters/ticket-source.js';
import { JiraUnavailableError } from '../src/adapters/jira-task-system.js';
import { approvalPolicyFrom } from '../src/approvals/policy.js';
import { checkWorkspace } from '../src/integrations/check.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { ProcessConfig, type IntegrationConfig } from '../src/integrations/types.js';
import { validateIntegrationConfig } from '../src/integrations/validate.js';
import { makeStartFlowTool } from '../src/mcp/tools/start-flow.js';
import { InMemoryFlowStore } from '../src/state/index.js';
import { testCtx } from './helpers/tenant-ctx.js';

const DS = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const hex = (n: number) => n.toString(16).padStart(32, '0');
const ANCHOR = hex(1);
const S1 = hex(2);
const S2 = hex(3);
const BLOCKER = hex(4);

const settingsRaw = {
  data_source_id: DS,
  component_map: {
    Backoffice: { repo: 'https://github.com/org/backoffice', base_branch: 'develop' },
    App: { repo: 'https://github.com/org/app', base_branch: 'main' },
  },
};
const notionCfg = { kind: 'notion', secret_ref: 'aws-sm://notion', settings: settingsRaw };

function schema(over: Record<string, unknown> = {}) {
  return {
    properties: {
      Name: { id: 'title', type: 'title' },
      Tipo: { id: 'p1', type: 'select' },
      Estado: {
        id: 'p2',
        type: 'status',
        status: {
          options: [
            { id: 'o1', name: 'Pendiente' },
            { id: 'o3', name: 'Listo' },
          ],
          groups: [
            { name: 'To-do', option_ids: ['o1'] },
            { name: 'Complete', option_ids: ['o3'] },
          ],
        },
      },
      Padre: { id: 'p3', type: 'relation' },
      Componente: { id: 'p4', type: 'select' },
      'Bloqueado por': { id: 'p5', type: 'relation' },
      Etiquetas: { id: 'p6', type: 'multi_select' },
      ...over,
    },
  };
}

interface P {
  id: string;
  title: string;
  type?: string;
  status?: string;
  parent?: string;
  component?: string;
  blockedBy?: string[];
  markdown?: string;
}

const dashed = (h: string) =>
  `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;

function render(p: P) {
  return {
    id: dashed(p.id),
    url: `https://www.notion.so/${p.id}`,
    properties: {
      Name: { type: 'title', title: [{ plain_text: p.title }] },
      Tipo: { type: 'select', select: p.type ? { name: p.type } : null },
      Estado: { type: 'status', status: { name: p.status ?? 'Pendiente' } },
      Padre: { type: 'relation', relation: p.parent ? [{ id: dashed(p.parent) }] : [] },
      Componente: { type: 'select', select: p.component ? { name: p.component } : null },
      'Bloqueado por': {
        type: 'relation',
        relation: (p.blockedBy ?? []).map((b) => ({ id: dashed(b) })),
      },
      Etiquetas: { type: 'multi_select', multi_select: [] },
    },
  };
}

const MD = `## Alcance
Apagar la luz desde el backoffice y la app.

## Criterios de aceptación
- El operador apaga la luz desde el backoffice
- El usuario ve el estado en la app
`;

function pagesDefault(): P[] {
  return [
    { id: ANCHOR, title: 'Apagar la luz', type: 'Épica', markdown: MD },
    {
      id: S1,
      title: 'Backoffice',
      type: 'Subtarea',
      parent: ANCHOR,
      component: 'Backoffice',
      markdown: '## Criterios de aceptación\n- Propio\n',
    },
    { id: S2, title: 'App', type: 'Subtarea', parent: ANCHOR, component: 'App', blockedBy: [BLOCKER] },
    { id: BLOCKER, title: 'Externo', type: 'Historia', status: 'Listo' },
  ];
}

/** Notion de mentira: esquema, páginas, markdown y query por relación padre. Cuenta los requests. */
function fakeNotion(opts: { pages?: P[]; schema?: unknown; status?: number; commentsStatus?: number } = {}) {
  const pages = new Map((opts.pages ?? pagesDefault()).map((p) => [p.id, p]));
  const calls: string[] = [];
  const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
    const u = new URL(url);
    calls.push(`${init.method ?? 'GET'} ${u.pathname}`);
    const out = (b: unknown, status = 200) =>
      new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } });
    if (opts.status) return out({ code: 'object_not_found' }, opts.status);
    if (u.pathname === `/v1/data_sources/${DS}`) return out(opts.schema ?? schema());
    if (u.pathname === `/v1/data_sources/${DS}/query`) {
      const f = JSON.parse(init.body as string).filter;
      if (f === undefined) return out({ results: [...pages.values()].slice(0, 1).map(render) });
      const ids: string[] = [];
      const walk = (n: any): void => {
        if (n?.relation?.contains) ids.push(n.relation.contains);
        for (const c of n?.or ?? n?.and ?? []) walk(c);
      };
      walk(f);
      // Como la API real: la query devuelve sólo title salvo las propiedades de filter_properties[].
      const asked = u.searchParams.getAll('filter_properties[]');
      const idOf = new Map(Object.entries(schema().properties).map(([n, v]) => [n, (v as { id: string }).id]));
      const slim = (p: P) => {
        const full = render(p);
        return {
          ...full,
          properties: Object.fromEntries(
            Object.entries(full.properties).filter(([n]) => n === 'Name' || asked.includes(idOf.get(n)!)),
          ),
        };
      };
      return out({
        results: [...pages.values()].filter((p) => p.parent && ids.includes(p.parent)).map(slim),
      });
    }
    if (u.pathname === '/v1/comments') {
      return opts.commentsStatus
        ? out({ code: 'restricted_resource' }, opts.commentsStatus)
        : out({ results: [], has_more: false });
    }
    let m = /^\/v1\/pages\/([0-9a-f]{32})\/markdown$/.exec(u.pathname);
    if (m) return out({ markdown: pages.get(m[1]!)?.markdown ?? '' });
    m = /^\/v1\/pages\/([0-9a-f]{32})$/.exec(u.pathname);
    if (m && pages.has(m[1]!)) return out(render(pages.get(m[1]!)!));
    return out({ code: 'object_not_found' }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, fetchMock };
}

function adapter(over: Record<string, unknown> = {}) {
  return new NotionTaskSystemAdapter({
    token: 'ntn_x',
    settings: NotionSettings.parse({ ...settingsRaw, ...over }),
    metrics: { request: () => {} },
  });
}

afterEach(() => vi.unstubAllGlobals());

const pm: TenantCtx = testCtx({
  tenantId: 't1',
  userId: 'pm@x.com',
  roles: ['product-manager'],
  workspaces: ['prj'],
});

const ticketProcess = ProcessConfig.parse({ flow_origins: ['ticket', 'standard'] });

function setup(provider?: TaskSystemProvider, cfg?: unknown) {
  const store = new InMemoryFlowStore();
  const integrations = new InMemoryIntegrationConfigStore();
  integrations.seed('t1', 'prj', (cfg ?? { task_system: notionCfg, process: ticketProcess }) as IntegrationConfig);
  const docs: DocStoreProvider = {
    resolve: async () =>
      singleDocStore({
        kind: 'google-drive',
        publish: async () => ({ id: 'd', url: 'https://docs.example/b' }),
        fetch: async () => ({ markdown: '', version: '1' }),
      } as never),
  };
  const real: TaskSystemProvider = { resolve: async () => adapter() };
  const tool = makeStartFlowTool(store, integrations, {
    taskSystemProvider: provider ?? real,
    docStoreProvider: docs,
    approvals: approvalPolicyFrom([], { publicUrl: 'https://sdlc.example' }),
  });
  const start = (external_ref: string) =>
    tool.handler({ project: 'prj', title: 'Apagar la luz', external_ref } as never, pm) as Promise<any>;
  return { store, start };
}

describe('start_flow con Notion como origen ticket', () => {
  it('con la URL de la página ancla trae hijos, componentes, bloqueos, alcance y criterios', async () => {
    const { calls } = fakeNotion();
    const { start, store } = setup();
    const r = await start(`https://www.notion.so/workspace/Apagar-la-luz-${ANCHOR}?pvs=4`);
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const flow = await store.getFlow(r.data.flow_id);
    expect(flow).toMatchObject({ status: 'spec_ready', origin: 'ticket', epic_external_id: ANCHOR });
    expect(flow!.components).toEqual([
      { name: 'Backoffice', kind: 'app', repo: 'https://github.com/org/backoffice', base_branch: 'develop' },
      { name: 'App', kind: 'app', repo: 'https://github.com/org/app', base_branch: 'main' },
    ]);
    const [s1, s2] = flow!.backlog_draft!.stories;
    expect(s1).toMatchObject({ external_ref: S1, component: 'Backoffice', acceptance_criteria: ['Propio'] });
    expect(s2).toMatchObject({
      external_ref: S2,
      component: 'App',
      blocked_by: [BLOCKER],
      criteria_inherited: true,
      acceptance_criteria: ['El operador apaga la luz desde el backoffice', 'El usuario ve el estado en la app'],
    });
    expect(calls.some((c) => c.includes('/markdown'))).toBe(true);
  });

  it('un ancla sin hijos con bloqueos es la única historia y el bloqueo no se lee como trabajo', async () => {
    fakeNotion({
      pages: [
        { id: ANCHOR, title: 'Única', type: 'Historia', component: 'App', blockedBy: [BLOCKER], markdown: MD },
        { id: BLOCKER, title: 'Externo', type: 'Historia' },
      ],
    });
    const { start, store } = setup();
    const r = await start(ANCHOR);
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const flow = await store.getFlow(r.data.flow_id);
    expect(flow!.backlog_draft!.stories).toHaveLength(1);
    expect(flow!.backlog_draft!.stories[0]).toMatchObject({ external_ref: ANCHOR, blocked_by: [BLOCKER] });
  });

  it.each(['PRJ-101', 'https://example.com/x', 'https://www.notion.so/x', 'abc', '../../etc'])(
    'external_ref %s: rechaza como no página de Notion sin hacer ningún request',
    async (ref) => {
      const { fetchMock } = fakeNotion();
      const resolve = vi.fn(async () => adapter());
      const { start } = setup({ resolve });
      const r = await start(ref);
      expect(r.ok).toBe(false);
      expect(r.error).toContain('no es una página de Notion');
      expect(fetchMock).not.toHaveBeenCalled();
      expect(resolve).not.toHaveBeenCalled();
    },
  );

  it('un 503 de Notion es reintentable; un 404 no dice "reintentá"', async () => {
    fakeNotion({ status: 503 });
    const down = await setup().start(ANCHOR);
    expect(down.ok).toBe(false);
    expect(down.error).toContain('No se pudo leer Notion');
    expect(down.error).toMatch(/reintent/i);
    vi.unstubAllGlobals();
    fakeNotion({ status: 404 });
    const gone = await setup().start(ANCHOR);
    expect(gone.ok).toBe(false);
    expect(gone.error).not.toMatch(/reintent/i);
  });

  it('con la config de Notion inválida apunta a integrations validate', async () => {
    const { fetchMock } = fakeNotion();
    const cfg = { task_system: { ...notionCfg, settings: { data_source_id: 'x' } }, process: ticketProcess };
    const r = await setup(undefined, cfg).start(ANCHOR);
    expect(r.error).toContain('la config de Notion del workspace es inválida');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('lecturas por query de la base (filter_properties)', () => {
  const ctx: TenantCtx = testCtx({ tenantId: 't1', userId: 'u', roles: [], workspaces: ['prj'] });

  it('getItem ve los hijos aunque la query devuelva sólo title sin filter_properties', async () => {
    const { calls } = fakeNotion();
    const item = await adapter().getItem(ANCHOR, ctx);
    expect(item.children).toEqual([S1, S2]);
    const q = calls.find((c) => c.includes('/query'))!;
    expect(q).toContain('POST');
  });

  it('search devuelve tipo, estado y padre de cada ítem', async () => {
    fakeNotion();
    const found = await adapter().search({ parent_id: ANCHOR }, ctx);
    expect(found.map((i) => [i.external_id, i.type, i.status, i.parent_id])).toEqual([
      [S1, 'subtask', 'Pendiente', ANCHOR],
      [S2, 'subtask', 'Pendiente', ANCHOR],
    ]);
  });
});

describe('notionPageId, isRetryableTaskSystemError y ticketSourceFor', () => {
  it('acepta id, UUID y URLs de notion.so y notion.site', () => {
    expect(notionPageId(ANCHOR)).toBe(ANCHOR);
    expect(notionPageId(dashed(ANCHOR).toUpperCase())).toBe(ANCHOR);
    expect(notionPageId(`https://www.notion.so/Titulo-${ANCHOR}`)).toBe(ANCHOR);
    expect(notionPageId(`https://www.notion.so/${ANCHOR}?v=${S1}`)).toBe(ANCHOR);
    expect(notionPageId(`https://acme.notion.site/Titulo-${ANCHOR}`)).toBe(ANCHOR);
    expect(notionPageId(`http://www.notion.so/${ANCHOR}`)).toBeUndefined();
    expect(notionPageId(`https://notion.so.evil.com/${ANCHOR}`)).toBeUndefined();
    expect(notionPageId('https://www.notion.so/workspace')).toBeUndefined();
  });

  it('los errores reintentables de Notion cuentan como transitorios, igual que los de Jira', () => {
    expect(isRetryableTaskSystemError(new NotionUnavailableError(503, 'op'))).toBe(true);
    expect(isRetryableTaskSystemError(new NotionUnavailableError('timeout', 'op'))).toBe(true);
    expect(isRetryableTaskSystemError(new NotionUnavailableError(429, 'op'))).toBe(true);
    expect(isRetryableTaskSystemError(new NotionUnavailableError(404, 'op'))).toBe(false);
    expect(isRetryableTaskSystemError(new JiraUnavailableError(503, 'K-1'))).toBe(true);
    expect(isRetryableTaskSystemError(new JiraUnavailableError(401, 'K-1'))).toBe(false);
    expect(isRetryableTaskSystemError(new Error('x'))).toBe(false);
  });

  it('ticketSourceFor con Notion: sin proyecto y con links que no son trabajo', () => {
    const r = ticketSourceFor(notionCfg);
    if (!r.ok) throw new Error('esperaba ok');
    expect(r.source).toMatchObject({ kind: 'notion', label: 'Notion', linksAreWork: false });
    expect(r.source.settings.project_key).toBeUndefined();
    expect(r.source.settings.blocked_by_link).toEqual({ type: 'Bloqueado por', label: 'is blocked by' });
  });
});

describe('integrations validate con Notion', () => {
  const cfg = (settings: Record<string, unknown>, process: Record<string, unknown> = {}): IntegrationConfig => ({
    task_system: { kind: 'notion', secret_ref: 'aws-sm://n', settings },
    process: ProcessConfig.parse({ flow_origins: ['ticket'], default_origin: 'ticket', ...process }),
  });

  it('una config de Notion completa es válida, también con creation managed', () => {
    expect(validateIntegrationConfig(cfg(settingsRaw))).toEqual([]);
    expect(validateIntegrationConfig(cfg(settingsRaw, { creation: { default: 'managed' } }))).toEqual([]);
  });

  it('un data_source_id inválido da la ruta del campo y el valor permitido', () => {
    const [e] = validateIntegrationConfig(cfg({ ...settingsRaw, data_source_id: 'no-es-un-id' }));
    expect(e).toMatchObject({ path: 'task_system.settings.data_source_id' });
    expect(e!.allowed).toContain('32 hex');
    expect(e!.message).toContain('task_system.settings.data_source_id');
  });

  it('una propiedad mal escrita o con valor inválido se reporta con su ruta', () => {
    const typo = validateIntegrationConfig(cfg({ ...settingsRaw, properties: { statuss: 'Estado' } }));
    expect(typo.find((e) => e.path === 'task_system.settings.properties.statuss')?.allowed).toContain('status');
    const empty = validateIntegrationConfig(cfg({ ...settingsRaw, properties: { status: '' } }));
    expect(empty.map((e) => e.path)).toContain('task_system.settings.properties.status');
    const top = validateIntegrationConfig(cfg({ ...settingsRaw, state_mapp: {} }));
    expect(top.map((e) => e.path)).toContain('task_system.settings.state_mapp');
  });

  it('ticket sin component_map falla; con capabilities inválidas también', () => {
    const { component_map: _omit, ...noMap } = settingsRaw;
    expect(validateIntegrationConfig(cfg(noMap)).map((e) => e.path)).toContain(
      'task_system.settings.component_map',
    );
    expect(
      validateIntegrationConfig(cfg({ ...settingsRaw, capabilities: ['write'] })).map((e) => e.path),
    ).toContain('task_system.settings.capabilities.0');
  });

  it('ticket exige Jira o Notion', () => {
    const [e] = validateIntegrationConfig({
      task_system: { kind: 'github', settings: {} },
      process: ProcessConfig.parse({ flow_origins: ['ticket'], default_origin: 'ticket' }),
    });
    expect(e!.allowed).toContain('notion');
  });

  it('"managed no se admite" sigue valiendo para Jira', () => {
    const errors = validateIntegrationConfig({
      task_system: { kind: 'jira', settings: { site: 'e.atlassian.net', project_key: 'P' } },
      process: ProcessConfig.parse({ creation: { default: 'managed' } }),
    });
    expect(errors.map((e) => e.path)).toContain('process.creation.default');
  });
});

describe('integrations check con Notion', () => {
  async function run(over: { schema?: unknown; status?: number; commentsStatus?: number; settings?: Record<string, unknown> } = {}) {
    fakeNotion({
      ...(over.schema ? { schema: over.schema } : {}),
      ...(over.status ? { status: over.status } : {}),
      ...(over.commentsStatus ? { commentsStatus: over.commentsStatus } : {}),
    });
    const configStore = new InMemoryIntegrationConfigStore();
    configStore.seed('t1', 'prj', {
      task_system: { ...notionCfg, settings: { ...settingsRaw, ...over.settings } },
      process: ticketProcess,
    } as never);
    const provider: TaskSystemProvider = { resolve: async () => adapter(over.settings ?? {}) };
    return checkWorkspace('t1', 'prj', {
      configStore,
      resolveSecret: async () => 'x',
      taskSystemProvider: provider,
    });
  }
  const line = (lines: Awaited<ReturnType<typeof run>>, part: string) =>
    lines.find((l) => l.name.includes(part));

  it('una base correcta da ok en la base y en las propiedades', async () => {
    const lines = await run();
    expect(line(lines, 'notion base')?.status).toBe('ok');
    expect(line(lines, 'notion propiedades')?.status).toBe('ok');
  });

  it('cada propiedad que falta o tiene otro tipo sale por nombre', async () => {
    const s = schema({ Componente: { id: 'p4', type: 'rich_text' } });
    delete (s.properties as Record<string, unknown>)['Etiquetas'];
    const lines = await run({ schema: s });
    const comp = line(lines, 'propiedad "Componente"');
    expect(comp).toMatchObject({ status: 'fail' });
    expect(comp!.detail).toContain('es rich_text');
    expect(line(lines, 'propiedad "Etiquetas"')!.detail).toContain('falta');
    expect(line(lines, 'propiedad "Estado"')).toBeUndefined();
  });

  it('una opción de state_map que la base no tiene sale como fallo', async () => {
    const lines = await run({ settings: { state_map: { in_progress: 'En curso' } } });
    expect(line(lines, 'estado "En curso"')).toMatchObject({ status: 'fail' });
  });

  it('sin las capabilities de comentarios (403) lo reporta con un mensaje claro; con acceso, no dice nada', async () => {
    const lines = await run({ commentsStatus: 403 });
    expect(line(lines, 'notion comentarios')).toMatchObject({ status: 'fail' });
    expect(line(lines, 'notion comentarios')!.detail).toContain('Read comments');
    expect(line(await run(), 'notion comentarios')).toBeUndefined();
  });

  it('una base no compartida (404) se reporta como tal; un 401, como token rechazado', async () => {
    expect(line(await run({ status: 404 }), 'notion base')!.detail).toContain('no está compartida');
    expect(line(await run({ status: 401 }), 'notion base')!.detail).toContain('rechazó el token');
  });

  it('un 403 en la base son capabilities que faltan, no un token rechazado', async () => {
    const detail = line(await run({ status: 403 }), 'notion base')!.detail;
    expect(detail).toContain('capabilities');
    expect(detail).toContain('Read content');
    expect(detail).not.toContain('rechazó el token');
  });
});
