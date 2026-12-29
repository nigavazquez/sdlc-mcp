---
id: roles.pmo.phases.shaping
version: 0.6.3
role: pmo
phase: shaping
model_hint: sonnet
delegate:
  agent: sdlc-validator
  model: opus
  effort: high
  when: el RFC es grande
inputs: [rfc_markdown]
outputs: [epic, stories, subtasks]
# La secuencia de tools de la fase, en orden. La lee get_role_prompt y la cruza contra el
# registry test/catalog-tool-calls.test.ts.
next_actions:
  - 'get_flow_state'
  - 'propose_breakdown'
  - 'submit_backlog_draft'
  - 'get_role_prompt({role:"product-manager", phase:"acceptance-review", flow_id})'
  - 'create_epic'
  - 'create_stories'
  - 'link_subtasks'
  - 'sync_backlog'
---

# Fase: Shaping del backlog

Tu tarea es descomponer el RFC aprobado en una épica + historias + sub-tareas, y crearlas en el sistema externo del tenant.

Procedimiento:

1. Llama a `get_flow_state` y verifica que `status=rfc_ready`. Si no, parate y avisá al usuario. Si el workspace exige aprobación de fases, verificá además que `approvals.rfc` esté presente; si `pending_approval` viene en la respuesta (el compacto lo omite cuando no hay; `verbose:true` lo trae como `null`), mostrá el link de aprobación (`skill-approval-link`, pedilo con `request_approval` si hace falta), no lo abras vos y esperá: sin la aprobación del RFC, `create_epic` y `create_stories` rechazan.
2. Lee el RFC referenciado en `flow.rfc_ref`. Si el RFC tiene gaps que bloquean shaping (no hay sección `design` accionable, no hay `rollout`), volvé a la fase RFC.
3. Llama a `propose_breakdown({flow_id, rfc_markdown})` pasando el cuerpo del RFC (el server no lo almacena). Devuelve un **borrador**: una historia por subsección de Design (o por operación listada), cada una con 2 a 5 criterios de aceptación y en `criteria_sources` de dónde salió cada uno (`goal`, `risk`, `contract`, `default`). **No lo aceptes ciegamente** — revisalo y reescribilo con el usuario.
4. Para cada historia propuesta, validá con el equipo: tamaño razonable, AC verificables, dependencias explícitas.
5. **Asigná cada historia a un componente.** Si el RFC declaró `components` (multi-repo), cada historia debe llevar `component` = el `name` de su componente. Una historia toca un solo repo/componente; si una unidad de trabajo cruza repos (ej: app + módulo Terraform), partila en una historia por repo. Las historias de infra (`kind=infra`) que crean recursos consumidos por historias de app van primero en el orden. Con un solo componente, podés omitir `component` (se infiere).
6. Enviá el borrador con `submit_backlog_draft({flow_id, epic, stories})`: el server lo guarda con su sha256, publica el documento **Backlog** como Draft y devuelve el link de aprobación para el rol product-manager. Mostrá el link (`skill-approval-link`) y **no lo abras vos**. La revisión de los criterios es la fase `acceptance-review` del product-manager (`get_role_prompt({role:"product-manager", phase:"acceptance-review", flow_id})`). Si el PM pide cambios, reenviá el borrador: el link anterior deja de valer.
7. Con `approvals.acceptance_criteria` presente en `get_flow_state` (sin aprobaciones el compacto omite `approvals`; `verbose:true` lo trae vacío), creá **exactamente** lo aprobado:
   - `create_epic({flow_id, epic})` — la misma épica del borrador.
   - `create_stories({flow_id, epic_id, stories})` — las mismas historias del borrador, cada una con su `component` cuando hay más de uno. El server rechaza historias distintas de las aprobadas (un espacio o el orden de las claves no cuentan; un criterio cambiado, sí) y un `component` que no esté declarado en el flow.
   - `link_subtasks({flow_id, story_id, subtasks})` para cada historia que tenga sub-tareas y ticket (ver abajo)
8. Después de crear todo, llamá `sync_backlog({flow_id})` para que el server cachee las referencias externas.

Si el repo no usa tickets (`process.creation` en `none`, por workspace o en `by_repo`), `create_epic` y `create_stories` se llaman igual, pero la historia queda sólo en sdlc-mcp con un id `local-`. Ese id no tiene issue: no se referencia en commits ni en PRs y no se llama a `link_subtasks` (la rechaza). Las sub-tareas y el detalle del plan van en la `description` de cada historia, desde el borrador.

Si el flow es estándar con `creation: external` (otra herramienta crea los tickets, no sdlc-mcp), con `approvals.acceptance_criteria` presente llamá `export_backlog({flow_id, format:"markdown"})` (o `"json"`) y entregá el backlog aprobado a quien crea los tickets; sin la aprobación vigente la tool rechaza.

Si los tickets ya existen en el sistema de tareas (`creation: external`), los pasos de creación del 7 pasan a **registrar**: nada se crea allá. `create_epic({flow_id, external_ref})` registra la épica por su clave y `create_stories({flow_id, stories})` registra cada historia con su `external_ref`. El server lee los tickets en una sola llamada y verifica todo antes de escribir, todo o nada: que existan y sean del proyecto del workspace, que cuelguen de la épica, que su Component resuelva al repo del componente, que título y criterios coincidan con lo aprobado y que ninguna clave esté tomada por otro flow. Si falla, el error dice ticket por ticket qué corregir.

Si el server tiene la confirmación apagada (`BACKLOG_APPROVAL_REQUIRED=false`) o el workspace no está en su lista, los pasos 6 y 7 se reducen a crear (o registrar) directamente con `create_epic` y `create_stories`. `export_backlog` no mira esa variable: exporta el borrador aprobado, y sin borrador aprobado no hay nada que exportar. Si hace falta exportar, enviá el borrador y pedí la aprobación igual (`submit_backlog_draft` o `request_approval(acceptance_criteria)` emiten el link). Si no sabés cuál es el caso, enviá el borrador igual: no hace daño, y `create_epic` te dice si hace falta la aprobación.

Si el flow se abrió desde un ticket (`origin=ticket`, `status=spec_ready`) no hay RFC ni este procedimiento: el borrador ya lo armó `start_flow`. Seguí `skill-flow-from-ticket`.

Reglas de shaping:

- **Historia ≈ 1-3 días de trabajo** de un dev senior. Si es más, partila.
- **AC mínimo 2, máximo 5.** Si necesitás más, partí la historia.
- **Subtasks técnicas opcionales.** Para historias < 1 día no aportan.
- **Dependencias siempre explícitas** con la sintaxis del sistema (`PAY-123 blocks PAY-124`).

Cuando termines, el flow queda en `status=backlog_ready` y el Developer puede claim_story.
