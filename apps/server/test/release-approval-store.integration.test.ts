import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { PostgresFlowStore } from '../src/state/postgres.js';
import { ReleaseApprovalConflictError } from '../src/state/store.js';

/**
 * Historia #431 (advisory del review): consumo atómico del link de aprobación de un release contra
 * Postgres real. Asume la base migrada (`pnpm --filter @sdlc/server db:migrate`).
 */

const url = process.env.TEST_DATABASE_URL;
const maybe = url ? describe : describe.skip;
const TENANT = 'rel-tenant';
const key = { tenant_id: TENANT, workspace_id: 'p', repo: 'acme/app', tag: 'cli-v1' };

maybe('consumeReleaseApprovalRequest (Postgres)', () => {
  const sql = postgres(url!, { max: 2 });
  const store = new PostgresFlowStore({ databaseUrl: url! });
  const cleanup = async () => {
    await sql`DELETE FROM release_approval_requests WHERE tenant_id = ${TENANT}`;
    await sql`DELETE FROM release_approvals WHERE tenant_id = ${TENANT}`;
  };
  beforeAll(cleanup);
  afterAll(async () => {
    await cleanup();
    await store.close();
    await sql.end({ timeout: 5 });
  });

  const request = (hash: string, sha: string, requestedAt?: Date) =>
    store.createReleaseApprovalRequest({
      ...key,
      token_hash: hash,
      commit_sha: sha,
      requested_by: 'dev@x.com',
      ...(requestedAt ? { requested_at: requestedAt.toISOString() } : {}),
      expires_at: new Date(Date.now() + 7 * 86400_000).toISOString(),
    });

  it('consume una sola vez y guarda requested_at', async () => {
    const r = await request('h-once', 'a'.repeat(40), new Date());
    expect(r.requested_at).toBeDefined();
    expect(await store.consumeReleaseApprovalRequest('h-once', new Date())).toBe(true);
    expect(await store.consumeReleaseApprovalRequest('h-once', new Date())).toBe(false);
  });

  it('no consume si una aprobación más nueva de otro commit lo pisaría (un solo UPDATE)', async () => {
    await request('h-old', 'a'.repeat(40), new Date(Date.now() - 1000));
    await store.recordReleaseApproval({
      ...key, commit_sha: 'b'.repeat(40), approved_by: 'tl@x.com', approver_roles: ['tech-lead'], self_signed: false,
    });
    expect(await store.consumeReleaseApprovalRequest('h-old', new Date())).toBe(false);
    expect((await store.getReleaseApprovalRequest('h-old'))?.used_at).toBeUndefined();
    // Un pedido posterior a esa aprobación sí se consume.
    await request('h-new', 'a'.repeat(40), new Date(Date.now() + 5000));
    expect(await store.consumeReleaseApprovalRequest('h-new', new Date())).toBe(true);
  });

  it('un pedido sin requested_at (anterior a la migración) usa expires_at - 7 días', async () => {
    await request('h-legacy', 'a'.repeat(40));
    await new Promise((r) => setTimeout(r, 20));
    await store.recordReleaseApproval({
      ...key, commit_sha: 'c'.repeat(40), approved_by: 'tl@x.com', approver_roles: ['tech-lead'], self_signed: false,
    });
    expect(await store.consumeReleaseApprovalRequest('h-legacy', new Date())).toBe(false);
  });
  describe('recordReleaseApproval con requested_at', () => {
    const base = { ...key, tag: 'cli-v2', approved_by: 'tl@x.com', approver_roles: ['tech-lead'], self_signed: false };
    const sha = (c: string) => c.repeat(40);

    it('aprueba con requested_at (sin conflicto previo)', async () => {
      const a = await store.recordReleaseApproval({ ...base, commit_sha: sha('d'), requested_at: new Date().toISOString() });
      expect(a.commit_sha).toBe(sha('d'));
    });

    it('upsert del mismo sha con requested_at', async () => {
      const again = await store.recordReleaseApproval({ ...base, commit_sha: sha('d'), requested_at: new Date().toISOString() });
      expect(again.commit_sha).toBe(sha('d'));
    });

    it('otro sha aprobado después del pedido: ReleaseApprovalConflictError y la vigente queda intacta', async () => {
      await expect(
        store.recordReleaseApproval({ ...base, commit_sha: sha('e'), requested_at: new Date(Date.now() - 60_000).toISOString() }),
      ).rejects.toBeInstanceOf(ReleaseApprovalConflictError);
      expect((await store.getReleaseApproval(TENANT, 'p', 'acme/app', 'cli-v2'))?.commit_sha).toBe(sha('d'));
    });

    it('otro sha con pedido posterior a la aprobación vigente la reemplaza', async () => {
      const a = await store.recordReleaseApproval({ ...base, commit_sha: sha('f'), requested_at: new Date(Date.now() + 60_000).toISOString() });
      expect(a.commit_sha).toBe(sha('f'));
    });
  });
});
