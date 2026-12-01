import { describe, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { RoleId } from '@sdlc/core';
import { Catalog, type CatalogSnapshot } from '@sdlc/catalog';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { InMemoryTaskSystemAdapter } from '../src/adapters/in-memory-task-system.js';
import { ConfigBackedTaskSystemProvider } from '../src/adapters/task-system-provider.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { buildToolRegistry } from '../src/mcp/tools/index.js';
import { buildMcpServer, type BuildMcpOptions } from '../src/mcp/server.js';
import { InMemoryGateStore } from '../src/gate/index.js';
import {
  applyCatalogRefs,
  catalogRefSourceFrom,
  LOCAL_CATALOG_ROOT,
  type CatalogRefSource,
} from '../src/mcp/shape/index.js';
import { localPathOf, shortWhen, TEMPLATE_WHEN, WHEN_MAX_CHARS } from '../src/mcp/shape/catalog-refs.js';
import { GET_ROLE_PROMPT_DESCRIPTION } from '../src/mcp/tools/get-role-prompt.js';
import { testCtx } from './helpers/tenant-ctx.js';
import { seedFlowStatus } from './helpers/flow-status.js';

/**
 * Historia #111 (épica #105, RFC optimizer-tokens): índice en get_role_prompt y skills por
 * referencia en claim_story / get_implementation_context.
 *
 * Seams:
 *  - El borde MCP (`buildMcpServer` con `catalogRefs`), con un cliente MCP real sobre un
 *    transport en memoria: lo que ve Claude Code cuando el hook declara `catalog`.
 *  - `applyCatalogRefs`, para los bordes que el camino MCP no alcanza (items sin id).
 */

const CATALOG_ROOT = resolve(__dirname, '../../../packages/catalog');

/** El escenario del flow de `setup`, para comparar con el bundle que arma claim_story. */
const SCENARIO = { architecture_mode: 'reuse', codebase_status: 'existing', component_kind: 'app' } as const;

const ctxAs = (userId: string, roles: RoleId[]): TenantCtx =>
  testCtx({ tenantId: 't1', userId, roles, workspaces: ['demo'] });

async function setup(
  opts: { catalogRefs?: BuildMcpOptions['catalogRefs'] | null; logger?: BuildMcpOptions['logger'] } = {},
) {
  const catalog = await Catalog.load(CATALOG_ROOT);
  const snapshot = await catalog.snapshot();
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

  const flow = await store.createFlow({ tenant_id: 't1', project: 'demo', slug: 'refs', title: 'Refs' });
  await seedFlowStatus(store, flow.flow_id, { status: 'backlog_ready', current_phase: 'implementation' });
  // reuse + existing: las fases suman skills de escenario, así hay más de una por bundle.
  await store.updateFlow(flow.flow_id, { architecture_mode: 'reuse', codebase_status: 'existing' });
  const epic = await taskSystem.createEpic({ project_key: 'demo', title: 'E', description: 'x' }, ctxAs('alice', ['developer']));
  const ref = await taskSystem.createStory(
    { project_key: 'demo', epic_id: epic.external_id, title: 'S', description: 'd', acceptance_criteria: ['a'] },
    ctxAs('alice', ['developer']),
  );
  const story = await store.createStory({
    flow_id: flow.flow_id,
    external_id: ref.external_id,
    external_url: ref.url,
    title: 'S',
    acceptance_criteria: ['a'],
    target_repo: 'https://github.com/owner/repo',
  });

  const catalogRefs = opts.catalogRefs === undefined ? catalogRefSourceFrom(catalog) : opts.catalogRefs;
  const server = buildMcpServer({
    registry,
    resolveCtx: () => ctxAs('alice', ['developer', 'qa', 'tech-lead']),
    ...(catalogRefs ? { catalogRefs } : {}),
    ...(opts.logger ? { logger: opts.logger } : {}),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientTransport);

  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as Array<{ type: string; text: string }>)[0]!.text;
    return { text, body: JSON.parse(text) as Record<string, any>, isError: res.isError === true };
  };

  const allShas = snapshot.manifest.entries.map((e) => e.sha256);
  const full = { digest: snapshot.manifest.digest, have: allShas };
  return { catalog, snapshot, registry, flow, story, call, client, full };
}

/** El hex del digest vigente, como lo usa la carpeta del catálogo local. */
const digestHex = (s: CatalogSnapshot) => s.manifest.digest.replace(/^sha256:/, '');

const entryOf = (s: CatalogSnapshot, kind: string, id: string) =>
  s.manifest.entries.find((e) => e.kind === kind && e.id === id)!;
const shaOf = (s: CatalogSnapshot, kind: string, id: string) => entryOf(s, kind, id).sha256;

/** Todas las claves del JSON, recursivamente. */
function keysDeep(v: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(v)) v.forEach((x) => keysDeep(x, out));
  else if (typeof v === 'object' && v !== null) {
    for (const [k, x] of Object.entries(v)) {
      out.add(k);
      keysDeep(x, out);
    }
  }
  return out;
}

/**
 * 0 bytes de contenido de catálogo: ninguna clave de contenido y ningún párrafo de ningún
 * archivo del catálogo en el texto de la respuesta.
 */
function expectNoCatalogContent(text: string, snapshot: CatalogSnapshot) {
  const keys = keysDeep(JSON.parse(text));
  for (const k of ['markdown', 'content', 'system_prompt']) expect(keys.has(k), k).toBe(false);
  for (const [path, raw] of Object.entries(snapshot.files)) {
    const body = raw.replace(/^---[\s\S]*?---\s*/, '');
    // El primer párrafo de más de 40 caracteres que no sea un título: prosa del archivo.
    const para = body.split(/\n\s*\n/).find((p) => p.trim().length > 40 && !p.trim().startsWith('#'));
    if (para) expect(text.includes(JSON.stringify(para.trim()).slice(1, -1)), path).toBe(false);
  }
}

describe('get_role_prompt: hints de modelo, esfuerzo y delegación (#159)', () => {
  it('el índice compacto y el bundle completo traen los hints de la fase, y se loguea el model_hint', async () => {
    const logs: Array<Record<string, unknown>> = [];
    const logger = { info: (o: Record<string, unknown>) => void logs.push(o), warn: () => {} };
    const { call, full } = await setup({ logger });

    const idx = await call('get_role_prompt', { role: 'tech-lead', phase: 'rfc-draft', catalog: full });
    expect(idx.body.data).toMatchObject({
      model_hint: 'opus',
      effort_hint: 'high',
      delegate: { agent: 'sdlc-explorer' },
    });
    const bundle = await call('get_role_prompt', { role: 'tech-lead', phase: 'rfc-draft' });
    expect(bundle.body.data).toMatchObject({ model_hint: 'opus', effort_hint: 'high' });
    expect(logs.filter((l) => l.tool === 'get_role_prompt').map((l) => l.model_hint)).toEqual(['opus', 'opus']);
  });

  it('una fase que no los declara no trae las claves', async () => {
    const { call, full } = await setup();
    const idx = await call('get_role_prompt', { role: 'qa', phase: 'qa', catalog: full });
    expect(idx.body.data).not.toHaveProperty('model_hint');
    expect(idx.body.data).not.toHaveProperty('effort_hint');
    expect(idx.body.data.delegate).toMatchObject({ agent: 'sdlc-story-qa' });
    const bundle = await call('get_role_prompt', { role: 'qa', phase: 'qa' });
    expect(bundle.body.data).not.toHaveProperty('model_hint');
  });
});

describe('get_role_prompt: índice con el digest vigente (AC1)', () => {
  it('con el digest vigente y todos los sha devuelve el índice, sin markdown', async () => {
    const { call, full, snapshot, catalog } = await setup();
    const { text, body } = await call('get_role_prompt', { role: 'tech-lead', phase: 'rfc-draft', catalog: full });

    expect(body.ok).toBe(true);
    expect(Object.keys(body.data).sort()).toEqual(
      ['role', 'phase', 'version', 'read_first', 'on_demand', 'base_path', 'model_hint', 'effort_hint', 'delegate'].sort(),
    );
    const bundle = await catalog.getRolePrompt('tech-lead', 'rfc-draft');
    expect(body.data).toMatchObject({ role: 'tech-lead', phase: 'rfc-draft', version: bundle.version });
    expect(body.data.read_first).toEqual(['roles/tech-lead/role.md', 'roles/tech-lead/phases/rfc-draft.md']);
    expect(body.data.base_path).toBe(`${LOCAL_CATALOG_ROOT}/${digestHex(snapshot)}/`);

    // on_demand: cada skill y template del bundle, con su kind (de ahí el path) y su `when`.
    const expected = [
      ...bundle.skills.map((s) => ({ id: s.id, kind: 'skill' })),
      ...bundle.templates.map((t) => ({ id: t.id, kind: 'template' })),
    ];
    expect(body.data.on_demand.map((e: any) => ({ id: e.id, kind: e.kind }))).toEqual(expected);
    expect(bundle.templates.length).toBeGreaterThan(0);
    for (const e of body.data.on_demand) {
      expect(Object.keys(e).sort()).toEqual(['id', 'kind', 'when']);
      // El path que el agente deduce existe en el catálogo local.
      expect(snapshot.files[localPathOf(e.kind, e.id)], e.id).toBeDefined();
      const when = e.kind === 'skill' ? await catalog.getSkillDescription(e.id) : TEMPLATE_WHEN;
      expect(e.when).toBe(shortWhen(when));
      expect(e.when.length).toBeLessThanOrEqual(WHEN_MAX_CHARS);
    }
    // Las next_actions de la fase siguen viajando.
    expect(body.next_actions).toEqual(await catalog.getNextActions('tech-lead', 'rfc-draft'));
    expectNoCatalogContent(text, snapshot);
  });

  it('las skills de escenario del flow también entran al índice', async () => {
    const { call, full, flow } = await setup();
    const { body } = await call('get_role_prompt', {
      role: 'developer',
      phase: 'implement',
      flow_id: flow.flow_id,
      catalog: full,
    });
    expect(body.ok).toBe(true);
    expect(body.data.read_first).toEqual(['roles/developer/role.md', 'roles/developer/phases/implement.md']);
    const sinFlow = await call('get_role_prompt', { role: 'developer', phase: 'implement', catalog: full });
    expect(body.data.on_demand.length).toBeGreaterThan(sinFlow.body.data.on_demand.length);
  });

  it('sin catalog o con otro digest, la respuesta es la de hoy (el bundle crudo del handler)', async () => {
    const { call, full, registry, catalog } = await setup();
    const raw = await registry.get('get_role_prompt')!.handler(
      { role: 'tech-lead', phase: 'rfc-draft' },
      ctxAs('alice', ['tech-lead']),
    );
    const bundle = await catalog.getRolePrompt('tech-lead', 'rfc-draft');
    expect((raw as any).data).toEqual(bundle);

    const sinCatalog = await call('get_role_prompt', { role: 'tech-lead', phase: 'rfc-draft' });
    expect(sinCatalog.body).toEqual(raw);

    const otroDigest = await call('get_role_prompt', {
      role: 'tech-lead',
      phase: 'rfc-draft',
      catalog: { digest: 'sha256:' + '0'.repeat(64), have: full.have },
    });
    expect(otroDigest.body).toEqual(raw);
  });

  it('las refs aplican también con verbose:true (verbose decide campos, catalog el contenido)', async () => {
    const { call, full, story } = await setup();
    const idx = await call('get_role_prompt', { role: 'tech-lead', phase: 'rfc-draft', catalog: full, verbose: true });
    expect(idx.body.data).toHaveProperty('read_first');

    const claim = await call('claim_story', { story_id: story.story_id, developer_id: 'alice', catalog: full, verbose: true });
    expect(claim.body.data).toHaveProperty('story'); // shape completo
    for (const s of claim.body.data.skills) expect(s).not.toHaveProperty('markdown');
  });
});

describe('claim_story y get_implementation_context: skills por referencia (AC2)', () => {
  it('con el catálogo completo declarado, claim_story no trae contenido de catálogo', async () => {
    const { call, full, story, snapshot } = await setup();
    const { text, body } = await call('claim_story', { story_id: story.story_id, developer_id: 'alice', catalog: full });

    expect(body.ok).toBe(true);
    expect(body.data.gate_lease).toEqual({ lease_id: expect.any(String), expires_at: expect.any(String) });
    expect(body.data.skills.length).toBeGreaterThan(0);
    // Refs {id, version, summary}; base_path una vez y el archivo es base_path + skills/{id}.md.
    expect(body.data.base_path).toBe(`${LOCAL_CATALOG_ROOT}/${digestHex(snapshot)}/`);
    for (const s of body.data.skills) {
      expect(Object.keys(s).sort()).toEqual(['id', 'summary', 'version']);
      expect(s.version).toBe(entryOf(snapshot, 'skill', s.id).version);
      expect(snapshot.files[localPathOf('skill', s.id)], s.id).toBeDefined();
    }
    expectNoCatalogContent(text, snapshot);
  });

  it('con el catálogo completo declarado, get_implementation_context tampoco', async () => {
    const { call, full, story, snapshot } = await setup();
    await call('claim_story', { story_id: story.story_id, developer_id: 'alice' });
    const { text, body } = await call('get_implementation_context', { story_id: story.story_id, catalog: full });

    expect(body.ok).toBe(true);
    expect(body.data.story.story_id).toBe(story.story_id); // la story sigue completa
    expect(body.data.skills.length).toBeGreaterThan(0);
    expect(body.data.base_path).toBe(`${LOCAL_CATALOG_ROOT}/${digestHex(snapshot)}/`);
    for (const s of body.data.skills) expect(Object.keys(s).sort()).toEqual(['id', 'summary', 'version']);
    expectNoCatalogContent(text, snapshot);
  });

  it('las skills que no están en have van inline; las que sí, como ref', async () => {
    const { call, full, story, snapshot } = await setup();
    // El primer claim, sin catalog, da las skills completas; el re-claim es idempotente.
    const inline = (await call('claim_story', { story_id: story.story_id, developer_id: 'alice' })).body.data.skills;
    const [first, ...rest] = inline;
    expect(rest.length).toBeGreaterThan(0);

    const { body } = await call('claim_story', {
      story_id: story.story_id,
      developer_id: 'alice',
      catalog: { digest: full.digest, have: [shaOf(snapshot, 'skill', first.id)] },
    });
    const [s0, ...others] = body.data.skills;
    expect(s0).toEqual({ id: first.id, version: first.version, summary: entryOf(snapshot, 'skill', first.id).summary });
    expect(others).toEqual(rest);
    expect(body.data.base_path).toBe(`${LOCAL_CATALOG_ROOT}/${digestHex(snapshot)}/`);
  });
});

describe('have desconocido o digest viejo: contenido completo, nunca error (AC3)', () => {
  it('sha desconocidos con el digest vigente: todo inline, sin error', async () => {
    const { call, full, story, catalog } = await setup();
    const bundle = await catalog.getRolePrompt('developer', 'implement', SCENARIO);
    const { body, isError } = await call('claim_story', {
      story_id: story.story_id,
      developer_id: 'alice',
      catalog: { digest: full.digest, have: ['f'.repeat(64), 'no-es-un-sha'] },
    });
    expect(isError).toBe(false);
    expect(body.ok).toBe(true);
    expect(body.data.skills).toEqual(bundle.skills);
  });

  it('digest viejo con todos los sha: todo inline, sin error', async () => {
    const { call, full, story, catalog } = await setup();
    const bundle = await catalog.getRolePrompt('developer', 'implement', SCENARIO);
    const { body, isError } = await call('claim_story', {
      story_id: story.story_id,
      developer_id: 'alice',
      catalog: { digest: 'sha256:' + 'a'.repeat(64), have: full.have },
    });
    expect(isError).toBe(false);
    expect(body.data.skills).toEqual(bundle.skills);
  });

  it('get_role_prompt sin el prompt del rol verificado: bundle con system_prompt inline y refs de lo que tiene', async () => {
    const { call, full, snapshot, catalog } = await setup();
    const bundle = await catalog.getRolePrompt('tech-lead', 'rfc-draft');
    const sinRol = full.have.filter((sha) => sha !== shaOf(snapshot, 'role', 'tech-lead'));
    const { body, isError } = await call('get_role_prompt', {
      role: 'tech-lead',
      phase: 'rfc-draft',
      catalog: { digest: full.digest, have: sinRol },
    });
    expect(isError).toBe(false);
    expect(body.data.system_prompt).toBe(bundle.system_prompt);
    expect(body.data).not.toHaveProperty('read_first');
    expect(body.data.base_path).toBe(`${LOCAL_CATALOG_ROOT}/${digestHex(snapshot)}/`);
    for (const s of body.data.skills) expect(Object.keys(s).sort()).toEqual(['id', 'summary', 'version']);
    for (const t of body.data.templates) expect(Object.keys(t).sort()).toEqual(['id', 'summary', 'version']);
  });

  it('get_role_prompt sin un template verificado: el template va inline con su contenido', async () => {
    const { call, full, snapshot, catalog } = await setup();
    const bundle = await catalog.getRolePrompt('tech-lead', 'rfc-draft');
    const tpl = bundle.templates[0]!;
    const sinTpl = full.have.filter((sha) => sha !== shaOf(snapshot, 'template', tpl.id));
    const { body } = await call('get_role_prompt', {
      role: 'tech-lead',
      phase: 'rfc-draft',
      catalog: { digest: full.digest, have: sinTpl },
    });
    expect(body.data.templates.find((t: any) => t.id === tpl.id)).toEqual(tpl);
  });

  it('si el manifest no se puede armar, el contenido va inline y la tool no falla', async () => {
    const { call, full, story, catalog } = await setup({ catalogRefs: () => Promise.reject(new Error('boom')) });
    const bundle = await catalog.getRolePrompt('developer', 'implement', SCENARIO);
    const { body, isError } = await call('claim_story', { story_id: story.story_id, developer_id: 'alice', catalog: full });
    expect(isError).toBe(false);
    expect(body.data.skills).toEqual(bundle.skills);
  });

  it('el digest y los sha se aceptan con o sin prefijo sha256: y en mayúsculas', async () => {
    const { call, full, story } = await setup();
    const { body } = await call('claim_story', {
      story_id: story.story_id,
      developer_id: 'alice',
      catalog: {
        digest: full.digest.replace(/^sha256:/, '').toUpperCase(),
        have: full.have.map((h) => `sha256:${h.toUpperCase()}`),
      },
    });
    for (const s of body.data.skills) expect(s).not.toHaveProperty('markdown');
  });

  it('have vacío con el digest vigente: todo inline, sin error', async () => {
    const { call, full, catalog } = await setup();
    const bundle = await catalog.getRolePrompt('tech-lead', 'rfc-draft');
    const { body, isError } = await call('get_role_prompt', {
      role: 'tech-lead',
      phase: 'rfc-draft',
      catalog: { digest: full.digest, have: [] },
    });
    expect(isError).toBe(false);
    expect(body.data).toEqual(bundle);
  });

  it('llamadas concurrentes: el manifest se arma una sola vez y todas responden el índice', async () => {
    const catalog = await Catalog.load(CATALOG_ROOT);
    const spy = vi.spyOn(catalog, 'getSkillDescription');
    const source = catalogRefSourceFrom(catalog);
    const sources = await Promise.all(Array.from({ length: 5 }, () => source()));
    for (const s of sources) expect(s).toBe(sources[0]);
    const skills = sources[0]!.manifest.entries.filter((e) => e.kind === 'skill').length;
    expect(spy).toHaveBeenCalledTimes(skills); // una vez por skill, no por llamada

    const { call, full } = await setup();
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => call('get_role_prompt', { role: 'tech-lead', phase: 'rfc-draft', catalog: full })),
    );
    for (const r of responses) expect(r.body).toEqual(responses[0]!.body);
    expect(responses[0]!.body.data).toHaveProperty('read_first');
  });

  it('un rechazo sale tal cual aunque venga catalog', async () => {
    const { call, full } = await setup();
    const { body, isError } = await call('claim_story', {
      story_id: 't1:demo:refs::nope',
      developer_id: 'alice',
      catalog: full,
    });
    expect(isError).toBe(true);
    expect(body.ok).toBe(false);
  });

  it('applyCatalogRefs deja inline un item sin id y no toca tools sin catálogo', async () => {
    const { catalog } = await setup();
    const source: CatalogRefSource = await catalogRefSourceFrom(catalog)();
    const declared = { digest: source.manifest.digest, have: source.manifest.entries.map((e) => e.sha256) };
    const raro = { ok: true, data: { skills: [{ markdown: 'x' }] } };
    const out = applyCatalogRefs('claim_story', raro, declared, source);
    expect(out.result).toEqual(raro);
    expect(out.stats).toEqual({ hit: true, refs: 0, inline: 1 });

    const otra = { ok: true, data: { skills: [{ id: 'skill-qa-plan', markdown: 'x' }] } };
    expect(applyCatalogRefs('report_progress', otra, declared, source).result).toBe(otra);
  });
});

describe('descripción de get_role_prompt (AC4)', () => {
  it('indica leer read_first siempre, on_demand cuando la fase lo pide, cómo deducir el path y releer tras compactar', async () => {
    const { client } = await setup();
    const { tools } = await client.listTools();
    const desc = tools.find((t) => t.name === 'get_role_prompt')!.description!;
    expect(desc).toBe(GET_ROLE_PROMPT_DESCRIPTION);
    expect(desc).toMatch(/ALWAYS read every `read_first` file/);
    expect(desc).toMatch(/`on_demand` entry only when the phase asks for it/);
    expect(desc).toMatch(/base_path \+ `skills\/\{id\}\.md`/);
    expect(desc).toMatch(/base_path \+ `templates\/\{id\}\.md`/);
    expect(desc).toMatch(/After your context is compacted, re-read them by that path/);
  });
});

describe('shortWhen: el `when` del índice (#112)', () => {
  it('se queda con la primera oración', () => {
    expect(shortWhen('Antes de abrir el PR. Después, el resto.')).toBe('Antes de abrir el PR.');
  });
  it('sin punto final, el texto entero si entra', () => {
    expect(shortWhen('al redactar el artefacto de la fase')).toBe('al redactar el artefacto de la fase');
  });
  it('corta en una palabra con … si pasa el tope, y aplana los saltos de línea', () => {
    const largo = `En toda fase,\ncuando ${'algo muy largo '.repeat(12)}termina.`;
    const out = shortWhen(largo);
    expect(out.length).toBeLessThanOrEqual(WHEN_MAX_CHARS);
    expect(out.endsWith('…')).toBe(true);
    expect(out).not.toMatch(/\n|\s…$/);
    expect(out.startsWith('En toda fase, cuando algo')).toBe(true);
  });
  it('un punto dentro de un número o una versión no corta la oración', () => {
    expect(shortWhen('Usá la versión 0.15.1 del catálogo. Lo demás no.')).toBe('Usá la versión 0.15.1 del catálogo.');
  });
});

describe('sin catalogRefs en el server, todo inline', () => {
  it('un server sin la fuente de refs ignora catalog', async () => {
    const { call, full, story, catalog } = await setup({ catalogRefs: null });
    const bundle = await catalog.getRolePrompt('developer', 'implement', SCENARIO);
    const { body } = await call('claim_story', { story_id: story.story_id, developer_id: 'alice', catalog: full });
    expect(body.data.skills).toEqual(bundle.skills);
  });
});
