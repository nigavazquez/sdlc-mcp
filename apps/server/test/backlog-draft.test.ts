import { readFile, readdir } from 'node:fs/promises';
import { singleDocStore } from '../src/adapters/doc-store-provider.js';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import postgres from 'postgres';
import Fastify from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { DocPublishInput, TenantCtx } from '@sdlc/adapters-contracts';
import type { BacklogDraft, Flow, StoryInput } from '@sdlc/core';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { PostgresFlowStore } from '../src/state/postgres.js';
import { InMemoryDirectoryStore } from '../src/oauth/directory-in-memory.js';
import type { DocStoreProvider } from '../src/adapters/doc-store-provider.js';
import { makeSubmitBacklogDraftTool } from '../src/mcp/tools/submit-backlog-draft.js';
import { makeRequestApprovalTool } from '../src/mcp/tools/request-approval.js';
import { makeGetFlowStateTool } from '../src/mcp/tools/get-flow-state.js';
import { APPROVALS_OFF, approvalPolicyFrom } from '../src/approvals/policy.js';
import { hashApprovalToken } from '../src/approvals/links.js';
import { registerApprovalRoutes } from '../src/approvals/routes.js';
import { APPROVER_COOKIE, createApproverSession, csrfToken } from '../src/approvals/session.js';
import { backlogSha256, canonicalBacklog } from '../src/shaping/backlog-draft.js';
import { seedFlowStatus } from './helpers/flow-status.js';
import { testCtx } from './helpers/tenant-ctx.js';

/**
 * Historia B2 (#73): submit_backlog_draft. Seams: la tool MCP con el store en memoria
 * y un doc store que guarda lo publicado; la página de aprobación con `app.inject`;
 * y el round-trip de `backlog_draft` en Postgres cuando hay TEST_DATABASE_URL.
 */

const pmo: TenantCtx = testCtx({ tenantId: 't1', userId: 'pmo@example.com', roles: ['pmo'], workspaces: ['p1'] });
const dev: TenantCtx = testCtx({ tenantId: 't1', userId: 'dev@example.com', roles: ['developer'], workspaces: ['p1'] });

const EPIC = { title: 'Pagos en cuotas', description: 'Épica del RFC de cuotas.' };
const STORIES: StoryInput[] = [
  { title: 'Plan de cuotas', description: 'Modelo y API del plan.', acceptance_criteria: ['El contrato del plan está cubierto por tests', 'Rechaza montos negativos'] },
  { title: 'Cobro con reintentos', description: 'Reintenta con idempotencia.', acceptance_criteria: ['No cobra dos veces la misma cuota', 'Reintenta 3 veces con backoff'] },
];

function docs() {
  const published: DocPublishInput[] = [];
  const provider: DocStoreProvider = {
    resolve: async () => singleDocStore({
      kind: 'google-drive',
      publish: async (d: DocPublishInput) => {
        published.push(d);
        return { id: 'md-backlog', url: 'https://docs.example.com/backlog', gdoc_id: 'g-backlog' };
      },
      fetch: async () => ({ markdown: '', version: 'x' }),
    }),
  };
  return { published, provider };
}

type Res = {
  ok: boolean;
  error?: string;
  data?: { sha256: string; status: string; doc_url: string | null; approval: { url: string; owner_role: string; artifact: string } };
};

describe('submit_backlog_draft', () => {
  let store: InMemoryFlowStore;
  let flow: Flow;
  let d: ReturnType<typeof docs>;
  const tool = () => makeSubmitBacklogDraftTool(store, d.provider, undefined, approvalPolicyFrom([], { publicUrl: 'https://sdlc.example.com' }));
  const submit = (stories = STORIES, ctx = pmo) => tool().handler({ flow_id: flow.flow_id, epic: EPIC, stories }, ctx) as Promise<Res>;

  beforeEach(async () => {
    store = new InMemoryFlowStore();
    d = docs();
    flow = await store.createFlow({ tenant_id: 't1', project: 'p1', slug: 'cuotas', title: 'Cuotas' });
    await store.updateFlow(flow.flow_id, { rfc_ref: { sha256: 'r'.repeat(64) } });
    flow = await seedFlowStatus(store, flow.flow_id, { status: 'rfc_ready', current_phase: 'shaping' });
  });

  it('GIVEN rfc_ready WHEN el PMO envía épica e historias THEN guarda el borrador con sha256 canónico y publica el Backlog como Draft', async () => {
    const r = await submit();
    expect(r.ok, r.error).toBe(true);
    const sha = backlogSha256(EPIC, STORIES);
    expect(r.data).toMatchObject({ sha256: sha, status: 'draft', doc_url: 'https://docs.example.com/backlog' });

    const saved = (await store.getFlow(flow.flow_id))!.backlog_draft!;
    expect(saved).toMatchObject({ sha256: sha, epic: EPIC, stories: STORIES, submitted_by: 'pmo@example.com' });
    expect(saved.doc_ref).toEqual({ url: 'https://docs.example.com/backlog', external_id: 'md-backlog', gdoc_id: 'g-backlog' });

    expect(d.published).toHaveLength(1);
    const doc = d.published[0]!;
    expect(doc).toMatchObject({ doc_kind: 'backlog', flow_folder: 'cuotas', title: 'Backlog: Cuotas' });
    expect(doc.markdown).toContain('| Estado | Draft |');
    expect(doc.markdown).toContain(`| Versión | ${sha.slice(0, 12)} |`);
    expect(doc.markdown).toContain('### 2. Cobro con reintentos');
    expect(doc.markdown).toContain('- [ ] No cobra dos veces la misma cuota');

    const ev = (await store.listEvents(flow.flow_id)).find((e) => e.type === 'backlog.draft.submitted')!;
    expect(ev.payload).toMatchObject({ sha256: sha, story_count: 2, criteria_count: 4 });
  });

  it('el sha256 es canónico: orden de claves, espacios y campos vacíos no lo cambian; el contenido sí', () => {
    const reordered = STORIES.map((s) => ({ acceptance_criteria: s.acceptance_criteria.map((c) => `  ${c}  `), labels: [], description: `${s.description}\n`, title: s.title.replace(' ', '  ') }));
    expect(backlogSha256({ description: EPIC.description, title: EPIC.title }, reordered as StoryInput[])).toBe(backlogSha256(EPIC, STORIES));
    const otro = [STORIES[0]!, { ...STORIES[1]!, acceptance_criteria: ['No cobra dos veces la misma cuota'] }];
    expect(backlogSha256(EPIC, otro)).not.toBe(backlogSha256(EPIC, STORIES));
    // El orden de las historias sí cuenta.
    expect(backlogSha256(EPIC, [...STORIES].reverse())).not.toBe(backlogSha256(EPIC, STORIES));
    expect(canonicalBacklog(EPIC, STORIES)).toBe(canonicalBacklog(EPIC, STORIES));
  });

  it('reenviar con otro contenido cambia el sha256 y la aprobación anterior deja de estar vigente', async () => {
    const r1 = await submit();
    await store.recordApproval({
      tenant_id: 't1', flow_id: flow.flow_id, artifact: 'acceptance_criteria', sha256: r1.data!.sha256,
      approved_by: 'pm@example.com', approver_roles: ['product-manager'], self_signed: false,
    });
    const gs = makeGetFlowStateTool(store, undefined, APPROVALS_OFF);
    type S = { data: { approvals: Record<string, unknown>; pending_approval: unknown } };
    expect(((await gs.handler({ flow_id: flow.flow_id }, dev)) as S).data.approvals.acceptance_criteria).toBeDefined();

    // Mismo contenido: no invalida.
    const igual = await submit();
    expect(igual.data!.sha256).toBe(r1.data!.sha256);
    expect(((await gs.handler({ flow_id: flow.flow_id }, dev)) as S).data.approvals.acceptance_criteria).toBeDefined();

    const r2 = await submit([STORIES[0]!]);
    expect(r2.data!.sha256).not.toBe(r1.data!.sha256);
    const s = (await gs.handler({ flow_id: flow.flow_id }, dev)) as S;
    expect(s.data.approvals.acceptance_criteria).toBeUndefined();
    expect(s.data.pending_approval).toEqual({ artifact: 'acceptance_criteria', owner_role: 'product-manager' });
    const inv = (await store.listEvents(flow.flow_id)).filter((e) => e.type === 'approval.invalidated');
    expect(inv).toHaveLength(1);
    expect(inv[0]!.payload).toMatchObject({ artifact: 'acceptance_criteria', reason: 'content_changed' });
    expect((await store.getFlow(flow.flow_id))!.backlog_draft!.stories).toHaveLength(1);
  });

  it('la respuesta trae el link de aprobación para product-manager, atado al sha256 del borrador', async () => {
    const r = await submit();
    expect(r.data!.approval).toMatchObject({ artifact: 'acceptance_criteria', owner_role: 'product-manager' });
    const token = /^https:\/\/sdlc\.example\.com\/approve\/([A-Za-z0-9_-]{43})$/.exec(r.data!.approval.url)![1]!;
    expect(await store.getApprovalRequest(hashApprovalToken(token))).toMatchObject({ artifact: 'acceptance_criteria', sha256: r.data!.sha256 });
    // No aprueba nada.
    expect(await store.listApprovals(flow.flow_id)).toEqual([]);
    expect((await store.getFlow(flow.flow_id))!.status).toBe('rfc_ready');
  });

  it('request_approval emite un link nuevo para los criterios aunque el workspace no exija aprobación de fases', async () => {
    const sinDraft = (await makeRequestApprovalTool(store, APPROVALS_OFF).handler({ flow_id: flow.flow_id, artifact: 'acceptance_criteria' }, dev)) as Res;
    expect(sinDraft.ok).toBe(false);
    expect(sinDraft.error).toContain('submit_backlog_draft');
    await submit();
    const r = (await makeRequestApprovalTool(store, APPROVALS_OFF).handler({ flow_id: flow.flow_id, artifact: 'acceptance_criteria' }, dev)) as {
      ok: boolean; error?: string; data?: { approval: { owner_role: string } };
    };
    expect(r.ok, r.error).toBe(true);
    expect(r.data!.approval.owner_role).toBe('product-manager');
  });

  it('rechaza: sin rol pmo/tech-lead, fuera de rfc_ready, con la épica ya creada o con un borrador inválido', async () => {
    expect((await submit(STORIES, dev)).ok).toBe(false);
    expect(d.published).toEqual([]);

    const inval = await submit([{ title: 't', description: 'd', acceptance_criteria: [] }]);
    expect(inval.ok).toBe(false);
    expect(inval.error).toMatch(/validación/);

    await store.updateFlow(flow.flow_id, { epic_external_id: 'E-1' });
    const conEpica = await submit();
    expect(conEpica.ok).toBe(false);
    expect(conEpica.error).toContain('E-1');

    const otro = await store.createFlow({ tenant_id: 't1', project: 'p1', slug: 'otro', title: 'Otro' });
    const r = (await tool().handler({ flow_id: otro.flow_id, epic: EPIC, stories: STORIES }, pmo)) as Res;
    expect(r.ok).toBe(false);
    expect(r.error).toContain('rfc_ready');
    expect((await store.getFlow(otro.flow_id))!.backlog_draft).toBeUndefined();
  });

  it('si el doc store falla, guarda el borrador igual y lo informa', async () => {
    const roto: DocStoreProvider = { resolve: async () => { throw new Error('drive caído'); } };
    const r = (await makeSubmitBacklogDraftTool(store, roto).handler({ flow_id: flow.flow_id, epic: EPIC, stories: STORIES }, pmo)) as Res & {
      data: { publish_error?: string };
    };
    expect(r.ok).toBe(true);
    expect(r.data.publish_error).toBe('drive caído');
    expect(r.data.doc_url).toBeNull();
    expect((await store.getFlow(flow.flow_id))!.backlog_draft!.sha256).toBe(backlogSha256(EPIC, STORIES));
  });
});

describe('aprobación de los criterios en la página', () => {
  it('el PM aprueba: queda la aprobación de acceptance_criteria, backlog.criteria.confirmed y el flow sigue en rfc_ready', async () => {
    const SECRET = 's'.repeat(64);
    const store = new InMemoryFlowStore();
    const directory = new InMemoryDirectoryStore();
    await directory.upsertMember({ email: 'pm@example.com', workspace_id: 'p1', roles: ['product-manager'] });
    let flow = await store.createFlow({ tenant_id: 't1', project: 'p1', slug: 'cuotas', title: 'Cuotas' });
    flow = await seedFlowStatus(store, flow.flow_id, { status: 'rfc_ready', current_phase: 'shaping' });
    const r = (await makeSubmitBacklogDraftTool(store, docs().provider, undefined, approvalPolicyFrom([], { publicUrl: 'https://x' })).handler(
      { flow_id: flow.flow_id, epic: EPIC, stories: STORIES },
      pmo,
    )) as Res;
    const token = r.data!.approval.url.split('/approve/')[1]!;

    const app = Fastify();
    registerApprovalRoutes(app, { flowStore: store, directory, sessionSecret: SECRET });
    await app.ready();
    const cookie = `${APPROVER_COOKIE}=${createApproverSession(SECRET, 'pm@example.com')}`;
    const get = await app.inject({ method: 'GET', url: `/approve/${token}`, headers: { cookie } });
    expect(get.statusCode).toBe(200);
    expect(get.body).toContain('criterios de aceptación');
    expect(get.body).toContain('https://docs.example.com/backlog');
    expect(get.body).toContain('pedida por pmo@example.com');

    const post = await app.inject({
      method: 'POST',
      url: `/approve/${token}`,
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ csrf: csrfToken(SECRET, hashApprovalToken(token), 'pm@example.com'), slug: 'cuotas' }).toString(),
    });
    expect(post.statusCode, post.body).toBe(200);
    const [a] = await store.listApprovals(flow.flow_id);
    expect(a).toMatchObject({ artifact: 'acceptance_criteria', sha256: r.data!.sha256, approved_by: 'pm@example.com', self_signed: false });
    const ev = (await store.listEvents(flow.flow_id)).find((e) => e.type === 'backlog.criteria.confirmed')!;
    expect(ev.payload).toMatchObject({ sha256: r.data!.sha256, approved_by: 'pm@example.com', self_signed: false });
    expect((await store.getFlow(flow.flow_id))!.status).toBe('rfc_ready');
    await app.close();
  });
});

describe('migración 0017', () => {
  const SQL = readFileSync(resolve(__dirname, '../migrations/0017_backlog_draft.sql'), 'utf8');
  it('es aditiva: sólo agrega columnas nulas', () => {
    expect(SQL.replace(/^--.*$/gm, '')).not.toMatch(/\b(DROP|RENAME|NOT NULL)\b/);
    for (const col of ['"backlog_draft" jsonb', '"criteria_confirmed_by" text', '"criteria_confirmed_at" timestamp with time zone', '"criteria_self_signed" boolean']) {
      expect(SQL).toContain(col);
    }
  });
});

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
(TEST_DATABASE_URL ? describe : describe.skip)('backlog_draft en Postgres (integración)', () => {
  const SCHEMA = 'backlog_draft_test';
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

  it('guarda y lee el borrador, y la referencia de acceptance_criteria sale de él', async () => {
    const flow = await pg.createFlow({ tenant_id: 't1', project: 'p1', slug: 'pg', title: 'PG' });
    const draft: BacklogDraft = {
      epic: EPIC, stories: STORIES, sha256: backlogSha256(EPIC, STORIES),
      submitted_by: 'pmo@example.com', submitted_at: '2026-11-29T00:00:00.000Z',
      doc_ref: { url: 'https://docs.example.com/backlog', external_id: 'md' },
    };
    await pg.updateFlow(flow.flow_id, { backlog_draft: draft });
    const got = (await pg.getFlow(flow.flow_id))!;
    expect(got.backlog_draft).toEqual(draft);
    const { approvalRefsOf } = await import('@sdlc/core');
    expect(approvalRefsOf(got).acceptance_criteria).toBe(draft.sha256);
  });
});
