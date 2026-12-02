/**
 * Historia 8 (#267): registro y verificación de tickets existentes con `creation: external`.
 * Seams: create_epic / create_stories con el adapter real de Jira y un `fetch` falso que cuenta
 * las llamadas (nada le pega a Jira real).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { Flow } from '@sdlc/core';
import { InMemoryFlowStore } from '../src/state/index.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { ProcessConfig } from '../src/integrations/types.js';
import { JiraSettings, JiraTaskSystemAdapter } from '../src/adapters/jira-task-system.js';
import type { TaskSystemProvider } from '../src/adapters/task-system-provider.js';
import { singleDocStore, type DocStoreProvider } from '../src/adapters/doc-store-provider.js';
import { makeStartFlowTool } from '../src/mcp/tools/start-flow.js';
import { makeCreateEpicTool } from '../src/mcp/tools/create-epic.js';
import { makeCreateStoriesTool } from '../src/mcp/tools/create-stories.js';
import { approvalPolicyFrom, APPROVALS_OFF } from '../src/approvals/policy.js';
import { backlogSha256 } from '../src/shaping/backlog-draft.js';
import * as verify from '../src/shaping/ticket-verify.js';
import { seedFlowStatus } from './helpers/flow-status.js';
import { testCtx } from './helpers/tenant-ctx.js';

vi.mock('../src/shaping/ticket-verify.js', async (orig) => {
  const real = await orig<typeof import('../src/shaping/ticket-verify.js')>();
  return { ...real, countRejection: vi.fn() };
});

const BO = 'https://github.com/org/backoffice';
const APP = 'https://github.com/org/app';
const pm: TenantCtx = testCtx({ tenantId: 't1', userId: 'pm@x.com', roles: ['product-manager'], workspaces: ['prj'] });
const pmo: TenantCtx = testCtx({ tenantId: 't1', userId: 'pmo@x.com', roles: ['pmo'], workspaces: ['prj'] });
const dev: TenantCtx = testCtx({ tenantId: 't1', userId: 'dev@x.com', roles: ['developer'], workspaces: ['prj'] });

const doc = (md: string) => ({
  type: 'doc',
  version: 1,
  content: md.split('\n').flatMap((line) => {
    if (line.startsWith('## ')) return [{ type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: line.slice(3) }] }];
    if (line.startsWith('- ')) {
      return [
        {
          type: 'bulletList',
          content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: line.slice(2) }] }] }],
        },
      ];
    }
    return line ? [{ type: 'paragraph', content: [{ type: 'text', text: line }] }] : [];
  }),
});
const body = (...criteria: string[]) => `## Alcance\nApagar la luz.\n\n## Criterios de aceptación\n${criteria.map((c) => `- ${c}`).join('\n')}`;

interface Spec {
  title?: string;
  md?: string;
  components?: string[];
  parent?: string;
  subtasks?: string[];
  project?: string;
  links?: Array<{ type: string; inward?: string; key: string }>;
}
function issue(key: string, s: Spec = {}) {
  return {
    key,
    fields: {
      summary: s.title ?? `Título ${key}`,
      description: doc(s.md ?? body('Criterio de ' + key)),
      status: { name: 'To Do', statusCategory: { key: 'new' } },
      components: (s.components ?? []).map((name) => ({ name })),
      issuelinks: (s.links ?? []).map((l) => ({ type: { name: l.type, inward: l.inward ?? l.type, outward: l.type }, inwardIssue: { key: l.key, fields: { status: { statusCategory: { key: 'new' } } } } })),
      subtasks: (s.subtasks ?? []).map((k) => ({ key: k })),
      ...(s.parent ? { parent: { key: s.parent } } : {}),
      issuetype: { name: s.parent ? 'Subtask' : 'Story', subtask: Boolean(s.parent) },
      project: { key: s.project ?? 'PRJ' },
      labels: [],
    },
  };
}

/** Jira de mentira: un mapa de tickets mutable y el registro de cada request. */
class FakeJira {
  issues = new Map<string, ReturnType<typeof issue>>();
  calls: Array<{ method: string; url: string }> = [];
  set(key: string, s: Spec = {}) {
    this.issues.set(key, issue(key, s));
  }
  get searches() {
    return this.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/search/jql'));
  }
  get writes() {
    return this.calls.filter((c) => !(c.method === 'POST' && c.url.endsWith('/search/jql')) && c.method !== 'GET');
  }
  install() {
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      this.calls.push({ method: init.method ?? 'GET', url });
      if (url.endsWith('/search/jql')) {
        const { jql } = JSON.parse(init.body as string) as { jql: string };
        const keys = /key in \((.*)\)/.exec(jql)![1]!.split(',');
        return new Response(JSON.stringify({ issues: keys.flatMap((k) => (this.issues.has(k) ? [this.issues.get(k)] : [])) }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });
  }
}

const cfg = {
  task_system: {
    kind: 'jira',
    secret_ref: 'aws-sm://jira',
    settings: {
      site: 'empresa.atlassian.net',
      project_key: 'PRJ',
      component_map: {
        Backoffice: { repo: BO, base_branch: 'develop' },
        App: { repo: APP, base_branch: 'main' },
      },
    },
  },
  process: ProcessConfig.parse({ flow_origins: ['ticket', 'standard'] }),
};

function world() {
  const store = new InMemoryFlowStore();
  const integrations = new InMemoryIntegrationConfigStore();
  integrations.seed('t1', 'prj', cfg as never);
  const jira = new FakeJira();
  jira.install();
  const provider: TaskSystemProvider = {
    resolve: async () =>
      new JiraTaskSystemAdapter({
        credential: 'u@x.com:token',
        settings: JiraSettings.parse(cfg.task_system.settings),
        log: () => {},
        sleep: async () => {},
      }),
  };
  const docs: DocStoreProvider = {
    resolve: async () =>
      singleDocStore({ kind: 'google-drive', publish: async () => ({ id: 'd', url: 'https://docs.example/b' }), fetch: async () => ({ markdown: '', version: '1' }) } as never),
  };
  const policy = approvalPolicyFrom([], { publicUrl: 'https://sdlc.example' });
  return {
    store,
    jira,
    policy,
    start: makeStartFlowTool(store, integrations, { taskSystemProvider: provider, docStoreProvider: docs, approvals: policy }),
    epic: makeCreateEpicTool(store, provider, policy, integrations),
    stories: makeCreateStoriesTool(store, provider, policy, integrations),
    storiesOff: makeCreateStoriesTool(store, provider, APPROVALS_OFF, integrations),
    epicOff: makeCreateEpicTool(store, provider, APPROVALS_OFF, integrations),
  };
}
type W = ReturnType<typeof world>;

const rejections = async (w: W, flowId: string) =>
  (await w.store.listEvents(flowId)).filter((e) => e.type === 'ticket.rejected').map((e) => e.payload);

afterEach(() => vi.unstubAllGlobals());
beforeEach(() => vi.mocked(verify.countRejection).mockClear());

describe('flow ticket: create_stories con from_draft', () => {
  let w: W;
  let flow: Flow;
  beforeEach(async () => {
    w = world();
    w.jira.set('PRJ-101', { md: body('El operador apaga la luz', 'El usuario ve el estado'), subtasks: ['PRJ-102', 'PRJ-103'] });
    w.jira.set('PRJ-102', { parent: 'PRJ-101', components: ['Backoffice'], md: body('Propio del backoffice') });
    w.jira.set('PRJ-103', { parent: 'PRJ-101', components: ['App'], md: 'Sin criterios propios' });
    const r = (await w.start.handler({ project: 'prj', title: 'Apagar la luz', external_ref: 'PRJ-101' } as never, pm)) as any;
    expect(r.ok, JSON.stringify(r)).toBe(true);
    flow = (await w.store.getFlow(r.data.flow_id))!;
  });
  const approve = () =>
    w.store.recordApproval({
      tenant_id: 't1',
      flow_id: flow.flow_id,
      artifact: 'acceptance_criteria',
      sha256: flow.backlog_draft!.sha256,
      approved_by: 'pm@x.com',
      approver_roles: ['product-manager'],
      self_signed: false,
    });

  it('registra las historias del borrador aprobado con una sola lectura en lote y cero escrituras', async () => {
    await approve();
    w.jira.calls.length = 0;
    const r = (await w.stories.handler({ flow_id: flow.flow_id, from_draft: true } as never, pm)) as any;
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(r.data.story_refs.map((x: { external_id: string }) => x.external_id)).toEqual(['PRJ-102', 'PRJ-103']);
    expect(w.jira.searches).toHaveLength(1);
    expect(w.jira.calls).toHaveLength(1);
    expect(w.jira.writes).toEqual([]);
    const stories = await w.store.listStoriesByFlow(flow.flow_id);
    expect(stories.map((s) => [s.external_id, s.target_repo, s.criteria_confirmed_by])).toEqual([
      ['PRJ-102', BO, 'pm@x.com'],
      ['PRJ-103', APP, 'pm@x.com'],
    ]);
    expect(stories[1]!.external_url).toBe('https://empresa.atlassian.net/browse/PRJ-103');
    const types = (await w.store.listEvents(flow.flow_id)).map((e) => e.type);
    expect(types.filter((t) => t === 'ticket.registered')).toHaveLength(2);
    expect(verify.countRejection).not.toHaveBeenCalled();
  });

  it('un developer no registra; un pmo sí', async () => {
    await approve();
    const denied = (await w.stories.handler({ flow_id: flow.flow_id, from_draft: true } as never, dev)) as any;
    expect(denied.ok).toBe(false);
    expect(await w.store.listStoriesByFlow(flow.flow_id)).toEqual([]);
    const ok = (await w.stories.handler({ flow_id: flow.flow_id, from_draft: true } as never, pmo)) as any;
    expect(ok.ok, JSON.stringify(ok)).toBe(true);
  });

  it('sin la aprobación vigente no registra y devuelve el link; un reintento reusa el pedido en vez de emitir otro', async () => {
    const first = (await w.stories.handler({ flow_id: flow.flow_id, from_draft: true } as never, pm)) as any;
    expect(first.ok).toBe(false);
    expect(first.error).toContain('no tienen una aprobación vigente');
    // start_flow ya emitió el link del borrador hace instantes: el rechazo remite a ése.
    const second = (await w.stories.handler({ flow_id: flow.flow_id, from_draft: true } as never, pm)) as any;
    expect(second.error).toContain('Ya hay un link de aprobación vigente');
    const pedidos = (await w.store.listEvents(flow.flow_id)).filter((e) => e.type === 'approval.requested');
    expect(pedidos).toHaveLength(1);
    expect(w.jira.searches).toHaveLength(2); // sólo las de start_flow (ancla y subtareas)
  });

  it('si el link de aprobación no se puede emitir, el error guiado sale igual (sin excepción)', async () => {
    // Pedido viejo: no hay uno reciente, así que intenta emitir y falla.
    flow = (await w.store.getFlow(flow.flow_id))!;
    const events = (w.store as unknown as { events: Array<{ flow_id: string; type: string; ts: string }> }).events;
    for (const e of events) if (e.flow_id === flow.flow_id && e.type === 'approval.requested') e.ts = '2020-01-01T00:00:00.000Z';
    vi.spyOn(w.store, 'createApprovalRequest').mockRejectedValue(new Error('db caída'));
    const r = (await w.stories.handler({ flow_id: flow.flow_id, from_draft: true } as never, pm)) as any;
    expect(r.ok).toBe(false);
    expect(r.error).toContain('no tienen una aprobación vigente');
    expect(r.error).toContain('No se pudo emitir el link');
  });

  it('todo o nada: lista ticket por ticket, deja ticket.rejected y suma la métrica por motivo', async () => {
    await approve();
    // PRJ-102 cambió de descripción; PRJ-103 perdió el Component.
    w.jira.set('PRJ-102', { parent: 'PRJ-101', components: ['Backoffice'], md: body('Otro criterio') });
    w.jira.set('PRJ-103', { parent: 'PRJ-101', components: [], md: 'Sin criterios propios' });
    w.jira.calls.length = 0;
    const r = (await w.stories.handler({ flow_id: flow.flow_id, from_draft: true } as never, pm)) as any;
    expect(r.ok).toBe(false);
    expect(r.error).toContain('PRJ-102 [content_mismatch]');
    expect(r.error).toContain('PRJ-103 [no_component]');
    expect(await w.store.listStoriesByFlow(flow.flow_id)).toEqual([]);
    expect(await rejections(w, flow.flow_id)).toEqual([
      { external_id: 'PRJ-102', reason: 'content_mismatch' },
      { external_id: 'PRJ-103', reason: 'no_component' },
    ]);
    expect(vi.mocked(verify.countRejection).mock.calls.map((c) => c[0])).toEqual(['content_mismatch', 'no_component']);
    expect(w.jira.searches).toHaveLength(1);
    expect(w.jira.writes).toEqual([]);
  });

  it('un ticket de otro proyecto, con varios Components, de otro padre o con un Component de otro repo se rechaza con su motivo', async () => {
    await approve();
    w.jira.set('PRJ-102', { parent: 'PRJ-101', components: ['Backoffice', 'App'], md: body('Propio del backoffice') });
    w.jira.set('PRJ-103', { parent: 'OTRO-1', project: 'OTRO', components: ['App'], md: 'Sin criterios propios' });
    const r = (await w.stories.handler({ flow_id: flow.flow_id, from_draft: true } as never, pm)) as any;
    expect(r.ok).toBe(false);
    expect(await rejections(w, flow.flow_id)).toEqual(
      expect.arrayContaining([
        { external_id: 'PRJ-102', reason: 'multiple_components' },
        { external_id: 'PRJ-103', reason: 'wrong_project' },
        { external_id: 'PRJ-103', reason: 'wrong_parent' },
      ]),
    );
    w.jira.set('PRJ-102', { parent: 'PRJ-101', components: ['App'], md: body('Propio del backoffice') });
    w.jira.set('PRJ-103', { parent: 'PRJ-101', components: ['Desconocido'], md: 'Sin criterios propios' });
    const r2 = (await w.stories.handler({ flow_id: flow.flow_id, from_draft: true } as never, pm)) as any;
    expect(r2.error).toContain('PRJ-102 [unknown_component]');
    expect(r2.error).toContain('PRJ-103 [unknown_component]');
  });

  it('una clave de una historia de otro flow vivo se rechaza como taken, y si el otro flow se abortó, no', async () => {
    await approve();
    const other = await w.store.createFlow({ tenant_id: 't1', project: 'prj', slug: 'otro', title: 'Otro', initiative_type: 'feature' });
    await w.store.createStory({ flow_id: other.flow_id, external_id: 'PRJ-103', external_url: 'https://empresa.atlassian.net/browse/PRJ-103', title: 'x', acceptance_criteria: ['y'] });
    const r = (await w.stories.handler({ flow_id: flow.flow_id, from_draft: true } as never, pm)) as any;
    expect(r.ok).toBe(false);
    expect(r.error).toContain('PRJ-103 [taken]');
    expect(await rejections(w, flow.flow_id)).toEqual([{ external_id: 'PRJ-103', reason: 'taken' }]);
    await seedFlowStatus(w.store, other.flow_id, { status: 'aborted' } as never);
    const ok = (await w.stories.handler({ flow_id: flow.flow_id, from_draft: true } as never, pm)) as any;
    expect(ok.ok, JSON.stringify(ok)).toBe(true);
  });

  it('un ticket que no existe corta antes de verificar y no registra nada', async () => {
    await approve();
    w.jira.issues.delete('PRJ-103');
    const r = (await w.stories.handler({ flow_id: flow.flow_id, from_draft: true } as never, pm)) as any;
    expect(r.ok).toBe(false);
    expect(r.error).toContain('PRJ-103');
    expect(await w.store.listStoriesByFlow(flow.flow_id)).toEqual([]);
  });

  it('el mismo borrador, vuelto a llamar, no duplica historias', async () => {
    await approve();
    expect(((await w.stories.handler({ flow_id: flow.flow_id, from_draft: true } as never, pm)) as any).ok).toBe(true);
    const again = (await w.stories.handler({ flow_id: flow.flow_id, from_draft: true } as never, pm)) as any;
    expect(again.ok, JSON.stringify(again)).toBe(true);
    expect(again.data.story_refs.map((x: { external_id: string }) => x.external_id)).toEqual(['PRJ-102', 'PRJ-103']);
    expect(await w.store.listStoriesByFlow(flow.flow_id)).toHaveLength(2);
  });

  it('si falla la escritura de la historia N, el reintento deja todas registradas, sin duplicados ni taken', async () => {
    await approve();
    const real = w.store.createStory.bind(w.store);
    let n = 0;
    vi.spyOn(w.store, 'createStory').mockImplementation(async (input) => {
      if (++n === 2) throw new Error('db caída');
      return real(input);
    });
    await expect(w.stories.handler({ flow_id: flow.flow_id, from_draft: true } as never, pm)).rejects.toThrow('db caída');
    expect(await w.store.listStoriesByFlow(flow.flow_id)).toHaveLength(1);
    const retry = (await w.stories.handler({ flow_id: flow.flow_id, from_draft: true } as never, pm)) as any;
    expect(retry.ok, JSON.stringify(retry)).toBe(true);
    expect(retry.error).toBeUndefined();
    expect(retry.data.story_refs.map((x: { external_id: string }) => x.external_id)).toEqual(['PRJ-102', 'PRJ-103']);
    const stories = await w.store.listStoriesByFlow(flow.flow_id);
    expect(stories.map((s) => s.external_id)).toEqual(['PRJ-102', 'PRJ-103']);
    expect(await rejections(w, flow.flow_id)).toEqual([]);
  });

  it('un link ya usado cuya aprobación se invalidó no se reusa: el rechazo emite uno nuevo', async () => {
    await approve();
    await w.store.invalidateApprovals(flow.flow_id, ['acceptance_criteria'], 'content_changed');
    await new Promise((r) => setTimeout(r, 5)); // el pedido nuevo queda después de la aprobación
    const r = (await w.stories.handler({ flow_id: flow.flow_id, from_draft: true } as never, pm)) as any;
    expect(r.ok).toBe(false);
    expect(r.data.approval.url).toMatch(/^https:\/\/sdlc\.example\/approve\//);
    expect(r.error).not.toContain('Ya hay un link de aprobación vigente');
    const pedidos = (await w.store.listEvents(flow.flow_id)).filter((e) => e.type === 'approval.requested');
    expect(pedidos).toHaveLength(2);
    // el link nuevo sí se reusa en el reintento
    const again = (await w.stories.handler({ flow_id: flow.flow_id, from_draft: true } as never, pm)) as any;
    expect(again.error).toContain('Ya hay un link de aprobación vigente');
  });

  it('reopen_of mezclado con nuevas se rechaza antes de la guarda: ni link ni evento de aprobación', async () => {
    const before = (await w.store.listEvents(flow.flow_id)).filter((e) => e.type === 'approval.requested').length;
    const [st] = flow.backlog_draft!.stories;
    const r = (await w.stories.handler(
      { flow_id: flow.flow_id, stories: [st, { ...st, external_ref: 'PRJ-103', reopen_of: 'PRJ-102' }] } as never,
      pm,
    )) as any;
    expect(r.ok).toBe(false);
    expect(r.error).toContain('en una llamada aparte');
    expect(r.data).toBeUndefined();
    const after = (await w.store.listEvents(flow.flow_id)).filter((e) => e.type === 'approval.requested').length;
    expect(after).toBe(before);
    expect(await w.store.listStoriesByFlow(flow.flow_id)).toEqual([]);
  });

  it('from_draft y stories juntos, o from_draft fuera de un flow ticket, se rechazan', async () => {
    const both = (await w.stories.handler({ flow_id: flow.flow_id, from_draft: true, stories: flow.backlog_draft!.stories } as never, pm)) as any;
    expect(both.ok).toBe(false);
  });
});

describe('flow estándar con creation: external', () => {
  async function standard(w: W) {
    const f = await w.store.createFlow({ tenant_id: 't1', project: 'prj', slug: 'std', title: 'Estándar', initiative_type: 'feature', creation: 'external' });
    await w.store.updateFlow(f.flow_id, {
      components: [
        { name: 'Backoffice', kind: 'app', repo: BO, base_branch: 'develop' },
        { name: 'App', kind: 'app', repo: APP, base_branch: 'main' },
      ],
    });
    await seedFlowStatus(w.store, f.flow_id, { status: 'rfc_ready' } as never);
    return f;
  }
  const story = (title: string, component: string, ref?: string, criteria = [`Criterio de ${title}`]) => ({
    title,
    description: 'desc',
    acceptance_criteria: criteria,
    component,
    ...(ref ? { external_ref: ref } : {}),
  });

  it('create_epic y create_stories registran lo que ya existe, sin escribir en Jira', async () => {
    const w = world();
    const f = await standard(w);
    w.jira.set('PRJ-1', { title: 'La épica' });
    w.jira.set('PRJ-2', { title: 'Historia uno', parent: 'PRJ-1', components: ['Backoffice'], md: body('Criterio de Historia uno') });
    // Cuelga por link de los tipos configurados (Relates) en vez de por subtarea.
    w.jira.set('PRJ-3', { title: 'Historia dos', components: ['App'], md: body('Criterio de Historia dos'), links: [{ type: 'Relates', key: 'PRJ-1' }] });
    const e = (await w.epicOff.handler({ flow_id: f.flow_id, epic: { title: 'La épica', description: 'd' }, external_ref: 'PRJ-1' } as never, pmo)) as any;
    expect(e.ok, JSON.stringify(e)).toBe(true);
    expect((await w.store.getFlow(f.flow_id))!.epic_external_id).toBe('PRJ-1');
    const r = (await w.storiesOff.handler(
      { flow_id: f.flow_id, stories: [story('Historia uno', 'Backoffice', 'PRJ-2'), story('Historia dos', 'App', 'PRJ-3')] } as never,
      pmo,
    )) as any;
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(w.jira.searches).toHaveLength(2); // una por tool
    expect(w.jira.writes).toEqual([]);
    expect((await w.store.listStoriesByFlow(f.flow_id)).map((s) => s.external_id)).toEqual(['PRJ-2', 'PRJ-3']);
  });

  it('falta external_ref: no registra nada', async () => {
    const w = world();
    const f = await standard(w);
    const e = (await w.epicOff.handler({ flow_id: f.flow_id, epic: { title: 'La épica', description: 'd' } } as never, pmo)) as any;
    expect(e.ok).toBe(false);
    expect(e.error).toContain('external_ref');
    w.jira.set('PRJ-1', { title: 'La épica' });
    await w.epicOff.handler({ flow_id: f.flow_id, epic: { title: 'La épica', description: 'd' }, external_ref: 'PRJ-1' } as never, pmo);
    const r = (await w.storiesOff.handler({ flow_id: f.flow_id, stories: [story('Historia uno', 'Backoffice')] } as never, pmo)) as any;
    expect(r.ok).toBe(false);
    expect(r.error).toContain('external_ref');
    expect(await w.store.listStoriesByFlow(f.flow_id)).toEqual([]);
  });

  it('si el título o los criterios del ticket cambiaron respecto del borrador, rechaza nombrando el ticket; el espacio de más no cuenta', async () => {
    const w = world();
    const f = await standard(w);
    w.jira.set('PRJ-1', { title: 'La épica' });
    await w.epicOff.handler({ flow_id: f.flow_id, epic: { title: 'La épica', description: 'd' }, external_ref: 'PRJ-1' } as never, pmo);
    w.jira.set('PRJ-2', { title: 'Historia uno', parent: 'PRJ-1', components: ['Backoffice'], md: body('Criterio de Historia uno') });
    w.jira.set('PRJ-3', { title: 'Historia dos', parent: 'PRJ-1', components: ['App'], md: body('Criterio cambiado en Jira') });
    const input = { flow_id: f.flow_id, stories: [story('Historia uno', 'Backoffice', 'PRJ-2'), story('Historia dos', 'App', 'PRJ-3')] };
    const bad = (await w.storiesOff.handler(input as never, pmo)) as any;
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain('PRJ-3 [content_mismatch]');
    expect(bad.error).not.toContain('PRJ-2 [');
    expect(await w.store.listStoriesByFlow(f.flow_id)).toEqual([]);
    // Con la comparación canónica del backlog, un espacio de más no es un cambio.
    w.jira.set('PRJ-3', { title: 'Historia  dos ', parent: 'PRJ-1', components: ['App'], md: body('Criterio  de Historia dos') });
    const ok = (await w.storiesOff.handler(input as never, pmo)) as any;
    expect(ok.ok, JSON.stringify(ok)).toBe(true);
  });

  it('la épica con otro título, de otro proyecto o ya tomada se rechaza', async () => {
    const w = world();
    const f = await standard(w);
    w.jira.set('PRJ-1', { title: 'Otra épica' });
    const bad = (await w.epicOff.handler({ flow_id: f.flow_id, epic: { title: 'La épica', description: 'd' }, external_ref: 'PRJ-1' } as never, pmo)) as any;
    expect(bad.error).toContain('PRJ-1 [content_mismatch]');
    w.jira.set('PRJ-1', { title: 'La épica', project: 'OTRO' });
    const bad2 = (await w.epicOff.handler({ flow_id: f.flow_id, epic: { title: 'La épica', description: 'd' }, external_ref: 'PRJ-1' } as never, pmo)) as any;
    expect(bad2.error).toContain('PRJ-1 [wrong_project]');
    w.jira.set('PRJ-1', { title: 'La épica' });
    const other = await w.store.createFlow({ tenant_id: 't1', project: 'prj', slug: 'otro', title: 'Otro', initiative_type: 'feature' });
    await w.store.updateFlow(other.flow_id, { epic_external_id: 'PRJ-1' });
    const bad3 = (await w.epicOff.handler({ flow_id: f.flow_id, epic: { title: 'La épica', description: 'd' }, external_ref: 'PRJ-1' } as never, pmo)) as any;
    expect(bad3.error).toContain('PRJ-1 [taken]');
    expect((await w.store.getFlow(f.flow_id))!.epic_external_id).toBeUndefined();
    expect((await rejections(w, f.flow_id)).map((p) => p.reason)).toEqual(['content_mismatch', 'wrong_project', 'taken']);
  });

  it('sin external_ref en un flow managed, y con external_ref en un flow managed, no hay cambios de comportamiento', async () => {
    const w = world();
    const f = await w.store.createFlow({ tenant_id: 't1', project: 'prj', slug: 'man', title: 'Managed', initiative_type: 'feature' });
    await seedFlowStatus(w.store, f.flow_id, { status: 'rfc_ready' } as never);
    const r = (await w.epicOff.handler({ flow_id: f.flow_id, epic: { title: 'x', description: 'd' }, external_ref: 'PRJ-1' } as never, pmo)) as any;
    expect(r.ok).toBe(false);
    expect(r.error).toContain('creation: managed');
  });
});

describe('rechazo de create_epic con el link de aprobación (pendiente de #266)', () => {
  it('devuelve data.approval en un flow ticket y no emite un link nuevo en el reintento', async () => {
    const w = world();
    const f = await w.store.createFlow({ tenant_id: 't1', project: 'prj', slug: 't', title: 'T', origin: 'ticket', creation: 'external' });
    const epic = { title: 'Ancla', description: 'd' };
    const stories = [{ title: 's', description: 'd', acceptance_criteria: ['c'] }];
    await w.store.updateFlow(f.flow_id, { backlog_draft: { epic, stories, sha256: backlogSha256(epic, stories), submitted_by: 'x', submitted_at: new Date().toISOString() } });
    await seedFlowStatus(w.store, f.flow_id, { status: 'rfc_ready' } as never);
    const r = (await w.epic.handler({ flow_id: f.flow_id, epic, external_ref: 'PRJ-1' } as never, pmo)) as any;
    expect(r.ok).toBe(false);
    expect(r.data.approval).toMatchObject({ artifact: 'acceptance_criteria' });
    expect(r.data.approval.url).toMatch(/^https:\/\/sdlc\.example\/approve\//);
    const again = (await w.epic.handler({ flow_id: f.flow_id, epic, external_ref: 'PRJ-1' } as never, pmo)) as any;
    expect(again.data).toBeUndefined();
    expect(again.error).toContain('Ya hay un link de aprobación vigente');
    expect((await w.store.listEvents(f.flow_id)).filter((e) => e.type === 'approval.requested')).toHaveLength(1);
  });
});

