---
repo: https://github.com/nigavazquez/sdlc-mcp
repro: 'pnpm --filter @sdlc/server exec vitest run test/qa-comment-jira.test.ts'
---

# Fix: el comentario de QA en Jira (qa_comment) se pisa o se duplica con Jira lento y los eventos de fallo cuentan doble

## Qué pasa

Con `qa_comment` activo, un primer intento lento que sigue en segundo plano puede escribir después de un QA más nuevo (pisa el comentario nuevo con el resultado viejo, o lo duplica). Si hay comentarios duplicados con el mismo marcador se actualiza el más viejo, y un fallo que se recupera deja `qa.comment.failed` igual que uno definitivo, así que las alertas cuentan doble.

## Cómo lo sé

Salió de los reviews de #271 (PR #308) y #322 (PR #325). Verificado en main: #322 ya resolvió la lectura de propiedades en lote (`POST /comment/list?expand=properties`), el slot del reintento (external_id + clave del marcador), la limpieza del Map `generation` y `notifyUsers=false` en el PUT. Siguen vigentes cuatro hallazgos; el repro es el archivo de tests con casos nuevos que fallan hoy: primer intento lento que pisa un QA nuevo, duplicados que actualizan el más viejo, y los dos casos de `qa.comment.failed` (un fallo recuperado deja `failed`; un fallo definitivo deja dos). El test de limpieza del Map de #322 no prueba el caso: la 2.ª entrega se rechaza por `qa_passed` y nunca llega a comentar.

## Qué cambio

- `apps/server/src/signoff/qa-comment.ts`: los intentos del mismo slot (ticket + marcador) se serializan y cada uno mira la generación antes de escribir; un intento viejo que ve un QA más nuevo no escribe.
- `apps/server/src/adapters/jira-task-system.ts`: `findCommentByMarker` devuelve el comentario más nuevo con el marcador, no el primero.
- Eventos: el primer fallo (que se reintenta) pasa a `qa.comment.retrying`; `qa.comment.failed` sale una sola vez, cuando se agotan los reintentos (o no se pudo armar el adapter). Se agrega el tipo a `packages/core/src/flow.ts` y se actualizan INSTALL.md y runbooks. Alternativa descartada: mantener los dos con un campo `retrying`, porque las alertas por tipo seguirían contando doble.
- `apps/server/test/qa-comment-jira.test.ts`: el test de limpieza del Map se reescribe para que la 2.ª entrega se acepte de verdad.

## Cómo se verifica

`pnpm --filter @sdlc/server exec vitest run test/qa-comment-jira.test.ts test/jira-task-system.test.ts` pasa en verde (con fakes, sin Jira real), más typecheck y lint. Queda para probar con un Jira real: comentarios duplicados preexistentes, latencia real de la API y que `POST /comment/list` devuelva las propiedades en el sitio del cliente.
