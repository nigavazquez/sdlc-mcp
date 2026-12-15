/**
 * #538: con linksAreWork false (Notion) y un ancla sin hijos, los links del ancla no cuentan como
 * pertenencia de la historia; con Jira (linksAreWork true) siguen contando.
 */
import { describe, expect, it, vi } from 'vitest';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { ProcessConfig } from '../src/integrations/types.js';
import type { TaskSystemProvider } from '../src/adapters/task-system-provider.js';
import { InMemoryFlowStore } from '../src/state/index.js';
import { checkTicketClaim } from '../src/shaping/ticket-claim.js';
import { testCtx } from './helpers/tenant-ctx.js';

// La aprobación vigente no es lo que se prueba acá: se da por buena para llegar al final del claim.
vi.mock('../src/approvals/policy.js', async (orig) => ({
  ...(await orig<typeof import('../src/approvals/policy.js')>()),
  missingApproval: async () => undefined,
}));

const dev = testCtx({ tenantId: 't1', userId: 'dev@x.com', roles: ['developer'], workspaces: ['prj'] });
const REPO = 'https://github.com/org/app';
const NOTION = {
  kind: 'notion',
  secret_ref: 'aws-sm://notion',
  settings: { data_source_id: 'a'.repeat(32), component_map: { App: { repo: REPO, base_branch: 'main' } } },
};
const JIRA = {
  kind: 'jira',
  secret_ref: 'aws-sm://jira',
  settings: { site: 'empresa.atlassian.net', project_key: 'PRJ', component_map: { App: { repo: REPO, base_branch: 'main' } } },
};

const item = (id: string, over: Record<string, unknown> = {}) => ({
  external_id: id,
  url: `https://x/${id}`,
  title: id,
  description: '',
  description_sha256: 's',
  ...over,
});

async function run(taskSystem: Record<string, unknown>, anchorId: string, storyId: string) {
  const integrations = new InMemoryIntegrationConfigStore();
  integrations.seed('t1', 'prj', { task_system: taskSystem, process: ProcessConfig.parse({ flow_origins: ['ticket'] }) } as never);
  const items = [item(anchorId, { links: [{ type: 'Blocks', label: 'is blocked by', target: storyId }] }), item(storyId)];
  const provider = { resolve: async () => ({ getItems: async () => items }) } as unknown as TaskSystemProvider;
  return checkTicketClaim(
    { store: new InMemoryFlowStore(), taskSystemProvider: provider, integrations },
    { flow_id: 'f', project: 'prj', spec_ref: { external_id: anchorId, sha256: 's' } } as never,
    { story_id: `f::${storyId}`, external_id: storyId } as never,
    dev,
  );
}

describe('checkTicketClaim: links del ancla sin hijos', () => {
  it('Notion (linksAreWork false): los links no cuentan como pertenencia al ancla', async () => {
    const r = await run(NOTION, '1'.repeat(32), '2'.repeat(32));
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toContain('ya no está en el ticket');
  });

  it('Jira (linksAreWork true): los links siguen contando como pertenencia', async () => {
    const r = await run(JIRA, 'PRJ-101', 'PRJ-102');
    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect((r as { spec: { ticket?: { external_id: string } } }).spec.ticket?.external_id).toBe('PRJ-102');
  });
});
