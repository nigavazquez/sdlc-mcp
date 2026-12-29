import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/** RFC historias-sin-tickets, historia 5: lo que los prompts e INSTALL.md le dicen a quien usa `none`. */

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (p: string) => readFileSync(resolve(REPO, p), 'utf8');

describe('historias sin tickets: prompts y documentación', () => {
  it.each(['developer/phases/implement', 'developer/phases/change-note', 'pmo/phases/shaping'])(
    '%s: un id local- no se referencia en commits ni PRs y no lleva link_subtasks',
    (phase) => {
      const parrafo = read(`packages/catalog/roles/${phase}.md`)
        .split(/\n\n|\n(?=\s*(?:-|\d+\.) )/)
        .find((p) => p.includes('`local-`'))
        ?.replace(/\s+/g, ' ');
      expect(parrafo).toMatch(/no (la referencies|se referencia) en commits ni en PRs/);
      expect(parrafo).toMatch(/no (llames|se llama) a `link_subtasks`/);
    },
  );

  it('INSTALL.md explica none, by_repo, la regla de Jira y cómo volver atrás', () => {
    const seccion = read('INSTALL.md').split('### Historias sin tickets')[1]?.split('\n### ')[0];
    for (const texto of ['`none`', '`creation.by_repo`', 'Con Jira se admite `external` o `none`', '**Volver atrás.**', 'integrations apply', 'discard_story', 'server rollback']) {
      expect(seccion).toContain(texto);
    }
  });
});
