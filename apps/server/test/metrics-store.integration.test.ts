import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { PostgresFlowStore } from '../src/state/postgres.js';
import { PostgresGateStore } from '../src/gate/postgres.js';

/** Historia #419: consultas del endpoint de métricas contra Postgres real. */

const url = process.env.TEST_DATABASE_URL;
const maybe = url ? describe : describe.skip;
const TENANT = 'mx-tenant';

maybe('métricas del workspace (Postgres)', () => {
  const sql = postgres(url!, { max: 2 });
  const flowStore = new PostgresFlowStore({ databaseUrl: url! });
  const gateStore = new PostgresGateStore({ databaseUrl: url!, client: sql });

  const cleanup = async () => {
    await sql`DELETE FROM flow_events WHERE flow_id IN (SELECT flow_id FROM flows WHERE tenant_id = ${TENANT})`;
    await sql`DELETE FROM flows WHERE tenant_id = ${TENANT}`;
    await sql`DELETE FROM gate_events WHERE tenant_id = ${TENANT}`;
  };

  beforeAll(async () => {
    // Asume la base ya migrada (`pnpm --filter @sdlc/server db:migrate`), como gate-store.integration.
    await cleanup();
  });
  afterAll(async () => {
    await cleanup();
    await flowStore.close();
    await sql.end({ timeout: 5 });
  });

  async function flowStartedAt(project: string, ts: string, extra: string[] = []) {
    const f = await flowStore.createFlow({
      tenant_id: TENANT,
      project,
      slug: `f-${Math.random().toString(36).slice(2)}`,
      title: 't',
    });
    const types = ['flow.started', ...extra];
    for (const [i, type] of types.entries()) {
      await sql`INSERT INTO flow_events (flow_id, seq, type, actor, payload, ts)
        VALUES (${f.flow_id}, ${i + 1}, ${type}, 'x', '{}'::jsonb, ${new Date(Date.parse(ts) + i * 1000).toISOString()}::timestamptz)`;
    }
    return f;
  }

  it('listFlowsWithEvents: flows del workspace con flow.started en [from, to), con todos sus eventos', async () => {
    const inside = await flowStartedAt('ws-a', '2026-12-01T10:00:00Z', ['prd.submitted', 'rfc.submitted']);
    await flowStartedAt('ws-a', '2026-10-01T10:00:00Z', ['prd.submitted']); // fuera del rango
    await flowStartedAt('ws-b', '2026-12-01T10:00:00Z', ['prd.submitted']); // otro workspace

    const rows = await flowStore.listFlowsWithEvents(TENANT, 'ws-a', {
      from: '2026-11-10T00:00:00.000Z',
      to: '2026-12-11T00:00:00.000Z',
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.flow.flow_id).toBe(inside.flow_id);
    expect(rows[0]!.events.map((e) => e.type)).toEqual(['flow.started', 'prd.submitted', 'rfc.submitted']);
  });

  it('aggregateEvents: por repo, por motivo y bypasses, sólo del workspace y el rango', async () => {
    const row = (over: Record<string, unknown>) => ({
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
    });
    await gateStore.insertEvents([
      row({}),
      row({ kind: 'commit.blocked', lease_kind: null, reason: 'no_lease' }),
      row({ kind: 'bypass.created', reason: 'hotfix' }),
      row({ created_at: '2026-10-01T10:00:00.000Z' }),
      row({ workspace_id: 'ws-b', kind: 'commit.blocked', reason: 'other' }),
    ] as never);
    const agg = await gateStore.aggregateEvents(TENANT, 'ws-a', {
      from: '2026-11-10T00:00:00.000Z',
      to: '2026-12-11T00:00:00.000Z',
    });
    expect(agg.by_repo).toEqual([
      {
        repo: 'github.com/acme/app',
        commit_allowed: 1,
        commit_blocked: 1,
        edit_blocked: 0,
        protected_blocked: 0,
        release_allowed: 0,
        release_blocked: 0,
        ref_allowed: 0,
        ref_blocked: 0,
        ref_unattended: 0,
        audit_unrecorded: 0,
      },
    ]);
    expect(agg.by_reason).toEqual([{ reason: 'no_lease', n: 1 }]);
    expect(agg.bypasses).toEqual([
      { user: 'ana@example.com', reason: 'hotfix', created_at: '2026-12-05T10:00:00.000Z' },
    ]);
  });
});
