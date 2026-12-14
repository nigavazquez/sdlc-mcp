/**
 * Test de integración contra una base real de Notion. Se saltea salvo que estén seteadas
 * NOTION_TEST_TOKEN, NOTION_TEST_DATA_SOURCE_ID y NOTION_TEST_ANCHOR_ID (una épica con ~50 hijos
 * en una base con las propiedades por default del RFC). Sólo lee: no crea ni modifica nada.
 */
import { describe, expect, it } from 'vitest';
import type { TenantCtx } from '@sdlc/adapters-contracts';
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

  it('lee un ancla con sus hijos con getItems en menos de 10 s', async () => {
    const adapter = new NotionTaskSystemAdapter({
      token: token!,
      settings: NotionSettings.parse({ data_source_id: dataSource }),
    });
    const started = Date.now();
    const anchorItem = await adapter.getItem(anchor!, ctx);
    expect(anchorItem.external_id).toMatch(/^[0-9a-f]{32}$/);
    const children = await adapter.getItems(anchorItem.children ?? [], ctx);
    const ms = Date.now() - started;
    expect(children).toHaveLength(anchorItem.children?.length ?? 0);
    expect(children.every((c) => c.parent_id === anchorItem.external_id)).toBe(true);
    expect(ms).toBeLessThan(10_000);

    const found = await adapter.search({ parent_id: anchor! }, ctx);
    expect(found.map((i) => i.external_id).sort()).toEqual(
      (anchorItem.children ?? []).slice().sort(),
    );
  }, 30_000);
});
