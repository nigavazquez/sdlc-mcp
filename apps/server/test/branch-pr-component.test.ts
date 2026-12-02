import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import { Catalog } from '@sdlc/catalog';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { InMemoryTaskSystemAdapter } from '../src/adapters/in-memory-task-system.js';
import { ConfigBackedTaskSystemProvider } from '../src/adapters/task-system-provider.js';
import {
  ConfigBackedPullRequestProvider,
  NoOpPullRequestAdapter,
} from '../src/adapters/pull-request-provider.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { buildToolRegistry } from '../src/mcp/tools/index.js';
import { slugify, storyBranchFields } from '../src/mcp/tools/story-component.js';
import { testCtx } from './helpers/tenant-ctx.js';
import { seedFlowStatus } from './helpers/flow-status.js';
import { reviewOk, reviewConHallazgos } from './helpers/review-envelope.js';

// Historia #269: rama, título del PR y rama base por componente.

// Acá el flow ticket es sintético (sin ancla ni Jira): los chequeos de Jira del claim (#268) tienen su
// propio test y no son lo que se prueba en este archivo.
vi.mock('../src/shaping/ticket-claim.js', async (orig) => {
  const real = await orig<typeof import('../src/shaping/ticket-claim.js')>();
  return { ...real, checkTicketClaim: async () => ({ ok: true, spec: { anchor: {} } }) };
});

const REPO = 'https://github.com/owner/backoffice';
const PR_URL = `${REPO}/pull/7`;

const ctx = (userId: string, roles: string[]): TenantCtx =>
  testCtx({
    tenantId: 't1',
    userId,
    roles,
    workspaces: ['demo'],
    resolveSecret: async () => 'dummy-gh-token',
  });

let prBase = 'release';
let prTitle = 'PRJ-102 | Apagar la luz';
const mockFetch = vi.fn();
beforeEach(() => {
  prBase = 'release';
  prTitle = 'PRJ-102 | Apagar la luz';
  mockFetch.mockReset();
  mockFetch.mockImplementation((_url: string, init?: RequestInit) => {
    if ((init?.method ?? 'GET').toUpperCase() === 'GET') {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            number: 7,
            title: prTitle,
            state: 'open',
            user: { login: 'alice' },
            base: { ref: prBase },
            head: { ref: 'PRJ-102-apagar-la-luz' },
          }),
          { status: 200 },
        ),
      );
    }
    return Promise.resolve(new Response('{}', { status: 200 }));
  });
  vi.stubGlobal('fetch', mockFetch);
});
afterEach(() => vi.unstubAllGlobals());

async function setup(opts: { ticket: boolean; baseBranch?: string; externalId: string; title?: string }) {
  const catalog = await Catalog.load(resolve(__dirname, '../../../packages/catalog'));
  const store = new InMemoryFlowStore();
  const configStore = new InMemoryIntegrationConfigStore();
  configStore.seed('t1', '', {
    pr_provider: { kind: 'github', secret_ref: 'aws-sm://gh#token', settings: {} },
  });
  const taskSystem = new InMemoryTaskSystemAdapter();
  // El fake sólo conoce sus propios ids: se siembra el work item con la clave del ticket.
  (taskSystem as unknown as { items: Map<string, unknown> }).items.set(opts.externalId, {
    external_id: opts.externalId,
    url: 'https://example.atlassian.net/browse/' + opts.externalId,
    title: opts.title ?? 'Apagar la luz',
    description: 'x',
    status: 'New',
    type: 'story',
    labels: [],
  });
  const registry = buildToolRegistry({
    catalog,
    store,
    taskSystemProvider: new ConfigBackedTaskSystemProvider({
      configStore: new InMemoryIntegrationConfigStore(),
      inMemory: taskSystem,
    }),
    pullRequestProvider: new ConfigBackedPullRequestProvider({ configStore, noOp: new NoOpPullRequestAdapter() }),
  });
  const flow = await store.createFlow({ tenant_id: 't1', project: 'demo', slug: 'f', title: 'F' });
  await store.updateFlow(flow.flow_id, {
    components: [
      {
        name: 'Backoffice',
        kind: 'app',
        repo: REPO,
        ...(opts.baseBranch ? { base_branch: opts.baseBranch } : {}),
      },
    ],
    ...(opts.ticket ? { origin: 'ticket' as const } : {}),
  });
  await seedFlowStatus(store, flow.flow_id, { status: 'backlog_ready', current_phase: 'implementation' });
  const story = await store.createStory({
    flow_id: flow.flow_id,
    external_id: opts.externalId,
    external_url: 'https://example.atlassian.net/browse/PRJ-102',
    title: opts.title ?? 'Apagar la luz',
    acceptance_criteria: ['a'],
    target_repo: REPO,
    component: 'Backoffice',
    component_kind: 'app',
  });
  return { store, registry, flow, story };
}

describe('claim_story: rama, prefijo del PR y rama base', () => {
  it('historia de Jira: branch_name con clave y slug, prefijo y base_branch del componente', async () => {
    const { registry, story } = await setup({ ticket: true, baseBranch: 'release', externalId: 'PRJ-102' });
    const out = (await registry.get('claim_story')!.handler(
      { story_id: story.story_id, developer_id: 'dev' },
      ctx('dev', ['developer']),
    )) as { ok: boolean; data: Record<string, unknown> };
    expect(out.ok).toBe(true);
    expect(out.data.branch_name).toBe('PRJ-102-apagar-la-luz');
    expect(out.data.pr_title_prefix).toBe('PRJ-102 | ');
    expect(out.data.base_branch).toBe('release');
  });

  it('el nombre de la rama no pasa de 60 caracteres ni termina en guion', () => {
    const flow = { origin: 'ticket' } as never;
    const story = { external_id: 'PRJ-102', title: 'Un título larguísimo '.repeat(10) } as never;
    const f = storyBranchFields(flow, story, undefined);
    expect(f.branch_name!.length).toBeLessThanOrEqual(60);
    expect(f.branch_name!.startsWith('PRJ-102-un-titulo')).toBe(true);
    expect(f.branch_name!.endsWith('-')).toBe(false);
    expect(slugify('Ñandú: ¡rápido!')).toBe('nandu-rapido');
  });

  it('regresión: flow estándar de un componente devuelve la misma respuesta de siempre', async () => {
    const { registry, story } = await setup({ ticket: false, externalId: 'ADO-5' });
    const out = (await registry.get('claim_story')!.handler(
      { story_id: story.story_id, developer_id: 'dev' },
      ctx('dev', ['developer']),
    )) as { ok: boolean; data: Record<string, unknown> };
    expect(out.ok).toBe(true);
    expect('branch_name' in out.data).toBe(false);
    expect('pr_title_prefix' in out.data).toBe(false);
    expect('base_branch' in out.data).toBe(false);
  });
});

async function toReview(s: Awaited<ReturnType<typeof setup>>, outcome: 'approved' | 'changes_requested' = 'approved') {
  const { store, flow, story } = s;
  await seedFlowStatus(store, flow.flow_id, { status: 'impl_in_review', current_phase: 'review' });
  await store.updateStory(story.story_id, { status: 'qa_passed', pr_url: PR_URL, assignee: 'alice' });
  await store.appendEvent({
    flow_id: flow.flow_id,
    type: 'review.requested',
    actor: 'quincy',
    payload: { story_id: story.story_id, reviewer_ids: ['bob'], pr_url: PR_URL },
  });
  return (await s.registry.get('submit_review_outcome')!.handler(
    { story_id: story.story_id, outcome, comment: 'ok', review: outcome === 'approved' ? reviewOk() : reviewConHallazgos() },
    ctx('bob', ['reviewer']),
  )) as { ok: boolean; error?: string; data?: { observations?: string[] } };
}

describe('submit_review_outcome: rama base y título del PR', () => {
  it('PR contra master con base_branch release: rechaza nombrando la rama esperada', async () => {
    prBase = 'master';
    const out = await toReview(await setup({ ticket: true, baseBranch: 'release', externalId: 'PRJ-102' }));
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/"release"/);
    expect(out.error).toMatch(/"master"/);
  });

  it('PR contra otra rama base con changes_requested: se acepta (no firma el merge)', async () => {
    prBase = 'master';
    const out = await toReview(await setup({ ticket: true, baseBranch: 'release', externalId: 'PRJ-102' }), 'changes_requested');
    expect(out.ok, JSON.stringify(out)).toBe(true);
  });

  it('la clave PRJ-1 no se da por presente en un título PRJ-10', async () => {
    prTitle = 'PRJ-10 | Otra cosa';
    const out = await toReview(await setup({ ticket: true, baseBranch: 'release', externalId: 'PRJ-1' }));
    expect(out.ok).toBe(true);
    expect(out.data?.observations?.[0]).toMatch(/PRJ-1\b/);
  });

  it('la clave PRJ-1 sí está en "[PRJ-1] título"', async () => {
    prTitle = '[PRJ-1] Apagar';
    const out = await toReview(await setup({ ticket: true, baseBranch: 'release', externalId: 'PRJ-1' }));
    expect(out.data?.observations).toBeUndefined();
  });

  it('PR contra la rama base del componente: pasa', async () => {
    const out = await toReview(await setup({ ticket: true, baseBranch: 'release', externalId: 'PRJ-102' }));
    expect(out.ok).toBe(true);
    expect(out.data?.observations).toBeUndefined();
  });

  it('sin base_branch declarado no se chequea', async () => {
    prBase = 'master';
    const out = await toReview(await setup({ ticket: true, externalId: 'PRJ-102' }));
    expect(out.ok).toBe(true);
  });

  it('título sin la clave: no bloquea y queda como observación', async () => {
    prTitle = 'Apagar la luz';
    const out = await toReview(await setup({ ticket: true, baseBranch: 'release', externalId: 'PRJ-102' }));
    expect(out.ok).toBe(true);
    expect(out.data?.observations?.[0]).toMatch(/PRJ-102/);
  });

  it('regresión: flow estándar no genera observaciones por el título', async () => {
    prTitle = 'Apagar la luz';
    const out = await toReview(await setup({ ticket: false, externalId: 'ADO-5' }));
    expect(out.ok).toBe(true);
    expect(out.data?.observations).toBeUndefined();
  });
});
