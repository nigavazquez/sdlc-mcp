import Fastify, { type FastifyInstance } from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskItem, TaskSystemAdapter, TenantCtx } from '@sdlc/adapters-contracts';
import type { Flow } from '@sdlc/core';
import { InMemoryFlowStore } from '../src/state/index.js';
import { InMemoryDirectoryStore } from '../src/oauth/directory-in-memory.js';
import { InMemoryAdminStore } from '../src/admin/in-memory.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { ProcessConfig } from '../src/integrations/types.js';
import { makeStartFlowTool } from '../src/mcp/tools/start-flow.js';
import { makeCreateStoriesTool } from '../src/mcp/tools/create-stories.js';
import { singleDocStore, type DocStoreProvider } from '../src/adapters/doc-store-provider.js';
import type { TaskSystemProvider } from '../src/adapters/task-system-provider.js';
import { approvalPolicyFrom, backlogGuard } from '../src/approvals/policy.js';
import { registerApprovalRoutes } from '../src/approvals/routes.js';
import { hashApprovalToken } from '../src/approvals/links.js';
import { APPROVER_COOKIE, createApproverSession, csrfToken } from '../src/approvals/session.js';
import { testCtx } from './helpers/tenant-ctx.js';

/**
 * Historia 7 (#266): confirmación del borrador desde un ticket. Seams: start_flow con un Jira
 * de mentira (sólo lectura), las tools de registro y la página /approve con app.inject.
 */

const SECRET = 's'.repeat(64);
const PM = 'pm@x.com';
const TL = 'tl@x.com';
const ARMA = 'arma@x.com';

const ANCHOR_MD = '## Alcance\nApagar la luz.\n\n## Criterios de aceptación\n- El operador apaga la luz\n- El usuario ve el estado\n';
const item = (key: string, over: Partial<TaskItem> = {}): TaskItem => ({
  external_id: key,
  url: `https://empresa.atlassian.net/browse/${key}`,
  title: `Título ${key}`,
  description: '',
  description_markdown: '',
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
});
const ITEMS = [
  item('PRJ-101', { type: 'story', description_markdown: ANCHOR_MD, children: ['PRJ-102'] }),
  item('PRJ-102', { type: 'subtask', components: ['Backoffice'], description_markdown: ANCHOR_MD }),
];

const jira: TaskSystemAdapter = {
  kind: 'jira',
  capabilities: new Set(['read']),
  createEpic: vi.fn(),
  createStory: vi.fn(),
  createSubtask: vi.fn(),
  linkChildToParent: vi.fn(),
  transition: vi.fn(),
  annotate: vi.fn(),
  search: async () => [],
  getItem: async (id) => ITEMS.find((i) => i.external_id === id)!,
  getItems: async (ids) => ITEMS.filter((i) => ids.includes(i.external_id)),
};
const provider: TaskSystemProvider = { resolve: async () => jira };
const docs: DocStoreProvider = {
  resolve: async () =>
    singleDocStore({
      kind: 'google-drive',
      publish: async () => ({ id: 'd1', url: 'https://docs.example/b' }),
      fetch: async () => ({ markdown: '', version: '1' }),
    } as never),
};
const policy = approvalPolicyFrom([], { publicUrl: 'https://sdlc.example' });
const pm: TenantCtx = testCtx({ tenantId: 't1', userId: ARMA, roles: ['product-manager', 'pmo'], workspaces: ['prj'] });

interface C {
  app: FastifyInstance;
  store: InMemoryFlowStore;
  admin: InMemoryAdminStore;
  flow: Flow;
  token: string;
}

async function setup(): Promise<C> {
  const store = new InMemoryFlowStore();
  const integrations = new InMemoryIntegrationConfigStore();
  integrations.seed('t1', 'prj', {
    task_system: {
      kind: 'jira',
      secret_ref: 'aws-sm://jira',
      settings: {
        site: 'empresa.atlassian.net',
        project_key: 'PRJ',
        component_map: { Backoffice: { repo: 'https://github.com/org/backoffice', base_branch: 'develop' } },
      },
    },
    process: ProcessConfig.parse({ flow_origins: ['ticket', 'standard'] }),
  } as never);
  const start = makeStartFlowTool(store, integrations, { taskSystemProvider: provider, docStoreProvider: docs, approvals: policy });
  const r = (await start.handler({ project: 'prj', title: 'Apagar la luz', external_ref: 'PRJ-101' } as never, pm)) as any;
  expect(r.ok, JSON.stringify(r)).toBe(true);
  const flow = (await store.getFlow(r.data.flow_id))!;
  const token = (r.data.backlog.approval.url as string).split('/approve/')[1]!;

  const directory = new InMemoryDirectoryStore();
  const admin = new InMemoryAdminStore();
  await admin.createWorkspace({ workspace_id: 'prj', name: 'PRJ' });
  await directory.upsertMember({ email: PM, workspace_id: 'prj', roles: ['product-manager'] });
  await directory.upsertMember({ email: TL, workspace_id: 'prj', roles: ['tech-lead'] });
  await directory.upsertMember({ email: ARMA, workspace_id: 'prj', roles: ['product-manager'] });
  const app = Fastify();
  registerApprovalRoutes(app, { flowStore: store, directory, adminStore: admin, sessionSecret: SECRET });
  await app.ready();
  return { app, store, admin, flow, token };
}

const post = (c: C, email: string) =>
  c.app.inject({
    method: 'POST',
    url: `/approve/${c.token}`,
    headers: { cookie: `${APPROVER_COOKIE}=${createApproverSession(SECRET, email)}`, 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ csrf: csrfToken(SECRET, hashApprovalToken(c.token), email), slug: c.flow.slug }).toString(),
  });

describe('confirmación del borrador de un flow ticket', () => {
  let c: C;
  beforeEach(async () => {
    c = await setup();
  });

  it('registrar historias sin la aprobación se rechaza con un link de aprobación, aunque el workspace no exija el backlog', async () => {
    // El link que emitió start_flow ya venció para el reuso (más de una hora): el rechazo emite uno nuevo.
    for (const e of (c.store as unknown as { events: Array<{ type: string; ts: string }> }).events) {
      if (e.type === 'approval.requested') e.ts = '2020-01-01T00:00:00.000Z';
    }
    const draft = c.flow.backlog_draft!;
    const r = (await makeCreateStoriesTool(c.store, provider, policy).handler(
      { flow_id: c.flow.flow_id, epic_id: 'PRJ-101', stories: draft.stories } as never,
      pm,
    )) as any;
    expect(r.ok).toBe(false);
    expect(r.error).toContain('no tienen una aprobación vigente');
    expect(r.error).toMatch(/https:\/\/sdlc\.example\/approve\//);
    expect(r.error).toContain('product-manager o tech-lead');
    expect(r.data.approval).toMatchObject({ artifact: 'acceptance_criteria', replacement_role: 'tech-lead' });
    expect(r.data.approval.url).toMatch(/^https:\/\/sdlc\.example\/approve\//);
    expect(jira.createStory).not.toHaveBeenCalled();
    expect(await c.store.listStoriesByFlow(c.flow.flow_id)).toEqual([]);
    // El link nuevo quedó registrado como pedido de aprobación (el primero lo emitió start_flow).
    const pedidos = (await c.store.listEvents(c.flow.flow_id)).filter((e) => e.type === 'approval.requested');
    expect(pedidos).toHaveLength(2);
  });

  it('un tech-lead aprueba el borrador de un flow ticket y la aprobación vale', async () => {
    const res = await post(c, TL);
    expect(res.statusCode, res.body).toBe(200);
    const [a] = await c.store.listApprovals(c.flow.flow_id);
    expect(a).toMatchObject({ artifact: 'acceptance_criteria', approved_by: TL, approver_roles: ['tech-lead'], self_signed: false });
    const flow = (await c.store.getFlow(c.flow.flow_id))!;
    const guard = await backlogGuard(c.store, flow, policy, 'create_stories', { stories: flow.backlog_draft!.stories });
    expect(guard).toMatchObject({ confirmation: { by: TL, self_signed: false } });
  });

  it('un product-manager también aprueba', async () => {
    expect((await post(c, PM)).statusCode).toBe(200);
  });

  it('en un flow estándar un tech-lead no aprueba los criterios (403, como hoy)', async () => {
    await c.store.updateFlow(c.flow.flow_id, { origin: undefined } as never);
    const res = await post(c, TL);
    expect(res.statusCode).toBe(403);
    expect(res.body).toContain('product-manager');
    expect(await c.store.listApprovals(c.flow.flow_id)).toEqual([]);
  });

  it('con self_signoff apagado, quien armó el borrador no lo puede aprobar', async () => {
    await c.admin.setSelfSignoff('prj', false, 'admin@x.com');
    const res = await post(c, ARMA);
    expect(res.statusCode).toBe(403);
    expect(await c.store.listApprovals(c.flow.flow_id)).toEqual([]);
  });

  it('con self_signoff prendido, la aprobación de quien armó el borrador queda marcada como propia', async () => {
    const res = await post(c, ARMA);
    expect(res.statusCode, res.body).toBe(200);
    expect((await c.store.listApprovals(c.flow.flow_id))[0]).toMatchObject({ approved_by: ARMA, self_signed: true });
  });
});

describe('start_flow desde un ticket: compensación', () => {
  it('si no se puede fijar el QA funcional, el flow se aborta y el ancla queda libre', async () => {
    const store = new InMemoryFlowStore();
    const integrations = new InMemoryIntegrationConfigStore();
    integrations.seed('t1', 'prj', {
      task_system: {
        kind: 'jira',
        secret_ref: 'aws-sm://jira',
        settings: {
          site: 'empresa.atlassian.net',
          project_key: 'PRJ',
          component_map: { Backoffice: { repo: 'https://github.com/org/backoffice', base_branch: 'develop' } },
        },
      },
      process: ProcessConfig.parse({ flow_origins: ['ticket', 'standard'], functional_qa: 'required' }),
    } as never);
    const real = store.updateFlow.bind(store);
    vi.spyOn(store, 'updateFlow').mockImplementation(async (id, patch) => {
      if ((patch as { functional_qa?: unknown }).functional_qa) throw new Error('boom');
      return real(id, patch);
    });
    const start = makeStartFlowTool(store, integrations, { taskSystemProvider: provider, docStoreProvider: docs, approvals: policy });
    const r = (await start.handler({ project: 'prj', title: 'Apagar la luz', external_ref: 'PRJ-101' } as never, pm)) as any;
    expect(r.ok).toBe(false);
    expect(r.error).toContain('QA funcional');
    expect(r.error).toContain('quedó libre');
    // El ancla quedó libre: se puede volver a abrir con otro slug.
    vi.restoreAllMocks();
    const again = (await start.handler({ project: 'prj', title: 'Apagar la luz 2', slug: 'otro', external_ref: 'PRJ-101' } as never, pm)) as any;
    expect(again.ok, JSON.stringify(again)).toBe(true);
  });
});
