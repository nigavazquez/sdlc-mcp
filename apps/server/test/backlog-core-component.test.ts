import { describe, expect, it } from 'vitest';
import type { StoryInput, TaskSystemAdapter, TenantCtx } from '@sdlc/adapters-contracts';
import { crearStories } from '../src/mcp/tools/backlog-core.js';

const ctx: TenantCtx = { tenantId: 't', userId: 'u', roles: [], resolveSecret: async () => '' };

function fakes() {
  const sent: StoryInput[] = [];
  const taskSystem = {
    createStory: async (i: StoryInput) => {
      sent.push(i);
      return { external_id: 'X1', url: 'u' };
    },
    linkChildToParent: async () => undefined,
  } as unknown as TaskSystemAdapter;
  const store = { createStory: async () => ({}), appendEvent: async () => ({}) } as any;
  return { sent, taskSystem, store };
}

const flow = { flow_id: 'f', project: 'p', slug: 'f' } as any;
const story = { project_key: 'p', epic_id: 'e', title: 'T', description: 'd', acceptance_criteria: ['c'] };

describe('crearStories y el componente (#635)', () => {
  it('pasa nombre y repo del componente al sistema de tareas', async () => {
    const { sent, taskSystem, store } = fakes();
    await crearStories(store, { adapter: async () => taskSystem }, flow, 'e', [
      { story, component: { name: 'api', kind: 'app', repo: 'https://github.com/o/api' } },
    ], ctx);
    expect(sent[0]!.component).toEqual({ name: 'api', repo: 'https://github.com/o/api' });
  });

  it('sin componente no agrega la clave', async () => {
    const { sent, taskSystem, store } = fakes();
    await crearStories(store, { adapter: async () => taskSystem }, flow, 'e', [{ story }], ctx);
    expect('component' in sent[0]!).toBe(false);
  });
});
