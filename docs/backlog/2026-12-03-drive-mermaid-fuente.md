---
repo: https://github.com/nigavazquez/sdlc-mcp
repro: 'pnpm --filter @sdlc/server exec vitest run test/mermaid-diagrams.test.ts -t "conserva la fuente"'
---

# Fix: el Google Doc publicado pierde la fuente del diagrama mermaid

## Qué pasa

Al publicar un PRD o RFC en Drive, cada bloque mermaid se reemplaza por su PNG y el texto del diagrama desaparece del Google Doc. Quien revisa ve la imagen pero no puede leer ni copiar la fuente para proponer un cambio. Debería ver la imagen y la fuente.

## Cómo lo sé

Issue #122. Hoy `embedMermaidDiagrams` (`apps/server/src/docs/mermaid.ts`) devuelve solo `![Diagrama N](data:...)` por bloque. El repro es el test "conserva la fuente" que agrega este PR en `apps/server/test/mermaid-diagrams.test.ts`: contra el código de main falla, porque el markdown resultante no contiene la fuente. No se probó contra Drive real; los bloques de código ya sobreviven al import de Drive (así salen hoy los diagramas que fallan).

## Qué cambio

- `apps/server/src/docs/mermaid.ts`: en el reemplazo de cada bloque que se dibujó bien, la imagen va seguida de la fuente en un bloque ```text (no mermaid, para que nada vuelva a intentar dibujarlo). Si el render falla o el PNG excede los 624 px, el bloque sigue como código mermaid, igual que hoy. El ancho de la imagen no cambia.
- Tests en `apps/server/test/mermaid-diagrams.test.ts`.
- Alternativa descartada: poner la fuente en un apéndice al final; se separa del diagrama que explica.

## Cómo se verifica

- `pnpm --filter @sdlc/server exec vitest run test/mermaid-diagrams.test.ts` pasa.
- Manual: publicar un RFC con un bloque mermaid y abrir el Google Doc: imagen de hasta 624 px y debajo la fuente copiable.
