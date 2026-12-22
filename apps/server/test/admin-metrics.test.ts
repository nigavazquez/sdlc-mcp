import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import type { FlowEvent } from '@sdlc/core';
import { registerAdminRoutes, type AdminRoutesDeps } from '../src/admin/routes.js';
import { InMemoryAdminStore } from '../src/admin/in-memory.js';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { InMemoryDirectoryStore } from '../src/oauth/directory-in-memory.js';
import { InMemoryGateStore } from '../src/gate/in-memory.js';
import type { GateEventRow } from '../src/gate/types.js';
import { SESSION_COOKIE, createSession } from '../src/admin/auth.js';
import { DEFAULT_LABELS } from '../src/config/labels.js';

/** Historia #419: GET /admin/api/workspaces/:id/metrics. */

const SECRET = 'test-secret';
const TENANT = 'default';
const NOW = new Date('2026-12-10T12:00:00Z');
const cookie = `${SESSION_COOKIE}=${createSession(SECRET, undefined, Date.now(), { email: 'admin@example.com' })}`;

async function makeApp(extra: Partial<AdminRoutesDeps> = {}) {
  const app = Fastify();
  const flowStore = new InMemoryFlowStore();
  const gateStore = new InMemoryGateStore();
  registerAdminRoutes(app, {
    adminStore: new InMemoryAdminStore(),
    flowStore,
    integrations: new InMemoryIntegrationConfigStore(),
    directory: new InMemoryDirectoryStore(),
    tenantId: TENANT,
    sessionSecret: SECRET,
    labels: DEFAULT_LABELS,
    gateStore,
    now: () => NOW,
    ...extra,
  });
  await app.ready();
  return { app, flowStore, gateStore };
}

const get = (app: Awaited<ReturnType<typeof makeApp>>['app'], url: string, withCookie = true) =>
  app.inject({ method: 'GET', url, headers: withCookie ? { cookie } : {} });

/** El store en memoria sella `ts` con el reloj; para sembrar fechas en el pasado se escribe directo. */
function seedEvent(
  store: InMemoryFlowStore,
  flowId: string,
  type: string,
  ts: string,
  payload: Record<string, unknown> = {},
): void {
  (store as unknown as { events: FlowEvent[] }).events.push({
    flow_id: flowId,
    type: type as FlowEvent['type'],
    actor: 'x',
    payload,
    ts,
  });
}

async function seedFlow(
  store: InMemoryFlowStore,
  project: string,
  startedAt: string,
  opts: { status?: 'merged' | 'aborted' | undefined; initiative_type?: 'feature' | 'fix' } = {},
) {
  const f = await store.createFlow({
    tenant_id: TENANT,
    project,
    slug: `s-${Math.random().toString(36).slice(2)}`,
    title: 't',
    initiative_type: opts.initiative_type ?? 'feature',
  });
  if (opts.status) {
    await store.updateFlowStatus(f.flow_id, { status: opts.status }, []);
  }
  seedEvent(store, f.flow_id, 'flow.started', startedAt);
  return f;
}

function gateRow(over: Partial<GateEventRow>): GateEventRow {
  return {
    tenant_id: TENANT,
    workspace_id: 'ws-a',
    user_id: 'ana@example.com',
    repo: 'github.com/acme/app',
    branch: 'main',
    kind: 'commit.allowed',
    lease_kind: 'story',
    story_id: null,
    reason: null,
    detail: {},
    created_at: '2026-12-05T10:00:00.000Z',
    ...over,
  };
}

describe('GET /admin/api/workspaces/:id/metrics', () => {
  it('devuelve la forma del contrato contando los flows con flow.started en el rango', async () => {
    const { app, flowStore, gateStore } = await makeApp();
    const a = await seedFlow(flowStore, 'ws-a', '2026-12-01T10:00:00Z', { status: 'merged' });
    seedEvent(flowStore, a.flow_id, 'prd.submitted', '2026-12-01T11:00:00Z');
    seedEvent(flowStore, a.flow_id, 'story.claimed', '2026-12-01T12:00:00Z', { story_id: 's1' });
    seedEvent(flowStore, a.flow_id, 'review.outcome.submitted', '2026-12-02T10:00:00Z', {
      story_id: 's1',
      outcome: 'approved',
    });
    await seedFlow(flowStore, 'ws-a', '2026-12-03T10:00:00Z', { status: 'aborted' });
    await seedFlow(flowStore, 'ws-a', '2026-12-04T10:00:00Z');
    await seedFlow(flowStore, 'ws-a', '2026-10-01T10:00:00Z'); // fuera del rango
    await gateStore.insertEvents([
      gateRow({}),
      gateRow({ kind: 'commit.blocked', lease_kind: null, reason: 'no_lease' }),
      gateRow({ kind: 'bypass.created', reason: 'hotfix', created_at: '2026-12-06T10:00:00.000Z' }),
      gateRow({ kind: 'ref.allowed', lease_kind: 'story' }),
      gateRow({ kind: 'ref.allowed', lease_kind: 'story' }),
      gateRow({ kind: 'ref.blocked', lease_kind: null }),
      gateRow({ kind: 'ref.unattended', lease_kind: null }),
      gateRow({ kind: 'audit.unrecorded', lease_kind: null }),
      gateRow({ created_at: '2026-10-01T10:00:00.000Z' }), // fuera del rango
    ]);

    const res = await get(app, '/admin/api/workspaces/ws-a/metrics?from=2026-11-10&to=2026-12-10');
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Object.keys(body).sort()).toEqual(
      ['approvals', 'evals', 'first_pass', 'flows', 'gate', 'period', 'phases', 'rework'].sort(),
    );
    expect(body.period).toEqual({ from: '2026-11-10', to: '2026-12-10' });
    expect(body.flows).toEqual({ started: 3, merged: 1, aborted: 1, open: 1 });
    expect(body.phases.find((p: { phase: string }) => p.phase === 'prd')).toMatchObject({
      initiative_type: 'feature',
      n: 1,
      p50_s: 3600,
    });
    // El flow merged cierra: total existe, y sólo ese.
    expect(body.phases.find((p: { phase: string }) => p.phase === 'total')).toMatchObject({ n: 1 });
    expect(body.first_pass.review).toEqual({ stories: 1, approved: 1 });
    expect(body.gate.by_repo).toEqual([
      {
        repo: 'github.com/acme/app',
        commit_allowed: 1,
        commit_blocked: 1,
        edit_blocked: 0,
        protected_blocked: 0,
        release_allowed: 0,
        release_blocked: 0,
        ref_allowed: 2,
        ref_blocked: 1,
        ref_unattended: 1,
        audit_unrecorded: 1,
      },
    ]);
    // El bypass tiene su propia lista; by_reason sólo cuenta motivos de bloqueo.
    expect(body.gate.by_reason).toEqual([{ reason: 'no_lease', n: 1 }]);
    expect(body.gate.bypasses).toEqual([
      { user: 'ana@example.com', reason: 'hotfix', created_at: '2026-12-06T10:00:00.000Z' },
    ]);
    expect(body.evals).toEqual([]);
  });

  it('by_reason no cuenta los motivos de los allow (ref.allowed con no_new_work o release_approved)', async () => {
    const { app, gateStore } = await makeApp();
    await gateStore.insertEvents([
      gateRow({ kind: 'ref.allowed', lease_kind: null, story_id: null, reason: 'no_new_work' }),
      gateRow({ kind: 'ref.allowed', lease_kind: null, story_id: null, reason: 'release_approved' }),
      gateRow({ kind: 'ref.blocked', lease_kind: null, reason: 'default_branch' }),
    ]);
    const body = (await get(app, '/admin/api/workspaces/ws-a/metrics?from=2026-11-10&to=2026-12-10')).json();
    expect(body.gate.by_reason).toEqual([{ reason: 'default_branch', n: 1 }]);
    expect(body.gate.by_repo[0]).toMatchObject({ ref_allowed: 2, ref_blocked: 1 });
  });

  it('el default de from es hoy-30d y initiative_type filtra', async () => {
    const { app, flowStore } = await makeApp();
    await seedFlow(flowStore, 'ws-a', '2026-12-01T10:00:00Z', { initiative_type: 'fix' });
    await seedFlow(flowStore, 'ws-a', '2026-12-02T10:00:00Z', { initiative_type: 'feature' });
    await seedFlow(flowStore, 'ws-a', '2026-11-01T10:00:00Z'); // antes de hoy-30d
    const all = (await get(app, '/admin/api/workspaces/ws-a/metrics')).json();
    expect(all.period).toEqual({ from: '2026-11-10', to: '2026-12-10' });
    expect(all.flows.started).toBe(2);
    const fix = (await get(app, '/admin/api/workspaces/ws-a/metrics?initiative_type=fix')).json();
    expect(fix.flows.started).toBe(1);
  });

  it('401 sin sesión; 400 con rango > 180 días o fechas inválidas, diciendo qué corregir', async () => {
    const { app } = await makeApp();
    expect((await get(app, '/admin/api/workspaces/ws-a/metrics', false)).statusCode).toBe(401);

    const long = await get(app, '/admin/api/workspaces/ws-a/metrics?from=2026-01-01&to=2026-12-10');
    expect(long.statusCode).toBe(400);
    expect(long.json().error).toMatch(/180 days/);

    for (const q of ['from=ayer', 'from=2026-02-31', 'to=2026-13-01', 'from=2026-12-10&to=2026-12-01']) {
      const res = await get(app, `/admin/api/workspaces/ws-a/metrics?${q}`);
      expect(res.statusCode, q).toBe(400);
      expect(res.json().error).toMatch(/YYYY-MM-DD|on or before/);
    }
    const ok = await get(app, '/admin/api/workspaces/ws-a/metrics?from=2026-06-13&to=2026-12-10');
    expect(ok.statusCode).toBe(200); // exactamente 180 días
  });

  it('aísla workspaces: no aparece ningún flow, evento del gate ni corrida del otro', async () => {
    const evalsSummary = async (_t: string, ws: string) =>
      ws === 'ws-b'
        ? [{ catalog_version: '0.23.0', target: 'claude', runs: 9, last_pass_rate: 1, last_run_at: '2026-12-09T03:00:00Z' }]
        : [];
    const { app, flowStore, gateStore } = await makeApp({ evalsSummary });
    await seedFlow(flowStore, 'ws-a', '2026-12-01T10:00:00Z');
    for (let i = 0; i < 3; i++) await seedFlow(flowStore, 'ws-b', '2026-12-01T10:00:00Z');
    await gateStore.insertEvents([
      gateRow({}),
      gateRow({ workspace_id: 'ws-b', repo: 'github.com/other/repo', kind: 'bypass.created', reason: 'x' }),
      gateRow({ workspace_id: 'ws-b', kind: 'commit.blocked', reason: 'no_lease' }),
    ]);
    const a = (await get(app, '/admin/api/workspaces/ws-a/metrics?from=2026-12-01&to=2026-12-10')).json();
    expect(a.flows.started).toBe(1);
    expect(a.gate.by_repo.map((r: { repo: string }) => r.repo)).toEqual(['github.com/acme/app']);
    expect(a.gate.by_reason).toEqual([]);
    expect(a.gate.bypasses).toEqual([]);
    expect(a.evals).toEqual([]);
    const b = (await get(app, '/admin/api/workspaces/ws-b/metrics?from=2026-12-01&to=2026-12-10')).json();
    expect(b.flows.started).toBe(3);
    expect(b.evals).toHaveLength(1);
  });

  it('ADMIN_METRICS_ENABLED=false: 404 en el endpoint y el resto del panel sigue igual', async () => {
    const { app } = await makeApp({ metricsEnabled: false });
    expect((await get(app, '/admin/api/workspaces/ws-a/metrics')).statusCode).toBe(404);
    expect((await get(app, '/admin/api/workspaces/ws-a/flows')).statusCode).toBe(200);
    expect((await get(app, '/admin/api/groups')).statusCode).toBe(200);
  });

  it('carga: 10 000 eventos en 90 días, p95 de 20 pedidos < 2 s', async () => {
    const { app, flowStore } = await makeApp();
    const DAY = 86_400_000;
    const start = NOW.getTime() - 90 * DAY;
    const flows = 1000; // 10 eventos por flow
    for (let i = 0; i < flows; i++) {
      const t0 = start + Math.floor((i / flows) * 89 * DAY);
      const at = (s: number) => new Date(t0 + s * 1000).toISOString();
      const f = await seedFlow(flowStore, 'ws-a', at(0), { status: i % 3 ? 'merged' : undefined });
      const id = f.flow_id;
      seedEvent(flowStore, id, 'prd.submitted', at(100));
      seedEvent(flowStore, id, 'approval.requested', at(110), { artifact: 'prd', sha256: `p${i}` });
      seedEvent(flowStore, id, 'approval.granted', at(400), { artifact: 'prd', sha256: `p${i}` });
      seedEvent(flowStore, id, 'rfc.submitted', at(1000));
      seedEvent(flowStore, id, 'story.claimed', at(2000), { story_id: 's1' });
      seedEvent(flowStore, id, 'progress.reported', at(2400), { story_id: 's1', status: 'in_review' });
      seedEvent(flowStore, id, 'qa.results.submitted', at(2700), { story_id: 's1', verdict: 'passed' });
      seedEvent(flowStore, id, 'review.requested', at(2750), { story_id: 's1' });
      seedEvent(flowStore, id, 'review.outcome.submitted', at(2800), { story_id: 's1', outcome: 'approved' });
    }
    const url = '/admin/api/workspaces/ws-a/metrics?from=2026-09-11&to=2026-12-10';
    const times: number[] = [];
    for (let i = 0; i < 20; i++) {
      const t = performance.now();
      const res = await get(app, url);
      times.push(performance.now() - t);
      expect(res.statusCode).toBe(200);
      expect(res.json().flows.started).toBe(flows);
    }
    times.sort((a, b) => a - b);
    expect(times[Math.ceil(0.95 * times.length) - 1]).toBeLessThan(2000);
  });
});
