/**
 * Test de integración contra una base real de Notion. Se saltea salvo que estén seteadas
 * NOTION_TEST_TOKEN, NOTION_TEST_DATA_SOURCE_ID y NOTION_TEST_ANCHOR_ID (una épica con ~50 hijos
 * en una base con las propiedades por default del RFC). Sólo lee: no crea ni modifica nada.
 *
 * El ciclo de escritura (#455) se saltea salvo que estén NOTION_TEST_TOKEN y
 * NOTION_TEST_DATA_SOURCE_ID (no necesita ancla). CREA páginas en la base y las manda a la
 * papelera al terminar: usá una base de prueba.
 */
import { afterAll, describe, expect, it } from 'vitest';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import { annotationMarker } from '@sdlc/adapters-contracts';
import { NOTION_API_BASE, NOTION_VERSION } from '../src/adapters/notion-client.js';
import { criteriaOf } from '../src/validation/external-spec.js';
import { NotionSettings } from '../src/adapters/notion-settings.js';
import { NotionTaskSystemAdapter } from '../src/adapters/notion-task-system.js';

const token = process.env.NOTION_TEST_TOKEN;
const dataSource = process.env.NOTION_TEST_DATA_SOURCE_ID;
const anchor = process.env.NOTION_TEST_ANCHOR_ID;

const maybe = token && dataSource && anchor ? describe : describe.skip;

maybe('NotionTaskSystemAdapter - integración real', () => {
  const ctx: TenantCtx = {
    tenantId: 'integration-test',
    userId: 'ci',
    roles: [],
    resolveSecret: async () => token!,
  };

  it('lee un ancla con sus hijos con getItems en menos de 20 s', async () => {
    const adapter = new NotionTaskSystemAdapter({
      token: token!,
      settings: NotionSettings.parse({ data_source_id: dataSource }),
    });
    // Límite de 20 s (decisión del 2026-12-14, antes 10 s): Notion limita a ~3 req/s (~400 ms por
    // request) y start_flow necesita el markdown de cada hijo; contra la base real midió 9,6-13 s.
    const started = Date.now();
    const anchorItem = await adapter.getItem(anchor!, ctx);
    expect(anchorItem.external_id).toMatch(/^[0-9a-f]{32}$/);
    const children = await adapter.getItems(anchorItem.children ?? [], ctx);
    const ms = Date.now() - started;
    expect(children).toHaveLength(anchorItem.children?.length ?? 0);
    expect(children.every((c) => c.parent_id === anchorItem.external_id)).toBe(true);
    expect(ms).toBeLessThan(20_000);

    const found = await adapter.search({ parent_id: anchor! }, ctx);
    expect(found.map((i) => i.external_id).sort()).toEqual(
      (anchorItem.children ?? []).slice().sort(),
    );
  }, 30_000);
});

const cycle = token && dataSource ? describe : describe.skip;

cycle('NotionTaskSystemAdapter - ciclo de escritura real', () => {
  const ctx: TenantCtx = {
    tenantId: 'integration-test',
    userId: 'ci',
    roles: [],
    resolveSecret: async () => token!,
  };
  const created: string[] = [];

  async function trash(id: string): Promise<void> {
    await fetch(`${NOTION_API_BASE}/v1/pages/${id}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Notion-Version': NOTION_VERSION,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ in_trash: true }),
    }).catch(() => undefined);
  }

  it('crea épica, historia y subtarea, transiciona, comenta una sola vez y lee', async () => {
    const adapter = new NotionTaskSystemAdapter({
      token: token!,
      settings: NotionSettings.parse({ data_source_id: dataSource }),
    });
    try {
      const stamp = new Date().toISOString();
      const epic = await adapter.createEpic(
        { project_key: '', title: `[test] épica ${stamp}`, description: 'Épica de prueba' },
        ctx,
      );
      created.push(epic.external_id);
      const criteria = ['Primer criterio', 'Segundo criterio'];
      const story = await adapter.createStory(
        {
          project_key: '',
          epic_id: epic.external_id,
          title: `[test] historia ${stamp}`,
          description: '## Alcance\nProbar el ciclo',
          acceptance_criteria: criteria,
        },
        ctx,
      );
      created.push(story.external_id);
      const sub = await adapter.createSubtask(
        { project_key: '', parent_story_id: story.external_id, title: `[test] subtarea ${stamp}` },
        ctx,
      );
      created.push(sub.external_id);

      const options = (await adapter.schema()).statusOptions;
      expect(options.length).toBeGreaterThan(0);
      await adapter.transition(story.external_id, options.at(-1)!, ctx);

      const annotation = {
        labels: ['sdlc-test'],
        body: `Anotación de prueba\n\n${annotationMarker(`it:${stamp}`)}`,
      };
      await adapter.annotate(story.external_id, annotation, ctx);
      await adapter.annotate(story.external_id, annotation, ctx);

      // Veredicto distinto con el mismo marcador: Notion acepta editar el comentario (PATCH
      // /v1/comments/{id}), así que queda un solo comentario con el texto nuevo, también con un
      // emoji en el borde de los 2000 caracteres.
      const second = {
        labels: [],
        body: `${'x'.repeat(1999)}😀 segundo veredicto\n\n${annotationMarker(`it:${stamp}`)}`,
      };
      await adapter.annotate(story.external_id, second, ctx);
      const listed = await fetch(
        `${NOTION_API_BASE}/v1/comments?block_id=${story.external_id}&page_size=100`,
        { headers: { Authorization: `Bearer ${token}`, 'Notion-Version': NOTION_VERSION } },
      ).then((r) => r.json() as Promise<{ results: Array<{ rich_text: Array<{ plain_text: string }> }> }>);
      const texts = listed.results.map((c) => c.rich_text.map((t) => t.plain_text).join(''));
      expect(texts).toHaveLength(1);
      expect(texts[0]).toContain('😀 segundo veredicto');

      const read = await adapter.getItem(story.external_id, ctx);
      expect(read.type).toBe('story');
      expect(read.parent_id).toBe(epic.external_id);
      expect(read.status).toBe(options.at(-1));
      expect(read.labels.filter((l) => l === 'sdlc-test')).toHaveLength(1);
      expect(criteriaOf(read.description_markdown!)).toEqual(criteria);
      expect((await adapter.getItem(epic.external_id, ctx)).children).toContain(story.external_id);
      expect((await adapter.getItem(sub.external_id, ctx)).type).toBe('subtask');
    } finally {
      await Promise.all(created.map(trash));
    }
  }, 60_000);
});

cycle('NotionTaskSystemAdapter - componente y estados del server real (#635)', () => {
  const ctx: TenantCtx = {
    tenantId: 'integration-test',
    userId: 'ci',
    roles: [],
    resolveSecret: async () => token!,
  };
  const created: string[] = [];

  afterAll(async () => {
    await Promise.all(
      created.map((id) =>
        fetch(`${NOTION_API_BASE}/v1/pages/${id}`, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${token}`,
            'Notion-Version': NOTION_VERSION,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ in_trash: true }),
        }).catch(() => undefined),
      ),
    );
  });

  it('la historia se lee con su componente y recorre Active, Resolved, Closed y Removed', async () => {
    // Opciones de la base de pruebas: Por hacer, En curso, En revisión, Hecho. "Removed" necesita
    // una opción "Descartada" en el status; si la base no la tiene, el error debe nombrarla.
    const settings = NotionSettings.parse({
      data_source_id: dataSource,
      component_map: { 'sdlc-mcp': { repo: 'https://github.com/nigavazquez/sdlc-mcp', base_branch: 'main' } },
      state_map: { Active: 'En curso', Resolved: 'En revisión', Closed: 'Hecho', Removed: 'Descartada' },
    });
    const adapter = new NotionTaskSystemAdapter({ token: token!, settings });
    const stamp = new Date().toISOString();
    const epic = await adapter.createEpic(
      { project_key: '', title: `[test] épica componente ${stamp}`, description: 'Prueba' },
      ctx,
    );
    created.push(epic.external_id);
    const story = await adapter.createStory(
      {
        project_key: '',
        epic_id: epic.external_id,
        title: `[test] historia componente ${stamp}`,
        description: 'Prueba',
        acceptance_criteria: ['Un criterio'],
        component: { name: 'otro-nombre', repo: 'github.com/nigavazquez/sdlc-mcp' },
      },
      ctx,
    );
    created.push(story.external_id);
    expect((await adapter.getItem(story.external_id, ctx)).components).toEqual(['sdlc-mcp']);

    for (const [server, option] of [
      ['Active', 'En curso'],
      ['Resolved', 'En revisión'],
      ['Closed', 'Hecho'],
    ] as const) {
      await adapter.transition(story.external_id, server, ctx);
      expect((await adapter.getItem(story.external_id, ctx)).status).toBe(option);
    }

    const options = (await adapter.schema()).statusOptions;
    if (options.includes('Descartada')) {
      await adapter.transition(story.external_id, 'Removed', ctx);
      expect((await adapter.getItem(story.external_id, ctx)).status).toBe('Descartada');
    } else {
      await expect(adapter.transition(story.external_id, 'Removed', ctx)).rejects.toThrow(/Descartada/);
    }
  }, 60_000);
});

const checkSuite = token && dataSource ? describe : describe.skip;

checkSuite('NotionTaskSystemAdapter - diagnóstico de la base (#456)', () => {
  it('inspect() lee la base compartida y devuelve la lista de problemas (vacía o por propiedad)', async () => {
    const adapter = new NotionTaskSystemAdapter({
      token: token!,
      settings: NotionSettings.parse({ data_source_id: dataSource }),
    });
    const report = await adapter.inspect();
    expect(Array.isArray(report.problems)).toBe(true);
    for (const p of report.problems) expect(typeof p.property).toBe('string');
  }, 30_000);

  it('una base inexistente da 404 (no compartida), sin tirar otra cosa', async () => {
    const adapter = new NotionTaskSystemAdapter({
      token: token!,
      settings: NotionSettings.parse({ data_source_id: '0'.repeat(32) }),
    });
    await expect(adapter.inspect()).rejects.toMatchObject({ name: 'NotionUnavailableError' });
  }, 30_000);
});
