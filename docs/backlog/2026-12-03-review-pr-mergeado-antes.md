---
repo: https://github.com/nigavazquez/sdlc-mcp
repro: 'pnpm --filter @sdlc/server exec vitest run test/review-tools.test.ts -t "PR mergeado antes"'
---

# Fix: una historia queda trabada si su PR se mergea antes de firmar el review

## Qué pasa

Si la persona mergea el PR desde GitHub después de `request_code_review` y antes de `submit_review_outcome`, la historia queda en `qa_passed` sin salida: el review se rechaza ("no está abierto"), GitHub no deja reabrir un PR mergeado y el mensaje manda a `report_progress({status:"in_review"})`, transición inválida desde `qa_passed`. Debería poder cerrarse aprobando el review sobre el merge ya hecho.

## Cómo lo sé

Issue #242 (caso original en otro repo, flow de un sitio web): historia en `qa_passed`, PR mergeado a mano, `submit_review_outcome` devuelve el error de PR cerrado y `report_progress(in_review)` con un PR nuevo devuelve `invalid transition qa_passed→in_review`.

El repro son los tests nuevos de `apps/server/test/review-tools.test.ts` ("PR mergeado antes de firmar"): hoy fallan tres (aprobar sobre un PR mergeado, mensaje de `changes_requested` y mensaje que sugiere `report_progress`).

## Qué cambio

- `packages/adapters-contracts/src/pullrequest.ts`: `PrDetails` suma `merged?: boolean` y `merge_commit_sha?: string`.
- Adapters de GitHub (`merged` + `merge_commit_sha`) y Azure DevOps (`status: completed` + `lastMergeCommit.commitId`) los completan.
- `apps/server/src/mcp/tools/submit-review-outcome.ts`: si el PR no está abierto pero el provider informa `merged` con el sha del merge, `outcome: approved` se acepta como review posterior al merge. No se postea un APPROVE (el PR ya está mergeado): se anota el PR con el sha, se emite `review.outcome.submitted` con `post_merge: true` y `merge_commit_sha`, y la story pasa a `merged` por el mismo camino que siempre. Se mantiene el chequeo de repo del PR y de rama base. La firma se ata al código que probó QA: el envelope de QA no guarda ningún sha, así que `request_code_review` (el paso inmediato posterior a QA) registra el `head_sha` del PR en `review.requested`, y el camino post-merge exige que el head del PR mergeado (`head.sha` en GitHub, `lastMergeSourceCommit` en ADO) sea el mismo; si hubo commits después, o no hay sha registrado (reviews pedidos antes de este cambio), se rechaza y se explica cómo seguir. El comentario del PR lleva un marcador, así que un reintento lo actualiza y no lo duplica. `changes_requested` sobre un PR mergeado se rechaza (no hay nada que pedir cambiar; se abre un flow `fix`). Un PR cerrado sin merge, o mergeado sin sha informado, sigue rechazado, y el mensaje deja de sugerir la transición inválida.
- Descartada: permitir cambiar el `pr_url` de una historia en `qa_passed`. Habilita firmar el review sobre cualquier PR nuevo sin verificar que sea el trabajo ya probado por QA, y agrega una transición nueva al gate.

## Cómo se verifica

- `pnpm --filter @sdlc/server exec vitest run test/review-tools.test.ts` pasa: aprobar sobre un PR mergeado cierra la historia con `post_merge` y el sha, sin POST a `/reviews`; sin sha o con PR cerrado sin merge sigue rechazado; los mensajes de error no mencionan `report_progress`.
- `pnpm turbo run typecheck lint test` en verde.
