import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import { InMemoryCatalogClaims, PostgresCatalogClaims, createCatalogClaims } from '../src/mcp/shape/index.js';

const owner = { tenantId: 'cc-tenant', userId: 'alice' };
const declared = { digest: 'sha256:abc', have: ['skills/a', 'skills/b'] };

describe('createCatalogClaims', () => {
  it('sin DATABASE_URL usa memoria', async () => {
    const h = createCatalogClaims({});
    expect(h.kind).toBe('in-memory');
    expect(h.claims).toBeInstanceOf(InMemoryCatalogClaims);
    await h.load();
    h.claims.put(owner, declared);
    expect(h.claims.get(owner)).toEqual(declared);
  });

  it('con DATABASE_URL usa Postgres', async () => {
    const h = createCatalogClaims({ databaseUrl: 'postgres://u:p@127.0.0.1:1/db' });
    expect(h.kind).toBe('postgres');
    await h.close();
  });
});

describe('PostgresCatalogClaims con la base caída', () => {
  it('una escritura fallida se loguea y el claim queda en memoria', async () => {
    const logger = { warn: vi.fn() };
    const claims = new PostgresCatalogClaims({
      databaseUrl: 'postgres://u:p@127.0.0.1:1/db',
      client: postgres('postgres://u:p@127.0.0.1:1/db', { max: 1, connect_timeout: 1 }),
      logger,
    });
    const { expiresAt } = claims.put(owner, declared);
    expect(expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(claims.get(owner)).toEqual(declared);
    await claims.flush();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(await claims.load()).toBe(0);
    expect(logger.warn).toHaveBeenCalledTimes(2);
    await claims.close();
  });
});

const url = process.env.TEST_DATABASE_URL;
const maybe = url ? describe : describe.skip;

maybe('PostgresCatalogClaims (integración)', () => {
  const client = postgres(url!, { max: 2 });
  const make = () => new PostgresCatalogClaims({ databaseUrl: url!, client: postgres(url!, { max: 1 }) });

  beforeAll(async () => {
    await client`DELETE FROM catalog_claims WHERE tenant_id = 'cc-tenant'`;
  });
  afterAll(async () => {
    await client`DELETE FROM catalog_claims WHERE tenant_id = 'cc-tenant'`;
    await client.end({ timeout: 5 });
  });

  it('un claim escrito lo lee una instancia nueva (reinicio)', async () => {
    const a = make();
    const { expiresAt } = a.put(owner, declared);
    await a.close();

    const b = make();
    expect(b.get(owner)).toBeUndefined();
    await b.load();
    expect(b.get(owner)).toEqual(declared);
    const [row] = await client`SELECT expires_at FROM catalog_claims WHERE tenant_id = 'cc-tenant'`;
    expect(new Date(row!.expires_at).getTime()).toBe(expiresAt.getTime());
    await b.close();
  });

  it('la última escritura gana', async () => {
    const a = make();
    a.put(owner, declared);
    a.put(owner, { digest: 'sha256:new', have: [] });
    await a.close();
    const b = make();
    await b.load();
    expect(b.get(owner)).toEqual({ digest: 'sha256:new', have: [] });
    await b.close();
  });

  it('un claim vencido no se carga', async () => {
    const other = { tenantId: 'cc-tenant', userId: 'bob' };
    await client`INSERT INTO catalog_claims (tenant_id, user_id, digest, have, expires_at)
      VALUES ('cc-tenant', 'bob', 'sha256:old', '[]'::jsonb, now() - interval '1 minute')`;
    const b = make();
    await b.load();
    expect(b.get(other)).toBeUndefined();
    await b.close();
  });
});
