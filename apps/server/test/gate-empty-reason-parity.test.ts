import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { InMemoryGateStore, PostgresGateStore } from '../src/gate/index.js';
import type { GateEventRow } from '../src/gate/index.js';

/**
 * Motivo vacío en `by_reason`: los dos stores lo tratan igual (no cuenta, como el nulo).
 * El de Postgres corre sólo con TEST_DATABASE_URL.
 */

const TENANT = 'it-parity-tenant';
const WS = 'it-parity-ws';
const AT = '2026-12-01T10:00:00.000Z';
const range = { from: '2026-12-01T00:00:00.000Z', to: '2026-12-02T00:00:00.000Z' };

const row = (kind: string, reason: string | null): GateEventRow => ({
  tenant_id: TENANT,
  workspace_id: WS,
  user_id: 'alice',
  repo: 'r',
  branch: 'f',
  kind: kind as never,
  lease_kind: 'story',
  story_id: null,
  reason,
  detail: {},
  created_at: AT,
});
const events = [
  row('commit.blocked', 'sin_lease'),
  row('commit.blocked', ''),
  row('edit.blocked', null),
];

describe('motivo vacío: store en memoria', () => {
  it('no entra en by_reason', async () => {
    const store = new InMemoryGateStore();
    await store.insertEvents(events);
    const agg = await store.aggregateEvents(TENANT, WS, range);
    expect(agg.by_reason).toEqual([{ reason: 'sin_lease', n: 1 }]);
  });
});

const url = process.env.TEST_DATABASE_URL;
const maybe = url ? describe : describe.skip;

maybe('motivo vacío: store de Postgres', () => {
  const client = postgres(url!, { max: 2 });
  const store = new PostgresGateStore({ databaseUrl: url!, client });
  beforeAll(async () => {
    await client`DELETE FROM gate_events WHERE tenant_id = ${TENANT}`;
  });
  afterAll(async () => {
    await client`DELETE FROM gate_events WHERE tenant_id = ${TENANT}`;
    await store.close();
  });
  it('no entra en by_reason (paridad con el store en memoria)', async () => {
    await store.insertEvents(events);
    const agg = await store.aggregateEvents(TENANT, WS, range);
    expect(agg.by_reason).toEqual([{ reason: 'sin_lease', n: 1 }]);
  });
});
