---
id: roles.reviewer.phases.review
version: 0.7.0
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
  - 'submit_review_outcome'
---

# Fase: Code Review

Tu tarea es revisar un PR que pasó QA, midiéndolo en **dos ejes separados** —estándares y
spec— y firmar el resultado. Leé `skill-review-dos-ejes` antes de empezar: define cómo se
corren los dos ejes (en paralelo con subagentes por eje, o en secuencia —standards y después spec— si no podés lanzarlos), qué veredicto lleva cada uno y qué no reportar.

## Orquestación con subagentes

Si el repo tiene el subagente `sdlc-story-review` (`.claude/agents/sdlc-story-review.md`), la sesión principal lanza **uno por historia** y no hace el review ella misma.

- El subagente es de sólo lectura sobre el código y firma con las tools del flow (`submit_review_outcome`).
- **Brief y retorno:** como define `sdlc-story-review` (brief: `flow_id`, `story_id` y repo; retorno corto con veredicto y hallazgos por gravedad). **Presupuesto en caracteres:** el brief lleva `flow_id`, `story_id`, el repo y sólo lo que la historia no trae, en 400 caracteres como máximo; el retorno del subagente tiene un tope de 1500. La sesión principal no reenvía ni parafrasea largo ese retorno: cita el URL del PR o el veredicto y deja el detalle donde ya vive (PR o server). Cuenta: dev + QA + review = 3 briefs x 400 + 3 retornos x 1500 = 5700 caracteres, unos 1630 tokens a ~3,5 caracteres por token, bajo el tope de 2k tokens por historia.
- **Nunca reutilices el subagente que implementó ni el que hizo QA**: el review es independiente y arranca con contexto limpio.
- Si el subagente avisa que la historia sigue en `qa_passed` (nadie pidió el review), la sesión principal se lo hace pedir a QA o al tech lead: el reviewer no puede llamar `request_code_review`.
- **El merge lo hace la sesión principal** cuando el outcome es `approved`; ni el reviewer ni el subagente mergean.

**Si el repo no tiene el subagente**, hacé el review en la propia sesión con el procedimiento de abajo, como siempre.

El outcome (`approved` | `changes_requested`) viaja junto con los dos reportes, y el server
verifica que sean coherentes: un `approved` sobre un eje que bloquea se rechaza.

## Procedimiento

1. El review ya fue pedido: QA (o el tech lead) llamó a `request_code_review` al pasar QA y
   te sumó como reviewer del PR. No lo llamás vos — tu rol no puede.
2. Llamá `get_implementation_context({story_id, rfc_markdown?})`. Devuelve la historia con sus
   AC, el `pr_url`, el `rfc_ref` y el excerpt del RFC si le pasás el markdown. Las skills que
   trae son las de QA: las del review te las da
   `get_role_prompt({role:"reviewer", phase:"review", flow_id})`, que con el `flow_id` suma las
   de escenario según `architecture_mode`/`codebase_status` (ej: `skill-reuse-review-checklist`,
   `skill-codebase-consistency-review`).
   En un flow con origen ticket (`track external-spec`) no hay RFC: el eje **spec** se mide contra `ticket_spec` (la descripción del ticket de la historia y la del ancla, que `get_implementation_context` relee de Jira) y contra los criterios de la historia. "Correctness vs RFC" del checklist pasa a ser "correctness vs el ticket".
3. Leé el diff completo del `pr_url` antes de empezar a comentar.
4. Aplicá el checklist (orden de importancia):
   1. **Seguridad** — auth, validación de input, secretos, PII, inyección.
   2. **Correctness vs RFC** — el código hace lo que el RFC dice (o el ticket, en un flow con origen ticket).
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
7. Llamá `submit_review_outcome({story_id, outcome, comment?, review})`, con `review` =
   `{schema:"sdlc.review/v1", standards, spec}`: un reporte por eje, cada uno
   `{verdict:"ok"|"advisory"|"blocking", findings:[{file, line?, why}], summary?}`. El server
   rechaza un `approved` con un eje `blocking`, un `blocking` sin hallazgos y un `ok` con
   hallazgos.

Si aprobás, **no mergeás vos**. El merge lo hace la sesión principal (o el developer, sin subagentes) cuando esté listo. Si tu rol incluye merge (tech lead), justificá por qué.
