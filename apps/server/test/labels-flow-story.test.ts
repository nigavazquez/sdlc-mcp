import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { Catalog } from '@sdlc/catalog';
import { parseFileConfig } from '../src/config/file-config.js';
import { DEFAULT_LABELS, label, resolveLabels } from '../src/config/labels.js';
import { renderBacklogMarkdown } from '../src/shaping/backlog-draft.js';
import { registerApprovalRoutes } from '../src/approvals/routes.js';
import { issueApprovalLink } from '../src/approvals/links.js';
import { APPROVER_COOKIE, createApproverSession } from '../src/approvals/session.js';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { InMemoryDirectoryStore } from '../src/oauth/directory-in-memory.js';
import { buildToolRegistry } from '../src/mcp/tools/index.js';
import { InMemoryTaskSystemAdapter, ConfigBackedTaskSystemProvider } from '../src/adapters/index.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { seedFlowStatus } from './helpers/flow-status.js';

const CUSTOM = `
labels:
  flow: { singular: historia, plural: historias }
  story: { singular: subtarea, plural: subtareas }
`;

describe('labels.flow y labels.story (config)', () => {
  it('sin labels.flow ni labels.story usan flow/flows y story/stories', () => {
    const labels = resolveLabels(parseFileConfig('tenantId: acme'));
    expect(labels).toEqual(DEFAULT_LABELS);
    expect(label(labels, 'flow')).toBe('flow');
    expect(label(labels, 'flow', 2)).toBe('flows');
    expect(label(labels, 'story')).toBe('story');
    expect(label(labels, 'story', 3)).toBe('stories');
  });

  it('con labels.flow y labels.story el helper devuelve los nombres configurados', () => {
    const labels = resolveLabels(parseFileConfig(CUSTOM));
    expect(label(labels, 'flow', 1)).toBe('historia');
    expect(label(labels, 'flow', 2)).toBe('historias');
    expect(label(labels, 'story', 1)).toBe('subtarea');
    expect(label(labels, 'story', 0)).toBe('subtareas');
    // los otros conceptos no se tocan
    expect(label(labels, 'workspace')).toBe('workspace');
  });
});

describe('documento publicado', () => {
  const epic = { title: 'E', description: 'd' };
  const stories = [{ title: 'S1', description: 'x', acceptance_criteria: ['c'] }];
  const flow = { title: 'T', slug: 'mi-flow' };

  it('usa los nombres configurados', () => {
    const md = renderBacklogMarkdown(flow, epic, stories, 'a'.repeat(64), resolveLabels(parseFileConfig(CUSTOM)));
    expect(md).toContain('| Historia | mi-flow |');
    expect(md).toContain('| Subtareas | 1 |');
    expect(md).toContain('## Subtareas');
    expect(md).not.toContain('Flow');
  });

  it('sin labels muestra Flow y Stories', () => {
    const md = renderBacklogMarkdown(flow, epic, stories, 'a'.repeat(64));
    expect(md).toContain('| Flow | mi-flow |');
    expect(md).toContain('| Stories | 1 |');
    expect(md).toContain('## Stories');
  });
});

describe('página de aprobación', () => {
  async function page(labelsYaml?: string) {
    const store = new InMemoryFlowStore();
    const directory = new InMemoryDirectoryStore();
    await directory.upsertMember({ email: 'pm@example.com', workspace_id: 'p1', roles: ['product-manager'] });
    let flow = await store.createFlow({ tenant_id: 't1', project: 'p1', slug: 'mi-flow', title: 'Mi flow' });
    flow = await store.updateFlow(flow.flow_id, { prd_ref: { sha256: 'a'.repeat(64), url: 'https://docs.example.com/prd' } });
    await store.appendEvent({ flow_id: flow.flow_id, type: 'prd.submitted', actor: 'autor@example.com', payload: {} });
    flow = await seedFlowStatus(store, flow.flow_id, { status: 'prd_in_review', current_phase: 'prd' });
    const link = await issueApprovalLink({ store, flow, artifact: 'prd', requestedBy: 'autor@example.com', publicUrl: 'https://s.example.com' });
    const secret = 's'.repeat(64);
    const app = Fastify();
    registerApprovalRoutes(app, {
      flowStore: store,
      directory,
      sessionSecret: secret,
      ...(labelsYaml ? { labels: resolveLabels(parseFileConfig(labelsYaml)) } : {}),
    });
    await app.ready();
    const res = await app.inject({
      method: 'GET',
      url: `/approve/${link.url.split('/approve/')[1]}`,
      headers: { cookie: `${APPROVER_COOKIE}=${createApproverSession(secret, 'pm@example.com')}` },
    });
    return res.body;
  }

  it('usa el nombre configurado del flow', async () => {
    const body = await page(CUSTOM);
    expect(body).toContain('Historia <b>mi-flow</b>');
    expect(body).toContain('escribí el slug (<code>');
    expect(body).not.toContain('slug del');
  });

  it('sin config dice Flow', async () => {
    const body = await page();
    expect(body).toContain('Flow <b>mi-flow</b>');
    expect(body).toContain('escribí el slug (<code>');
  });
});

describe('los nombres de tools no cambian con los labels', () => {
  it('el registry expone las mismas tools con o sin labels', async () => {
    const catalog = await Catalog.load(resolve(__dirname, '../../../packages/catalog'));
    const mk = (labels?: ReturnType<typeof resolveLabels>) =>
      buildToolRegistry({
        catalog,
        store: new InMemoryFlowStore(),
        taskSystemProvider: new ConfigBackedTaskSystemProvider({
          configStore: new InMemoryIntegrationConfigStore(),
          inMemory: new InMemoryTaskSystemAdapter(),
        }),
        ...(labels ? { labels } : {}),
      })
        .list()
        .map((t) => t.name);
    expect(mk(resolveLabels(parseFileConfig(CUSTOM)))).toEqual(mk());
  });
});
