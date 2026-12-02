/**
 * Historia 9 (#268): bloqueos y cambios del ticket al tomar una historia, `sync_ticket_spec` y la
 * descripción del ticket en el contexto de implementación. Seams: las tools con el adapter real de
 * Jira y un `fetch` falso (nada le pega a Jira real).
 */
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import { Catalog } from '@sdlc/catalog';
import type { Flow } from '@sdlc/core';
import { InMemoryFlowStore } from '../src/state/index.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { ProcessConfig } from '../src/integrations/types.js';
import { JiraSettings, JiraTaskSystemAdapter } from '../src/adapters/jira-task-system.js';
import type { TaskSystemProvider } from '../src/adapters/task-system-provider.js';
import { singleDocStore, PrimaryDocStoreUnavailableError, type DocStoreProvider } from '../src/adapters/doc-store-provider.js';
import { makeStartFlowTool } from '../src/mcp/tools/start-flow.js';
import { makeCreateStoriesTool } from '../src/mcp/tools/create-stories.js';
import { makeClaimStoryTool } from '../src/mcp/tools/claim-story.js';
import { makeReportProgressTool } from '../src/mcp/tools/report-progress.js';
import { makeGetImplementationContextTool } from '../src/mcp/tools/get-implementation-context.js';
import { makeSyncTicketSpecTool } from '../src/mcp/tools/sync-ticket-spec.js';
import { buildToolRegistry } from '../src/mcp/tools/index.js';
import { approvalPolicyFrom } from '../src/approvals/policy.js';
import * as claimMod from '../src/shaping/claim-metrics.js';
import { InMemoryTaskSystemAdapter } from '../src/adapters/in-memory-task-system.js';
import { ConfigBackedTaskSystemProvider } from '../src/adapters/task-system-provider.js';
import { seedFlowStatus } from './helpers/flow-status.js';
import { testCtx } from './helpers/tenant-ctx.js';

vi.mock('../src/shaping/claim-metrics.js', async (orig) => {
  const real = await orig<typeof import('../src/shaping/claim-metrics.js')>();
  return { ...real, countClaimRejection: vi.fn() };
});

const BO = 'https://github.com/org/backoffice';
const APP = 'https://github.com/org/app';
const pm: TenantCtx = testCtx({ tenantId: 't1', userId: 'pm@x.com', roles: ['product-manager'], workspaces: ['prj'] });
const dev: TenantCtx = testCtx({ tenantId: 't1', userId: 'dev@x.com', roles: ['developer'], workspaces: ['prj'] });

const doc = (md: string) => ({
  type: 'doc',
  version: 1,
  content: md.split('\n').flatMap((line) => {
    if (line.startsWith('## ')) return [{ type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: line.slice(3) }] }];
    if (line.startsWith('- ')) {
      return [{ type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: line.slice(2) }] }] }] }];
    }
    return line ? [{ type: 'paragraph', content: [{ type: 'text', text: line }] }] : [];
  }),
});
const body = (...criteria: string[]) => `## Alcance\nApagar la luz.\n\n## Criterios de aceptación\n${criteria.map((c) => `- ${c}`).join('\n')}`;

interface Spec {
  md?: string;
  components?: string[];
  parent?: string;
  subtasks?: string[];
  blockedBy?: Array<{ key: string; done?: boolean }>;
}
function issue(key: string, s: Spec = {}) {
  return {
    key,
    fields: {
      summary: `Título ${key}`,
      description: doc(s.md ?? body('Criterio de ' + key)),
      status: { name: 'To Do', statusCategory: { key: 'new' } },
      components: (s.components ?? []).map((name) => ({ name })),
      issuelinks: (s.blockedBy ?? []).map((l) => ({
        type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
        inwardIssue: { key: l.key, fields: { status: { statusCategory: { key: l.done ? 'done' : 'new' } } } },
      })),
      subtasks: (s.subtasks ?? []).map((k) => ({ key: k })),
      ...(s.parent ? { parent: { key: s.parent } } : {}),
      issuetype: { name: s.parent ? 'Subtask' : 'Story', subtask: Boolean(s.parent) },
      project: { key: 'PRJ' },
      labels: [],
    },
  };
}

class FakeJira {
  issues = new Map<string, ReturnType<typeof issue>>();
  calls: string[] = [];
  down = false;
  set(key: string, s: Spec = {}) {
    this.issues.set(key, issue(key, s));
  }
  install() {
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      this.calls.push(`${init.method ?? 'GET'} ${url}`);
      if (this.down) return new Response('{}', { status: 503 });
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
      component_map: { Backoffice: { repo: BO, base_branch: 'develop' }, App: { repo: APP, base_branch: 'main' } },
    },
  },
  process: ProcessConfig.parse({ flow_origins: ['ticket', 'standard'] }),
};

async function world() {
  const catalog = await Catalog.load(resolve(__dirname, '../../../packages/catalog'));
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
  const docDeps = { taskSystemProvider: provider, docStoreProvider: docs, approvals: policy };
  return {
    store,
    jira,
    provider,
    integrations,
    catalog,
    start: makeStartFlowTool(store, integrations, docDeps),
    stories: makeCreateStoriesTool(store, provider, policy, integrations),
    claim: makeClaimStoryTool(store, provider, catalog, undefined, undefined, integrations),
    report: makeReportProgressTool(store, provider),
    context: makeGetImplementationContextTool(store, catalog, { taskSystemProvider: provider, integrations }),
    sync: makeSyncTicketSpecTool(store, { ...docDeps, integrations }),
  };
}
type W = Awaited<ReturnType<typeof world>>;

afterEach(() => vi.unstubAllGlobals());
beforeEach(() => vi.mocked(claimMod.countClaimRejection).mockClear());

const rejectedReasons = () => vi.mocked(claimMod.countClaimRejection).mock.calls.map((c) => c[0]);

describe('claim_story en un flow ticket', () => {
  let w: W;
  let flow: Flow;
  const approve = async () => {
    const f = (await w.store.getFlow(flow.flow_id))!;
    await w.store.recordApproval({
      tenant_id: 't1',
      flow_id: f.flow_id,
      artifact: 'acceptance_criteria',
      sha256: f.backlog_draft!.sha256,
      approved_by: 'pm@x.com',
      approver_roles: ['product-manager'],
      self_signed: false,
    });
  };
  const claim = (key: string, ctx: TenantCtx = dev) =>
    w.claim.handler({ story_id: `${flow.flow_id}::${key}`, developer_id: ctx.userId } as never, ctx) as Promise<any>;
  const open = async (anchor: Spec = {}, t102: Spec = {}, t103: Spec = {}) => {
    w = await world();
    w.jira.set('PRJ-101', { md: body('El operador apaga la luz', 'El usuario ve el estado'), subtasks: ['PRJ-102', 'PRJ-103'], ...anchor });
    w.jira.set('PRJ-102', { parent: 'PRJ-101', components: ['Backoffice'], md: body('Propio del backoffice'), ...t102 });
    w.jira.set('PRJ-103', { parent: 'PRJ-101', components: ['App'], md: 'Sin criterios propios', ...t103 });
    const r = (await w.start.handler({ project: 'prj', title: 'Apagar la luz', external_ref: 'PRJ-101' } as never, pm)) as any;
    expect(r.ok, JSON.stringify(r)).toBe(true);
    flow = (await w.store.getFlow(r.data.flow_id))!;
    await approve();
    const reg = (await w.stories.handler({ flow_id: flow.flow_id, from_draft: true } as never, pm)) as any;
    expect(reg.ok, JSON.stringify(reg)).toBe(true);
  };

  it('sin cambios ni bloqueos toma la historia con una sola lectura en lote y devuelve la descripción del ancla y del ticket', async () => {
    await open();
    w.jira.calls.length = 0;
    const r = await claim('PRJ-102');
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(w.jira.calls).toHaveLength(1);
    expect(r.data.ticket_spec.anchor.external_id).toBe('PRJ-101');
    expect(r.data.ticket_spec.anchor.description_markdown).toContain('Apagar la luz');
    expect(r.data.ticket_spec.ticket.external_id).toBe('PRJ-102');
    expect(r.data.ticket_spec.ticket.description_markdown).toContain('Propio del backoffice');
    expect(r.data.story.status).toBe('claimed');
    expect(rejectedReasons()).toEqual([]);
    // El cuerpo no se guarda en el server: ni en las historias ni en los eventos.
    const persisted = JSON.stringify([await w.store.listStoriesByFlow(flow.flow_id), await w.store.listEvents(flow.flow_id)]);
    expect(persisted).not.toContain('Alcance');
  });

  it('cambió la descripción del ancla: invalida la aprobación, deja spec.changed y pide sync_ticket_spec', async () => {
    await open();
    w.jira.set('PRJ-101', { md: body('Otro criterio del ancla'), subtasks: ['PRJ-102', 'PRJ-103'] });
    const r = await claim('PRJ-102');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('sync_ticket_spec');
    expect(r.error).toContain('PRJ-101');
    const approvals = await w.store.listApprovals(flow.flow_id);
    expect(approvals.map((a) => a.invalidated_reason)).toEqual(['content_changed']);
    const ev = (await w.store.listEvents(flow.flow_id)).filter((e) => e.type === 'spec.changed');
    expect(ev).toHaveLength(1);
    expect(ev[0]!.payload).toMatchObject({ external_id: 'PRJ-101' });
    expect((await w.store.getStory(`${flow.flow_id}::PRJ-102`))!.status).toBe('created');
    expect(rejectedReasons()).toEqual(['spec_changed']);
  });

  it('cambió la descripción del ticket de la historia: mismo rechazo, nombrando el ticket', async () => {
    await open();
    w.jira.set('PRJ-102', { parent: 'PRJ-101', components: ['Backoffice'], md: body('Cambiado en Jira') });
    const r = await claim('PRJ-102');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('PRJ-102');
    expect(r.error).toContain('sync_ticket_spec');
    expect(rejectedReasons()).toEqual(['spec_changed']);
    // El otro ticket no cambió pero la aprobación ya no vale: tampoco se toma hasta confirmar de nuevo.
    const other = await claim('PRJ-103');
    expect(other.ok).toBe(false);
    expect(other.error).toContain('aprobación vigente');
  });

  it('una historia created que ya no está en el ticket se rechaza nombrándola y sugiriendo discard_story', async () => {
    await open();
    w.jira.set('PRJ-101', { md: body('El operador apaga la luz', 'El usuario ve el estado'), subtasks: ['PRJ-103'] });
    const r = await claim('PRJ-102');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('PRJ-102');
    expect(r.error).toContain('discard_story');
    expect((await w.store.getStory(`${flow.flow_id}::PRJ-102`))!.status).toBe('created');
    expect(rejectedReasons()).toEqual([]);
    expect((await claim('PRJ-103')).ok).toBe(true);
  });

  it('reintentos de claim sin sync sobre el mismo cambio cuentan spec.changed y la métrica una sola vez por sha', async () => {
    await open();
    w.jira.set('PRJ-101', { md: body('Otro criterio del ancla'), subtasks: ['PRJ-102', 'PRJ-103'] });
    for (let i = 0; i < 3; i++) expect((await claim('PRJ-102')).ok).toBe(false);
    expect((await w.store.listEvents(flow.flow_id)).filter((e) => e.type === 'spec.changed')).toHaveLength(1);
    expect(rejectedReasons()).toEqual(['spec_changed']);
    // Un cambio nuevo (otro sha) sí cuenta.
    w.jira.set('PRJ-101', { md: body('Otro más'), subtasks: ['PRJ-102', 'PRJ-103'] });
    expect((await claim('PRJ-102')).ok).toBe(false);
    expect((await w.store.listEvents(flow.flow_id)).filter((e) => e.type === 'spec.changed')).toHaveLength(2);
    expect(rejectedReasons()).toEqual(['spec_changed', 'spec_changed']);
  });

  it('el ancla con puntos PROPUESTO rechaza con la cantidad y el texto de cada uno', async () => {
    await open({ md: `${body('El operador apaga la luz')}\n\n## Puntos abiertos\n- PROPUESTO: apagar a las 22 h\n- PROPUESTO: avisar por mail` });
    const r = await claim('PRJ-102');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('2 punto(s)');
    expect(r.error).toContain('apagar a las 22 h');
    expect(r.error).toContain('avisar por mail');
    expect(rejectedReasons()).toEqual(['pending_marker']);
    expect((await w.store.getStory(`${flow.flow_id}::PRJ-102`))!.status).toBe('created');
  });

  it('un "is blocked by" hacia un ticket que no está done rechaza con la clave; con el bloqueo done, toma', async () => {
    await open({}, {}, { blockedBy: [{ key: 'PRJ-102' }] });
    const r = await claim('PRJ-103');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('PRJ-102');
    expect(r.error).toContain('bloqueada');
    expect(rejectedReasons()).toEqual(['blocked_by']);
    w.jira.set('PRJ-103', { parent: 'PRJ-101', components: ['App'], md: 'Sin criterios propios', blockedBy: [{ key: 'PRJ-102', done: true }] });
    const ok = await claim('PRJ-103');
    expect(ok.ok, JSON.stringify(ok)).toBe(true);
  });

  it('Jira caído: rechaza sin cambiar nada; una historia ya tomada sigue sin leer Jira', async () => {
    await open();
    const first = await claim('PRJ-102');
    expect(first.ok).toBe(true);
    w.jira.down = true;
    w.jira.calls.length = 0;
    const eventsBefore = (await w.store.listEvents(flow.flow_id)).length;
    const r = await claim('PRJ-103');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('No se tomó la historia PRJ-103');
    expect(r.error).toContain('No se cambió nada');
    expect(r.error).toContain('reintentá');
    expect((await w.store.getStory(`${flow.flow_id}::PRJ-103`))!.status).toBe('created');
    expect((await w.store.listEvents(flow.flow_id)).length).toBe(eventsBefore);
    expect(rejectedReasons()).toEqual([]);

    // La historia ya tomada: report_progress no depende de Jira; el re-claim y el contexto no se cortan.
    w.jira.calls.length = 0;
    const progress = (await w.report.handler({ story_id: `${flow.flow_id}::PRJ-102`, status: 'in_progress' } as never, dev)) as any;
    expect(progress.ok, JSON.stringify(progress)).toBe(true);
    expect(w.jira.calls).toEqual([]);
    const again = await claim('PRJ-102');
    expect(again.ok).toBe(true);
    expect(again.data.idempotent).toBe(true);
    expect(again.data.ticket_spec_error).toContain('Jira');
    const ctx = (await w.context.handler({ story_id: `${flow.flow_id}::PRJ-102` } as never, dev)) as any;
    expect(ctx.ok).toBe(true);
    expect(ctx.data.ticket_spec_error).toContain('Jira');
  });

  it('get_implementation_context devuelve la descripción del ancla y del ticket en lugar del extracto del RFC', async () => {
    await open();
    await claim('PRJ-102');
    const ctx = (await w.context.handler({ story_id: `${flow.flow_id}::PRJ-102`, rfc_markdown: '## Design\nalgo\n' } as never, dev)) as any;
    expect(ctx.ok, JSON.stringify(ctx)).toBe(true);
    expect(ctx.data.rfc_excerpt).toBeNull();
    expect(ctx.data.ticket_spec.anchor.description_markdown).toContain('Apagar la luz');
    expect(ctx.data.ticket_spec.ticket.description_markdown).toContain('Propio del backoffice');
  });

  describe('sync_ticket_spec', () => {
    it('rearma el borrador con el sha nuevo, devuelve un link nuevo y sólo cambia las historias en created; el claim retoma la confirmación', async () => {
      await open();
      expect((await claim('PRJ-102')).ok).toBe(true);
      const before = (await w.store.getFlow(flow.flow_id))!;
      w.jira.set('PRJ-101', { md: body('Criterio nuevo del ancla'), subtasks: ['PRJ-102', 'PRJ-103'] });
      w.jira.set('PRJ-103', { parent: 'PRJ-101', components: ['App'], md: body('Ahora propio de la app') });
      expect((await claim('PRJ-103')).ok).toBe(false);

      const r = (await w.sync.handler({ flow_id: flow.flow_id } as never, pm)) as any;
      expect(r.ok, JSON.stringify(r)).toBe(true);
      expect(r.data.changed).toBe(true);
      expect(r.data.backlog.sha256).not.toBe(before.backlog_draft!.sha256);
      expect(r.data.backlog.approval.url).toContain('https://sdlc.example');
      expect(r.data.stories_updated).toEqual(['PRJ-103']);
      const after = (await w.store.getFlow(flow.flow_id))!;
      expect(after.spec_ref!.sha256).not.toBe(before.spec_ref!.sha256);
      const s103 = (await w.store.getStory(`${flow.flow_id}::PRJ-103`))!;
      expect(s103.acceptance_criteria).toEqual(['Ahora propio de la app']);
      expect(s103.criteria_confirmed_by).toBeUndefined();
      // La tomada no se toca.
      const s102 = (await w.store.getStory(`${flow.flow_id}::PRJ-102`))!;
      expect(s102.status).toBe('claimed');
      expect(s102.acceptance_criteria).toEqual(['Propio del backoffice']);

      // Sin la aprobación nueva no se toma; con ella sí, y la historia retoma quién confirmó.
      const sinAprobar = await claim('PRJ-103');
      expect(sinAprobar.ok).toBe(false);
      expect(sinAprobar.error).toContain('aprobación vigente');
      await approve();
      const ok = await claim('PRJ-103');
      expect(ok.ok, JSON.stringify(ok)).toBe(true);
      expect((await w.store.getStory(`${flow.flow_id}::PRJ-103`))!.criteria_confirmed_by).toBe('pm@x.com');
    });

    it('una historia tomada que dejó de estar en el ticket se informa y no se toca', async () => {
      await open();
      expect((await claim('PRJ-102')).ok).toBe(true);
      w.jira.set('PRJ-101', { md: body('Cambió el ancla'), subtasks: ['PRJ-103'] });
      const r = (await w.sync.handler({ flow_id: flow.flow_id } as never, pm)) as any;
      expect(r.ok, JSON.stringify(r)).toBe(true);
      expect(r.data.removed_from_ticket.taken).toEqual(['PRJ-102']);
      expect(r.next_actions.join(' ')).toContain('discard_story');
      expect((await w.store.getStory(`${flow.flow_id}::PRJ-102`))!.status).toBe('claimed');
    });

    it('si el destino de documentos falla, la aprobación anterior queda invalidada y el claim no pasa con el contenido viejo', async () => {
      await open();
      w.jira.set('PRJ-101', { md: body('Criterio nuevo del ancla'), subtasks: ['PRJ-102', 'PRJ-103'] });
      const failing = makeSyncTicketSpecTool(w.store, {
        taskSystemProvider: w.provider,
        docStoreProvider: {
          resolve: async () => {
            throw new PrimaryDocStoreUnavailableError('google-drive', new Error('drive caído'));
          },
        },
        approvals: approvalPolicyFrom([], { publicUrl: 'https://sdlc.example' }),
        integrations: w.integrations,
      });
      const r = (await failing.handler({ flow_id: flow.flow_id } as never, pm)) as any;
      expect(r.ok).toBe(false);
      expect((await w.store.listApprovals(flow.flow_id)).every((a) => a.invalidated_reason === 'content_changed')).toBe(true);
      const c = await claim('PRJ-102');
      expect(c.ok).toBe(false);
      expect((await w.store.getStory(`${flow.flow_id}::PRJ-102`))!.status).toBe('created');
    });

    it('sin cambios no rearma nada; Jira caído no cambia nada; sólo roles de producto y sólo flows ticket', async () => {
      await open();
      const same = (await w.sync.handler({ flow_id: flow.flow_id } as never, pm)) as any;
      expect(same.ok).toBe(true);
      expect(same.data.changed).toBe(false);
      w.jira.set('PRJ-101', { md: body('Cambió'), subtasks: ['PRJ-102', 'PRJ-103'] });
      w.jira.down = true;
      const sha = (await w.store.getFlow(flow.flow_id))!.backlog_draft!.sha256;
      const down = (await w.sync.handler({ flow_id: flow.flow_id } as never, pm)) as any;
      expect(down.ok).toBe(false);
      expect(down.error).toContain('No se cambió nada');
      expect((await w.store.getFlow(flow.flow_id))!.backlog_draft!.sha256).toBe(sha);
      expect(((await w.sync.handler({ flow_id: flow.flow_id } as never, dev)) as any).ok).toBe(false);
      const std = await w.store.createFlow({ tenant_id: 't1', project: 'prj', slug: 'std', title: 'Estándar', initiative_type: 'feature' });
      const notTicket = (await w.sync.handler({ flow_id: std.flow_id } as never, pm)) as any;
      expect(notTicket.ok).toBe(false);
      expect(notTicket.error).toContain('origen ticket');
    });
  });
});

describe('regresión: claim_story en un flow estándar', () => {
  it('se comporta como antes: no lee Jira ni la config, no suma campos', async () => {
    const catalog = await Catalog.load(resolve(__dirname, '../../../packages/catalog'));
    const store = new InMemoryFlowStore();
    const taskSystem = new InMemoryTaskSystemAdapter();
    const provider = new ConfigBackedTaskSystemProvider({ configStore: new InMemoryIntegrationConfigStore(), inMemory: taskSystem });
    const integrations = new InMemoryIntegrationConfigStore();
    const getCfg = vi.spyOn(integrations, 'getTaskSystemConfig');
    const jira = new FakeJira();
    jira.install();
    const registry = buildToolRegistry({ catalog, store, taskSystemProvider: provider, integrationConfig: integrations });
    const f = await store.createFlow({ tenant_id: 't1', project: 'demo', slug: 'std', title: 'Std' });
    await seedFlowStatus(store, f.flow_id, { status: 'backlog_ready', current_phase: 'implementation' });
    const epic = await taskSystem.createEpic({ project_key: 'demo', title: 'E', description: 'x' }, dev);
    const ref = await taskSystem.createStory({ project_key: 'demo', epic_id: epic.external_id, title: 'S', description: 'd', acceptance_criteria: ['a'] }, dev);
    await store.createStory({ flow_id: f.flow_id, external_id: ref.external_id, external_url: ref.url, title: 'S', acceptance_criteria: ['a'] });
    const ctx = testCtx({ tenantId: 't1', userId: 'alice', roles: ['developer'], workspaces: ['demo'] });
    const out = (await registry.get('claim_story')!.handler({ story_id: `${f.flow_id}::${ref.external_id}`, developer_id: 'alice' } as never, ctx)) as any;
    expect(out.ok, JSON.stringify(out)).toBe(true);
    expect(out.data.story.status).toBe('claimed');
    expect(out.data).not.toHaveProperty('ticket_spec');
    expect(out.next_actions).toEqual(['report_progress({status:"in_progress"})']);
    expect(getCfg).not.toHaveBeenCalled();
    expect(jira.calls).toEqual([]);
    expect(registry.get('sync_ticket_spec')).toBeDefined();
  });
});
