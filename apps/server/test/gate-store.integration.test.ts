import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { PostgresGateStore, hashLeaseId, issueStoryLease } from '../src/gate/index.js';

const url = process.env.TEST_DATABASE_URL;
const maybe = url ? describe : describe.skip;

maybe('PostgresGateStore', () => {
  const client = postgres(url!, { max: 2 });
  const store = new PostgresGateStore({ databaseUrl: url!, client });
  const req = {
    tenantId: 'it-tenant',
    workspaceId: 'it-ws',
    storyId: 'it-tenant:it-ws:f::1',
    flowId: 'it-tenant:it-ws:f',
    userId: 'alice',
  };

  beforeAll(async () => {
    await client`DELETE FROM gate_leases WHERE tenant_id = 'it-tenant'`;
    await client`DELETE FROM gate_events WHERE tenant_id = 'it-tenant'`;
  });
  afterAll(async () => {
    await client`DELETE FROM gate_leases WHERE tenant_id = 'it-tenant'`;
    await client`DELETE FROM gate_events WHERE tenant_id = 'it-tenant'`;
    await store.close();
  });

  it('guarda el lease por hash, sin el secreto', async () => {
    const grant = await issueStoryLease(store, req);
    const row = await store.getLease(hashLeaseId(grant.lease_id));

    expect(row).toMatchObject({ kind: 'story', workspace_id: 'it-ws', revoked_at: null });
    expect(row?.expires_at).toBe(grant.expires_at);
    const raw = await client`SELECT * FROM gate_leases WHERE tenant_id = 'it-tenant'`;
    expect(JSON.stringify(raw)).not.toContain(grant.lease_id);
  });

  it('un lease nuevo de la misma story revoca el anterior', async () => {
    const first = await issueStoryLease(store, req);
    const second = await issueStoryLease(store, req);

    expect((await store.getLease(hashLeaseId(first.lease_id)))?.revoked_at).not.toBeNull();
    expect((await store.getLease(hashLeaseId(second.lease_id)))?.revoked_at).toBeNull();
  });

  it('bindAndRenew ata repo y branch la primera vez y después sólo acepta los mismos', async () => {
    const grant = await issueStoryLease(store, { ...req, storyId: 'it-tenant:it-ws:f::bind' });
    const hash = hashLeaseId(grant.lease_id);
    const exp = new Date(Date.now() + 3_600_000).toISOString();

    const bound = await store.bindAndRenew(hash, { repo: 'r', branch: 'feat/a', expires_at: exp });
    expect(bound).toMatchObject({ repo: 'r', branch: 'feat/a', expires_at: exp });
    expect(
      await store.bindAndRenew(hash, { repo: 'r', branch: 'feat/b', expires_at: exp }),
    ).toBeUndefined();
    expect((await store.getLease(hash))?.branch).toBe('feat/a');
  });

  it('insertEvents guarda el batch', async () => {
    await store.insertEvents([
      {
        tenant_id: 'it-tenant',
        workspace_id: 'it-ws',
        user_id: 'alice',
        repo: 'r',
        branch: 'feat/a',
        kind: 'commit.allowed',
        lease_kind: 'story',
        story_id: 'it-tenant:it-ws:f::bind',
        reason: null,
        detail: { tool: 'Bash' },
        created_at: new Date().toISOString(),
      },
    ]);
    const rows = await client`SELECT kind, detail FROM gate_events WHERE tenant_id = 'it-tenant'`;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'commit.allowed', detail: { tool: 'Bash' } });
  });

  it('el CHECK de kind acepta ref.allowed, ref.blocked, ref.unattended y audit.unrecorded (migración 0023) y rechaza otros', async () => {
    const row = (kind: string) => ({
      tenant_id: 'it-tenant',
      workspace_id: 'it-ws',
      user_id: 'alice',
      repo: 'r',
      branch: 'feat/a',
      kind: kind as never,
      lease_kind: null,
      story_id: null,
      reason: null,
      detail: { ref: 'refs/heads/feat/a', new_sha: 'b'.repeat(40) },
      created_at: new Date().toISOString(),
    });
    await store.insertEvents(
      ['ref.allowed', 'ref.blocked', 'ref.unattended', 'audit.unrecorded'].map(row),
    );
    await expect(store.insertEvents([row('ref.inventado')])).rejects.toThrow();
  });

  it('issueBypassLease guarda lease y evento juntos, y countEvents los cuenta por workspace y fecha', async () => {
    const created = new Date().toISOString();
    const lease = await store.issueBypassLease(
      {
        lease_hash: hashLeaseId('gl_it_bypass'),
        tenant_id: 'it-tenant',
        workspace_id: 'it-ws',
        user_id: 'alice',
        repo: 'r',
        branch: 'hotfix/x',
        reason: 'prod caído, fix urgente',
        created_at: created,
        expires_at: new Date(Date.now() + 1_800_000).toISOString(),
      },
      {
        tenant_id: 'it-tenant',
        workspace_id: 'it-ws',
        user_id: 'alice',
        repo: 'r',
        branch: 'hotfix/x',
        kind: 'bypass.created',
        lease_kind: 'bypass',
        story_id: null,
        reason: 'prod caído, fix urgente',
        detail: {},
        created_at: created,
      },
    );
    expect(lease).toMatchObject({ kind: 'bypass', branch: 'hotfix/x', story_id: null });

    const counts = await store.countEvents(
      'it-tenant',
      'it-ws',
      new Date(Date.now() - 60_000).toISOString(),
    );
    expect(counts).toEqual({
      commits_allowed_story: 1,
      commits_allowed_bypass: 0,
      commits_blocked: 0,
      edits_blocked: 0,
      bypasses: 1,
    });
    expect((await store.countEvents('it-tenant', 'otro-ws', '1970-01-01T00:00:00Z')).bypasses).toBe(
      0,
    );
  });
  it('findRefShas: sólo ref.allowed de la story (o de un bypass) cuenta como registrado; ref.unattended se informa aparte', async () => {
    const sha = (n: number) => n.toString(16).padStart(40, '0');
    const row = (kind: string, n: number, o: Record<string, unknown> = {}) => ({
      tenant_id: 'it-tenant', workspace_id: 'it-ws', user_id: 'alice', repo: 'r', branch: 'f',
      kind: kind as never, lease_kind: 'story' as const, story_id: 'it-story', reason: null,
      detail: { op: 'commit', ref: 'refs/heads/f', old_sha: sha(0), new_sha: sha(n) },
      created_at: new Date().toISOString(), ...o,
    });
    await store.insertEvents([
      row('ref.allowed', 1),
      row('ref.allowed', 2, { story_id: 'otra' }),
      row('ref.allowed', 3, { workspace_id: 'otro-ws' }),
      row('ref.allowed', 4, { lease_kind: 'bypass', story_id: null }),
      row('ref.unattended', 5, { lease_kind: null, story_id: null }),
    ]);
    const found = await store.findRefShas('it-tenant', 'it-ws', 'it-story', [1, 2, 3, 4, 5, 6].map(sha));
    expect([...found.recorded].sort()).toEqual([sha(1), sha(4)]);
    expect([...found.unattended]).toEqual([sha(5)]);
    expect((await store.findRefShas('it-tenant', 'it-ws', 'it-story', [])).recorded.size).toBe(0);
  });
  it('findRefShas: distingue lo registrado sólo bajo bypass; si la story también lo registró, no es bypassed', async () => {
    const sha = (n: number) => (n + 100).toString(16).padStart(40, '0');
    const row = (kind: string, n: number, o: Record<string, unknown> = {}) => ({
      tenant_id: 'it-tenant', workspace_id: 'it-ws', user_id: 'alice', repo: 'r', branch: 'f',
      kind: kind as never, lease_kind: 'story' as const, story_id: 'it-story', reason: null,
      detail: { op: 'commit', ref: 'refs/heads/f', old_sha: sha(0), new_sha: sha(n) },
      created_at: new Date().toISOString(), ...o,
    });
    await store.insertEvents([
      row('ref.allowed', 1),
      row('ref.allowed', 2, { lease_kind: 'bypass', story_id: null }),
      row('ref.allowed', 3),
      row('ref.allowed', 3, { lease_kind: 'bypass', story_id: null }),
    ]);
    const found = await store.findRefShas('it-tenant', 'it-ws', 'it-story', [1, 2, 3, 4].map(sha));
    expect([...found.recorded].sort()).toEqual([sha(1), sha(2), sha(3)]);
    expect([...found.bypassed]).toEqual([sha(2)]);
  });
  it('la búsqueda por sha usa el índice parcial de ref.allowed (sin Seq Scan sobre gate_events)', async () => {
    // Con una tabla chica el planner elige otro camino: se carga un volumen realista (muchos eventos del
    // workspace, pocos ref.allowed) y se analiza, y se le quita el Seq Scan para ver si el índice es utilizable.
    await client`
      INSERT INTO gate_events (tenant_id, workspace_id, user_id, repo, kind, detail, created_at)
      SELECT 'it-tenant', 'it-ws', 'u', 'r', CASE WHEN g % 20 = 0 THEN 'ref.allowed' ELSE 'commit.allowed' END,
             jsonb_build_object('new_sha', md5(g::text) || md5((g + 1)::text)), now()
      FROM generate_series(1, 20000) g`;
    await client`ANALYZE gate_events`;
    const q = store.refEventsQuery('it-tenant', 'it-ws', 'ref.allowed', ['a'.repeat(40), 'b'.repeat(40)]).toSQL();
    const plan = await client.begin(async (tx) => {
      await tx`SET LOCAL enable_seqscan = off`;
      const rows = await tx.unsafe(`EXPLAIN ${q.sql}`, q.params as never[]);
      return rows.map((r) => String(r['QUERY PLAN'])).join('\n');
    });
    expect(plan).toContain('gate_events_ref_allowed_sha_idx');
    expect(plan).not.toMatch(/Seq Scan on gate_events/);
  });

  it('refReport: would_deny suma ref.blocked en observe y ref.unattended observed; sin tip en allowed', async () => {
    await client`DELETE FROM gate_events WHERE tenant_id = 'it-report-tenant'`;
    const base = {
      tenant_id: 'it-report-tenant', workspace_id: 'it-report-ws', user_id: 'alice', repo: 'github.com/acme/app', branch: 'feat/x',
      lease_kind: null, story_id: null, created_at: new Date().toISOString(),
    } as const;
    const d = (extra: Record<string, unknown>) => ({ op: 'commit', ref: 'refs/heads/feat/x', old_sha: 'a', new_sha: 'b', ...extra });
    await store.insertEvents([
      { ...base, kind: 'ref.allowed', reason: null, detail: d({ mode: 'observe' }) },
      { ...base, kind: 'ref.allowed', reason: null, detail: d({ mode: 'observe', tip: 'b' }) },
      { ...base, kind: 'ref.blocked', reason: 'default_branch', detail: d({ mode: 'observe' }) },
      { ...base, kind: 'ref.blocked', reason: 'default_branch', detail: d({ mode: 'enforce' }) },
      { ...base, kind: 'ref.unattended', reason: 'no_lease', detail: d({ mode: 'observe', observed: true }) },
      { ...base, kind: 'ref.unattended', reason: null, detail: d({}) },
    ]);
    const since = new Date(Date.now() - 60_000).toISOString();
    expect(await store.refReport('it-report-tenant', 'it-report-ws', { since })).toEqual([
      { repo: 'github.com/acme/app', reason: '', mode: 'observe', allowed: 1, would_deny: 0, denied: 0 },
      { repo: 'github.com/acme/app', reason: 'default_branch', mode: 'enforce', allowed: 0, would_deny: 0, denied: 1 },
      { repo: 'github.com/acme/app', reason: 'default_branch', mode: 'observe', allowed: 0, would_deny: 1, denied: 0 },
      { repo: 'github.com/acme/app', reason: 'no_lease', mode: 'observe', allowed: 0, would_deny: 1, denied: 0 },
    ]);
    expect(await store.refReport('it-report-tenant', 'it-report-ws', { since, repo: 'github.com/otro/x' })).toEqual([]);
    await client`DELETE FROM gate_events WHERE tenant_id = 'it-report-tenant'`;
  });

  it('findKnownRefShas: sólo ref.allowed con lease story o bypass, sin repetir, por workspace y en minúsculas', async () => {
    const sha = (n: number) => (n + 200).toString(16).padStart(40, '0');
    const row = (kind: string, n: number, o: Record<string, unknown> = {}) => ({
      tenant_id: 'it-tenant', workspace_id: 'it-ws', user_id: 'alice', repo: 'r', branch: 'f',
      kind: kind as never, lease_kind: 'story' as const, story_id: 'it-story', reason: null,
      detail: { op: 'commit', ref: 'refs/heads/f', old_sha: sha(0), new_sha: sha(n) },
      created_at: new Date().toISOString(), ...o,
    });
    await store.insertEvents([
      row('ref.allowed', 1),
      row('ref.allowed', 1),
      row('ref.allowed', 1, { lease_kind: 'bypass', story_id: null }),
      row('ref.allowed', 2, { lease_kind: null, story_id: null, reason: 'no_new_work' }),
      row('ref.blocked', 3, { lease_kind: null, story_id: null, reason: 'no_lease' }),
      row('ref.unattended', 4, { lease_kind: null, story_id: null }),
      row('ref.allowed', 5, { workspace_id: 'otro-ws' }),
      row('ref.allowed', 6, { detail: { op: 'commit', ref: 'refs/heads/f', old_sha: sha(0), new_sha: sha(6).toUpperCase() } }),
    ]);
    const shas = [1, 2, 3, 4, 5, 6, 7].map(sha);
    const known = await store.findKnownRefShas('it-tenant', 'it-ws', shas);
    expect([...known].sort()).toEqual([sha(1), sha(6)]);
    expect((await store.knownRefShasQuery('it-tenant', 'it-ws', shas)).length).toBe(2);
    expect((await store.findKnownRefShas('it-tenant', 'it-ws', [])).size).toBe(0);
  });
  it('la búsqueda de shas conocidos también usa el índice parcial de ref.allowed', async () => {
    await client`ANALYZE gate_events`;
    const q = store.knownRefShasQuery('it-tenant', 'it-ws', ['a'.repeat(40), 'b'.repeat(40)]).toSQL();
    const plan = await client.begin(async (tx) => {
      await tx`SET LOCAL enable_seqscan = off`;
      const rows = await tx.unsafe(`EXPLAIN ${q.sql}`, q.params as never[]);
      return rows.map((r) => String(r['QUERY PLAN'])).join('\n');
    });
    expect(plan).toContain('gate_events_ref_allowed_sha_idx');
  });
  it('aggregateEvents: by_reason no cuenta el reason de los ref.allowed (no_new_work, release_approved) pero sí los bloqueos', async () => {
    const base = {
      tenant_id: 'it-tenant', workspace_id: 'it-ws-reason', user_id: 'alice', repo: 'r', branch: 'f',
      lease_kind: null, story_id: null, detail: {}, created_at: new Date().toISOString(),
    };
    await store.insertEvents([
      { ...base, kind: 'ref.allowed', reason: 'no_new_work' },
      { ...base, kind: 'ref.allowed', reason: 'release_approved' },
      { ...base, kind: 'ref.blocked', reason: 'default_branch' },
    ]);
    const agg = await store.aggregateEvents('it-tenant', 'it-ws-reason', {
      from: '1970-01-01T00:00:00Z',
      to: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(agg.by_reason).toEqual([{ reason: 'default_branch', n: 1 }]);
    expect(agg.by_repo[0]).toMatchObject({ ref_allowed: 2, ref_blocked: 1 });
  });
});
