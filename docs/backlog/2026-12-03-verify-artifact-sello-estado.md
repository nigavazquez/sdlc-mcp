---
repo: https://github.com/nigavazquez/sdlc-mcp
repro: 'pnpm --filter @sdlc/server exec vitest run test/verify-artifact-sello.test.ts'
---

# Fix: verify_artifact da mismatch en todo documento aprobado

## Qué pasa

Al aprobar un PRD o un RFC, el server cambia la línea Estado del documento publicado (`Aprobado por X el Y`). `verify_artifact` compara contra el sha256 del cuerpo anterior al sello, así que da `mismatch` aunque nadie haya editado nada, y sugiere reenviar o revertir, que son las dos acciones equivocadas. Issue #295.

## Cómo lo sé

Verificado en un flow real el 2026-12-02: el `.md` publicado hashea distinto del `rfc_ref.sha256`, y al devolver la línea `**Estado:**` a `draft` hashea igual. El test `apps/server/test/verify-artifact-sello.test.ts` (se agrega con este fix) reproduce el caso con `updateDocStatus` y un doc store falso: aprobar, sellar y verificar da `mismatch` hoy. Se corrió contra el código sin el arreglo antes de tocarlo.

## Qué cambio

- `apps/server/src/approvals/doc-status.ts`: el evento `doc.status.updated` suma `published_sha256`, el sha256 del markdown que el server publicó con el sello. Sólo se registra si el documento traído hashea exactamente al `sha256` aprobado; si no (edición entre el submit y la aprobación), el evento lleva `unverified_reason: content_changed` y el sello no se ancla.
- `apps/server/src/mcp/tools/verify-artifact.ts`: si el hash no coincide con el ancla ni con las normalizaciones de editor, se compara con el `published_sha256` del último sello de esa versión (vía `docStatusOf`). Si coincide: `ok: true`, `verdict: match_normalized`, `normalizations_applied: ["approval_status"]`.
- Es una igualdad exacta contra los bytes que publicó el server, no un hash más laxo: cualquier otro cambio, incluida una edición a mano de la línea Estado, sigue dando `mismatch`.
- Alternativa descartada: invertir `rewriteEstado` hacia un valor de Estado original, porque no se sabe cuál era (draft, borrador, otro) y tolerar cualquier valor abre la puerta a ediciones.
- Límite conocido: los documentos sellados antes de este cambio no tienen `published_sha256`. Dan `mismatch` con `sealed_without_hash: true` y un mensaje que NO sugiere reenviar (reenviar invalida la aprobación): se verifican a mano, como explica INSTALL.md ("Verificar un documento sellado"). BOM o CRLF agregados sobre un documento sellado también dan `mismatch`.

## Cómo se verifica

`pnpm --filter @sdlc/server exec vitest run test/verify-artifact-sello.test.ts` (PRD y RFC): sin sello da `match`; con el sello del server da `ok` con `approval_status`; con el sello más una edición real del contenido o de la línea Estado a mano da `mismatch`. Más `pnpm --filter @sdlc/server test`, `typecheck` y `lint`.
