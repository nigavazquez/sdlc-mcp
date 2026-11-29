import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Catalog } from '@sdlc/catalog';
import { PhaseId, type StoryInput } from '@sdlc/core';
import { loadConfig } from '../src/config.js';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { InMemoryTaskSystemAdapter, ConfigBackedTaskSystemProvider } from '../src/adapters/index.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { buildToolRegistry } from '../src/mcp/tools/index.js';
import { approvalPolicyFrom } from '../src/approvals/policy.js';
import { seedFlowStatus } from './helpers/flow-status.js';
import { testCtx } from './helpers/tenant-ctx.js';

/**
 * Historia B4 (#75): la fase acceptance-review del product-manager, la secuencia
 * nueva de pmo/shaping y el interruptor BACKLOG_APPROVAL_REQUIRED. Seams: `Catalog`
 * (lo que sirve get_role_prompt), `loadConfig` y el registry de tools armado con la
 * política que arma el server.
 */

const CATALOG_ROOT = resolve(__dirname, '../../../packages/catalog');

describe('catálogo', () => {
  it('está sellado con el contenido actual', async () => {
    const seal = await (await Catalog.load(CATALOG_ROOT)).verifySeal();
    expect(seal.status, seal.message).toBe('ok');
  });

  it('product-manager tiene la fase acceptance-review, que muestra el link y prohíbe abrirlo', async () => {
    expect(PhaseId.options).toContain('acceptance-review');
    const catalog = await Catalog.load(CATALOG_ROOT);
    expect(catalog.listRoles().find((r) => r.role === 'product-manager')!.phases).toContain('acceptance-review');
    const bundle = await catalog.getRolePrompt('product-manager', 'acceptance-review');
    expect(bundle.system_prompt).toContain('submit_backlog_draft');
    expect(bundle.system_prompt).toMatch(/Nunca abras el link vos/);
    expect(bundle.skills.map((s) => s.id)).toContain('skill-approval-link');
    expect(await catalog.getNextActions('product-manager', 'acceptance-review')).toEqual(['get_flow_state', 'request_approval']);
  });

  it('pmo/shaping lista la secuencia nueva: borrador, revisión del PM y recién ahí la creación', async () => {
    const catalog = await Catalog.load(CATALOG_ROOT);
    const seq = await catalog.getNextActions('pmo', 'shaping');
    expect(seq).toEqual([
      'get_flow_state',
      'propose_breakdown',
      'submit_backlog_draft',
      'get_role_prompt({role:"product-manager", phase:"acceptance-review", flow_id})',
      'create_epic',
      'create_stories',
      'link_subtasks',
      'sync_backlog',
    ]);
    const prompt = (await catalog.getRolePrompt('pmo', 'shaping')).system_prompt;
    expect(prompt).toContain('submit_backlog_draft');
    expect(prompt).toContain('BACKLOG_APPROVAL_REQUIRED=false');
  });
});

describe('BACKLOG_APPROVAL_REQUIRED', () => {
  const saved = process.env.BACKLOG_APPROVAL_REQUIRED;
  afterEach(() => {
    if (saved === undefined) delete process.env.BACKLOG_APPROVAL_REQUIRED;
    else process.env.BACKLOG_APPROVAL_REQUIRED = saved;
  });

  it('sin la variable o con true/1/* aplica a todos; con false/0/vacío a ninguno; una lista, a esos', () => {
    delete process.env.BACKLOG_APPROVAL_REQUIRED;
    expect(loadConfig().backlogApprovalRequired).toEqual(['*']);
    for (const all of ['true', '1', 'TRUE', '*']) {
      process.env.BACKLOG_APPROVAL_REQUIRED = all;
      expect(loadConfig().backlogApprovalRequired, all).toEqual(['*']);
    }
    for (const off of ['false', '0', 'FALSE', '', '  ']) {
      process.env.BACKLOG_APPROVAL_REQUIRED = off;
      expect(loadConfig().backlogApprovalRequired, JSON.stringify(off)).toEqual([]);
    }
    process.env.BACKLOG_APPROVAL_REQUIRED = ' sdlc-mcp, otro ';
    expect(loadConfig().backlogApprovalRequired).toEqual(['sdlc-mcp', 'otro']);
  });

  const STORIES: StoryInput[] = [{ title: 'Plan', description: 'd', acceptance_criteria: ['a verificar', 'b verificar'] }];
  const ctx = testCtx({ tenantId: 't1', userId: 'pmo@example.com', roles: ['pmo'], workspaces: ['p1', 'sdlc-mcp'] });

  /** El registry como lo arma el server: la política sale de la config. */
  async function crearSinBorrador(project = 'p1') {
    const config = loadConfig();
    const store = new InMemoryFlowStore();
    const registry = buildToolRegistry({
      catalog: await Catalog.load(CATALOG_ROOT),
      store,
      taskSystemProvider: new ConfigBackedTaskSystemProvider({
        configStore: new InMemoryIntegrationConfigStore(),
        inMemory: new InMemoryTaskSystemAdapter(),
      }),
      approvals: approvalPolicyFrom(config.approvalsRequired, { backlogRequired: config.backlogApprovalRequired }),
    });
    let flow = await store.createFlow({ tenant_id: 't1', project, slug: 's', title: 'S' });
    await store.updateFlow(flow.flow_id, { existing_repo: 'https://github.com/acme/x' });
    flow = await seedFlowStatus(store, flow.flow_id, { status: 'rfc_ready', current_phase: 'shaping' });
    const epic = (await registry.get('create_epic')!.handler({ flow_id: flow.flow_id, epic: { title: 'E', description: 'd' } } as never, ctx)) as {
      ok: boolean; error?: string; data?: { epic_ref: { external_id: string } };
    };
    if (!epic.ok) return { epic, stories: undefined, store, flow };
    const stories = (await registry.get('create_stories')!.handler(
      { flow_id: flow.flow_id, epic_id: epic.data!.epic_ref.external_id, stories: STORIES } as never,
      ctx,
    )) as { ok: boolean; error?: string };
    return { epic, stories, store, flow };
  }

  it('GIVEN BACKLOG_APPROVAL_REQUIRED=false WHEN create_stories sin borrador THEN se crean las historias como hoy', async () => {
    process.env.BACKLOG_APPROVAL_REQUIRED = 'false';
    const { epic, stories, store, flow } = await crearSinBorrador();
    expect(epic.ok, epic.error).toBe(true);
    expect(stories!.ok, stories!.error).toBe(true);
    expect(await store.listStoriesByFlow(flow.flow_id)).toHaveLength(1);
  });

  it('GIVEN BACKLOG_APPROVAL_REQUIRED=sdlc-mcp WHEN create_epic sin borrador THEN se rechaza en sdlc-mcp y se crea en otro workspace', async () => {
    process.env.BACKLOG_APPROVAL_REQUIRED = 'sdlc-mcp';
    const enSdlc = await crearSinBorrador('sdlc-mcp');
    expect(enSdlc.epic.ok).toBe(false);
    expect(enSdlc.epic.error).toContain('submit_backlog_draft');
    const enOtro = await crearSinBorrador('p1');
    expect(enOtro.epic.ok, enOtro.epic.error).toBe(true);
    expect(enOtro.stories!.ok, enOtro.stories!.error).toBe(true);
  });

  it('sin la variable, el mismo camino sin borrador se rechaza pidiendo submit_backlog_draft', async () => {
    delete process.env.BACKLOG_APPROVAL_REQUIRED;
    for (const ws of ['p1', 'sdlc-mcp']) {
      const { epic } = await crearSinBorrador(ws);
      expect(epic.ok, ws).toBe(false);
      expect(epic.error).toContain('submit_backlog_draft');
    }
  });
});
