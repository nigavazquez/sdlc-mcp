import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { Flow } from '@sdlc/core';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { InMemoryTaskSystemAdapter } from '../src/adapters/in-memory-task-system.js';
import { ConfigBackedDocStoreProvider } from '../src/adapters/doc-store-provider.js';
import { makeSubmitPrdTool } from '../src/mcp/tools/submit-prd.js';
import { makeSubmitRfcTool } from '../src/mcp/tools/submit-rfc.js';
import { makeSubmitChangeNoteTool } from '../src/mcp/tools/submit-change-note.js';
import { makeSubmitBacklogDraftTool } from '../src/mcp/tools/submit-backlog-draft.js';
import { seedFlowStatus } from './helpers/flow-status.js';
import { testCtx } from './helpers/tenant-ctx.js';
import { NOTA_OK, STORY_OK } from './helpers/change-note.js';

/**
 * #306: con destinos secundarios el principal es obligatorio. Si no se puede armar (falta el
 * secret) la tool falla nombrándolo y no guarda nada. Seam: el provider real con la config en
 * memoria, un Drive sin secret_ref de principal y un repo de secundario.
 */

const ctx: TenantCtx = testCtx({
  tenantId: 't1', userId: 'u', roles: ['product-manager', 'tech-lead', 'pmo', 'developer'], workspaces: ['p1'],
  resolveSecret: async () => 'secret',
});

const gates = readFileSync(resolve(__dirname, 'submit-gates.test.ts'), 'utf8');
const fixture = (name: string): string => {
  const m = gates.match(new RegExp(`const ${name} = \`([\\s\\S]*?)\`;`));
  if (!m) throw new Error(`fixture ${name} no encontrado`);
  return m[1]!;
};
const PRD = fixture('VALID_PRD');
const RFC = fixture('VALID_RFC');

type R = { ok: boolean; error?: string };

describe('principal sin secret con secundarios', () => {
  let store: InMemoryFlowStore;
  let flow: Flow;
  let docs: ConfigBackedDocStoreProvider;

  const provider = (primaryTieneSecret: boolean) => {
    const configs = new InMemoryIntegrationConfigStore();
    configs.seed('t1', 'p1', {
      doc_store: [
        { kind: 'google-drive', ...(primaryTieneSecret ? { secret_ref: 'x://d' } : {}), settings: { rootFolderId: 'root' } },
        { kind: 'github-repo', secret_ref: 'x://g', settings: { owner: 'o', repo: 'r' } },
      ],
    });
    return new ConfigBackedDocStoreProvider({ configStore: configs });
  };

  beforeEach(async () => {
    store = new InMemoryFlowStore();
    docs = provider(false);
    flow = await store.createFlow({ tenant_id: 't1', project: 'p1', slug: 'f', title: 'F', initiative_type: 'fix' });
  });

  async function sinEfectos(r: R, antes: Flow) {
    expect(r.ok).toBe(false);
    expect(r.error).toContain('destino principal (google-drive)');
    expect(r.error).toContain('secret_ref');
    const despues = (await store.getFlow(flow.flow_id))!;
    expect(despues.status).toBe(antes.status);
    expect(despues.prd_ref).toBeUndefined();
    expect(despues.rfc_ref).toBeUndefined();
    expect(despues.change_note_ref).toBeUndefined();
    expect(despues.backlog_draft).toBeUndefined();
    expect(await store.listEvents(flow.flow_id)).toEqual([]);
  }

  it('submit_prd falla nombrando el principal y no guarda nada', async () => {
    flow = await store.createFlow({ tenant_id: 't1', project: 'p1', slug: 'prd', title: 'P' });
    const r = (await makeSubmitPrdTool(store, docs).handler({ flow_id: flow.flow_id, prd_markdown: PRD }, ctx)) as R;
    await sinEfectos(r, flow);
  });

  it('submit_rfc falla nombrando el principal y no guarda nada', async () => {
    flow = await store.createFlow({ tenant_id: 't1', project: 'p1', slug: 'rfc', title: 'R' });
    const antes = await seedFlowStatus(store, flow.flow_id, { status: 'prd_ready', current_phase: 'rfc' });
    const r = (await makeSubmitRfcTool(store, docs).handler(
      { flow_id: flow.flow_id, rfc_markdown: RFC, repo_path: '/docs/rfc/x.md' },
      ctx,
    )) as R;
    await sinEfectos(r, antes);
  });

  it('submit_change_note falla nombrando el principal y no crea nada', async () => {
    const taskProvider = { resolve: async () => new InMemoryTaskSystemAdapter() } as never;
    const r = (await makeSubmitChangeNoteTool(store, taskProvider, docs).handler(
      { flow_id: flow.flow_id, change_note_markdown: NOTA_OK, stories: [STORY_OK] },
      ctx,
    )) as R;
    await sinEfectos(r, flow);
    expect(await store.listStoriesByFlow(flow.flow_id)).toEqual([]);
  });

  it('submit_backlog_draft falla nombrando el principal y no guarda el borrador', async () => {
    flow = await store.createFlow({ tenant_id: 't1', project: 'p1', slug: 'bl', title: 'B' });
    const antes = await seedFlowStatus(store, flow.flow_id, { status: 'rfc_ready', current_phase: 'shaping' });
    const r = (await makeSubmitBacklogDraftTool(store, docs).handler(
      { flow_id: flow.flow_id, epic: { title: 'E', description: 'd' }, stories: [STORY_OK] },
      ctx,
    )) as R;
    await sinEfectos(r, antes);
  });
});
