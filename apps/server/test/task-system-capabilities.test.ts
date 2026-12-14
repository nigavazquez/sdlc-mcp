import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import {
  ALL_TASK_SYSTEM_CAPABILITIES,
  CapabilityNotSupportedError,
  type Annotation,
  type PullRequestAdapter,
  type PullRequestRef,
  type TaskSystemAdapter,
  type TenantCtx,
} from '@sdlc/adapters-contracts';
import { Catalog } from '@sdlc/catalog';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import {
  AzureDevOpsTaskSystemAdapter,
  GitHubIssuesTaskSystemAdapter,
  InMemoryTaskSystemAdapter,
  LinearTaskSystemAdapter,
  restrictCapabilities,
} from '../src/adapters/index.js';
import type { PullRequestProvider } from '../src/adapters/pull-request-provider.js';
import { InMemoryAdminStore } from '../src/admin/in-memory.js';
import { buildToolRegistry } from '../src/mcp/tools/index.js';
import { testCtx } from './helpers/tenant-ctx.js';
import { seedFlowStatus } from './helpers/flow-status.js';

// Historia #260: contrato de adapters por capacidades.

const PR_URL = 'https://github.com/acme/app/pull/7';
const ctx = (userId = 'alice'): TenantCtx =>
  testCtx({ tenantId: 't1', userId, roles: ['developer', 'qa', 'tech-lead'], workspaces: ['demo'] });

describe('capacidades declaradas por adapter', () => {
  const all = [...ALL_TASK_SYSTEM_CAPABILITIES];
  it('in-memory declara las cuatro', () => {
    expect([...new InMemoryTaskSystemAdapter().capabilities]).toEqual(all);
  });
  it('GitHub Issues declara las cuatro', () => {
    const a = new GitHubIssuesTaskSystemAdapter({ token: 't', owner: 'o', repo: 'r' });
    expect([...a.capabilities]).toEqual(all);
  });
  it('Linear declara las cuatro', () => {
    const a = new LinearTaskSystemAdapter({ apiKey: 'k', teamId: 'team' });
    expect([...a.capabilities]).toEqual(all);
  });
  it('Azure Boards declara las cuatro', () => {
    const a = new AzureDevOpsTaskSystemAdapter({ org: 'o', project: 'p', pat: 'x' });
    expect([...a.capabilities]).toEqual(all);
  });
});

describe('CapabilityNotSupportedError', () => {
  it('un método de una capacidad que falta tira el error', async () => {
    const base = new InMemoryTaskSystemAdapter();
    const a = restrictCapabilities(base, ['read', 'create']);
    await expect(a.transition('ADO-1', 'Active', ctx())).rejects.toBeInstanceOf(
      CapabilityNotSupportedError,
    );
    await expect(
      a.annotate('ADO-1', { labels: [], body: 'x', marker: 'm' } as unknown as Annotation, ctx()),
    ).rejects.toMatchObject({ capability: 'comment', op: 'annotate' });
  });

  it('lo que sí declara pasa al adapter de abajo', async () => {
    const a = restrictCapabilities(new InMemoryTaskSystemAdapter(), ['read', 'create']);
    const ref = await a.createEpic({ project_key: 'demo', title: 'E', description: 'd' }, ctx());
    expect((await a.getItems([ref.external_id], ctx()))[0]?.title).toBe('E');
  });
});

class FakePrAdapter implements PullRequestAdapter {
  readonly kind = 'github' as const;
  annotations: Annotation[] = [];
  async annotate(_ref: PullRequestRef, a: Annotation): Promise<void> {
    this.annotations.push(a);
  }
  parsePrUrl(url: string): PullRequestRef {
    return { url, pr_id: '7', _parsed: {} };
  }
  async requestReview(): Promise<void> {}
  async submitOutcome(): Promise<void> {}
  async getFileAtRef(): Promise<string | null> {
    return null;
  }
  async getChangedLines(): Promise<Map<string, 'none' | 'any' | Set<number>>> {
    return new Map();
  }
  async publishReview(): Promise<{ published_inline: number; already_open: number }> {
    return { published_inline: 0, already_open: 0 };
  }
  async resolveFindingThreads(): Promise<{ resolved: number }> {
    return { resolved: 0 };
  }
  async getPullRequest(): Promise<never> {
    throw new Error('no usado');
  }
}

async function setup(caps: Parameters<typeof restrictCapabilities>[1]) {
  const catalog = await Catalog.load(resolve(__dirname, '../../../packages/catalog'));
  const store = new InMemoryFlowStore();
  const inner = new InMemoryTaskSystemAdapter();
  const restricted: TaskSystemAdapter = restrictCapabilities(inner, caps);
  const pr = new FakePrAdapter();
  const adminStore = new InMemoryAdminStore();
  await adminStore.createWorkspace({ workspace_id: 'demo', name: 'Demo' });
  const logs: Array<Record<string, unknown>> = [];
  const capLogs: Array<Record<string, unknown>> = [];
  const pullRequestProvider: PullRequestProvider = { resolve: async () => pr };
  const registry = buildToolRegistry({
    catalog,
    store,
    adminStore,
    taskSystemProvider: { resolve: async () => restricted },
    pullRequestProvider,
    signoffLogger: { info: (o) => void logs.push(o) },
    capabilityLogger: { info: (o) => void capLogs.push(o) },
  });

  const flow = await store.createFlow({ tenant_id: 't1', project: 'demo', slug: 'caps', title: 'Caps' });
  await seedFlowStatus(store, flow.flow_id, { status: 'backlog_ready', current_phase: 'implementation' });
  const criteria = ['el login funciona'];
  const epic = await inner.createEpic({ project_key: 'demo', title: 'E', description: 'x' }, ctx());
  const ref = await inner.createStory(
    { project_key: 'demo', epic_id: epic.external_id, title: 'Login', description: 'd', acceptance_criteria: criteria },
    ctx(),
  );
  const story = await store.createStory({
    flow_id: flow.flow_id,
    external_id: ref.external_id,
    external_url: ref.url,
    title: 'Login',
    acceptance_criteria: criteria,
  });
  const call = (tool: string, input: Record<string, unknown>, who = 'alice') =>
    registry.get(tool)!.handler(input, ctx(who)) as Promise<{
      ok: boolean;
      error?: string;
      data?: { story?: { status: string } };
    }>;
  const skipped = () => capLogs.filter((l) => l.evt === 'task_system.capability_skipped');
  return { store, inner, pr, story, call, logs, capLogs, skipped, flow };
}

describe('adapter sin transition', () => {
  it('claim, report_progress y submit_qa_results terminan bien y dejan el log', async () => {
    const { story, call, inner, pr, skipped, logs, flow } = await setup(['read', 'create', 'comment']);

    expect((await call('claim_story', { story_id: story.story_id, developer_id: 'alice' })).ok).toBe(true);
    expect(
      (await call('report_progress', { story_id: story.story_id, status: 'in_review', pr_url: PR_URL })).ok,
    ).toBe(true);
    const plan = (await call('generate_qa_plan', { story_id: story.story_id })) as unknown as {
      data: { qa_plan: { cases: Array<{ case_id: string }> } };
    };
    const out = await call('submit_qa_results', {
      story_id: story.story_id,
      verdict: 'passed',
      results: plan.data.qa_plan.cases.map((c) => ({
        case_id: c.case_id,
        status: 'passed',
        evidence_url: `https://github.com/acme/app/actions/runs/${c.case_id}`,
      })),
      envelope: {
        schema: 'sdlc.qa-result/v1',
        test_command: 'pnpm test',
        test_exit_code: 0,
        test_output_hash: `sha256:${'a'.repeat(64)}`,
        acceptance_criteria: '1/1',
      },
    });
    expect(out.ok).toBe(true);

    expect(skipped().map((l) => l.op)).toEqual(['claim_story', 'report_progress', 'submit_qa_results']);
    for (const l of skipped()) {
      expect(l).toMatchObject({
        capability: 'transition',
        external_id: story.external_id,
        tenant_id: 't1',
        workspace_id: 'demo',
        flow_id: flow.flow_id,
      });
    }
    // El work item no se movió y, con `comment`, el issue sí se anotó (firma propia).
    expect((await inner.getItem(story.external_id, ctx())).status).toBe('New');
    expect(inner.annotationsOf(story.external_id).comments).toHaveLength(1);
    expect(pr.annotations).toHaveLength(1);
    expect(logs.some((l) => l.evt === 'signoff.annotate_skipped')).toBe(false);
  });

  it('block_story y discard_story también', async () => {
    const a = await setup(['read', 'create', 'comment']);
    await a.call('claim_story', { story_id: a.story.story_id, developer_id: 'alice' });
    await a.call('report_progress', { story_id: a.story.story_id, status: 'in_review', pr_url: PR_URL });
    expect((await a.call('block_story', { story_id: a.story.story_id, reason: 'smoke falla' }, 'bob')).ok).toBe(true);
    expect(a.skipped().map((l) => l.op)).toContain('block_story');

    const b = await setup(['read', 'create', 'comment']);
    expect((await b.call('discard_story', { story_id: b.story.story_id, reason: 'duplicada' })).ok).toBe(true);
    expect(b.skipped().map((l) => l.op)).toEqual(['discard_story']);
  });
});

describe('adapter sin comment y firma propia', () => {
  it('la anotación queda en el PR, no en el issue, y se registra signoff.annotate_skipped', async () => {
    const { story, call, inner, pr, logs, capLogs } = await setup(['read', 'create', 'transition']);
    await call('claim_story', { story_id: story.story_id, developer_id: 'alice' });
    await call('report_progress', { story_id: story.story_id, status: 'in_review', pr_url: PR_URL });
    const plan = (await call('generate_qa_plan', { story_id: story.story_id })) as unknown as {
      data: { qa_plan: { cases: Array<{ case_id: string }> } };
    };
    const out = await call('submit_qa_results', {
      story_id: story.story_id,
      verdict: 'passed',
      results: plan.data.qa_plan.cases.map((c) => ({
        case_id: c.case_id,
        status: 'passed',
        evidence_url: `https://github.com/acme/app/actions/runs/${c.case_id}`,
      })),
      envelope: {
        schema: 'sdlc.qa-result/v1',
        test_command: 'pnpm test',
        test_exit_code: 0,
        test_output_hash: `sha256:${'a'.repeat(64)}`,
        acceptance_criteria: '1/1',
      },
    });
    expect(out.ok).toBe(true);
    expect(pr.annotations).toHaveLength(1);
    expect(inner.annotationsOf(story.external_id).comments).toHaveLength(0);
    expect(logs.filter((l) => l.evt === 'signoff.annotate_skipped')).toHaveLength(1);
    expect(capLogs.filter((l) => l.evt === 'task_system.capability_skipped')).toHaveLength(0);
  });
});
