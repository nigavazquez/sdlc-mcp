import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import { Catalog } from '@sdlc/catalog';
import type { PhaseId, RoleId } from '@sdlc/core';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { InMemoryDirectoryStore } from '../src/oauth/directory-in-memory.js';
import { InMemoryTaskSystemAdapter } from '../src/adapters/in-memory-task-system.js';
import type { TaskSystemProvider } from '../src/adapters/task-system-provider.js';
import { NoOpDocStoreAdapter, type DocStoreProvider, singleDocStore } from '../src/adapters/doc-store-provider.js';
import { makeSubmitPrdTool } from '../src/mcp/tools/submit-prd.js';
import { makeSubmitRfcTool } from '../src/mcp/tools/submit-rfc.js';
import { makeCreateEpicTool } from '../src/mcp/tools/create-epic.js';
import { makeCreateStoriesTool } from '../src/mcp/tools/create-stories.js';
import { approvalPolicyFrom } from '../src/approvals/policy.js';
import type { ApprovalMetrics } from '../src/approvals/metrics.js';
import { registerApprovalRoutes } from '../src/approvals/routes.js';
import { hashApprovalToken } from '../src/approvals/links.js';
import { APPROVER_COOKIE, createApproverSession, csrfToken } from '../src/approvals/session.js';
import { testCtx } from './helpers/tenant-ctx.js';
import { seedFlowStatus } from './helpers/flow-status.js';

/**
 * Historia A6 (#71): el catálogo les dice a los roles que muestren el link y no lo
 * abran, sellado; y las tres métricas de la aprobación de fases. Seams: `Catalog`
 * (el mismo que sirve `get_role_prompt`), las tools MCP y la página con `app.inject`,
 * con un `ApprovalMetrics` que registra.
 */

const CATALOG_ROOT = resolve(__dirname, '../../../packages/catalog');

describe('catálogo', () => {
  const FASES: Array<[RoleId, PhaseId]> = [
    ['product-manager', 'prd-draft'],
    ['product-manager', 'prd-validate'],
    ['tech-lead', 'rfc-draft'],
    ['tech-lead', 'rfc-validate'],
    ['pmo', 'shaping'],
  ];

  it('está sellado con el contenido actual', async () => {
    const catalog = await Catalog.load(CATALOG_ROOT);
    const seal = await catalog.verifySeal();
    expect(seal.status, seal.message).toBe('ok');
  });

  for (const [role, phase] of FASES) {
    it(`${role}/${phase}: indica mostrar el link de aprobación y prohíbe abrirlo`, async () => {
      const catalog = await Catalog.load(CATALOG_ROOT);
      const bundle = await catalog.getRolePrompt(role, phase);
      const skill = bundle.skills.find((s) => s.id === 'skill-approval-link');
      expect(skill, 'la fase carga skill-approval-link').toBeDefined();
      expect(skill!.markdown).toMatch(/Mostrale el link a la persona/);
      expect(skill!.markdown).toMatch(/Nunca abras el link vos/);
      expect(skill!.markdown).toContain('request_approval');
      // La fase misma también lo nombra, no sólo la skill adjunta.
      expect(bundle.system_prompt).toMatch(/no lo abras vos/);
    });
  }
});

class Recorder implements ApprovalMetrics {
  granted_: Array<Record<string, unknown>> = [];
  times: Array<{ seconds: number; attrs: Record<string, unknown> }> = [];
  rejected: Array<Record<string, unknown>> = [];
  granted(a: Record<string, unknown>) {
    this.granted_.push(a);
  }
  timeToApprove(seconds: number, attrs: Record<string, unknown>) {
    this.times.push({ seconds, attrs });
  }
  rejectedMissingApproval(a: Record<string, unknown>) {
    this.rejected.push(a);
  }
}

const gates = readFileSync(resolve(__dirname, 'submit-gates.test.ts'), 'utf8');
const fixture = (name: string) => gates.match(new RegExp(`const ${name} = \`([\\s\\S]*?)\`;`))![1]!;
const PRD = fixture('VALID_PRD');
const RFC = fixture('VALID_RFC');
const SECRET = 's'.repeat(64);
const AUTOR = 'autor@example.com';

const ctx: TenantCtx = testCtx({
  tenantId: 't1',
  userId: AUTOR,
  roles: ['product-manager', 'tech-lead', 'pmo'],
  workspaces: ['p1'],
});

describe('métricas', () => {
  function setup() {
    const metrics = new Recorder();
    const policy = approvalPolicyFrom(['p1'], { publicUrl: 'https://sdlc.example.com', metrics });
    const store = new InMemoryFlowStore();
    const docs: DocStoreProvider = { resolve: async () => singleDocStore(new NoOpDocStoreAdapter()) };
    const tasks = { resolve: async () => new InMemoryTaskSystemAdapter() } as unknown as TaskSystemProvider;
    return {
      metrics,
      store,
      submitPrd: makeSubmitPrdTool(store, docs, undefined, policy),
      submitRfc: makeSubmitRfcTool(store, docs, undefined, policy),
      createEpic: makeCreateEpicTool(store, tasks, policy),
      createStories: makeCreateStoriesTool(store, tasks, policy),
    };
  }

  it('transitions.rejected_missing_approval cuenta cada rechazo con la tool y el artefacto', async () => {
    const s = setup();
    const flow = await s.store.createFlow({ tenant_id: 't1', project: 'p1', slug: 'm', title: 'M' });
    await s.submitPrd.handler({ flow_id: flow.flow_id, prd_markdown: PRD }, ctx);
    // Con el PRD en revisión, el RFC se rechaza por el estado.
    const enRevision = (await s.submitRfc.handler({ flow_id: flow.flow_id, rfc_markdown: RFC, repo_path: 'docs/rfc/x.md' }, ctx)) as {
      ok: boolean;
    };
    expect(enRevision.ok).toBe(false);
    // Un flow en prd_ready sin la aprobación (de antes de la exigencia) también.
    await seedFlowStatus(s.store, flow.flow_id, { status: 'prd_ready', current_phase: 'rfc' });
    const r = (await s.submitRfc.handler({ flow_id: flow.flow_id, rfc_markdown: RFC, repo_path: 'docs/rfc/x.md' }, ctx)) as {
      ok: boolean;
    };
    expect(r.ok).toBe(false);
    // Sin el RFC aprobado, la épica y las historias se rechazan.
    await s.store.updateFlow(flow.flow_id, { rfc_ref: { sha256: 'b'.repeat(64) } });
    await seedFlowStatus(s.store, flow.flow_id, { status: 'rfc_ready', current_phase: 'shaping' });
    expect(((await s.createEpic.handler({ flow_id: flow.flow_id, epic: { title: 'E', description: 'd' } }, ctx)) as { ok: boolean }).ok).toBe(false);
    await s.store.updateFlow(flow.flow_id, { epic_external_id: 'E-1' });
    const st = (await s.createStories.handler(
      { flow_id: flow.flow_id, epic_id: 'E-1', stories: [{ title: 't', description: 'd', acceptance_criteria: ['a', 'b'] }] },
      ctx,
    )) as { ok: boolean };
    expect(st.ok).toBe(false);

    expect(s.metrics.rejected).toEqual([
      { tool: 'submit_rfc', artifact: 'prd', workspace: 'p1' },
      { tool: 'submit_rfc', artifact: 'prd', workspace: 'p1' },
      { tool: 'create_epic', artifact: 'rfc', workspace: 'p1' },
      { tool: 'create_stories', artifact: 'rfc', workspace: 'p1' },
    ]);
  });

  it('con la aprobación vigente no cuenta rechazos', async () => {
    const s = setup();
    const flow = await s.store.createFlow({ tenant_id: 't1', project: 'p1', slug: 'm', title: 'M' });
    const r = (await s.submitPrd.handler({ flow_id: flow.flow_id, prd_markdown: PRD }, ctx)) as {
      data: { flow: { prd_ref: { sha256: string } } };
    };
    await s.store.recordApproval({
      tenant_id: 't1', flow_id: flow.flow_id, artifact: 'prd', sha256: r.data.flow.prd_ref.sha256,
      approved_by: 'pm@example.com', approver_roles: ['product-manager'], self_signed: false,
    });
    await seedFlowStatus(s.store, flow.flow_id, { status: 'prd_ready', current_phase: 'rfc' });
    const ok = (await s.submitRfc.handler({ flow_id: flow.flow_id, rfc_markdown: RFC, repo_path: 'docs/rfc/x.md' }, ctx)) as {
      ok: boolean; error?: string;
    };
    expect(ok.ok, ok.error).toBe(true);
    expect(s.metrics.rejected).toEqual([]);
  });

  it('la página cuenta approvals.granted y registra approvals.time_to_approve_seconds desde el envío', async () => {
    const s = setup();
    const directory = new InMemoryDirectoryStore();
    await directory.upsertMember({ email: AUTOR, workspace_id: 'p1', roles: ['product-manager'] });
    const flow = await s.store.createFlow({ tenant_id: 't1', project: 'p1', slug: 'mi-flow', title: 'Mi flow' });
    const r = (await s.submitPrd.handler({ flow_id: flow.flow_id, prd_markdown: PRD }, ctx)) as {
      ok: boolean; data: { approval: { url: string } };
    };
    const token = r.data.approval.url.split('/approve/')[1]!;
    const enviado = (await s.store.listEvents(flow.flow_id)).find((e) => e.type === 'prd.submitted')!.ts;

    const app = Fastify();
    registerApprovalRoutes(app, { flowStore: s.store, directory, sessionSecret: SECRET, metrics: s.metrics });
    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: `/approve/${token}`,
      headers: {
        cookie: `${APPROVER_COOKIE}=${createApproverSession(SECRET, AUTOR)}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({ csrf: csrfToken(SECRET, hashApprovalToken(token), AUTOR), slug: 'mi-flow' }).toString(),
    });
    expect(res.statusCode, res.body).toBe(200);

    expect(s.metrics.granted_).toEqual([{ artifact: 'prd', self_signed: true, workspace: 'p1' }]);
    expect(s.metrics.times).toHaveLength(1);
    const [approval] = await s.store.listApprovals(flow.flow_id);
    const esperado = (Date.parse(approval!.approved_at) - Date.parse(enviado)) / 1000;
    expect(s.metrics.times[0]).toEqual({ seconds: esperado, attrs: { artifact: 'prd', workspace: 'p1' } });
    expect(s.metrics.times[0]!.seconds).toBeGreaterThanOrEqual(0);

    // Un POST que no aprueba (link ya usado) no cuenta.
    await app.inject({
      method: 'POST',
      url: `/approve/${token}`,
      headers: {
        cookie: `${APPROVER_COOKIE}=${createApproverSession(SECRET, AUTOR)}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({ csrf: csrfToken(SECRET, hashApprovalToken(token), AUTOR), slug: 'mi-flow' }).toString(),
    });
    expect(s.metrics.granted_).toHaveLength(1);
    await app.close();
  });
});
