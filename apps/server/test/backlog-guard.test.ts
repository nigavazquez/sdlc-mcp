import { readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { Flow, StoryInput } from '@sdlc/core';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { PostgresFlowStore } from '../src/state/postgres.js';
import { InMemoryTaskSystemAdapter } from '../src/adapters/in-memory-task-system.js';
import type { TaskSystemProvider } from '../src/adapters/task-system-provider.js';
import type { DocStoreProvider } from '../src/adapters/doc-store-provider.js';
import { NoOpDocStoreAdapter, singleDocStore } from '../src/adapters/doc-store-provider.js';
import { makeCreateEpicTool } from '../src/mcp/tools/create-epic.js';
import { makeCreateStoriesTool } from '../src/mcp/tools/create-stories.js';
import { makeSubmitBacklogDraftTool } from '../src/mcp/tools/submit-backlog-draft.js';
import { approvalPolicyFrom } from '../src/approvals/policy.js';
import type { ApprovalMetrics } from '../src/approvals/metrics.js';
import { seedFlowStatus } from './helpers/flow-status.js';
import { testCtx } from './helpers/tenant-ctx.js';

/**
 * Historia B3 (#74): create_epic y create_stories sólo crean el borrador aprobado.
 * Seams: las tools con el store en memoria, un sistema de tareas espiado y la
 * política con `backlogRequired`; el round-trip de la confirmación en Postgres.
 */

const pmo: TenantCtx = testCtx({ tenantId: 't1', userId: 'pmo@example.com', roles: ['pmo'], workspaces: ['p1'] });
const EPIC = { title: 'Pagos en cuotas', description: 'Épica del RFC de cuotas.' };
const STORIES: StoryInput[] = [
  { title: 'Plan de cuotas', description: 'Modelo y API del plan.', acceptance_criteria: ['El contrato del plan está cubierto por tests', 'Rechaza montos negativos'] },
  { title: 'Cobro con reintentos', description: 'Reintenta con idempotencia.', acceptance_criteria: ['No cobra dos veces la misma cuota', 'Reintenta 3 veces con backoff'] },
];

type R = { ok: boolean; error?: string; data?: { epic_ref?: { external_id: string }; criteria_confirmed?: unknown } };

describe('guarda de creación con criterios confirmados', () => {
  let store: InMemoryFlowStore;
  let tasks: InMemoryTaskSystemAdapter;
  let flow: Flow;
  let rejected: Array<Record<string, unknown>>;
  const metrics: ApprovalMetrics = { granted: () => {}, timeToApprove: () => {}, rejectedMissingApproval: (a) => rejected.push(a) };
  const policy = approvalPolicyFrom([], { backlogRequired: true, metrics });
  const provider = () => ({ resolve: async () => tasks }) as unknown as TaskSystemProvider;
  const docs: DocStoreProvider = { resolve: async () => singleDocStore(new NoOpDocStoreAdapter()) };
  const epicTool = () => makeCreateEpicTool(store, provider(), policy);
  const storiesTool = () => makeCreateStoriesTool(store, provider(), policy);

  async function submitDraft(stories = STORIES) {
    const r = (await makeSubmitBacklogDraftTool(store, docs).handler({ flow_id: flow.flow_id, epic: EPIC, stories }, pmo)) as {
      data: { sha256: string };
    };
    return r.data.sha256;
  }
  async function approve(sha: string, by = 'pm@example.com', self = false) {
    await store.recordApproval({
      tenant_id: 't1', flow_id: flow.flow_id, artifact: 'acceptance_criteria', sha256: sha,
      approved_by: by, approver_roles: ['product-manager'], self_signed: self,
    });
  }

  beforeEach(async () => {
    store = new InMemoryFlowStore();
    tasks = new InMemoryTaskSystemAdapter();
    rejected = [];
    flow = await store.createFlow({ tenant_id: 't1', project: 'p1', slug: 'cuotas', title: 'Cuotas' });
    await store.updateFlow(flow.flow_id, { existing_repo: 'https://github.com/acme/pagos' });
    flow = await seedFlowStatus(store, flow.flow_id, { status: 'rfc_ready', current_phase: 'shaping' });
  });

  it('sin borrador: create_epic y create_stories se rechazan con el motivo y no tocan el sistema de tareas', async () => {
    const createEpic = vi.spyOn(tasks, 'createEpic');
    const createStory = vi.spyOn(tasks, 'createStory');
    const e = (await epicTool().handler({ flow_id: flow.flow_id, epic: EPIC }, pmo)) as R;
    expect(e.ok).toBe(false);
    expect(e.error).toContain('submit_backlog_draft');
    await store.updateFlow(flow.flow_id, { epic_external_id: 'E-0' });
    const s = (await storiesTool().handler({ flow_id: flow.flow_id, epic_id: 'E-0', stories: STORIES }, pmo)) as R;
    expect(s.ok).toBe(false);
    expect(s.error).toContain('submit_backlog_draft');
    expect(createEpic).not.toHaveBeenCalled();
    expect(createStory).not.toHaveBeenCalled();
  });

  it('con borrador sin aprobación vigente se rechaza nombrando al product-manager, y cuenta la métrica', async () => {
    const sha = await submitDraft();
    let e = (await epicTool().handler({ flow_id: flow.flow_id, epic: EPIC }, pmo)) as R;
    expect(e.ok).toBe(false);
    expect(e.error).toMatch(/product-manager/);
    expect(e.error).toContain(sha.slice(0, 12));
    expect(rejected).toEqual([{ tool: 'create_epic', artifact: 'acceptance_criteria', workspace: 'p1' }]);

    // Aprobada y después reenviada con otro contenido: la aprobación ya no vale.
    await approve(sha);
    await submitDraft([STORIES[0]!]);
    e = (await epicTool().handler({ flow_id: flow.flow_id, epic: EPIC }, pmo)) as R;
    expect(e.ok).toBe(false);
    expect(e.error).toMatch(/no tienen una aprobación vigente/);
  });

  it('con la aprobación vigente crea la épica del borrador, aunque cambien espacios u orden de claves; otra épica no', async () => {
    await approve(await submitDraft());
    const otra = (await epicTool().handler({ flow_id: flow.flow_id, epic: { ...EPIC, title: 'Otra épica' } }, pmo)) as R;
    expect(otra.ok).toBe(false);
    expect(otra.error).toMatch(/no es la del borrador aprobado/);

    const trivial = { description: `  ${EPIC.description}\n`, title: EPIC.title.replace(' ', '   '), labels: [] };
    const e = (await epicTool().handler({ flow_id: flow.flow_id, epic: trivial }, pmo)) as R;
    expect(e.ok, e.error).toBe(true);
  });

  it('create_stories rechaza historias distintas de las aprobadas y acepta diferencias triviales', async () => {
    await approve(await submitDraft());
    const e = (await epicTool().handler({ flow_id: flow.flow_id, epic: EPIC }, pmo)) as R;
    const epicId = e.data!.epic_ref!.external_id;
    const createStory = vi.spyOn(tasks, 'createStory');

    const cambiada = [{ ...STORIES[1]!, acceptance_criteria: ['No cobra dos veces la misma cuota'] }];
    const r1 = (await storiesTool().handler({ flow_id: flow.flow_id, epic_id: epicId, stories: cambiada }, pmo)) as R;
    expect(r1.ok).toBe(false);
    expect(r1.error).toContain('"Cobro con reintentos"');
    expect(r1.error).toContain('no son las aprobadas');
    expect(createStory).not.toHaveBeenCalled();

    const triviales = STORIES.map((s) => ({
      acceptance_criteria: s.acceptance_criteria.map((c) => ` ${c}  `),
      description: `${s.description}\n\n`,
      title: s.title,
    }));
    const r2 = (await storiesTool().handler({ flow_id: flow.flow_id, epic_id: epicId, stories: triviales }, pmo)) as R;
    expect(r2.ok, r2.error).toBe(true);
    expect(createStory).toHaveBeenCalledTimes(2);
  });

  it('cada historia creada guarda quién confirmó los criterios y cuándo, y el issue lo muestra', async () => {
    await approve(await submitDraft(), 'pm@example.com', true);
    const [aprob] = await store.listApprovals(flow.flow_id);
    const e = (await epicTool().handler({ flow_id: flow.flow_id, epic: EPIC }, pmo)) as R;
    const createStory = vi.spyOn(tasks, 'createStory');
    const r = (await storiesTool().handler({ flow_id: flow.flow_id, epic_id: e.data!.epic_ref!.external_id, stories: STORIES }, pmo)) as R;
    expect(r.ok, r.error).toBe(true);
    expect(r.data!.criteria_confirmed).toEqual({ by: 'pm@example.com', at: aprob!.approved_at, self_signed: true });

    const stories = await store.listStoriesByFlow(flow.flow_id);
    expect(stories).toHaveLength(2);
    for (const s of stories) {
      expect(s).toMatchObject({ criteria_confirmed_by: 'pm@example.com', criteria_confirmed_at: aprob!.approved_at, criteria_self_signed: true });
    }
    const body = createStory.mock.calls[0]![0].description;
    expect(body).toContain('Modelo y API del plan.');
    expect(body).toContain(`Criterios de aceptación confirmados por pm@example.com el ${aprob!.approved_at.slice(0, 10)} (firma propia).`);
  });

  describe('historias con reopen_of', () => {
    async function conPrimeraVuelta() {
      await approve(await submitDraft(), 'pm@example.com');
      const e = (await epicTool().handler({ flow_id: flow.flow_id, epic: EPIC }, pmo)) as R;
      const epicId = e.data!.epic_ref!.external_id;
      const r = (await storiesTool().handler({ flow_id: flow.flow_id, epic_id: epicId, stories: STORIES }, pmo)) as R;
      expect(r.ok, r.error).toBe(true);
      const [vieja] = await store.listStoriesByFlow(flow.flow_id);
      await store.updateStory(vieja!.story_id, { status: 'merged' });
      await store.updateFlow(flow.flow_id, {
        functional_qa: { required: false, verdict: 'failed', reopen: [vieja!.external_id] },
      });
      return { epicId, vieja: vieja! };
    }
    const reabre = (vieja: { external_id: string }, criterios: string[]) => ({
      title: 'Corrección', description: 'd', acceptance_criteria: criterios, reopen_of: vieja.external_id,
    });

    it('con los mismos criterios hereda la confirmación de la que reabre', async () => {
      const { epicId, vieja } = await conPrimeraVuelta();
      const r = (await storiesTool().handler(
        { flow_id: flow.flow_id, epic_id: epicId, stories: [reabre(vieja, vieja.acceptance_criteria.map((c) => ` ${c} `))] },
        pmo,
      )) as R;
      expect(r.ok, r.error).toBe(true);
      expect(r.data!.criteria_confirmed).toMatchObject({ by: 'pm@example.com' });
      const nueva = (await store.listStoriesByFlow(flow.flow_id)).find((s) => s.story_id.endsWith('~2'));
      expect(nueva).toMatchObject({ criteria_confirmed_by: 'pm@example.com' });
    });

    it('con criterios distintos se rechaza y no crea nada', async () => {
      const { epicId, vieja } = await conPrimeraVuelta();
      const createStory = vi.spyOn(tasks, 'createStory');
      const r = (await storiesTool().handler(
        { flow_id: flow.flow_id, epic_id: epicId, stories: [reabre(vieja, ['Un criterio que nadie confirmó'])] },
        pmo,
      )) as R;
      expect(r.ok).toBe(false);
      expect(r.error).toContain('difieren de los confirmados');
      expect(createStory).not.toHaveBeenCalled();
    });

    it('sin aprobación vigente se rechaza aunque traiga sólo reopen_of', async () => {
      const { epicId, vieja } = await conPrimeraVuelta();
      const f = (await store.getFlow(flow.flow_id))!;
      // Borrador reenviado con otro contenido: la aprobación anterior ya no vale.
      await store.updateFlow(flow.flow_id, { backlog_draft: { ...f.backlog_draft!, sha256: 'f'.repeat(64) } });
      const r = (await storiesTool().handler(
        { flow_id: flow.flow_id, epic_id: epicId, stories: [reabre(vieja, vieja.acceptance_criteria)] },
        pmo,
      )) as R;
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(/no tienen una aprobación vigente/);
    });
  });

  describe('reopen_of sin borrador de backlog (flow lite o épica previa a la exigencia)', () => {
    async function sinBorrador(confirmation?: { by: string; at: string; self_signed: boolean }) {
      const e = (await makeCreateEpicTool(store, provider(), approvalPolicyFrom([])).handler({ flow_id: flow.flow_id, epic: EPIC }, pmo)) as R;
      const epicId = e.data!.epic_ref!.external_id;
      const vieja = await store.createStory({
        flow_id: flow.flow_id, external_id: 'EXT-1', external_url: 'https://x/1', title: 'Plan de cuotas',
        acceptance_criteria: STORIES[0]!.acceptance_criteria, ...(confirmation ? { criteria_confirmation: confirmation } : {}),
      });
      await store.updateStory(vieja.story_id, { status: 'merged' });
      await store.updateFlow(flow.flow_id, { functional_qa: { required: false, verdict: 'failed', reopen: ['EXT-1'] } });
      expect((await store.getFlow(flow.flow_id))!.backlog_draft).toBeUndefined();
      return { epicId, vieja };
    }
    const reabre = (vieja: { external_id: string }, criterios: string[]) => ({
      title: 'Corrección', description: 'd', acceptance_criteria: criterios, reopen_of: vieja.external_id,
    });

    it('con la aprobación prendida y sin borrador re-registra con los mismos criterios', async () => {
      const { epicId, vieja } = await sinBorrador();
      const r = (await storiesTool().handler(
        { flow_id: flow.flow_id, epic_id: epicId, stories: [reabre(vieja, vieja.acceptance_criteria)] },
        pmo,
      )) as R;
      expect(r.ok, r.error).toBe(true);
      const nueva = (await store.listStoriesByFlow(flow.flow_id)).find((s) => s.story_id.endsWith('~2'));
      expect(nueva).toBeDefined();
      expect(nueva!.criteria_confirmed_by).toBeUndefined();
    });

    it('copia la confirmación de la historia vieja si la tiene', async () => {
      const { epicId, vieja } = await sinBorrador({ by: 'pm@example.com', at: '2026-01-01T00:00:00.000Z', self_signed: false });
      const r = (await storiesTool().handler(
        { flow_id: flow.flow_id, epic_id: epicId, stories: [reabre(vieja, vieja.acceptance_criteria)] },
        pmo,
      )) as R;
      expect(r.ok, r.error).toBe(true);
      const nueva = (await store.listStoriesByFlow(flow.flow_id)).find((s) => s.story_id.endsWith('~2'));
      expect(nueva).toMatchObject({ criteria_confirmed_by: 'pm@example.com', criteria_confirmed_at: '2026-01-01T00:00:00.000Z', criteria_self_signed: false });
    });

    it('con criterios distintos se rechaza', async () => {
      const { epicId, vieja } = await sinBorrador();
      const r = (await storiesTool().handler({ flow_id: flow.flow_id, epic_id: epicId, stories: [reabre(vieja, ['Otro criterio'])] }, pmo)) as R;
      expect(r.ok).toBe(false);
      expect(r.error).toContain('difieren de los confirmados');
    });
  });

  it('sin la exigencia (backlogRequired apagado) todo sigue como antes y no se marca confirmación', async () => {
    const off = approvalPolicyFrom([]);
    const e = (await makeCreateEpicTool(store, provider(), off).handler({ flow_id: flow.flow_id, epic: EPIC }, pmo)) as R;
    expect(e.ok, e.error).toBe(true);
    const createStory = vi.spyOn(tasks, 'createStory');
    const r = (await makeCreateStoriesTool(store, provider(), off).handler(
      { flow_id: flow.flow_id, epic_id: e.data!.epic_ref!.external_id, stories: STORIES },
      pmo,
    )) as R;
    expect(r.ok, r.error).toBe(true);
    expect(r.data!.criteria_confirmed).toBeUndefined();
    expect(createStory.mock.calls[0]![0].description).toBe('Modelo y API del plan.');
    expect((await store.listStoriesByFlow(flow.flow_id))[0]!.criteria_confirmed_by).toBeUndefined();
  });
});

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
(TEST_DATABASE_URL ? describe : describe.skip)('confirmación de criterios en Postgres (integración)', () => {
  const SCHEMA = 'backlog_guard_test';
  const MIGRATIONS_DIR = resolve(__dirname, '../migrations');
  let adminSql: ReturnType<typeof postgres>;
  let client: ReturnType<typeof postgres>;
  let pg: PostgresFlowStore;

  beforeAll(async () => {
    adminSql = postgres(TEST_DATABASE_URL!, { max: 1 });
    await adminSql.unsafe(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA}`);
    client = postgres(TEST_DATABASE_URL!, { max: 1, connection: { search_path: SCHEMA } });
    for (const file of (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort()) {
      await client.unsafe(await readFile(join(MIGRATIONS_DIR, file), 'utf8'));
    }
    pg = new PostgresFlowStore({ databaseUrl: TEST_DATABASE_URL!, client });
  });
  afterAll(async () => {
    if (pg) await pg.close();
    if (adminSql) {
      await adminSql.unsafe(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
      await adminSql.end({ timeout: 5 });
    }
  });

  it('guarda y lee criteria_confirmed_by/at/self_signed; sin confirmación quedan vacíos', async () => {
    const flow = await pg.createFlow({ tenant_id: 't1', project: 'p1', slug: 'pg', title: 'PG' });
    const at = '2026-11-29T12:00:00.000Z';
    const s = await pg.createStory({
      flow_id: flow.flow_id, external_id: '1', external_url: 'https://github.com/acme/x/issues/1', title: 'T',
      acceptance_criteria: ['a', 'b'], criteria_confirmation: { by: 'pm@example.com', at, self_signed: false },
    });
    expect(s).toMatchObject({ criteria_confirmed_by: 'pm@example.com', criteria_confirmed_at: at, criteria_self_signed: false });
    expect(await pg.getStory(s.story_id)).toMatchObject({ criteria_confirmed_by: 'pm@example.com', criteria_confirmed_at: at, criteria_self_signed: false });
    const sin = await pg.createStory({ flow_id: flow.flow_id, external_id: '2', external_url: 'https://github.com/acme/x/issues/2', title: 'U', acceptance_criteria: ['a', 'b'] });
    expect(sin.criteria_confirmed_by).toBeUndefined();
    expect(sin.criteria_self_signed).toBeUndefined();
  });
});
