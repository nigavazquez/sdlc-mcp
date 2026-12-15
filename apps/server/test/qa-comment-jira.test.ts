/**
 * Historia #271 (épica #259): el QA se publica como comentario en el ticket de Jira.
 * Los tests no le pegan a Jira real: `fetch` es falso.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { annotationMarker, type TaskSystemAdapter, type TenantCtx } from '@sdlc/adapters-contracts';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { InMemoryAdminStore } from '../src/admin/in-memory.js';
import { InMemoryTaskSystemAdapter } from '../src/adapters/in-memory-task-system.js';
import { JiraSettings, JiraTaskSystemAdapter } from '../src/adapters/jira-task-system.js';
import type { TaskSystemProvider } from '../src/adapters/task-system-provider.js';
import { makeSubmitQaResultsTool, evidenceProblem, evidenceHostAllowlist } from '../src/mcp/tools/submit-qa-results.js';
import { makeSubmitFlowQaResultsTool } from '../src/mcp/tools/submit-flow-qa-results.js';
import { publishQaComment, qaCommentGenerationSize, setQaCommentTestHooks, settleQaComments } from '../src/signoff/qa-comment.js';
import { validateIntegrationConfig } from '../src/integrations/validate.js';
import { testCtx } from './helpers/tenant-ctx.js';
import { seedFlowStatus } from './helpers/flow-status.js';

const qaCtx = (): TenantCtx => testCtx({ tenantId: 't1', userId: 'quinn', roles: ['qa'], workspaces: ['demo'] });
const HASH = `sha256:${'a'.repeat(64)}`;
const env = (ac: string) => ({
  schema: 'sdlc.qa-result/v1',
  test_command: 'pnpm test',
  test_exit_code: 0,
  test_output_hash: HASH,
  acceptance_criteria: ac,
});
const EVIDENCE = 'https://ci.acme-corp.dev/runs/1';
const MARKER = '<!-- sdlc-annotation:qa-comment%3Astory%3A';

interface Call {
  method: string;
  url: string;
  body?: any;
}

/** Jira falso: guarda comentarios en memoria; `properties` se puede apagar. */
function fakeJira(opts: { listProperties?: boolean; failWrites?: number; slowPosts?: Promise<void>; slowFirstGet?: Promise<void> } = {}) {
  let firstGetGate = opts.slowFirstGet;
  const calls: Call[] = [];
  const comments: Array<{ id: string; body: unknown; properties: any[] }> = [];
  let failWrites = opts.failWrites ?? 0;
  const failNext = (n: number) => void (failWrites = n);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      const method = init.method ?? 'GET';
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, body });
      const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
      if (method !== 'GET' && failWrites > 0) {
        failWrites--;
        return json({}, 503);
      }
      const prop = /\/comment\/(\d+)\/properties\/sdlc-annotation$/.exec(url);
      if (prop) {
        const c = comments.find((x) => x.id === prop[1]);
        return c?.properties[0] ? json(c.properties[0]) : json({}, 404);
      }
      if (method === 'POST' && url.includes('/comment/list')) {
        const ids = (body.ids as number[]).map(String);
        return json({ values: comments.filter((c) => ids.includes(c.id)).map((c) => ({ id: c.id, properties: c.properties })) });
      }
      if (method === 'POST' && opts.slowPosts) await opts.slowPosts;
      if (method === 'GET' && firstGetGate) {
        const g = firstGetGate;
        firstGetGate = undefined;
        await g; // la primera lectura queda colgada: el estado de la lista se toma tarde
      }
      if (method === 'GET') {
        return json({
          comments: comments.map((c) => (opts.listProperties === false ? { id: c.id, body: c.body } : c)),
          total: comments.length,
        });
      }
      if (method === 'POST') {
        const id = String(100 + comments.length);
        comments.push({ id, body: body.body, properties: body.properties ?? [] });
        return json({ id });
      }
      const m = /\/comment\/(\d+)/.exec(url)!;
      const c = comments.find((x) => x.id === m[1])!;
      c.body = body.body;
      return json({ id: c.id });
    }),
  );
  return { calls, comments, failNext, writes: () => calls.filter((c) => c.method !== 'GET' && !c.url.includes('/comment/list')) };
}

function jiraProvider(settings: Record<string, unknown>): TaskSystemProvider {
  const adapter = new JiraTaskSystemAdapter({
    credential: 'bot@empresa.com:tok',
    settings: JiraSettings.parse({ site: 'empresa.atlassian.net', project_key: 'PRJ', ...settings }),
    sleep: async () => {},
  });
  return { resolve: async () => adapter };
}

async function seedStory(store: InMemoryFlowStore) {
  const flow = await store.createFlow({ tenant_id: 't1', project: 'demo', slug: 'hu', title: 'HU' });
  await seedFlowStatus(store, flow.flow_id, {
    status: 'impl_in_review',
    current_phase: 'implementation',
    epic_external_id: 'EPIC-1',
    functional_qa: { required: false },
    spec_ref: { external_id: 'PRJ-1', url: 'https://empresa.atlassian.net/browse/PRJ-1', sha256: 'x', pending_count: 0 },
    existing_repo: 'https://github.com/acme/app',
  } as never);
  const s = await store.createStory({
    flow_id: flow.flow_id,
    external_id: 'PRJ-101',
    external_url: 'https://empresa.atlassian.net/browse/PRJ-101',
    title: 'Login',
    acceptance_criteria: ['funciona'],
  });
  const story = await store.updateStory(s.story_id, {
    status: 'in_review',
    assignee: 'dev-1',
    qa_plan: { cases: [{ case_id: 'AC-1', description: 'funciona', type: 'ac' }], generated_at: '2026-12-02T00:00:00Z' },
  });
  return { flow, story };
}

const results = [{ case_id: 'AC-1', status: 'passed', evidence_url: EVIDENCE }];
const submitStory = (tool: ReturnType<typeof makeSubmitQaResultsTool>, story_id: string, extra: Record<string, unknown> = {}) =>
  tool.handler({ story_id, results, envelope: env('1/1'), verdict: 'passed', ...extra } as never, qaCtx()) as Promise<{
    ok: boolean;
    error?: string;
    data?: Record<string, any>;
  }>;

beforeEach(() => setQaCommentTestHooks({ sleep: async () => {} }));
afterEach(async () => {
  await settleQaComments();
  setQaCommentTestHooks();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function setupStory(settings: Record<string, unknown>) {
  const store = new InMemoryFlowStore();
  const { flow, story } = await seedStory(store);
  const tool = makeSubmitQaResultsTool(store, jiraProvider(settings), { adminStore: new InMemoryAdminStore() });
  return { store, flow, story, tool };
}

describe('QA por ticket comentado en Jira', () => {
  it('con comment y qa_comment deja un comentario con ambiente, módulo, resultado, criterios y evidencia', async () => {
    const jira = fakeJira();
    const { tool, story } = await setupStory({ capabilities: ['read', 'comment'], qa_comment: true });
    const r = await submitStory(tool, story.story_id, { environment: 'staging', module: 'login' });
    expect(r.ok).toBe(true);
    expect(r.data?.qa_comment).toBe('posted');
    const post = jira.writes()[0]!;
    expect(post).toMatchObject({ method: 'POST' });
    expect(post.url).toContain('/issue/PRJ-101/comment');
    const text = JSON.stringify(post.body.body);
    expect(text).toContain('Ambiente: staging');
    expect(text).toContain('Módulo: login');
    expect(text).toContain('passed');
    expect(text).toContain('1/1');
    expect(text).toContain(EVIDENCE);
    expect(post.body.properties[0].value.marker).toContain(MARKER);
  });

  it('reenviar el QA no duplica el comentario (properties en el listado)', async () => {
    const jira = fakeJira();
    const { tool, story, store } = await setupStory({ capabilities: ['read', 'comment'], qa_comment: true });
    await submitStory(tool, story.story_id);
    await store.updateStory(story.story_id, { status: 'in_review' });
    await submitStory(tool, story.story_id);
    expect(jira.comments).toHaveLength(1);
    expect(jira.writes().map((c) => c.method)).toEqual(['POST', 'PUT']);
  });

  it('reenviar no duplica aunque Jira NO devuelva properties en el listado (consulta por comentario)', async () => {
    const jira = fakeJira({ listProperties: false });
    const { tool, story, store } = await setupStory({ capabilities: ['read', 'comment'], qa_comment: true });
    await submitStory(tool, story.story_id);
    await store.updateStory(story.story_id, { status: 'in_review' });
    await submitStory(tool, story.story_id);
    expect(jira.comments).toHaveLength(1);
    expect(jira.calls.some((c) => c.url.includes('/comment/list'))).toBe(true);
  });

  it('las propiedades se leen en lote: una llamada, sin GET por comentario', async () => {
    const jira = fakeJira({ listProperties: false });
    const { tool, story, store } = await setupStory({ capabilities: ['read', 'comment'], qa_comment: true });
    for (let i = 0; i < 30; i++) jira.comments.push({ id: String(500 + i), body: { x: i }, properties: [] });
    await submitStory(tool, story.story_id);
    await store.updateStory(story.story_id, { status: 'in_review' });
    await submitStory(tool, story.story_id);
    expect(jira.comments).toHaveLength(31);
    expect(jira.calls.filter((c) => /\/comment\/\d+\/properties\//.test(c.url))).toHaveLength(0);
    // 2.ª entrega: 1 lectura de la lista + 1 lote.
    expect(jira.calls.filter((c) => c.url.includes('/comment/list'))).toHaveLength(2);
  });

  it('con Jira lento la tool responde sin esperar y el comentario se completa en segundo plano', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const jira = fakeJira({ slowPosts: gate });
    setQaCommentTestHooks({ sleep: async () => {}, firstAttemptMs: 20 });
    const { tool, story, store, flow } = await setupStory({ capabilities: ['read', 'comment'], qa_comment: true });
    const r = await submitStory(tool, story.story_id);
    expect(r.ok).toBe(true);
    expect(r.data?.qa_comment).toBe('retrying');
    expect(jira.comments).toHaveLength(0);
    release();
    await settleQaComments();
    expect(jira.comments).toHaveLength(1);
    // La demora no es un fallo: no queda qa.comment.failed.
    expect((await store.listEvents(flow.flow_id)).some((e) => e.type === 'qa.comment.failed')).toBe(false);
  });

  it('un reintento pendiente se cancela si llega un QA nuevo y no pisa el comentario nuevo', async () => {
    const jira = fakeJira({ failWrites: 1 });
    let unblock!: () => void;
    const gate = new Promise<void>((r) => (unblock = r));
    setQaCommentTestHooks({ sleep: () => gate });
    const { tool, story, store } = await setupStory({ capabilities: ['read', 'comment'], qa_comment: true });
    const r1 = await submitStory(tool, story.story_id);
    expect(r1.data?.qa_comment).toBe('retrying');
    await store.updateStory(story.story_id, { status: 'in_review' });
    const r2 = await submitStory(tool, story.story_id, { verdict: 'failed', block_reason: 'rompe', results: [{ case_id: 'AC-1', status: 'failed', evidence_url: EVIDENCE }] });
    expect(r2.data?.qa_comment).toBe('posted');
    const writesBefore = jira.writes().length;
    unblock();
    await settleQaComments();
    expect(jira.writes()).toHaveLength(writesBefore); // el reintento viejo no escribió
    expect(jira.comments).toHaveLength(1);
    expect(JSON.stringify(jira.comments[0]!.body)).toContain('failed');
  });

  it('el estado de generaciones se limpia al terminar cada entrega (con reintento y con 2.ª entrega aceptada)', async () => {
    const jira = fakeJira({ failWrites: 1 });
    let unblock!: () => void;
    const gate = new Promise<void>((r) => (unblock = r));
    setQaCommentTestHooks({ sleep: () => gate });
    const { tool, story, store } = await setupStory({ capabilities: ['read', 'comment'], qa_comment: true });
    await submitStory(tool, story.story_id);
    expect(qaCommentGenerationSize()).toBeGreaterThan(0); // reintento en espera: el slot está vivo
    unblock();
    await settleQaComments();
    expect(qaCommentGenerationSize()).toBe(0);
    // 2.ª entrega: el QA pasado se reabre a in_review para que la tool la acepte de verdad.
    await store.updateStory(story.story_id, { status: 'in_review' });
    const r2 = await submitStory(tool, story.story_id);
    expect(r2.ok).toBe(true);
    expect(r2.data?.qa_comment).toBe('posted');
    await settleQaComments();
    expect(jira.comments).toHaveLength(1);
    expect(qaCommentGenerationSize()).toBe(0);
  });

  it('un primer intento lento no pisa ni duplica el comentario de un QA nuevo', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const jira = fakeJira({ slowFirstGet: gate });
    setQaCommentTestHooks({ sleep: async () => {}, firstAttemptMs: 20 });
    const { tool, story, store } = await setupStory({ capabilities: ['read', 'comment'], qa_comment: true });
    const r1 = await submitStory(tool, story.story_id);
    expect(r1.data?.qa_comment).toBe('retrying');
    await store.updateStory(story.story_id, { status: 'in_review' });
    await submitStory(tool, story.story_id, { verdict: 'failed', block_reason: 'rompe', results: [{ case_id: 'AC-1', status: 'failed', evidence_url: EVIDENCE }] });
    release();
    await settleQaComments();
    expect(jira.comments).toHaveLength(1);
    expect(JSON.stringify(jira.comments[0]!.body)).toContain('failed');
  });

  it('con comentarios duplicados con el mismo marcador se actualiza el más nuevo', async () => {
    const jira = fakeJira();
    const { tool, story, store } = await setupStory({ capabilities: ['read', 'comment'], qa_comment: true });
    await submitStory(tool, story.story_id);
    jira.comments.push({ id: '200', body: jira.comments[0]!.body, properties: jira.comments[0]!.properties });
    await store.updateStory(story.story_id, { status: 'in_review' });
    await submitStory(tool, story.story_id);
    const put = jira.writes().find((c) => c.method === 'PUT')!;
    expect(put.url).toContain('/comment/200');
  });

  it('un reintento viejo no escribe tras liberarse el slot: la generación nunca se reutiliza', async () => {
    const jira = fakeJira({ failWrites: 1 });
    const unblock: Array<() => void> = [];
    // Cada reintento espera su propia compuerta: QA1 despierta antes que QA3.
    setQaCommentTestHooks({ sleep: () => new Promise<void>((r) => unblock.push(r)) });
    const { tool, story, store, flow } = await setupStory({ capabilities: ['read', 'comment'], qa_comment: true });
    const reopen = () => store.updateStory(story.story_id, { status: 'in_review' });
    const r1 = await submitStory(tool, story.story_id, { environment: 'qa-uno' });
    expect(r1.data?.qa_comment).toBe('retrying'); // QA1 falla y espera el reintento
    await reopen();
    const r2 = await submitStory(tool, story.story_id, { environment: 'qa-dos' });
    expect(r2.data?.qa_comment).toBe('posted'); // QA2 escribe y libera el slot
    jira.failNext(1);
    await reopen();
    const r3 = await submitStory(tool, story.story_id, { environment: 'qa-tres' });
    expect(r3.data?.qa_comment).toBe('retrying'); // QA3 falla y espera con el slot de nuevo vivo
    expect(unblock).toHaveLength(2);
    unblock[0]!(); // despierta QA1: ya hay un QA más nuevo, no debe escribir
    await new Promise((r) => setTimeout(r, 20));
    expect(jira.comments).toHaveLength(1);
    expect(JSON.stringify(jira.comments[0]!.body)).toContain('qa-dos');
    unblock[1]!();
    await settleQaComments();
    expect(jira.comments).toHaveLength(1);
    const body = JSON.stringify(jira.comments[0]!.body);
    expect(body).toContain('qa-tres'); // gana el QA más nuevo, no el viejo
    expect(body).not.toContain('qa-uno');
    const events = await store.listEvents(flow.flow_id);
    expect(events.filter((e) => e.type === 'qa.comment.failed')).toHaveLength(0);
  });

  it('un intento descartado por un QA más nuevo no se reporta como posted', async () => {
    fakeJira({ failWrites: 1 });
    let unblock!: () => void;
    const gate = new Promise<void>((r) => (unblock = r));
    setQaCommentTestHooks({ sleep: () => gate, firstAttemptMs: 20 });
    const { tool, story, store } = await setupStory({ capabilities: ['read', 'comment'], qa_comment: true });
    await submitStory(tool, story.story_id);
    await store.updateStory(story.story_id, { status: 'in_review' });
    const r2 = await submitStory(tool, story.story_id);
    expect(r2.data?.qa_comment).toBe('posted');
    unblock();
    await settleQaComments();
    expect(qaCommentGenerationSize()).toBe(0);
  });

  it('la actualización no notifica a los watchers (notifyUsers=false)', async () => {
    const jira = fakeJira();
    const { tool, story, store } = await setupStory({ capabilities: ['read', 'comment'], qa_comment: true });
    await submitStory(tool, story.story_id);
    await store.updateStory(story.story_id, { status: 'in_review' });
    await submitStory(tool, story.story_id);
    const put = jira.writes().find((c) => c.method === 'PUT')!;
    expect(put.url).toContain('notifyUsers=false');
  });

  it('si el comentario falla el QA queda registrado, queda qa.comment.failed y se reintenta', async () => {
    const jira = fakeJira({ failWrites: 2 });
    const { tool, story, store, flow } = await setupStory({ capabilities: ['read', 'comment'], qa_comment: true });
    const r = await submitStory(tool, story.story_id);
    expect(r.ok).toBe(true);
    expect(r.data?.qa_comment).toBe('retrying');
    expect((await store.getStory(story.story_id))?.status).toBe('qa_passed');
    expect((await store.listEvents(flow.flow_id)).filter((e) => e.type === 'qa.results.submitted')).toHaveLength(1);
    await settleQaComments();
    // Un fallo que se recupera no es un `failed`: queda un evento de reintento, no una alerta.
    const events = await store.listEvents(flow.flow_id);
    expect(events.filter((e) => e.type === 'qa.comment.failed')).toHaveLength(0);
    const retrying = events.filter((e) => e.type === 'qa.comment.retrying');
    expect(retrying).toHaveLength(1);
    expect(retrying[0]!.payload).toMatchObject({ external_id: 'PRJ-101', attempts: 1 });
    // Dos escrituras fallidas y la tercera entra: un solo comentario.
    expect(jira.comments).toHaveLength(1);
  });

  it('si se agotan los reintentos queda un solo qa.comment.failed (y un retrying)', async () => {
    fakeJira({ failWrites: 99 });
    const sleeps: number[] = [];
    setQaCommentTestHooks({ sleep: async (ms) => void sleeps.push(ms) });
    const { tool, story, store, flow } = await setupStory({ capabilities: ['read', 'comment'], qa_comment: true });
    await submitStory(tool, story.story_id);
    await settleQaComments();
    expect(sleeps).toEqual([1_000, 5_000, 20_000, 60_000]);
    const events = await store.listEvents(flow.flow_id);
    const failed = events.filter((e) => e.type === 'qa.comment.failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]!.payload).toMatchObject({ attempts: 5 });
    expect(events.filter((e) => e.type === 'qa.comment.retrying')).toHaveLength(1);
    expect((await store.getStory(story.story_id))?.status).toBe('qa_passed');
  });

  it('sin la capacidad comment o con qa_comment false no hay ninguna llamada de escritura (ni de lectura)', async () => {
    for (const settings of [
      { capabilities: ['read'], qa_comment: false },
      { capabilities: ['read', 'comment'], qa_comment: false },
    ]) {
      const jira = fakeJira();
      const { tool, story } = await setupStory(settings);
      const r = await submitStory(tool, story.story_id);
      expect(r.ok).toBe(true);
      expect(r.data?.qa_comment).toBe('skipped');
      expect(jira.calls).toHaveLength(0);
    }
  });

  it('otros sistemas de tareas no comentan', async () => {
    const store = new InMemoryFlowStore();
    const { story } = await seedStory(store);
    const mem = new InMemoryTaskSystemAdapter();
    const spy = vi.spyOn(mem, 'annotate');
    vi.spyOn(mem, 'transition').mockResolvedValue(undefined);
    const tool = makeSubmitQaResultsTool(store, { resolve: async () => mem as TaskSystemAdapter }, { adminStore: new InMemoryAdminStore() });
    const r = await submitStory(tool, story.story_id);
    expect(r.ok).toBe(true);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('QA funcional comentado en el ticket ancla', () => {
  async function setupFlow(settings: Record<string, unknown>) {
    const store = new InMemoryFlowStore();
    const { flow, story } = await seedStory(store);
    await store.updateStory(story.story_id, { status: 'merged' });
    const tool = makeSubmitFlowQaResultsTool(store, {
      adminStore: new InMemoryAdminStore(),
      taskSystemProvider: jiraProvider(settings),
    });
    return { store, flow, tool };
  }
  const submit = (tool: ReturnType<typeof makeSubmitFlowQaResultsTool>, flow_id: string, extra: Record<string, unknown> = {}) =>
    tool.handler({ flow_id, envelope: env('1/1'), results, ...extra } as never, qaCtx()) as Promise<{ ok: boolean; data?: Record<string, any> }>;

  it('comenta en el ancla con ambiente y módulo, y reenviar no duplica', async () => {
    const jira = fakeJira();
    const { tool, flow, store } = await setupFlow({ capabilities: ['read', 'comment'], qa_comment: true });
    const r = await submit(tool, flow.flow_id, { environment: 'uat', module: 'checkout' });
    expect(r.ok).toBe(true);
    expect(r.data?.qa_comment).toBe('posted');
    const post = jira.writes()[0]!;
    expect(post.url).toContain('/issue/PRJ-1/comment');
    expect(JSON.stringify(post.body.body)).toContain('Ambiente: uat');
    expect(JSON.stringify(post.body.body)).toContain('Módulo: checkout');
    // Reenvío con el flow reabierto: el mismo marcador actualiza.
    await seedFlowStatus(store, flow.flow_id, { status: 'impl_in_review', current_phase: 'qa' });
    await submit(tool, flow.flow_id);
    expect(jira.comments).toHaveLength(1);
  });

  it('con qa_comment apagado no hay llamadas a Jira', async () => {
    const jira = fakeJira();
    const { tool, flow } = await setupFlow({ capabilities: ['read', 'comment'], qa_comment: false });
    const r = await submit(tool, flow.flow_id);
    expect(r.ok).toBe(true);
    expect(jira.calls).toHaveLength(0);
  });

  it('un fallo al comentar no deshace el QA funcional', async () => {
    fakeJira({ failWrites: 1 });
    const { tool, flow, store } = await setupFlow({ capabilities: ['read', 'comment'], qa_comment: true });
    const r = await submit(tool, flow.flow_id);
    expect(r.ok).toBe(true);
    await settleQaComments();
    const events = await store.listEvents(flow.flow_id);
    expect(events.some((e) => e.type === 'flow.qa.submitted')).toBe(true);
    expect(events.some((e) => e.type === 'qa.comment.retrying')).toBe(true);
  });
});

describe('configuración y evidencia', () => {
  it('qa_comment: true sin comment se rechaza al guardar la configuración', () => {
    const errors = validateIntegrationConfig({
      task_system: {
        kind: 'jira',
        secret_ref: 'SECRET_JIRA_PRJ',
        settings: { site: 'empresa.atlassian.net', project_key: 'PRJ', capabilities: ['read'], qa_comment: true },
      },
    } as never);
    expect(JSON.stringify(errors)).toContain('qa_comment');
  });

  it('el host del sitio Jira en QA_EVIDENCE_HOST_ALLOWLIST se acepta como evidencia', () => {
    const allow = evidenceHostAllowlist({ QA_EVIDENCE_HOST_ALLOWLIST: 'github.com,empresa.atlassian.net' } as never);
    expect(evidenceProblem('https://empresa.atlassian.net/browse/PRJ-101?focusedCommentId=1', allow)).toBeNull();
    expect(evidenceProblem('https://otra.atlassian.net/browse/PRJ-101', allow)).toContain('QA_EVIDENCE_HOST_ALLOWLIST');
  });
});

describe('publishQaComment y envíos superados (#475)', () => {
  const annotation = { labels: [], body: `${annotationMarker('qa-comment:story:s1')}\ncuerpo` };
  const target = { scope: 'story' as const, external_id: 'PRJ-1', annotation };
  const okAdapter = { annotate: async () => undefined } as unknown as TaskSystemAdapter;

  async function deps() {
    const store = new InMemoryFlowStore();
    const flow = await store.createFlow({ tenant_id: 't1', project: 'demo', slug: 'hu', title: 'HU' });
    return { store, flowId: flow.flow_id, ctx: qaCtx() };
  }

  it('un envío descartado por uno más nuevo devuelve superseded', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    setQaCommentTestHooks({ sleep: async () => {}, firstAttemptMs: 5_000 });
    const d = await deps();
    const first = publishQaComment(d, async () => { await gate; return okAdapter; }, target);
    const second = publishQaComment(d, async () => okAdapter, target);
    release();
    expect(await first).toBe('superseded');
    expect(await second).toBe('posted');
    await settleQaComments();
  });

  it('si llega un QA más nuevo durante el último intento fallido no se emite qa.comment.failed', async () => {
    setQaCommentTestHooks({ sleep: async () => {}, firstAttemptMs: 5_000 });
    const d = await deps();
    let calls = 0;
    const failing = {
      annotate: async () => {
        calls++;
        if (calls === 5) void publishQaComment(d, async () => okAdapter, target);
        throw new Error('jira 503');
      },
    } as unknown as TaskSystemAdapter;
    await publishQaComment(d, async () => failing, target);
    await settleQaComments();
    expect(calls).toBe(5);
    const events = await d.store.listEvents(d.flowId);
    expect(events.filter((e) => e.type === 'qa.comment.failed')).toHaveLength(0);
  });
});
