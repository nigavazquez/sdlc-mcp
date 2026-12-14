import { describe, expect, it, vi } from 'vitest';
import type { TaskItem, TaskLink, TaskSystemAdapter, TenantCtx } from '@sdlc/adapters-contracts';
import { FlowStatus, ownerRolesFor, trackForFlow } from '@sdlc/core';
import { InMemoryFlowStore } from '../src/state/index.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { ProcessConfig, type IntegrationConfig } from '../src/integrations/types.js';
import { makeStartFlowTool } from '../src/mcp/tools/start-flow.js';
import { singleDocStore, type DocStoreProvider } from '../src/adapters/doc-store-provider.js';
import type { TaskSystemProvider } from '../src/adapters/task-system-provider.js';
import { approvalPolicyFrom } from '../src/approvals/policy.js';
import { JiraUnavailableError } from '../src/adapters/jira-task-system.js';
import { buildTicketDraft } from '../src/shaping/ticket-draft.js';
import { criteriaOf, pendingOf, validateExternalSpec } from '../src/validation/external-spec.js';
import { testCtx } from './helpers/tenant-ctx.js';

const ANCHOR_MD = `## Alcance
Apagar la luz desde el backoffice y la app.

## Criterios de aceptación
- El operador apaga la luz desde el backoffice
- El usuario ve el estado en la app
`;

function item(key: string, over: Partial<TaskItem> = {}): TaskItem {
  const md = over.description_markdown ?? '';
  return {
    external_id: key,
    url: `https://empresa.atlassian.net/browse/${key}`,
    title: `Título ${key}`,
    description: md,
    description_markdown: md,
    description_sha256: `sha-${key}`,
    status: 'To Do',
    status_category: 'todo',
    type: 'task',
    labels: [],
    project_key: 'PRJ',
    components: [],
    links: [],
    children: [],
    ...over,
  };
}

const blockedBy = (target: string, cat: TaskLink['target_status_category'] = 'todo'): TaskLink => ({
  type: 'Blocks',
  label: 'is blocked by',
  direction: 'inward',
  target,
  target_status_category: cat,
});
const relates = (target: string, cat: TaskLink['target_status_category'] = 'todo'): TaskLink => ({
  type: 'Relates',
  label: 'relates to',
  direction: 'outward',
  target,
  target_status_category: cat,
});

/** Jira de mentira: sólo lectura, cuenta las llamadas y puede caerse. */
function fakeJira(items: TaskItem[], opts: { down?: boolean | number } = {}) {
  const byKey = new Map(items.map((i) => [i.external_id, i]));
  const calls: string[][] = [];
  const unsupported = () => Promise.reject(new Error('no soportado'));
  const adapter: TaskSystemAdapter = {
    kind: 'jira',
    capabilities: new Set(['read']),
    createEpic: unsupported,
    createStory: unsupported,
    createSubtask: unsupported,
    linkChildToParent: unsupported,
    transition: unsupported,
    annotate: unsupported,
    search: async () => [],
    getItem: async (id) => {
      const i = byKey.get(id);
      if (!i) throw new Error('404');
      return i;
    },
    getItems: async (ids) => {
      calls.push(ids);
      if (opts.down) throw new JiraUnavailableError(typeof opts.down === 'number' ? opts.down : 503, ids[0] ?? '?');
      return ids.flatMap((id) => (byKey.has(id) ? [byKey.get(id)!] : []));
    },
  };
  const provider: TaskSystemProvider = { resolve: async () => adapter };
  return { provider, calls };
}

const jiraCfg = {
  kind: 'jira',
  secret_ref: 'aws-sm://jira',
  settings: {
    site: 'empresa.atlassian.net',
    project_key: 'PRJ',
    component_map: {
      Backoffice: { repo: 'https://github.com/org/backoffice', base_branch: 'develop' },
      App: { repo: 'https://github.com/org/app', base_branch: 'main' },
    },
  },
};

function setup(items: TaskItem[], over: { process?: Record<string, unknown> | null; down?: boolean | number; cfg?: IntegrationConfig } = {}) {
  const store = new InMemoryFlowStore();
  const integrations = new InMemoryIntegrationConfigStore();
  integrations.seed(
    't1',
    'prj',
    over.cfg ?? {
      task_system: jiraCfg,
      ...(over.process === null ? {} : { process: ProcessConfig.parse({ flow_origins: ['ticket', 'standard'], ...(over.process ?? {}) }) }),
    },
  );
  const jira = fakeJira(items, over.down ? { down: over.down } : {});
  const publish = vi.fn(async () => ({ id: 'doc-1', url: 'https://docs.example/backlog' }));
  const docs: DocStoreProvider = {
    resolve: async () => singleDocStore({ kind: 'google-drive', publish, fetch: async () => ({ markdown: '', version: '1' }) } as never),
  };
  const tool = makeStartFlowTool(store, integrations, {
    taskSystemProvider: jira.provider,
    docStoreProvider: docs,
    approvals: approvalPolicyFrom([], { publicUrl: 'https://sdlc.example' }),
  });
  return { store, tool, jira, publish };
}

const pm: TenantCtx = testCtx({ tenantId: 't1', userId: 'pm@x.com', roles: ['product-manager'], workspaces: ['prj'] });
const dev: TenantCtx = testCtx({ tenantId: 't1', userId: 'dev@x.com', roles: ['developer'], workspaces: ['prj'] });
const start = (tool: ReturnType<typeof setup>['tool'], extra: Record<string, unknown> = {}, ctx = pm) =>
  tool.handler({ project: 'prj', title: 'Apagar la luz', external_ref: 'PRJ-101', ...extra } as never, ctx) as Promise<any>;

const anchorWithSubs = () => [
  item('PRJ-101', { type: 'story', description_markdown: ANCHOR_MD, children: ['PRJ-102', 'PRJ-103'] }),
  item('PRJ-102', {
    type: 'subtask',
    components: ['Backoffice'],
    description_markdown: '## Criterios de aceptación\n- Propio del backoffice\n',
  }),
  item('PRJ-103', { type: 'subtask', components: ['App'], links: [blockedBy('PRJ-102')], description_markdown: 'Sin criterios propios' }),
];

describe('start_flow con external_ref: ancla con subtareas', () => {
  it('deja el flow en spec_ready, shaping y external-spec, con un componente por repo y una historia por subtarea', async () => {
    const { tool, store, publish } = setup(anchorWithSubs());
    const r = await start(tool);
    expect(r.ok).toBe(true);
    const flow = await store.getFlow(r.data.flow_id);
    expect(flow).toMatchObject({
      status: 'spec_ready',
      current_phase: 'shaping',
      origin: 'ticket',
      creation: 'external',
      epic_external_id: 'PRJ-101',
      spec_ref: { external_id: 'PRJ-101', sha256: 'sha-PRJ-101', pending_count: 0 },
    });
    expect(trackForFlow(flow!)).toBe('external-spec');
    expect(flow!.components).toEqual([
      { name: 'Backoffice', kind: 'app', repo: 'https://github.com/org/backoffice', base_branch: 'develop' },
      { name: 'App', kind: 'app', repo: 'https://github.com/org/app', base_branch: 'main' },
    ]);
    const [s1, s2] = flow!.backlog_draft!.stories;
    expect(s1).toMatchObject({
      external_ref: 'PRJ-102',
      component: 'Backoffice',
      acceptance_criteria: ['Propio del backoffice'],
    });
    expect(s1!.criteria_inherited).toBeUndefined();
    expect(s2).toMatchObject({
      external_ref: 'PRJ-103',
      component: 'App',
      blocked_by: ['PRJ-102'],
      criteria_inherited: true,
      acceptance_criteria: ['El operador apaga la luz desde el backoffice', 'El usuario ve el estado en la app'],
    });
    // Link de aprobación del Backlog en la respuesta, y documento publicado.
    expect(r.data.backlog.approval.url).toMatch(/^https:\/\/sdlc\.example\/approve\//);
    expect(r.data.backlog.doc_url).toBe('https://docs.example/backlog');
    expect(publish).toHaveBeenCalledTimes(1);
    // La épica es el ancla: el flow ticket no sugiere create_epic.
    expect(JSON.stringify(r.next_actions)).not.toContain('create_epic');
    const events = (await store.listEvents(flow!.flow_id)).map((e) => e.type);
    expect(events).toEqual(expect.arrayContaining(['flow.started', 'spec.registered', 'backlog.draft.submitted', 'approval.requested']));
  });

  it('con component_field el flow resuelve el repo por component_map', async () => {
    const cfg = {
      task_system: { ...jiraCfg, settings: { ...jiraCfg.settings, component_field: 'customfield_10334' } },
      process: ProcessConfig.parse({ flow_origins: ['ticket', 'standard'] }),
    };
    const { tool, store } = setup(anchorWithSubs(), { cfg });
    const r = await start(tool);
    expect(r.ok).toBe(true);
    const [flow] = await store.listFlows('t1');
    expect(flow!.components.map((c) => c.repo)).toEqual(['https://github.com/org/backoffice', 'https://github.com/org/app']);
  });

  it('lee el ancla y después sus hijos en una segunda llamada', async () => {
    const { tool, jira } = setup(anchorWithSubs());
    await start(tool);
    expect(jira.calls).toEqual([['PRJ-101'], ['PRJ-102', 'PRJ-103']]);
  });

  it('los criterios heredados quedan marcados en el documento del Backlog', async () => {
    const { tool, publish } = setup(anchorWithSubs());
    await start(tool);
    const calls = publish.mock.calls as unknown as Array<[{ markdown: string }]>;
    expect(calls[0]![0].markdown).toContain('Ticket: `PRJ-103`');
    expect(calls[0]![0].markdown).toContain('heredados del ancla');
  });
});

describe('start_flow con external_ref: rechazos', () => {
  it('el mensaje de "no tiene Component" nombra el campo configurado', async () => {
    const cfg = {
      task_system: { ...jiraCfg, settings: { ...jiraCfg.settings, component_field: 'customfield_10334' } },
      process: ProcessConfig.parse({ flow_origins: ['ticket', 'standard'] }),
    };
    const items = [
      item('PRJ-101', { type: 'story', description_markdown: ANCHOR_MD, children: ['PRJ-102'] }),
      item('PRJ-102', { type: 'subtask', components: [] }),
    ];
    const { tool } = setup(items, { cfg });
    const r = await start(tool);
    expect(r.ok).toBe(false);
    expect(r.error).toContain('PRJ-102: no tiene Component (campo customfield_10334)');
  });

  it('sin Component, con uno desconocido o con más de uno: no crea el flow y lista cada ticket', async () => {
    const items = [
      item('PRJ-101', { type: 'story', description_markdown: ANCHOR_MD, children: ['PRJ-102', 'PRJ-103', 'PRJ-104', 'PRJ-105'] }),
      item('PRJ-102', { type: 'subtask', components: [] }),
      item('PRJ-103', { type: 'subtask', components: ['Otro'] }),
      item('PRJ-104', { type: 'subtask', components: ['App', 'Backoffice'] }),
      item('PRJ-105', { type: 'subtask', components: ['App'] }),
    ];
    const { tool, store } = setup(items);
    const r = await start(tool);
    expect(r.ok).toBe(false);
    expect(r.error).toContain('PRJ-102: no tiene Component');
    expect(r.error).not.toContain('campo customfield');
    expect(r.error).toContain('PRJ-103: el Component "Otro" no está en component_map');
    expect(r.error).toContain('PRJ-104: tiene 2 Components');
    expect(r.error).not.toContain('PRJ-105');
    expect(await store.listFlows('t1')).toEqual([]);
  });

  it('un ancla de otro proyecto se rechaza diciendo qué corregir', async () => {
    const { tool, store } = setup([item('PRJ-101', { project_key: 'OTRO', description_markdown: ANCHOR_MD, components: ['App'] })]);
    const r = await start(tool);
    expect(r.ok).toBe(false);
    expect(r.error).toContain('PRJ-101: es del proyecto OTRO');
    expect(await store.listFlows('t1')).toEqual([]);
  });

  it('un ancla sin alcance o sin criterios se rechaza diciendo qué sección agregar', async () => {
    const { tool } = setup([item('PRJ-101', { description_markdown: 'Sólo texto', components: ['App'] })]);
    const r = await start(tool);
    expect(r.ok).toBe(false);
    expect(r.error).toContain('"Alcance"');
    expect(r.error).toContain('"Criterios de aceptación"');
  });

  it('un ancla que ya es ancla de un flow vivo se rechaza; abortado el primero, se puede reabrir', async () => {
    const { tool, store } = setup(anchorWithSubs());
    const first = await start(tool);
    expect(first.ok).toBe(true);
    const again = await start(tool, { title: 'Otro intento' });
    expect(again.ok).toBe(false);
    expect(again.error).toContain('ya es el ancla');
    await store.updateFlowStatus(first.data.flow_id, { status: 'aborted' }, []);
    const reopened = await start(tool, { title: 'Otro intento' });
    expect(reopened.ok).toBe(true);
  });

  it('con Jira caído no crea nada y dice que se reintente', async () => {
    const { tool, store } = setup(anchorWithSubs(), { down: true });
    const r = await start(tool);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/reintent/i);
    expect(await store.listFlows('t1')).toEqual([]);
  });

  it('un ancla que no existe en Jira se rechaza', async () => {
    const { tool } = setup([]);
    const r = await start(tool);
    expect(r.ok).toBe(false);
    expect(r.error).toContain('no existe');
  });

  it('una subtarea que no se pudo leer rechaza el flow entero', async () => {
    const items = anchorWithSubs().filter((i) => i.external_id !== 'PRJ-103');
    const { tool } = setup(items);
    const r = await start(tool);
    expect(r.ok).toBe(false);
    expect(r.error).toContain('PRJ-103: no se pudo leer');
  });

  it('un workspace sin ticket en flow_origins lo rechaza', async () => {
    const { tool, store } = setup(anchorWithSubs(), { process: { flow_origins: ['standard'] } });
    const r = await start(tool);
    expect(r.ok).toBe(false);
    expect(r.error).toContain('process.flow_origins');
    expect(await store.listFlows('t1')).toEqual([]);
  });

  it('sin process configurado (comportamiento de hoy) también rechaza external_ref', async () => {
    const { tool } = setup(anchorWithSubs(), { process: null });
    const r = await start(tool);
    expect(r.ok).toBe(false);
  });

  it('un workspace sólo-ticket exige el ancla en el flow estándar', async () => {
    const { tool } = setup(anchorWithSubs(), { process: { flow_origins: ['ticket'], default_origin: 'ticket' } });
    const r = await tool.handler({ project: 'prj', title: 'Flow sin ancla', initiative_type: 'feature' } as never, pm);
    expect(r.ok).toBe(false);
    expect((r as any).error).toContain('external_ref');
  });

  it('creation managed se rechaza con Jira, también con external_ref', async () => {
    const { tool } = setup(anchorWithSubs(), { process: { creation: { default: 'external', allow_override: true } } });
    const r = await start(tool, { creation: 'managed' });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('managed');
  });

  it('un developer no abre un flow desde un ticket', async () => {
    const { tool } = setup(anchorWithSubs());
    const r = await start(tool, {}, dev);
    expect(r.ok).toBe(false);
  });
});

describe('start_flow con external_ref: sin subtareas', () => {
  const items = (links: TaskLink[]) => [
    item('PRJ-101', { type: 'story', components: ['App'], description_markdown: ANCHOR_MD, links }),
    item('PRJ-110', { components: ['Backoffice'], description_markdown: '## Criterios de aceptación\n- Del enlazado\n' }),
    item('PRJ-111', { components: ['Backoffice'], status_category: 'done' }),
    item('PRJ-112', { components: ['Backoffice'] }),
  ];

  it('el trabajo es el ancla más sus links; un enlazado done queda en spec_context', async () => {
    const { tool, store } = setup(items([relates('PRJ-110'), relates('PRJ-111', 'done'), blockedBy('PRJ-112')]));
    const r = await start(tool);
    expect(r.ok).toBe(true);
    const flow = (await store.getFlow(r.data.flow_id))!;
    expect(flow.backlog_draft!.stories.map((s) => s.external_ref)).toEqual(['PRJ-101', 'PRJ-110', 'PRJ-112']);
    expect(flow.spec_context).toEqual([
      { external_id: 'PRJ-111', url: 'https://empresa.atlassian.net/browse/PRJ-111', title: 'Título PRJ-111' },
    ]);
    // El ancla usa sus propios criterios (no se marcan como heredados).
    expect(flow.backlog_draft!.stories[0]!.criteria_inherited).toBeUndefined();
  });
});

describe('start_flow con external_ref: ancla bloqueada por otros tickets', () => {
  it('el ancla "is blocked by" 2 tickets abiertos y 1 done: 3 de trabajo y 1 de contexto', async () => {
    const { tool, store } = setup([
      item('PRJ-101', {
        type: 'story',
        components: ['App'],
        description_markdown: ANCHOR_MD,
        links: [blockedBy('PRJ-112'), blockedBy('PRJ-113'), blockedBy('PRJ-111', 'done')],
      }),
      item('PRJ-111', { components: ['Backoffice'], status_category: 'done' }),
      item('PRJ-112', { components: ['Backoffice'] }),
      item('PRJ-113', { components: ['App'] }),
    ]);
    const r = await start(tool);
    expect(r.ok).toBe(true);
    const flow = (await store.getFlow(r.data.flow_id))!;
    expect(flow.backlog_draft!.stories.map((s) => s.external_ref)).toEqual(['PRJ-101', 'PRJ-112', 'PRJ-113']);
    expect(flow.spec_context!.map((c) => c.external_id)).toEqual(['PRJ-111']);
  });
});

describe('start_flow con external_ref: el cuerpo del ticket no se guarda', () => {
  it('el borrador y el epic llevan referencia y sha256, no la descripción', async () => {
    const { tool, store } = setup(anchorWithSubs());
    const r = await start(tool);
    const flow = (await store.getFlow(r.data.flow_id))!;
    const draft = flow.backlog_draft!;
    expect(draft.epic.description).toContain('PRJ-101');
    expect(draft.epic.description).toContain('sha-PRJ-101');
    for (const st of draft.stories) {
      expect(st.description).toContain(st.external_ref);
      expect(st.description).not.toContain('Sin criterios propios');
    }
    expect(JSON.stringify(draft)).not.toContain('Apagar la luz desde el backoffice y la app.');
    // Los criterios extraídos sí quedan.
    expect(draft.stories[0]!.acceptance_criteria).toEqual(['Propio del backoffice']);
  });
});

describe('start_flow con external_ref: ancla única y atomicidad', () => {
  it('el store aplica la unicidad del ancla y start_flow la traduce a "ya es el ancla"', async () => {
    const { tool, store } = setup(anchorWithSubs());
    // Simula la carrera: el chequeo previo no la ve, el insert sí.
    const first = await start(tool, { slug: 'uno' });
    expect(first.ok).toBe(true);
    const spy = vi.spyOn(store, 'listFlows').mockResolvedValue([]);
    const second = await start(tool, { slug: 'dos' });
    spy.mockRestore();
    expect(second.ok).toBe(false);
    expect(second.error).toContain('ya es el ancla');
    expect(await store.getFlow('t1:prj:dos')).toBeUndefined();
  });

  it('si el borrador no se puede guardar, el flow se aborta y el ancla queda libre', async () => {
    const { tool, store } = setup(anchorWithSubs());
    const orig = store.updateFlow.bind(store);
    let fail = true;
    vi.spyOn(store, 'updateFlow').mockImplementation(async (id, patch) => {
      if (fail && patch.backlog_draft) throw new Error('se cayó la base');
      return orig(id, patch);
    });
    const r = await start(tool, { slug: 'uno' });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('ancla PRJ-101 quedó libre');
    expect((await store.getFlow('t1:prj:uno'))!.status).toBe('aborted');
    fail = false;
    const again = await start(tool, { slug: 'dos' });
    expect(again.ok).toBe(true);
  });
});

describe('start_flow con external_ref: errores de Jira', () => {
  it('un 503 es reintentable; una config inválida no dice "reintentá"', async () => {
    const down = setup(anchorWithSubs(), { down: true });
    const r = await start(down.tool);
    expect(r.ok).toBe(false);
    expect(r.error).toContain('No se creó nada');
    expect(r.error).toMatch(/reintent/i);
    const bad = setup(anchorWithSubs(), { down: 401 });
    const r2 = await start(bad.tool);
    expect(r2.ok).toBe(false);
    expect(r2.error).not.toMatch(/reintent/i);
  });
});

describe('start_flow con external_ref: config del origen ticket (TicketSource)', () => {
  const github = { kind: 'github', secret_ref: 'aws-sm://gh', settings: { owner: 'org', repo: 'tasks' } };
  const ticketProcess = ProcessConfig.parse({ flow_origins: ['ticket', 'standard'] });
  const badJira = { ...jiraCfg, settings: { ...jiraCfg.settings, site: 'no es un site' } };

  it('un task_system que no es origen ticket da el error de siempre, sin leer nada', async () => {
    const { tool, jira } = setup(anchorWithSubs(), { cfg: { task_system: github, process: ticketProcess } as never });
    const r = await start(tool);
    expect(r.ok).toBe(false);
    expect(r.error).toBe(
      'external_ref: el workspace no tiene Jira ni Notion como task_system, así que no hay de dónde leer el ticket ancla.',
    );
    expect(jira.calls).toEqual([]);
  });

  it('con settings de Jira inválidos apunta a sdlc server integrations validate, sin leer nada', async () => {
    const { tool, jira } = setup(anchorWithSubs(), { cfg: { task_system: badJira, process: ticketProcess } as never });
    const r = await start(tool);
    expect(r.ok).toBe(false);
    expect(r.error).toBe(
      'external_ref: la config de Jira del workspace es inválida; corregila con sdlc server integrations validate.',
    );
    expect(jira.calls).toEqual([]);
  });

  it('una clave mal formada se rechaza antes que la config inválida', async () => {
    const { tool } = setup(anchorWithSubs(), { cfg: { task_system: badJira, process: ticketProcess } as never });
    const r = await start(tool, { external_ref: 'prj-101' });
    expect(r.error).toBe('external_ref: "prj-101" no es una clave de Jira (PRJ-101).');
  });
});

describe('start_flow: métrica y regresión del flow estándar', () => {
  it('un flow estándar se abre como siempre', async () => {
    const { tool, store } = setup([]);
    const r = await tool.handler({ project: 'prj', title: 'Flow estándar', initiative_type: 'feature' } as never, pm);
    expect(r.ok).toBe(true);
    const flow = (await store.getFlow((r as any).data.flow_id))!;
    expect(flow.status).toBe('draft');
    expect(flow.origin).toBeUndefined();
    expect(trackForFlow(flow)).toBe('full');
  });

  it('sin external_ref ni initiative_type pide el tipo', async () => {
    const { tool } = setup([]);
    const r = await tool.handler({ project: 'prj', title: 'Sin tipo' } as never, pm);
    expect(r.ok).toBe(false);
  });
});

describe('modelo y aprobación del flow ticket', () => {
  it('spec_ready es un FlowStatus y el tech-lead reemplaza al product-manager sólo en flows ticket', () => {
    expect(FlowStatus.options).toContain('spec_ready');
    expect(ownerRolesFor({ origin: 'ticket' }, 'acceptance_criteria')).toEqual(['product-manager', 'tech-lead']);
    expect(ownerRolesFor({}, 'acceptance_criteria')).toEqual(['product-manager']);
    expect(ownerRolesFor({ origin: 'ticket' }, 'rfc')).toEqual(['tech-lead']);
  });
});

describe('validateExternalSpec', () => {
  it('acepta alcance y criterios, y cuenta los PROPUESTO', () => {
    const r = validateExternalSpec(`${ANCHOR_MD}\n- PROPUESTO: decidir el timeout\n`);
    expect(r.ok).toBe(true);
    expect(r.pending).toEqual(['PROPUESTO: decidir el timeout']);
  });

  it('respeta los encabezados configurados y el marcador configurado', () => {
    const md = '## Ámbito\nalgo\n## Done when\n- [ ] uno\n- dos TBC\n';
    const r = validateExternalSpec(md, { scope_headings: ['Ámbito'], criteria_headings: ['Done when'], pending_marker: 'TBC' });
    expect(r.ok).toBe(true);
    expect(r.criteria).toEqual(['uno', 'dos TBC']);
    expect(r.pending).toEqual(['dos TBC']);
  });

  it('un alcance vacío y una sección de criterios sin lista fallan con qué agregar', () => {
    const r = validateExternalSpec('## Alcance\n\n## Criterios de aceptación\nSólo prosa\n');
    expect(r.ok).toBe(false);
    expect(r.problems).toHaveLength(2);
  });

  it('criteriaOf ignora los encabezados dentro de bloques de código y toma subsecciones', () => {
    const md = '## Criterios de aceptación\n- a\n### Detalle\n- b\n```\n## Alcance\n```\n';
    expect(criteriaOf(md)).toEqual(['a', 'b']);
    expect(pendingOf('nada')).toEqual([]);
  });
});

describe('buildTicketDraft', () => {
  const settings = {
    project_key: 'PRJ',
    component_map: { App: { repo: 'https://github.com/org/app', base_branch: 'main', kind: 'infra' as const } },
    blocked_by_link: { type: 'Blocks', label: 'is blocked by' },
  };

  it('un componente compartido por dos historias se declara una vez, con su kind', () => {
    const anchor = item('PRJ-1', { description_markdown: ANCHOR_MD, children: ['PRJ-2', 'PRJ-3'] });
    const subs = [item('PRJ-2', { components: ['App'] }), item('PRJ-3', { components: ['App'] })];
    const r = buildTicketDraft({ anchor, subtasks: subs, linked: [], settings });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.draft.components).toEqual([
        { name: 'App', kind: 'infra', repo: 'https://github.com/org/app', base_branch: 'main' },
      ]);
    }
  });

  it('un ticket de otro proyecto entre las subtareas se reporta', () => {
    const anchor = item('PRJ-1', { description_markdown: ANCHOR_MD, children: ['X-2'] });
    const r = buildTicketDraft({ anchor, subtasks: [item('X-2', { project_key: 'X', components: ['App'] })], linked: [], settings });
    expect(r.ok).toBe(false);
  });
});

describe('aprobación obligatoria en un flow ticket', () => {
  it('backlogGuard exige la aprobación de criterios aunque el workspace no esté en BACKLOG_APPROVAL_REQUIRED', async () => {
    const { tool, store } = setup(anchorWithSubs());
    const r = await start(tool);
    const flow = (await store.getFlow(r.data.flow_id))!;
    const { backlogGuard, APPROVALS_OFF } = await import('../src/approvals/policy.js');
    const guard = await backlogGuard(store, flow, APPROVALS_OFF, 'create_stories', { stories: flow.backlog_draft!.stories });
    expect('error' in guard && guard.error).toContain('no tienen una aprobación vigente');
    // Un flow estándar sin la exigencia sigue como hoy.
    expect(await backlogGuard(store, { ...flow, origin: undefined }, APPROVALS_OFF, 'create_stories', {})).toEqual({});
  });
});
