import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import { Catalog, type CatalogSnapshot } from '@sdlc/catalog';
import { createOAuthBearerAuth } from '../src/auth/oauth-bearer.js';
import { signJwt } from '../src/oauth/crypto.js';
import { registerCatalogRoutes } from '../src/http/catalog-routes.js';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { InMemoryTaskSystemAdapter } from '../src/adapters/in-memory-task-system.js';
import { ConfigBackedTaskSystemProvider } from '../src/adapters/task-system-provider.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { buildToolRegistry } from '../src/mcp/tools/index.js';
import { buildMcpServer } from '../src/mcp/server.js';
import { InMemoryGateStore } from '../src/gate/index.js';
import {
  CATALOG_CLAIM_TTL_MS,
  catalogRefSourceFrom,
  InMemoryCatalogClaims,
  MAX_CATALOG_HAVE,
  MAX_CATALOG_DIGEST_LENGTH,
  MAX_CATALOG_HAVE_ITEM_LENGTH,
} from '../src/mcp/shape/index.js';
import { testCtx } from './helpers/tenant-ctx.js';
import { seedFlowStatus } from './helpers/flow-status.js';

/**
 * Historia #131 (épica #130): catálogo declarado por sesión.
 *
 * Seams:
 *  - `PUT /catalog/claim` con el mismo authenticate que /mcp (bearer firmado por el AS).
 *  - El borde MCP (`buildMcpServer` con `catalogRefs` y `catalogClaims`) con un cliente MCP
 *    real: lo que ve Claude Code cuando el hook SessionStart declaró el catálogo y las
 *    tools se llaman sin `catalog`.
 *  - `InMemoryCatalogClaims`, para el TTL y el tope (con reloj inyectado).
 */

const CATALOG_ROOT = resolve(__dirname, '../../../packages/catalog');
const PUBLIC_URL = 'https://sdlc.test';
const SECRET = 'sec';
const TENANT = 't1';
const ALICE = 'alice@example.com';
const BOB = 'bob@example.com';

function token(sub: string, overrides: Record<string, unknown> = {}): string {
  const nowS = Math.floor(Date.now() / 1000);
  return signJwt(
    {
      iss: PUBLIC_URL,
      aud: 'sdlc-mcp',
      sub,
      tenant_id: TENANT,
      roles: ['developer'],
      workspaces: { demo: ['developer'] },
      iat: nowS,
      exp: nowS + 3600,
      ...overrides,
    },
    SECRET,
  );
}

const ctxOf = (userId: string, tenantId = TENANT): TenantCtx =>
  testCtx({ tenantId, userId, roles: ['developer', 'qa', 'tech-lead'], workspaces: ['demo'] });

let catalog: Catalog;
let snapshot: CatalogSnapshot;
let full: { digest: string; have: string[] };

beforeAll(async () => {
  catalog = await Catalog.load(CATALOG_ROOT);
  snapshot = await catalog.snapshot();
  full = { digest: snapshot.manifest.digest, have: snapshot.manifest.entries.map((e) => e.sha256) };
});

/** Fastify con la ruta de claims y un borde MCP que comparte el mismo store. */
async function setup(opts: { now?: () => number } = {}) {
  const claims = new InMemoryCatalogClaims(opts.now ? { now: opts.now } : {});
  const app = Fastify();
  registerCatalogRoutes(app, {
    catalog,
    authenticate: createOAuthBearerAuth({ signingSecret: SECRET, publicUrl: PUBLIC_URL }, { resolve: async () => 'x' }),
    claims,
  });
  await app.ready();

  const store = new InMemoryFlowStore();
  const taskSystem = new InMemoryTaskSystemAdapter();
  const registry = buildToolRegistry({
    catalog,
    store,
    taskSystemProvider: new ConfigBackedTaskSystemProvider({
      configStore: new InMemoryIntegrationConfigStore(),
      inMemory: taskSystem,
    }),
    gate: { store: new InMemoryGateStore(), enabled: true },
  });
  const flow = await store.createFlow({ tenant_id: TENANT, project: 'demo', slug: 'claim', title: 'Claim' });
  await seedFlowStatus(store, flow.flow_id, { status: 'backlog_ready', current_phase: 'implementation' });
  const epic = await taskSystem.createEpic({ project_key: 'demo', title: 'E', description: 'x' }, ctxOf(ALICE));
  const ref = await taskSystem.createStory(
    { project_key: 'demo', epic_id: epic.external_id, title: 'S', description: 'd', acceptance_criteria: ['a'] },
    ctxOf(ALICE),
  );
  const story = await store.createStory({
    flow_id: flow.flow_id,
    external_id: ref.external_id,
    external_url: ref.url,
    title: 'S',
    acceptance_criteria: ['a'],
    target_repo: 'https://github.com/owner/repo',
  });

  let ctx = ctxOf(ALICE);
  const logs: Array<Record<string, unknown>> = [];
  const server = buildMcpServer({
    registry,
    resolveCtx: () => ctx,
    catalogRefs: catalogRefSourceFrom(catalog),
    catalogClaims: claims,
    logger: { info: (o) => logs.push(o), warn: (o) => logs.push(o) },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientTransport);

  const call = async (as: TenantCtx, name: string, args: Record<string, unknown>) => {
    ctx = as;
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as Array<{ type: string; text: string }>)[0]!.text;
    return JSON.parse(text) as Record<string, any>;
  };
  const put = (body: unknown, auth: string | null = token(ALICE)) =>
    app.inject({
      method: 'PUT',
      url: '/catalog/claim',
      headers: auth ? { authorization: `Bearer ${auth}` } : {},
      payload: body as any,
    });

  const lastResponseLog = () => logs.filter((l) => l.evt === 'response').at(-1)!;
  const close = async () => {
    await client.close();
    await app.close();
  };
  return { app, claims, call, put, story, flow, logs, lastResponseLog, close };
}

/** ¿`get_role_prompt` devolvió el índice (refs) y no el bundle con markdown? */
const isIndex = (body: Record<string, any>) => body.ok === true && Array.isArray(body.data.read_first);
/** ¿Todas las skills de claim_story salieron como ref {id, version, summary}? */
const allRefs = (body: Record<string, any>) =>
  body.data.skills.length > 0 && body.data.skills.every((s: any) => !('markdown' in s) && 'summary' in s);
const allInline = (body: Record<string, any>) =>
  body.data.skills.length > 0 && body.data.skills.every((s: any) => typeof s.markdown === 'string');

const ROLE_PROMPT = { role: 'tech-lead', phase: 'rfc-draft' };
const OTHER_DIGEST = 'sha256:' + '0'.repeat(64);

describe('PUT /catalog/claim (AC2)', () => {
  let s: Awaited<ReturnType<typeof setup>>;
  beforeAll(async () => {
    s = await setup();
  });
  afterAll(async () => s.close());

  it('sin bearer responde 401 y no guarda nada', async () => {
    const res = await s.put(full, null);
    expect(res.statusCode).toBe(401);
    expect(s.claims.size).toBe(0);
  });

  it('con un bearer inválido responde 401', async () => {
    const res = await s.put(full, 'no-es-un-jwt');
    expect(res.statusCode).toBe(401);
  });

  it('guarda el claim por tenant y usuario y devuelve vencimiento y si es el vigente', async () => {
    const before = Date.now();
    const res = await s.put(full);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ ok: true, data: { current: true, have: full.have.length } });
    const expires = Date.parse(body.data.expires_at);
    expect(expires).toBeGreaterThanOrEqual(before + CATALOG_CLAIM_TTL_MS);
    expect(expires).toBeLessThanOrEqual(Date.now() + CATALOG_CLAIM_TTL_MS);
    expect(s.claims.get({ tenantId: TENANT, userId: ALICE })).toEqual(full);
    expect(s.claims.get({ tenantId: TENANT, userId: BOB })).toBeUndefined();
  });

  it('un digest que no es el vigente se guarda con current:false', async () => {
    const res = await s.put({ digest: OTHER_DIGEST, have: [] }, token(BOB));
    expect(res.statusCode).toBe(200);
    expect(res.json().data.current).toBe(false);
  });

  it(`valida con los mismos límites que el input catalog: have ≤ ${MAX_CATALOG_HAVE}`, async () => {
    const tooMany = await s.put({ digest: full.digest, have: Array.from({ length: MAX_CATALOG_HAVE + 1 }, (_, i) => `${i}`) });
    expect(tooMany.statusCode).toBe(400);
    const exact = await s.put({ digest: full.digest, have: Array.from({ length: MAX_CATALOG_HAVE }, (_, i) => `${i}`) }, token('carol@example.com'));
    expect(exact.statusCode).toBe(200);
  });

  it('rechaza un digest de más de 128 caracteres o un elemento de have de más de 256, y acepta los reales', async () => {
    const sha = 'a'.repeat(64);
    const long = await s.put({ digest: 'x'.repeat(MAX_CATALOG_DIGEST_LENGTH + 1), have: [] });
    expect(long.statusCode).toBe(400);
    const longItem = await s.put({ digest: full.digest, have: ['y'.repeat(MAX_CATALOG_HAVE_ITEM_LENGTH + 1)] });
    expect(longItem.statusCode).toBe(400);
    const real = await s.put({ digest: `sha256:${sha}`, have: [sha] }, token('dave@example.com'));
    expect(real.statusCode).toBe(200);
    const edge = await s.put(
      { digest: 'x'.repeat(MAX_CATALOG_DIGEST_LENGTH), have: ['y'.repeat(MAX_CATALOG_HAVE_ITEM_LENGTH)] },
      token('erin@example.com'),
    );
    expect(edge.statusCode).toBe(200);
  });

  it('el input catalog de una tool rechaza los mismos excesos', async () => {
    const sha = 'b'.repeat(64);
    const bad = [
      { digest: 'x'.repeat(MAX_CATALOG_DIGEST_LENGTH + 1), have: [] },
      { digest: full.digest, have: ['y'.repeat(MAX_CATALOG_HAVE_ITEM_LENGTH + 1)] },
    ];
    for (const catalog of bad) {
      // El borde MCP rechaza el input inválido con un error de protocolo (no con un resultado ok).
      await expect(s.call(ctxOf(ALICE), 'get_role_prompt', { ...ROLE_PROMPT, catalog })).rejects.toThrow(/MCP error/);
    }
    const ok = await s.call(ctxOf(ALICE), 'get_role_prompt', { ...ROLE_PROMPT, catalog: { digest: `sha256:${sha}`, have: [sha] } });
    expect(ok.ok).toBe(true);
  });

  it('rechaza un body sin digest, con have que no es lista o con campos de más', async () => {
    for (const body of [{ have: [] }, { digest: full.digest, have: 'x' }, { digest: full.digest, have: [], extra: 1 }]) {
      const res = await s.put(body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
    }
    // Un body que no es JSON lo rechaza Fastify antes de la ruta (415).
    expect((await s.put('texto')).statusCode).toBe(415);
    // Los rechazos no tocaron el claim de alice.
    expect(s.claims.get({ tenantId: TENANT, userId: ALICE })).toEqual(full);
  });
});

describe('MCP sin catalog en la llamada: usa el claim del usuario (AC1)', () => {
  it('con claim vigente, claim_story y get_role_prompt devuelven refs e índice, y el log dice catalog_source:claim', async () => {
    const s = await setup();
    expect((await s.put(full)).statusCode).toBe(200);

    const idx = await s.call(ctxOf(ALICE), 'get_role_prompt', ROLE_PROMPT);
    expect(isIndex(idx)).toBe(true);
    expect(s.lastResponseLog()).toMatchObject({ tool: 'get_role_prompt', catalog_hit: true, catalog_source: 'claim' });

    const claim = await s.call(ctxOf(ALICE), 'claim_story', { story_id: s.story.story_id, developer_id: ALICE });
    expect(claim.ok).toBe(true);
    expect(allRefs(claim)).toBe(true);
    expect(claim.data.base_path).toMatch(/^~\/\.@nigav-sdlc-mcp\/catalog\/[0-9a-f]{64}\/$/);
    expect(s.lastResponseLog()).toMatchObject({ tool: 'claim_story', catalog_hit: true, catalog_source: 'claim' });

    const ctxBody = await s.call(ctxOf(ALICE), 'get_implementation_context', { story_id: s.story.story_id });
    expect(allRefs(ctxBody)).toBe(true);
    await s.close();
  });

  it('sin claim va el contenido completo, con catalog_source:null', async () => {
    const s = await setup();
    const idx = await s.call(ctxOf(ALICE), 'get_role_prompt', ROLE_PROMPT);
    expect(isIndex(idx)).toBe(false);
    expect(typeof idx.data.system_prompt).toBe('string');
    expect(s.lastResponseLog()).toMatchObject({ catalog_hit: false, catalog_source: null });
    const claim = await s.call(ctxOf(ALICE), 'claim_story', { story_id: s.story.story_id, developer_id: ALICE });
    expect(allInline(claim)).toBe(true);
    await s.close();
  });

  it('con el claim vencido (24 h) va el contenido completo', async () => {
    let now = Date.now();
    const s = await setup({ now: () => now });
    expect((await s.put(full)).statusCode).toBe(200);
    now += CATALOG_CLAIM_TTL_MS - 1;
    expect(isIndex(await s.call(ctxOf(ALICE), 'get_role_prompt', ROLE_PROMPT))).toBe(true);
    now += 1;
    expect(isIndex(await s.call(ctxOf(ALICE), 'get_role_prompt', ROLE_PROMPT))).toBe(false);
    expect(s.lastResponseLog()).toMatchObject({ catalog_hit: false, catalog_source: null });
    await s.close();
  });

  it('con un claim de otro digest va el contenido completo (catalog_source:claim, catalog_hit:false)', async () => {
    const s = await setup();
    await s.put({ digest: OTHER_DIGEST, have: full.have });
    const claim = await s.call(ctxOf(ALICE), 'claim_story', { story_id: s.story.story_id, developer_id: ALICE });
    expect(allInline(claim)).toBe(true);
    expect(s.lastResponseLog()).toMatchObject({ catalog_hit: false, catalog_source: 'claim' });
    await s.close();
  });

  it('el catalog de la llamada gana sobre el claim, en los dos sentidos', async () => {
    const s = await setup();
    // Claim vigente, llamada con otro digest: manda la llamada → completo.
    await s.put(full);
    const conOtro = await s.call(ctxOf(ALICE), 'get_role_prompt', { ...ROLE_PROMPT, catalog: { digest: OTHER_DIGEST, have: [] } });
    expect(isIndex(conOtro)).toBe(false);
    expect(s.lastResponseLog()).toMatchObject({ catalog_hit: false, catalog_source: 'input' });
    // Claim de otro digest, llamada con el vigente: manda la llamada → índice.
    await s.put({ digest: OTHER_DIGEST, have: [] });
    const conVigente = await s.call(ctxOf(ALICE), 'get_role_prompt', { ...ROLE_PROMPT, catalog: full });
    expect(isIndex(conVigente)).toBe(true);
    expect(s.lastResponseLog()).toMatchObject({ catalog_hit: true, catalog_source: 'input' });
    await s.close();
  });

  it('con verbose:true el claim no aplica: el contenido viene completo (salida de la skill si falta un archivo)', async () => {
    const s = await setup();
    await s.put(full);
    const idx = await s.call(ctxOf(ALICE), 'get_role_prompt', { ...ROLE_PROMPT, verbose: true });
    expect(isIndex(idx)).toBe(false);
    expect(typeof idx.data.system_prompt).toBe('string');
    expect(s.lastResponseLog()).toMatchObject({ catalog_hit: false, catalog_source: null, mode: 'verbose' });
    await s.call(ctxOf(ALICE), 'claim_story', { story_id: s.story.story_id, developer_id: ALICE });
    const ctxBody = await s.call(ctxOf(ALICE), 'get_implementation_context', { story_id: s.story.story_id, verbose: true });
    expect(allInline(ctxBody)).toBe(true);
    // Un catalog explícito sigue aplicando con verbose.
    const explicit = await s.call(ctxOf(ALICE), 'get_role_prompt', { ...ROLE_PROMPT, verbose: true, catalog: full });
    expect(isIndex(explicit)).toBe(true);
    await s.close();
  });

  it('gana la última escritura del mismo usuario', async () => {
    const s = await setup();
    await s.put(full);
    await s.put({ digest: OTHER_DIGEST, have: [] });
    expect(isIndex(await s.call(ctxOf(ALICE), 'get_role_prompt', ROLE_PROMPT))).toBe(false);
    await s.put(full);
    expect(isIndex(await s.call(ctxOf(ALICE), 'get_role_prompt', ROLE_PROMPT))).toBe(true);
    await s.close();
  });

  it('un usuario nunca recibe refs por el claim de otro (ni con el mismo user_id en otro tenant)', async () => {
    const s = await setup();
    await s.put(full); // alice en t1
    const deBob = await s.call(ctxOf(BOB), 'get_role_prompt', ROLE_PROMPT);
    expect(isIndex(deBob)).toBe(false);
    expect(s.lastResponseLog()).toMatchObject({ catalog_hit: false, catalog_source: null });
    const otroTenant = await s.call(ctxOf(ALICE, 't2'), 'get_role_prompt', ROLE_PROMPT);
    expect(isIndex(otroTenant)).toBe(false);
    // Y alice sigue con su claim.
    expect(isIndex(await s.call(ctxOf(ALICE), 'get_role_prompt', ROLE_PROMPT))).toBe(true);
    await s.close();
  });
});

describe('InMemoryCatalogClaims', () => {
  it('la clave no se confunde con ids que tienen separadores', () => {
    const c = new InMemoryCatalogClaims();
    c.put({ tenantId: 'a:b', userId: 'c' }, full);
    expect(c.get({ tenantId: 'a', userId: 'b:c' })).toBeUndefined();
  });

  it('pasado el tope descarta el claim escrito hace más tiempo', () => {
    const c = new InMemoryCatalogClaims({ maxEntries: 2 });
    c.put({ tenantId: 't', userId: 'u1' }, full);
    c.put({ tenantId: 't', userId: 'u2' }, full);
    c.put({ tenantId: 't', userId: 'u1' }, full); // reescribir lo vuelve el más nuevo
    c.put({ tenantId: 't', userId: 'u3' }, full);
    expect(c.get({ tenantId: 't', userId: 'u2' })).toBeUndefined();
    expect(c.get({ tenantId: 't', userId: 'u1' })).toEqual(full);
    expect(c.get({ tenantId: 't', userId: 'u3' })).toEqual(full);
    expect(c.size).toBe(2);
  });

  it('guarda una copia: cambiar el array después no cambia el claim', () => {
    const c = new InMemoryCatalogClaims();
    const have = [...full.have];
    c.put({ tenantId: 't', userId: 'u' }, { digest: full.digest, have });
    have.length = 0;
    expect(c.get({ tenantId: 't', userId: 'u' })!.have).toHaveLength(full.have.length);
  });
});
