import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Catalog } from '@sdlc/catalog';
import { InMemoryFlowStore } from '../src/state/index.js';
import { InMemoryTaskSystemAdapter, ConfigBackedTaskSystemProvider } from '../src/adapters/index.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { buildToolRegistry } from '../src/mcp/tools/index.js';
import { approvalPolicyFrom } from '../src/approvals/policy.js';
import { testCtx } from './helpers/tenant-ctx.js';
import { seedFlowStatus } from './helpers/flow-status.js';
import { NOTA_OK as NOTA, STORY_OK as STORY } from './helpers/change-note.js';

const CATALOG_ROOT = resolve(__dirname, '../../../packages/catalog');

const DEV = testCtx({ tenantId: 'default', userId: 'nico', roles: ['developer'], workspaces: ['platform'] });
const PMO = testCtx({ tenantId: 'default', userId: 'pat', roles: ['pmo'], workspaces: ['platform'] });

type Resultado = { ok: boolean; error?: string; data?: Record<string, unknown> };

const OTRA = {
  title: 'Cubrir el refresh en el cliente',
  description: 'El cliente tiene que mandar el claim al refrescar.',
  acceptance_criteria: ['El cliente manda el claim', 'Hay test que lo cubre'],
};

const RFC_SIN_APROBAR =
  'No se creó ninguna story. El RFC de este flow no tiene una aprobación vigente. ' +
  'Lo aprueba una persona con rol tech-lead en el workspace "platform", ' +
  'desde el link de aprobación (no desde una tool MCP). ' +
  'Si cambió el contenido, la aprobación anterior ya no vale.';

// Con las dos exigencias prendidas para el workspace: es la config donde el flow liviano se trababa.
async function armar() {
  const store = new InMemoryFlowStore();
  const catalog = await Catalog.load(CATALOG_ROOT);
  const registry = buildToolRegistry({
    catalog,
    store,
    taskSystemProvider: new ConfigBackedTaskSystemProvider({
      configStore: new InMemoryIntegrationConfigStore(),
      inMemory: new InMemoryTaskSystemAdapter(),
    }),
    approvals: approvalPolicyFrom(['*'], { backlogRequired: true }),
  });
  return { store, registry };
}

async function flowLiviano(store: InMemoryFlowStore, registry: Awaited<ReturnType<typeof armar>>['registry']) {
  const flow = await store.createFlow({
    tenant_id: 'default',
    project: 'platform',
    slug: 'nota-fix',
    title: 'El claim de workspaces no llega en el refresh',
    initiative_type: 'fix',
  });
  const nota = (await registry.get('submit_change_note')!.handler(
    { flow_id: flow.flow_id, change_note_markdown: NOTA, stories: [STORY] } as never,
    DEV,
  )) as Resultado;
  expect(nota.ok).toBe(true);
  return flow;
}

describe('create_stories — flow del track liviano con aprobaciones prendidas', () => {
  it('crea una historia nueva bajo la épica del flow, con el repo del componente de la nota', async () => {
    const { store, registry } = await armar();
    const flow = await flowLiviano(store, registry);

    const res = (await registry.get('create_stories')!.handler(
      { flow_id: flow.flow_id, stories: [OTRA] } as never,
      PMO,
    )) as Resultado;

    expect(res.error).toBeUndefined();
    expect(res.ok).toBe(true);
    const stories = await store.listStoriesByFlow(flow.flow_id);
    expect(stories).toHaveLength(2);
    const nueva = stories.find((s) => s.title === OTRA.title)!;
    expect(nueva.target_repo).toBe('acme/sdlc-mcp');
    const vieja = stories.find((s) => s.title === STORY.title)!;
    expect(nueva.epic_external_id).toBe(vieja.epic_external_id);
  });

  it('en un flow del track completo sin RFC aprobado sigue rechazando', async () => {
    const { store, registry } = await armar();
    const flow = await store.createFlow({
      tenant_id: 'default',
      project: 'platform',
      slug: 'full',
      title: 'Feature grande',
      initiative_type: 'feature',
    });
    await seedFlowStatus(store, flow.flow_id, {
      status: 'rfc_ready',
      current_phase: 'shaping',
      epic_external_id: 'EPIC-1',
      codebase_status: 'existing',
      existing_repo: 'acme/sdlc-mcp',
    });

    const res = (await registry.get('create_stories')!.handler(
      { flow_id: flow.flow_id, stories: [OTRA] } as never,
      PMO,
    )) as Resultado & { next_actions?: string[] };

    expect(res.ok).toBe(false);
    expect(res.error).toBe(RFC_SIN_APROBAR);
    expect(res.next_actions).toEqual(['get_flow_state']);
    expect(await store.listStoriesByFlow(flow.flow_id)).toHaveLength(0);
  });

  it('un fix que fue por PRD y RFC, sin nota de cambio, sigue exigiendo el RFC aprobado', async () => {
    const { store, registry } = await armar();
    const flow = await store.createFlow({
      tenant_id: 'default',
      project: 'platform',
      slug: 'fix-rfc',
      title: 'Fix con RFC',
      initiative_type: 'fix',
    });
    await seedFlowStatus(store, flow.flow_id, {
      status: 'rfc_ready',
      current_phase: 'shaping',
      epic_external_id: 'EPIC-1',
      codebase_status: 'existing',
      existing_repo: 'acme/sdlc-mcp',
    });

    const res = (await registry.get('create_stories')!.handler(
      { flow_id: flow.flow_id, stories: [OTRA] } as never,
      PMO,
    )) as Resultado & { next_actions?: string[] };

    expect(res.ok).toBe(false);
    expect(res.error).toBe(RFC_SIN_APROBAR);
    expect(res.next_actions).toEqual(['get_flow_state']);
    expect(await store.listStoriesByFlow(flow.flow_id)).toHaveLength(0);
  });

  it('en un flow merged rechaza sin crear nada y manda a start_flow', async () => {
    const { store, registry } = await armar();
    const flow = await flowLiviano(store, registry);
    await seedFlowStatus(store, flow.flow_id, { status: 'merged' });

    const res = (await registry.get('create_stories')!.handler(
      { flow_id: flow.flow_id, stories: [OTRA] } as never,
      PMO,
    )) as Resultado & { next_actions?: string[] };

    expect(res.ok).toBe(false);
    expect(res.error).toContain('ya cerró');
    expect(res.error).toContain('No se creó ninguna story.');
    expect(res.error).toContain('start_flow');
    expect(res.next_actions).toEqual(['start_flow']);
    expect(await store.listStoriesByFlow(flow.flow_id)).toHaveLength(1);
  });

  it('el re-registro reopen_of de un QA funcional fallido (flow en impl_in_review) sigue pasando', async () => {
    const { store, registry } = await armar();
    const flow = await flowLiviano(store, registry);
    const [vieja] = await store.listStoriesByFlow(flow.flow_id);
    await store.updateStory(vieja!.story_id, { status: 'merged' });
    await seedFlowStatus(store, flow.flow_id, { status: 'impl_in_review' });
    await store.updateFlow(flow.flow_id, {
      functional_qa: { required: false, verdict: 'failed', reopen: [vieja!.external_id] },
    });

    const res = (await registry.get('create_stories')!.handler(
      {
        flow_id: flow.flow_id,
        stories: [{ title: 'Corrección', description: 'd', acceptance_criteria: vieja!.acceptance_criteria, reopen_of: vieja!.external_id }],
      } as never,
      PMO,
    )) as Resultado;

    expect(res.error).toBeUndefined();
    expect(res.ok).toBe(true);
    expect((await store.listStoriesByFlow(flow.flow_id)).some((s) => s.story_id.endsWith('~2'))).toBe(true);
  });

  it('la historia creada se reclama con claim_story y avanza con report_progress', async () => {
    const { store, registry } = await armar();
    const flow = await flowLiviano(store, registry);
    await registry.get('create_stories')!.handler({ flow_id: flow.flow_id, stories: [OTRA] } as never, PMO);
    const nueva = (await store.listStoriesByFlow(flow.flow_id)).find((s) => s.title === OTRA.title)!;

    const claim = (await registry.get('claim_story')!.handler(
      { story_id: nueva.story_id, developer_id: 'nico' } as never,
      DEV,
    )) as Resultado;
    expect(claim.ok).toBe(true);

    const prog = (await registry.get('report_progress')!.handler(
      { story_id: nueva.story_id, status: 'in_progress' } as never,
      DEV,
    )) as Resultado;
    expect(prog.ok).toBe(true);
    expect((await store.getStory(nueva.story_id))?.status).toBe('in_progress');
  });
});
