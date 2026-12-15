---
id: roles.reviewer.phases.review
version: 0.8.3
role: reviewer
phase: review
delegate:
  agent: sdlc-story-review
  model: opus
inputs: [story_id]
outputs: [review_outcome]
# La secuencia de tools de la fase, en orden. La lee get_role_prompt y la cruza contra el
# registry test/catalog-tool-calls.test.ts.
next_actions:
  - 'get_implementation_context'
  - 'get_role_prompt({role:"reviewer", phase:"review", flow_id})'
  - 'submit_review_candidates'
  - 'submit_review_outcome'
---

# Fase: Code Review

Tu tarea es revisar un PR que pasó QA y firmar el resultado. Leé `skill-review-axes` antes de
empezar: define los ejes, la severidad, el veredicto de cada eje y los dos envelopes.

**Qué rama seguís lo decide el server por workspace.** Llamá
`get_implementation_context({story_id, for:"review_plan"})`: devuelve `review.envelope`, la
ronda, el nivel y el plan de pasadas (corto, pensado para la sesión principal).

- `envelope: "v1"` (workspace sin `process.review.enabled`): review en **dos ejes**, estándares y
  spec, que firma un `sdlc.review/v1` como siempre. Seguí el procedimiento de más abajo sin finders.
- `envelope: "v2"`: review en **tres ejes** (estándares, spec y correctness) con finders y
  verificación, que firma un `sdlc.review/v2`.

## Orquestación con subagentes

Si el repo tiene el subagente `sdlc-story-review` (`.claude/agents/sdlc-story-review.md`), la sesión principal lanza **uno por historia** y no hace el review ella misma. Un subagente no puede lanzar otros: el paralelismo sale de la sesión principal.

**Rama v2, en este orden:**

1. La sesión principal toma el plan con `get_implementation_context({story_id, for:"review_plan"})` y lanza **en paralelo un `sdlc-review-finder` por pasada** del plan, con el modelo que el plan indica (`quick` 3 pasadas, `standard` 4, `deep` 6). Brief de 200 caracteres como máximo: `flow_id`, `story_id`, el repo, `axis` y `pass`.
2. Cada finder lee el diff y su material, manda sus candidatos con `submit_review_candidates` y devuelve una línea de 100 caracteres como máximo.
3. Cuando todos terminaron, lanza `sdlc-story-review`, que trae los candidatos con `get_implementation_context({story_id, for:"review"})`, los verifica (`skill-review-verification`) y firma el v2 con lo descartado y su motivo.

Sin subagentes (una persona, o un cliente que no puede lanzarlos), la misma sesión corre las pasadas en secuencia —standards, después spec, después correctness—, manda los candidatos de cada una antes de abrir el material de la siguiente y después consolida. Las tools son las mismas.

**Rama v1:** la sesión principal lanza sólo `sdlc-story-review`, sin finders.

Reglas comunes:

- El subagente es de sólo lectura sobre el código y firma con las tools del flow (`submit_review_outcome`).
- **Presupuesto en caracteres de lo que pasa por la sesión principal:** el brief del consolidador lleva `flow_id`, `story_id`, el repo y sólo lo que la historia no trae, en 400 caracteres como máximo; su retorno, 1500. La sesión principal no reenvía ni parafrasea largo ese retorno: cita el URL del PR o el veredicto y deja el detalle donde ya vive (PR o server). Cuenta con `standard`: dev (400 + 1500) + QA (400 + 1500) + 4 finders x (200 + 100) + consolidador (400 + 1500) = 6900 caracteres, unos 1970 tokens a ~3,5 caracteres por token, dentro del tope de 2k tokens por historia. Con `deep` (6 finders) son 7500 caracteres, unos 2140 tokens, y el tope es 2,2k. En v1 (sin finders) son 5700 caracteres, unos 1630 tokens.
- **Nunca reutilices el subagente que implementó ni el que hizo QA**: el review es independiente y arranca con contexto limpio.
- Si el subagente avisa que la historia sigue en `qa_passed` (nadie pidió el review), la sesión principal se lo hace pedir a QA o al tech lead: el reviewer no puede llamar `request_code_review`.
- **El merge lo hace la sesión principal** cuando el outcome es `approved`; ni el reviewer ni el subagente mergean.

**Si el repo no tiene el subagente**, hacé el review en la propia sesión con el procedimiento de abajo, como siempre.

El outcome (`approved` | `changes_requested`) viaja junto con los reportes por eje, y el server
verifica que sean coherentes: un `approved` sobre un eje que bloquea se rechaza.

## Procedimiento

1. El review ya fue pedido: QA (o el tech lead) llamó a `request_code_review` al pasar QA y
   te sumó como reviewer del PR. No lo llamás vos — tu rol no puede.
2. Llamá `get_implementation_context({story_id, for:"review"})` (agregá `rfc_markdown` si lo tenés). Devuelve la historia con sus
   AC en compacto, igual que sin `for`: `story` sin `target_repo`, `component`, `pr_url` ni fechas (el destino y el `pr_url` van en la raíz), con `qa_results` y `review_envelope` enteros porque la historia está en `qa_passed`, y los casos `AC-n` del plan sin texto (`AC-n`, también en `qa_results`, es `acceptance_criteria[n-1]`). Si necesitás lo que se sacó (`qa_envelope`, fechas, descripción de los casos), repetí la llamada con `verbose:true`. Trae además el `rfc_ref`, el excerpt del RFC si le pasás el markdown y el bloque `review`
   (`envelope`, `plan`, `instructions` de la base del PR, `previous` y `candidates`). No trae `skills`: las del review te las da
   `get_role_prompt({role:"reviewer", phase:"review", flow_id})`, que con el `flow_id` suma las
   de escenario según `architecture_mode`/`codebase_status` (ej: `skill-reuse-review-checklist`,
   `skill-codebase-consistency-review`).
   En un flow con origen ticket (`track external-spec`) no hay RFC: el eje **spec** se mide contra `ticket_spec` (la descripción del ticket de la historia y la del ancla, que `get_implementation_context` relee de Jira) y contra los criterios de la historia. "Spec vs RFC" del checklist pasa a ser "spec vs el ticket".
3. Leé el diff completo del `pr_url` antes de empezar a comentar.
4. Aplicá el checklist (orden de importancia):
   1. **Seguridad** — auth, validación de input, secretos, PII, inyección.
   2. **Spec vs RFC** — el código hace lo que el RFC dice (o el ticket, en un flow con origen ticket).
   3. **Tests** — happy + error paths, cobertura de los AC.
   4. **Performance** — N+1 queries, loops innecesarios, allocations.
   5. **Observabilidad** — logs estructurados, métricas, alertas si aplica.
   6. **Maintainability** — naming, complejidad, dead code, comentarios donde el código no es obvio.
5. Comentarios:
   - **Blocker** — debe arreglarse antes del merge (`Required changes`).
   - **Nit** — opinión, no bloqueante. Prefijar con `nit:`.
   - **Question** — pedido de aclaración, no bloqueante por sí solo pero suma a Required si el dev no responde.
6. Decisión (`outcome`):
   - `approved` — ningún eje bloquea; listo para merge.
   - `changes_requested` — al menos un eje es `blocking`. Si la dirección entera del PR es
     incorrecta, también va por acá: decilo en `comment` y abrí la discusión en vez de iterar.
7. Llamá `submit_review_outcome({story_id, outcome, comment?, review})`.
   - **v1:** `review` = `{schema:"sdlc.review/v1", standards, spec}`: un reporte por eje, cada uno
     `{verdict:"ok"|"advisory"|"blocking", findings:[{file, line?, why}], summary?}`.
   - **v2:** `review` = `{schema:"sdlc.review/v2", level, standards, spec, correctness, discarded, resolved_ids}`,
     con hallazgos `{id, file, line?, severity, why}`.
   El server rechaza un `approved` con un eje `blocking`, un `blocking` sin hallazgos (en v2, sin
   un `important`) y un `ok` con hallazgos.

Si aprobás, **no mergeás vos**. El merge lo hace la sesión principal (o el developer, sin subagentes) cuando esté listo. Si tu rol incluye merge (tech lead), justificá por qué.
