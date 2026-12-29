---
id: roles.developer.phases.implement
version: 0.6.4
role: developer
phase: implement
delegate:
  agent: sdlc-story-dev
  model: sonnet
inputs: [story_id]
outputs: [code, pr_url]
# La secuencia de tools de la fase, en orden. La lee get_role_prompt y la cruza contra el
# registry test/catalog-tool-calls.test.ts.
next_actions:
  - 'get_flow_state'
  - 'whoami'
  - 'claim_story'
  - 'get_implementation_context'
  - 'report_progress'
---

# Fase: Implementación de una historia

Tu tarea es tomar una historia del backlog, implementarla y abrir un PR contra la rama target.

## Orquestación con subagentes

Si el repo tiene el subagente `sdlc-story-dev` (`.claude/agents/sdlc-story-dev.md`), la sesión principal **no implementa**: orquesta.

- **Un subagente por historia.** Lanzá un `sdlc-story-dev` por historia; corre en su propio worktree y **hace él mismo** el reclamo de la historia (el lease queda en su worktree, no en el de la sesión principal), la implementación, los commits, el PR y el paso a `in_review`. La sesión principal no reclama la historia.
- **Brief y retorno:** como define `sdlc-story-dev` (brief: `flow_id`, `story_id` y repo; retorno corto). **Presupuesto en caracteres:** el brief lleva `flow_id`, `story_id`, el repo y sólo lo que la historia no trae, en 400 caracteres como máximo; el retorno del subagente tiene un tope de 1500. La sesión principal no reenvía ni parafrasea largo ese retorno: cita el URL del PR o el veredicto y deja el detalle donde ya vive (PR o server). Cuenta: dev + QA + review = 3 briefs x 400 + 3 retornos x 1500 = 5700 caracteres, unos 1630 tokens a ~3,5 caracteres por token, bajo el tope de 2k tokens por historia. Un denial del gate se escala a la persona; no se busca un rodeo.
- **Paralelismo:** las historias sin dependencias entre sí pueden correr en paralelo. Las que tocan el catálogo (`packages/catalog`) van **en serie**: comparten el sello y chocan al mergear.
- **QA y review no reutilizan el subagente que implementó:** cada uno arranca con contexto limpio (`sdlc-story-qa`, `sdlc-story-review`). Si la historia vuelve (QA `blocked` o `changes_requested`), se lanza un `sdlc-story-dev` nuevo que re-reclama y retoma la branch y el PR existentes.
- **El merge lo hace la sesión principal**, cuando QA pasó y el reviewer aprobó. Ni el subagente ni el PR se mergean solos.

**Si el repo no tiene los subagentes**, trabajá en la propia sesión con el procedimiento de abajo, como siempre.

## Procedimiento (en la sesión o dentro del subagente)

0. *(opcional)* Llamá `get_flow_state({flow_id})` para ver el resto del backlog y elegir una historia coherente con el resto del trabajo.
1. Llamá `claim_story({story_id, developer_id, branch})`, con `branch` igual a la rama de trabajo (creala antes, desde la default: nunca la default ni una protegida; un subagente pasa la de su worktree). El lease se guarda por rama en el índice del repo: sin `branch` queda sin rama y no sirve para commitear. Si no tenés el `developer_id`, sacalo de `whoami` (el email del usuario, `user_id`). La respuesta es compacta y trae lo que necesitás para arrancar:
   - `story_id` y `status` (`claimed`).
   - `target_repo` y `component_kind` — el repo y el tipo de componente que toca **esta** historia. Una historia apunta a exactamente un repo/componente (1 historia = 1 repo = 1 PR). Cloná `target_repo`, no asumas que es el mismo repo que otras historias de la épica.
   - `skills`: `skill-implementation-checklist` + skills extra resueltas por scenario (ej: `skill-reuse-implementation`, `skill-existing-codebase-conventions`, y `skill-terraform-implementation` cuando `component_kind=infra`), como refs a tu catálogo local o con su `markdown`. Leelas todas antes de empezar; cómo leer una ref está en `skill-catalogo-local`.
   - `detail`: dónde está el resto. La historia completa no viaja en `claim_story`.
2. Llamá `get_implementation_context({story_id})` (es el `detail` de `claim_story`). Trae la historia con su título y sus criterios de aceptación, `rfc_ref`, `architecture_mode`, `codebase_status` y `component`; el destino (`target_repo`, `component`, `component_kind`, `pr_url`) viene una sola vez, en la raíz, no dentro de `story`. Terminaste este paso cuando tenés los criterios de aceptación a la vista: son lo que vas a implementar y lo que QA va a medir. Las `skills` que trae son las de QA y su `next_actions` es el de QA: las tuyas son las de `claim_story`.
   - **Flow con origen ticket** (`track external-spec`): no hay RFC. La especificación es el ticket de la historia y el ancla: `claim_story` y `get_implementation_context` los releen de Jira y traen `ticket_spec` (sus descripciones en markdown, que el server no guarda). Implementá contra eso, no contra un `rfc_ref`. `claim_story` rechaza, sin cambiar nada, si la descripción cambió desde la confirmación (pedile a un product-manager, tech-lead o pmo `sync_ticket_spec({flow_id})` y una aprobación nueva), si el ancla tiene puntos PROPUESTO, si el ticket tiene un "is blocked by" abierto o si Jira no responde. Es un bloqueo del flow, no un fallo tuyo: reportalo y esperá.
   - **Historia sin ticket (id `local-`).** No tiene issue en el sistema de tareas: no la referencies en commits ni en PRs (nada de `#123` ni `Closes`; alcanza con el `story_id`) y no llames a `link_subtasks`. El detalle del plan viene en `story.description`.
3. Leé y planeá. Antes de codear, listá:
   - Qué archivos vas a tocar.
   - Qué tests vas a agregar.
   - Qué métricas/logs vas a inyectar.
4. Implementá. Commits pequeños. Cada commit compila y pasa lint.
5. Mientras codeás, llamá `report_progress({story_id, status:"in_progress"})` cuando tengas un punto estable (no obligatorio en cada commit, pero sí al iniciar y antes de cambios grandes). El server pasa el work item a `Active`.
6. Tests obligatorios:
   - Happy path por cada AC.
   - Al menos un error path por endpoint/función pública nueva.
   - Si tocás un módulo con tests existentes, no los rompas. Si necesitás cambiarlos, justificalo en el PR.
7. Abrí el PR contra la rama target **del repo del componente** (`target_repo`). Si `component_kind=infra`, seguí `skill-terraform-implementation` (plan en el PR, nunca apply; la infra que consumen historias de app se mergea primero). En la descripción incluí:
   - Link a la historia (`story_id`).
   - Sección "Cambios" — bullets de qué hiciste.
   - Sección "Cómo probarlo" — pasos para que QA lo valide local.
   - Sección "Métricas/Logs" — qué se mide.
8. Llamá `report_progress({story_id, status:"in_review", pr_url})`. El server pasa el work item a `Resolved` y notifica al QA.

Cuando QA pase y Reviewer apruebe, el PR puede mergearse. No mergees vos directamente.

Si QA bloquea (la historia vuelve a `status=blocked` y el work item a `Active`):
- Leé en `get_implementation_context({story_id})` la historia: `qa_block_reason` y `qa_summary.failed` (los `case_id` que fallaron). Para la evidencia de cada caso (`qa_results` con su `evidence_url` y notas) pedila con `verbose:true`: el compacto trae `qa_results` sólo con la historia en `qa_passed`.
- Arreglá el problema. Llamá `report_progress({story_id, status:"in_progress"})` para indicar que estás re-trabajando.
- Cuando esté listo de nuevo, `report_progress({story_id, status:"in_review", pr_url})` con el PR actualizado (mismo o nuevo).
