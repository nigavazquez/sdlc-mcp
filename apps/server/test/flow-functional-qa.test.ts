import { describe, expect, it } from 'vitest';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { Flow, RoleId, Story } from '@sdlc/core';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { InMemoryTaskSystemAdapter } from '../src/adapters/in-memory-task-system.js';
import { ConfigBackedTaskSystemProvider } from '../src/adapters/task-system-provider.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { InMemoryAdminStore } from '../src/admin/in-memory.js';
import { ProcessConfig } from '../src/integrations/types.js';
import { makeSubmitFlowQaResultsTool } from '../src/mcp/tools/submit-flow-qa-results.js';
import { makeCreateStoriesTool } from '../src/mcp/tools/create-stories.js';
import { makeStartFlowTool } from '../src/mcp/tools/start-flow.js';
import { closeFlowIfSettled } from '../src/mcp/tools/flow-closure.js';
import { testCtx } from './helpers/tenant-ctx.js';
import { seedFlowStatus } from './helpers/flow-status.js';

// Historia #270 (épica #259): QA funcional de la historia de usuario.

const ctx = (userId = 'qa-1', roles: RoleId[] = ['qa']): TenantCtx =>
  testCtx({ tenantId: 't1', userId, roles, workspaces: ['demo'] });

type Res = { ok: boolean; error?: string; data?: Record<string, unknown>; next_actions?: string[] };

const HASH = `sha256:${'a'.repeat(64)}`;
const envelope = (over: Record<string, unknown> = {}) => ({
  schema: 'sdlc.qa-result/v1',
  test_command: 'pnpm test:e2e',
  test_exit_code: 0,
  test_output_hash: HASH,
  acceptance_criteria: '1/1',
  ...over,
});
const passedResults = [
  { case_id: 'E2E-1', status: 'passed', evidence_url: 'https://github.com/acme/app/actions/runs/1' },
];
const failedResults = [
  { case_id: 'E2E-1', status: 'failed', evidence_url: 'https://github.com/acme/app/actions/runs/2' },
];
const failedEnvelope = (total: number) => envelope({ acceptance_criteria: `0/${total}`, test_exit_code: 1 });

/** Cada historia sembrada tiene un criterio de aceptación: el denominador es la cantidad de historias vivas. */
async function setup(opts: { functionalQa?: 'required' | 'optional' | 'off'; selfSignoff?: boolean } = {}) {
  const store = new InMemoryFlowStore();
  const adminStore = new InMemoryAdminStore();
  await adminStore.createWorkspace({ workspace_id: 'demo', name: 'Demo' });
  if (opts.selfSignoff === false) await adminStore.setSelfSignoff('demo', false, 'admin@example.com');
  const provider = new ConfigBackedTaskSystemProvider({
    configStore: new InMemoryIntegrationConfigStore(),
    inMemory: new InMemoryTaskSystemAdapter(),
  });
  const tool = makeSubmitFlowQaResultsTool(store, { adminStore });
  const createStories = makeCreateStoriesTool(store, provider);

  let flow: Flow = await store.createFlow({ tenant_id: 't1', project: 'demo', slug: 'hu', title: 'HU' });
  const qa = opts.functionalQa ?? 'required';
  flow = await store.updateFlow(flow.flow_id, {
    existing_repo: 'https://github.com/acme/app',
    epic_external_id: 'EPIC-1',
    ...(qa === 'off' ? {} : { functional_qa: { required: qa === 'required' } }),
  });
  flow = await seedFlowStatus(store, flow.flow_id, { status: 'impl_in_review', current_phase: 'implementation' });

  const mk = async (key: string, status: Story['status'], assignee = 'dev-1') => {
    const s = await store.createStory({
      flow_id: flow.flow_id,
      external_id: key,
      external_url: `https://jira.example/${key}`,
      title: key,
      acceptance_criteria: ['el flujo funciona'],
    });
    return store.updateStory(s.story_id, { status, assignee });
  };
  return { store, tool, createStories, flow, mk };
}

const submit = (t: ReturnType<typeof makeSubmitFlowQaResultsTool>, flow_id: string, input: Record<string, unknown>, c = ctx()) =>
  t.handler({ flow_id, ...input } as never, c) as Promise<Res>;

describe('submit_flow_qa_results', () => {
  it('rechaza si hay historias vivas sin mergear', async () => {
    const { tool, flow, mk } = await setup();
    await mk('PRJ-101', 'merged');
    await mk('PRJ-102', 'in_review');
    const r = await submit(tool, flow.flow_id, { envelope: envelope({ acceptance_criteria: '2/2' }), results: passedResults });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('PRJ-102');
  });

  it('exige el rol qa', async () => {
    const { tool, flow, mk } = await setup();
    await mk('PRJ-101', 'merged');
    const r = await submit(tool, flow.flow_id, { envelope: envelope(), results: passedResults }, ctx('x', ['developer']));
    expect(r.ok).toBe(false);
  });

  it('quien implementó no firma si la firma propia está apagada; con firma propia habilitada sí', async () => {
    const off = await setup({ selfSignoff: false });
    await off.mk('PRJ-101', 'merged', 'qa-1');
    const denied = await submit(off.tool, off.flow.flow_id, { envelope: envelope(), results: passedResults });
    expect(denied.ok).toBe(false);
    expect(denied.error).toContain('firma propia');

    const on = await setup();
    await on.mk('PRJ-101', 'merged', 'qa-1');
    const ok = await submit(on.tool, on.flow.flow_id, { envelope: envelope(), results: passedResults });
    expect(ok.ok).toBe(true);
    const events = await on.store.listEvents(on.flow.flow_id);
    expect(events.find((e) => e.type === 'flow.qa.submitted')?.payload.self_signed).toBe(true);
  });

  it('functional_qa en off se rechaza sin cambiar el estado ni dejar evento', async () => {
    const { store, tool, flow, mk } = await setup({ functionalQa: 'off' });
    await mk('PRJ-101', 'merged');
    const antes = (await store.getFlow(flow.flow_id))!;
    for (const input of [
      { envelope: envelope(), results: passedResults },
      { envelope: failedEnvelope(1), results: failedResults, reopen: ['PRJ-101'] },
    ]) {
      const r = await submit(tool, flow.flow_id, input);
      expect(r.ok).toBe(false);
      expect(r.error).toContain('functional_qa en off');
    }
    const despues = (await store.getFlow(flow.flow_id))!;
    expect([despues.status, despues.current_phase, despues.functional_qa]).toEqual([antes.status, antes.current_phase, undefined]);
    expect((await store.listEvents(flow.flow_id)).some((e) => e.type === 'flow.qa.submitted')).toBe(false);
  });

  it('un flow ya cerrado con el QA funcional aprobado rechaza otro envío y no lo reabre', async () => {
    const { store, tool, flow, mk } = await setup();
    await mk('PRJ-101', 'merged');
    expect((await submit(tool, flow.flow_id, { envelope: envelope(), results: passedResults })).ok).toBe(true);
    const r = await submit(tool, flow.flow_id, { envelope: failedEnvelope(1), results: failedResults, reopen: ['PRJ-101'] });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('ya está cerrado');
    const after = (await store.getFlow(flow.flow_id))!;
    expect([after.status, after.current_phase]).toEqual(['merged', 'done']);
    expect(after.functional_qa?.verdict).toBe('passed');
  });

  it('required: sin QA funcional el flow no cierra; con passed cierra', async () => {
    const { store, tool, flow, mk } = await setup({ functionalQa: 'required' });
    await mk('PRJ-101', 'merged');
    const sinQa = await closeFlowIfSettled(store, (await store.getFlow(flow.flow_id))!);
    expect(sinQa.closed).toBe(false);
    const r = await submit(tool, flow.flow_id, { envelope: envelope(), results: passedResults });
    expect(r.ok).toBe(true);
    expect(r.data?.closed).toBe(true);
    const after = (await store.getFlow(flow.flow_id))!;
    expect([after.status, after.current_phase]).toEqual(['merged', 'done']);
    expect(after.functional_qa).toMatchObject({ required: true, verdict: 'passed', submitted_by: 'qa-1' });
  });

  it('off y optional cierran como hoy, sin QA funcional', async () => {
    for (const mode of ['off', 'optional'] as const) {
      const { store, flow, mk } = await setup({ functionalQa: mode });
      await mk('PRJ-101', 'merged');
      const c = await closeFlowIfSettled(store, (await store.getFlow(flow.flow_id))!);
      expect(c.closed).toBe(true);
    }
  });

  it('failed sin reopen se rechaza y no escribe nada', async () => {
    const { store, tool, flow, mk } = await setup();
    await mk('PRJ-101', 'merged');
    const r = await submit(tool, flow.flow_id, { envelope: failedEnvelope(1), results: failedResults });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('reopen');
    expect((await store.getFlow(flow.flow_id))!.functional_qa).toEqual({ required: true });
    expect((await store.listEvents(flow.flow_id)).some((e) => e.type === 'flow.qa.submitted')).toBe(false);
  });

  it('failed con una clave ajena al flow se rechaza', async () => {
    const { tool, flow, mk } = await setup();
    await mk('PRJ-101', 'merged');
    const r = await submit(tool, flow.flow_id, { envelope: failedEnvelope(1), results: failedResults, reopen: ['OTRO-1'] });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('OTRO-1');
  });

  it('failed con reopen vuelve el flow a impl_in_review / qa y deja el evento', async () => {
    const { store, tool, flow, mk } = await setup({ functionalQa: 'optional' });
    await mk('PRJ-101', 'merged');
    await seedFlowStatus(store, flow.flow_id, { status: 'merged', current_phase: 'done' });
    const r = await submit(tool, flow.flow_id, { envelope: failedEnvelope(1), results: failedResults, reopen: ['PRJ-101'] });
    expect(r.ok).toBe(true);
    const after = (await store.getFlow(flow.flow_id))!;
    expect([after.status, after.current_phase]).toEqual(['impl_in_review', 'qa']);
    expect(after.functional_qa).toMatchObject({ verdict: 'failed', reopen: ['PRJ-101'] });
    const ev = (await store.listEvents(flow.flow_id)).find((e) => e.type === 'flow.qa.submitted');
    expect(ev?.payload).toMatchObject({ verdict: 'failed', reopen: ['PRJ-101'] });
  });

  it('passed no acepta reopen y el denominador es el del flow', async () => {
    const { tool, flow, mk } = await setup();
    await mk('PRJ-101', 'merged');
    const conReopen = await submit(tool, flow.flow_id, { envelope: envelope(), results: passedResults, reopen: ['PRJ-101'] });
    expect(conReopen.ok).toBe(false);
    const denominador = await submit(tool, flow.flow_id, { envelope: envelope({ acceptance_criteria: '1/9' }), results: passedResults });
    expect(denominador.ok).toBe(false);
    expect(denominador.error).toContain('denominador');
  });

  it('exige evidencia en todos los casos', async () => {
    const { tool, flow, mk } = await setup();
    await mk('PRJ-101', 'merged');
    const r = await submit(tool, flow.flow_id, { envelope: envelope(), results: [{ case_id: 'E2E-1', status: 'passed' }] });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('evidence_url');
  });
});

describe('re-registro con sufijo ~2', () => {
  const nueva = (reopen_of: string) => ({
    title: 'Corrección',
    description: 'd',
    acceptance_criteria: ['funciona de punta a punta'],
    reopen_of,
  });
  const pmo = () => ctx('pmo-1', ['pmo']);

  it('tras un QA funcional fallido que nombró la clave queda ::PRJ-102~2 y la vieja sigue merged', async () => {
    const { store, tool, createStories, flow, mk } = await setup();
    await mk('PRJ-101', 'merged');
    await mk('PRJ-102', 'merged');
    const fail = await submit(tool, flow.flow_id, { envelope: failedEnvelope(2), results: failedResults, reopen: ['PRJ-102'] });
    expect(fail.ok).toBe(true);

    const r = (await createStories.handler({ flow_id: flow.flow_id, epic_id: 'EPIC-1', stories: [nueva('PRJ-102')] }, pmo())) as Res;
    expect(r.ok).toBe(true);
    const stories = await store.listStoriesByFlow(flow.flow_id);
    expect(stories.find((s) => s.story_id === `${flow.flow_id}::PRJ-102`)?.status).toBe('merged');
    expect(stories.find((s) => s.story_id === `${flow.flow_id}::PRJ-102~2`)).toMatchObject({
      status: 'created',
      external_id: 'PRJ-102',
    });

    // No se puede registrar dos veces por el mismo QA.
    const otra = (await createStories.handler({ flow_id: flow.flow_id, epic_id: 'EPIC-1', stories: [nueva('PRJ-102')] }, pmo())) as Res;
    expect(otra.ok).toBe(false);
  });

  it('sin QA funcional fallido el re-registro se rechaza', async () => {
    const { store, createStories, flow, mk } = await setup();
    await mk('PRJ-102', 'merged');
    const r = (await createStories.handler({ flow_id: flow.flow_id, epic_id: 'EPIC-1', stories: [nueva('PRJ-102')] }, pmo())) as Res;
    expect(r.ok).toBe(false);
    expect(r.error).toContain('QA funcional');
    expect(await store.listStoriesByFlow(flow.flow_id)).toHaveLength(1);
  });

  it('una clave que el QA fallido no nombró se rechaza', async () => {
    const { tool, createStories, flow, mk } = await setup();
    await mk('PRJ-101', 'merged');
    await mk('PRJ-102', 'merged');
    await submit(tool, flow.flow_id, { envelope: failedEnvelope(2), results: failedResults, reopen: ['PRJ-102'] });
    const r = (await createStories.handler({ flow_id: flow.flow_id, epic_id: 'EPIC-1', stories: [nueva('PRJ-101')] }, pmo())) as Res;
    expect(r.ok).toBe(false);
  });

  it('el flow no cierra con una clave reabierta sin registrar, ni se firma un passed encima', async () => {
    const { store, tool, flow, mk } = await setup({ functionalQa: 'optional' });
    await mk('PRJ-101', 'merged');
    await submit(tool, flow.flow_id, { envelope: failedEnvelope(1), results: failedResults, reopen: ['PRJ-101'] });
    const c = await closeFlowIfSettled(store, (await store.getFlow(flow.flow_id))!);
    expect(c.closed).toBe(false);
    const passed = await submit(tool, flow.flow_id, { envelope: envelope(), results: passedResults });
    expect(passed.ok).toBe(false);
    expect(passed.error).toContain('PRJ-101');
  });
});

describe('start_flow fija functional_qa', () => {
  const run = async (fq?: 'off' | 'optional' | 'required') => {
    const store = new InMemoryFlowStore();
    const integrations = new InMemoryIntegrationConfigStore();
    if (fq) integrations.seed('t1', 'demo', { process: ProcessConfig.parse({ functional_qa: fq }) });
    const tool = makeStartFlowTool(store, integrations);
    const res = (await tool.handler(
      { project: 'demo', title: 'Una iniciativa', initiative_type: 'feature' },
      ctx('pm', ['product-manager']),
    )) as Res;
    return (await store.getFlow((res.data as unknown as Flow).flow_id))!;
  };
  it('required / optional se guardan; off y sin config no dejan nada', async () => {
    expect((await run('required')).functional_qa).toEqual({ required: true });
    expect((await run('optional')).functional_qa).toEqual({ required: false });
    expect((await run('off')).functional_qa).toBeUndefined();
    expect((await run()).functional_qa).toBeUndefined();
  });
});
