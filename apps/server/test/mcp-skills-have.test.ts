import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { RoleId } from '@sdlc/core';
import { Catalog } from '@sdlc/catalog';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { InMemoryTaskSystemAdapter } from '../src/adapters/in-memory-task-system.js';
import { ConfigBackedTaskSystemProvider } from '../src/adapters/task-system-provider.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { buildToolRegistry } from '../src/mcp/tools/index.js';
import { buildMcpServer } from '../src/mcp/server.js';
import { LOCAL_CATALOG_ROOT, catalogRefSourceFrom, skillsHaveApplies } from '../src/mcp/shape/index.js';
import { testCtx } from './helpers/tenant-ctx.js';
import { seedFlowStatus } from './helpers/flow-status.js';

/** Historia #160: `skills_have` en claim_story y get_implementation_context. */

const CATALOG_ROOT = resolve(__dirname, '../../../packages/catalog');
const ctxAs = (userId: string, roles: RoleId[]): TenantCtx => testCtx({ tenantId: 't1', userId, roles, workspaces: ['demo'] });

async function setup() {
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
  });
  const flow = await store.createFlow({ tenant_id: 't1', project: 'demo', slug: 'sh', title: 'SH' });
  await seedFlowStatus(store, flow.flow_id, { status: 'backlog_ready', current_phase: 'implementation' });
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
  const logs: Array<Record<string, unknown>> = [];
  const server = buildMcpServer({
    registry,
    resolveCtx: () => ctxAs('alice', ['developer', 'qa', 'tech-lead']),
    catalogRefs: catalogRefSourceFrom(catalog),
    logger: { info: (o) => logs.push(o), warn: (o) => logs.push(o) },
  });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(ct);
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as Array<{ type: string; text: string }>)[0]!.text;
    return { text, body: JSON.parse(text) as Record<string, any> };
  };
  const full = { digest: snapshot.manifest.digest, have: snapshot.manifest.entries.map((e) => e.sha256) };
  return { call, logs, story, full, snapshot };
}

describe('skills_have (#160)', () => {
  for (const tool of ['claim_story', 'get_implementation_context'] as const) {
    const argsOf = (storyId: string) => ({ story_id: storyId, ...(tool === 'claim_story' ? { developer_id: 'alice' } : {}) });

    it(`${tool}: sin skills_have la respuesta es idéntica, con y sin catálogo`, async () => {
      const { call, story, full } = await setup();
      await call('claim_story', { story_id: story.story_id, developer_id: 'alice' });
      for (const extra of [{}, { catalog: full }]) {
        const base = await call(tool, { ...argsOf(story.story_id), ...extra });
        const vacio = await call(tool, { ...argsOf(story.story_id), ...extra, skills_have: [] });
        expect(vacio.text).toBe(base.text);
      }
    });

    it(`${tool}: sin catálogo, las de skills_have salen como ref y las demás completas`, async () => {
      const { call, story, snapshot } = await setup();
      await call('claim_story', { story_id: story.story_id, developer_id: 'alice' });
      const base = (await call(tool, argsOf(story.story_id))).body.data.skills as Array<any>;
      expect(base.length).toBeGreaterThan(1);
      const first = base[0];
      const { body } = await call(tool, { ...argsOf(story.story_id), skills_have: [`${first.id}@${first.version}`] });
      const skills = body.data.skills as Array<any>;
      expect(skills).toHaveLength(base.length);
      const summary = snapshot.manifest.entries.find((e) => e.kind === 'skill' && e.id === first.id)!.summary;
      expect(skills[0]).toEqual({ id: first.id, version: first.version, summary });
      expect(skills.slice(1)).toEqual(base.slice(1));
      // Las refs llevan el base_path del catálogo vigente (#214).
      expect(body.data.base_path).toBe(`${LOCAL_CATALOG_ROOT}/${snapshot.manifest.digest.replace(/^sha256:/, '')}/`);
    });

    it(`${tool}: con verbose:true no se filtra ninguna skill (#214)`, async () => {
      const { call, story } = await setup();
      await call('claim_story', { story_id: story.story_id, developer_id: 'alice' });
      const base = (await call(tool, { ...argsOf(story.story_id), verbose: true })).body.data.skills as Array<any>;
      const have = base.map((s) => `${s.id}@${s.version}`);
      const { body } = await call(tool, { ...argsOf(story.story_id), verbose: true, skills_have: have });
      expect(body.data.skills).toEqual(base);
      expect(body.data.base_path).toBeUndefined();
    });
  }

  it('skillsHaveApplies: sólo claim_story y get_implementation_context, y nunca con verbose (#214)', () => {
    expect(skillsHaveApplies('claim_story', undefined)).toBe(true);
    expect(skillsHaveApplies('get_implementation_context', false)).toBe(true);
    expect(skillsHaveApplies('get_role_prompt', undefined)).toBe(false);
    expect(skillsHaveApplies('report_progress', undefined)).toBe(false);
    expect(skillsHaveApplies('claim_story', true)).toBe(false);
  });

  it('una versión distinta no cuenta como que la tiene', async () => {
    const { call, story } = await setup();
    const base = (await call('claim_story', { story_id: story.story_id, developer_id: 'alice' })).body.data.skills as Array<any>;
    const { body } = await call('claim_story', {
      story_id: story.story_id,
      developer_id: 'alice',
      skills_have: [`${base[0].id}@0.0.0-otra`],
    });
    expect(body.data.skills).toEqual(base);
  });

  it('el log evt:"response" de claim_story trae skills_sent y skills_ref', async () => {
    const { call, logs, story } = await setup();
    const base = (await call('claim_story', { story_id: story.story_id, developer_id: 'alice' })).body.data.skills as Array<any>;
    expect(logs.at(-1)).toMatchObject({ evt: 'response', skills_sent: base.length, skills_ref: 0 });
    await call('claim_story', {
      story_id: story.story_id,
      developer_id: 'alice',
      skills_have: [`${base[0].id}@${base[0].version}`],
    });
    expect(logs.at(-1)).toMatchObject({ evt: 'response', skills_sent: base.length - 1, skills_ref: 1 });
  });
});
