import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Catalog } from '@sdlc/catalog';
import type { TaskSystemAdapter } from '@sdlc/adapters-contracts';
import type { FlowComponent } from '@sdlc/core';
import { InMemoryFlowStore } from '../src/state/index.js';
import { ConfigBackedTaskSystemProvider, InMemoryTaskSystemAdapter, type TaskSystemProvider } from '../src/adapters/index.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { ProcessConfig } from '../src/integrations/types.js';
import { buildToolRegistry } from '../src/mcp/tools/index.js';
import { shapeResponse } from '../src/mcp/shape/index.js';
import { testCtx } from './helpers/tenant-ctx.js';
import { NOTA_OK } from './helpers/change-note.js';
import { seedFlowStatus } from './helpers/flow-status.js';

/** Historia 2 del flow historias-sin-tickets: épica e historias sin ticket. */
const CATALOG = await Catalog.load(resolve(__dirname, '../../../packages/catalog'));

const WS = 'platform';
const API = 'https://github.com/acme/api';
const WEB = 'https://github.com/acme/web';
const comp = (name: string, repo: string): FlowComponent => ({ name, kind: 'app', repo });

// Sin `resolveSecret` stubbeado: cualquier lectura del secreto del tablero tira.
const CTX = testCtx({ userId: 'nico', roles: ['pmo', 'tech-lead', 'developer'], workspaces: [WS] });

const story = (title: string, component?: string) => ({
  title,
  description: `Detalle del plan de ${title}`,
  acceptance_criteria: [`${title} funciona`],
  ...(component ? { component } : {}),
});

/** Tablero que anota cada llamada de escritura. */
function espia() {
  const calls: string[] = [];
  const inner = new InMemoryTaskSystemAdapter();
  const adapter = new Proxy(inner, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as unknown;
      if (typeof value !== 'function' || !['createEpic', 'createStory', 'linkChildToParent'].includes(String(prop))) return value;
      return (...args: unknown[]) => {
        calls.push(String(prop));
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  }) as TaskSystemAdapter;
  const provider: TaskSystemProvider = { resolve: async () => adapter };
  return { calls, provider };
}

function armar(opts: { creation?: Record<string, unknown>; provider?: TaskSystemProvider } = {}) {
  const store = new InMemoryFlowStore();
  const integrations = new InMemoryIntegrationConfigStore();
  // Tablero GitHub cuyo secreto no se puede leer: resolver el adapter falla.
  integrations.seed('default', WS, {
    task_system: { kind: 'github', secret_ref: 'aws-sm://roto', settings: { owner: 'acme', repo: 'api' } },
    ...(opts.creation ? { process: ProcessConfig.parse({ creation: opts.creation }) } : {}),
  });
  const registry = buildToolRegistry({
    catalog: CATALOG,
    store,
    integrationConfig: integrations,
    taskSystemProvider:
      opts.provider ?? new ConfigBackedTaskSystemProvider({ configStore: integrations, inMemory: new InMemoryTaskSystemAdapter() }),
  });
  const call = async (name: string, input: unknown) =>
    (await registry.get(name)!.handler(input as never, CTX)) as { ok: boolean; error?: string; data?: any };
  return { store, integrations, call };
}

/** Flow del track completo ya en `rfc_ready`, con los componentes del RFC. */
async function flowConRfc(
  t: ReturnType<typeof armar>,
  components: FlowComponent[],
  creation: 'managed' | 'none' = 'managed',
  slug = 'sin-tickets',
) {
  const flow = await t.store.createFlow({ tenant_id: 'default', project: WS, slug, title: slug, creation });
  await t.store.updateFlow(flow.flow_id, { components });
  return seedFlowStatus(t.store, flow.flow_id, { status: 'rfc_ready' });
}

const epic = { title: 'Épica', description: 'Plan' };

describe('crear épica e historias sin ticket', () => {
  it('create_epic + create_stories no tocan el tablero ni leen su secreto', async () => {
    const t = armar({ creation: { default: 'none' } });
    const flow = await flowConRfc(t, [comp('api', API)], 'none');

    const e = await t.call('create_epic', { flow_id: flow.flow_id, epic });
    expect(e.error).toBeUndefined();
    expect(e.data.epic_ref).toEqual({ external_id: 'local-sin-tickets-epic', url: 'sdlc:local-sin-tickets-epic' });

    const s = await t.call('create_stories', { flow_id: flow.flow_id, stories: [story('a'), story('b')] });
    expect(s.error).toBeUndefined();
    expect(s.data.story_refs.map((r: { external_id: string }) => r.external_id)).toEqual([
      'local-sin-tickets-1',
      'local-sin-tickets-2',
    ]);
    const events = await t.store.listEvents(flow.flow_id);
    expect(events.find((x) => x.type === 'epic.created')!.payload.ticketless).toEqual(['local-sin-tickets-epic']);
    expect(events.find((x) => x.type === 'stories.created')!.payload.ticketless).toEqual([
      'local-sin-tickets-1',
      'local-sin-tickets-2',
    ]);
  });

  it('submit_change_note no toca el tablero ni lee su secreto', async () => {
    const t = armar({ creation: { default: 'none' } });
    const opened = await t.call('start_flow', { project: WS, title: 'Un fix', initiative_type: 'fix' });
    const flowId = opened.data.flow_id as string;

    const note = await t.call('submit_change_note', {
      flow_id: flowId,
      change_note_markdown: NOTA_OK,
      stories: [story('a')],
    });

    expect(note.error).toBeUndefined();
    const [created] = await t.store.listStoriesByFlow(flowId);
    expect(created!.external_id).toMatch(/^local-.+-1$/);
    expect(created!.description).toBe('Detalle del plan de a');
    expect((await t.store.getFlow(flowId))!.epic_external_id).toMatch(/^local-.+-epic$/);
  });

  it('con solo by_repo, la nota decide por el repo que declara', async () => {
    const t = armar({ creation: { default: 'managed', by_repo: { 'github.com/acme/sdlc-mcp': { mode: 'none' } } } });
    const opened = await t.call('start_flow', { project: WS, title: 'Un fix', initiative_type: 'fix' });

    const note = await t.call('submit_change_note', {
      flow_id: opened.data.flow_id,
      change_note_markdown: NOTA_OK,
      stories: [story('a')],
    });

    expect(note.error).toBeUndefined();
    expect(note.data.story_refs[0].external_id).toMatch(/^local-/);
  });

  it('el id no se repite después de descartar una, y la descripción queda guardada', async () => {
    const t = armar({ creation: { default: 'none' } });
    const flow = await flowConRfc(t, [comp('api', API)], 'none');
    await t.call('create_epic', { flow_id: flow.flow_id, epic });
    await t.call('create_stories', { flow_id: flow.flow_id, stories: [story('a'), story('b')] });
    const first = (await t.store.listStoriesByFlow(flow.flow_id))[0]!;
    await t.store.updateStory(first.story_id, { status: 'discarded' });

    const more = await t.call('create_stories', { flow_id: flow.flow_id, stories: [story('c')] });

    expect(more.data.story_refs[0].external_id).toBe('local-sin-tickets-3');
    const all = await t.store.listStoriesByFlow(flow.flow_id);
    expect(all.map((x) => x.description)).toEqual(['Detalle del plan de a', 'Detalle del plan de b', 'Detalle del plan de c']);
    expect(all[2]!.external_url).toBe('sdlc:local-sin-tickets-3');
  });

  it('el bundle de claim_story en compacto y get_implementation_context traen la descripción', async () => {
    const t = armar({ creation: { default: 'none' } });
    const flow = await flowConRfc(t, [comp('api', API)], 'none');
    await t.call('create_epic', { flow_id: flow.flow_id, epic });
    await t.call('create_stories', { flow_id: flow.flow_id, stories: [story('a')] });
    const [created] = await t.store.listStoriesByFlow(flow.flow_id);
    const claimed = await t.store.updateStory(created!.story_id, { status: 'claimed', assignee: 'nico' });

    const shaped = shapeResponse('claim_story', { ok: true, data: { story: claimed } }).response as { data: any };
    expect(shaped.data.description).toBe('Detalle del plan de a');

    const context = await t.call('get_implementation_context', { story_id: claimed.story_id });
    expect(context.data.story.description).toBe('Detalle del plan de a');
  });

  it('en una épica mixta, sólo el repo con tickets los crea y la épica va al tablero', async () => {
    const { calls, provider } = espia();
    const t = armar({ creation: { default: 'managed', by_repo: { 'github.com/acme/api': { mode: 'none' } } }, provider });
    const flow = await flowConRfc(t, [comp('api', API), comp('web', WEB)]);

    const e = await t.call('create_epic', { flow_id: flow.flow_id, epic });
    const s = await t.call('create_stories', {
      flow_id: flow.flow_id,
      stories: [story('a', 'api'), story('b', 'web'), story('c', 'api')],
    });

    expect(s.error).toBeUndefined();
    expect(e.data.epic_ref.external_id).not.toMatch(/^local-/);
    const ids = (await t.store.listStoriesByFlow(flow.flow_id)).map((x) => x.external_id);
    expect(ids[0]).toBe('local-sin-tickets-1');
    expect(ids[1]).not.toMatch(/^local-/);
    expect(ids[2]).toBe('local-sin-tickets-2');
    expect(calls).toEqual(['createEpic', 'createStory', 'linkChildToParent']);
    const web = (await t.store.listStoriesByFlow(flow.flow_id))[1]!;
    expect(web.description).toBeUndefined();
  });

  it('con la épica local, todas las historias son locales aunque la configuración cambie', async () => {
    const { calls, provider } = espia();
    const t = armar({ creation: { default: 'none' }, provider });
    const flow = await flowConRfc(t, [comp('api', API), comp('web', WEB)], 'none');
    await t.call('create_epic', { flow_id: flow.flow_id, epic });
    t.integrations.seed('default', WS, {
      process: ProcessConfig.parse({ creation: { default: 'none', by_repo: { 'github.com/acme/web': { mode: 'managed' } } } }),
    });

    const s = await t.call('create_stories', { flow_id: flow.flow_id, stories: [story('a', 'api'), story('b', 'web')] });

    expect(s.data.story_refs.map((r: { external_id: string }) => r.external_id)).toEqual([
      'local-sin-tickets-1',
      'local-sin-tickets-2',
    ]);
    expect(calls).toEqual([]);
  });

  it('si un repo necesita ticket y el tablero no se puede resolver, no queda nada a medias', async () => {
    const t = armar({ creation: { default: 'managed', by_repo: { 'github.com/acme/api': { mode: 'none' } } } });
    const flow = await flowConRfc(t, [comp('api', API), comp('web', WEB)]);
    await t.store.updateFlow(flow.flow_id, { epic_external_id: '7' });

    await expect(
      t.call('create_stories', { flow_id: flow.flow_id, stories: [story('a', 'api'), story('b', 'web')] }),
    ).rejects.toThrow('resolveSecret');
    expect(await t.store.listStoriesByFlow(flow.flow_id)).toEqual([]);
  });

  it('sin configuración nueva, las llamadas al tablero son las mismas', async () => {
    const { calls, provider } = espia();
    const t = armar({ provider });
    const flow = await flowConRfc(t, [comp('api', API)]);

    await t.call('create_epic', { flow_id: flow.flow_id, epic });
    await t.call('create_stories', { flow_id: flow.flow_id, stories: [story('a'), story('b')] });

    expect(calls).toEqual(['createEpic', 'createStory', 'linkChildToParent', 'createStory', 'linkChildToParent']);
    const stories = await t.store.listStoriesByFlow(flow.flow_id);
    expect(stories.every((x) => x.description === undefined && !x.external_id.startsWith('local-'))).toBe(true);
  });
});
