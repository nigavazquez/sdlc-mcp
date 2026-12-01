# Idea: Que el gate y los leases no dejen trabada una historia

| Campo | Valor |
|---|---|
| Estado | Draft |
| Fecha | 2026-12-01 |
| Origen | Épica #132 (guía de instalación), flow `default:sdlc-mcp:guia-de-instalacion-completa`: el agente que llevaba las historias quedó bloqueado varias veces por el gate y por leases que no se podían renovar |
| Tipo | Fix |

## Problema observado

Todo lo que sigue pasó el mismo día, llevando historias de la épica #132. En varios casos sólo se destrabó porque la persona corrió `sdlc bypass`. El hook del gate vive en `.claude/hooks/sdlc-gate.mjs` y el server en `apps/server`. Este documento no los abre: ubica los cambios por componente y deja el detalle para la fase RFC.

### 1. Después de `changes_requested` la historia no se puede retomar

Con la historia H4 (#136) en `qa_passed`, un `git commit` se negó con "Gate SDLC: el lease no es válido (story_inactive)… la historia ya no está activa" y luego con "no hay un lease para esta sesión". Se pidió `submit_review_outcome(changes_requested)` y la historia pasó a `in_progress`, pero:

- `claim_story` del mismo assignee respondió "Cannot claim story: already claimed by <el mismo assignee> (status=in_progress)".
- `report_progress(in_progress)` respondió "invalid transition in_progress→in_progress".
- Sin lease nuevo, el gate siguió negando los commits.
- `next_actions` del flow sugería `claim_story`, que fallaba.

Se destrabó sólo con `sdlc bypass`. Esperado: poder retomar la historia sin ayuda de una persona.

### 2. Una historia en `in_review` tampoco se puede re-reclamar

En H2 (#135), `claim_story` respondió "already claimed by … (status=in_review)". Ese estado empieza apenas se hace `report_progress in_review`, antes de QA. Si aparece algo para corregir en el PR, no hay forma de volver a editar con el gate activo.

### 3. El hook mira el directorio de la sesión, no el del comando

Los subagentes arrancan con el directorio de trabajo de la sesión que los lanza. Con ese directorio en la raíz del repo (rama `main`), todo commit se negó con "no se trabaja sobre la branch default (main) del checkout principal. Próximo paso: creá una branch… o un worktree en .claude/worktrees/", aunque el comando hiciera `cd` o `git -C` al worktree. Además:

- `sdlc bypass` no ayudó: el permiso no cubrió esa sesión.
- `EnterWorktree` también se negó, porque el directorio era la raíz.
- Se resolvió moviendo el directorio de la sesión principal al worktree y reanudando al agente.

### 4. Un lease viejo bloquea hasta la documentación

Tras borrar la rama de una historia ya mergeada, una edición a `docs/runbook-server-docker.md` (ruta excluida del gate) se negó con "el lease no es válido (branch_mismatch): el lease está atado a otra branch o repo". Sólo se destrabó abriendo un flow `fix` nuevo y reclamando una historia desde la rama actual.

### 5. Problemas menores

- **Id de historia opaco.** `claim_story` espera `flow_id::external_id` (por ejemplo `default:sdlc-mcp:runbook-groups-panel::164`). Con el número solo responde "Unknown story: 164"; con la URL del issue, "Flow belongs to a different tenant". `get_flow_state` no lista el id interno de las historias.
- **Imposible diagnosticar un lease trabado.** El gate niega incluso leer sus archivos protegidos desde Bash ("el comando toca archivos protegidos del SDLC"). Falta una forma de ver el lease vigente (historia, rama, vencimiento) sin tocar esos archivos.
- **Ruido en `sdlc doctor`.** Marca "versión del gate: v0.0.4 (monorepo): distinta de la de este CLI" y pide `sdlc init`, algo sin sentido en este repo.

### 6. No es un bug, pero conviene documentarlo

`sdlc bypass` exige una terminal interactiva: ni `!` ni un agente pueden correrlo. Es por diseño, pero hoy nadie lo explica y el agente se entera recién cuando queda bloqueado.

### Qué no se sabe

No se verificó la causa de fondo de los casos 1, 2 y 4: no sabemos si el server no re-emite el lease al cambiar de estado, si el hook lo descarta mal, o ambas cosas. Tampoco se sabe por qué el `bypass` del caso 3 no alcanzó a la sesión del subagente. Investigarlo es la primera tarea de la fase RFC.

## Por qué importa

- El flujo promete que el agente lleva cada historia de punta a punta. Con estos bugs, cada `changes_requested` o corrección en `in_review` depende de una persona con una terminal.
- Un lease inválido que bloquea hasta `docs/**` contradice la regla de que esas rutas no requieren historia.
- Los mensajes del gate no dicen qué directorio, rama o historia miraron, así que el diagnóstico se hace a ciegas y los archivos protegidos no se pueden leer para investigar.

## Cómo reproducir

1. **Caso 1.** Llevar una historia hasta `qa_passed`, pedir `submit_review_outcome(changes_requested)` y, con el mismo assignee, probar `claim_story`, `report_progress(in_progress)` y un `git commit`.
2. **Caso 2.** Reclamar una historia, hacer `report_progress in_review` y volver a llamar `claim_story` con el mismo assignee.
3. **Caso 3.** Abrir la sesión con el directorio en la raíz del repo (rama `main`), lanzar un subagente y pedirle un commit en un worktree usando `cd` o `git -C`.
4. **Caso 4.** Reclamar una historia, mergear su PR y borrar la rama; desde otra rama, editar un archivo de `docs/**`.
5. **Caso 5.** Llamar `claim_story` con el número de la historia y con la URL del issue; correr `sdlc doctor` en este repo; intentar `cat` de un archivo protegido desde Bash.

## Cuándo está terminada

- Tras `changes_requested` o desde `in_review`, el mismo assignee retoma la historia y commitea sin `sdlc bypass`.
- Un lease de una historia mergeada o cerrada no impide editar rutas excluidas del gate.
- El hook resuelve el repo y la rama del comando, y sus mensajes dicen qué miraron.
- Cada caso de arriba tiene un test que lo reproduce.

## Historias propuestas

Ordenadas por impacto. El detalle técnico se define en la fase RFC; acá sólo se ubican los componentes.

### 1. Retomar una historia tras `changes_requested` o desde `in_review`

- **Componente:** server (`apps/server`: `claim_story` y transiciones de estado) y, si hace falta, hook del gate (`.claude/hooks/sdlc-gate.mjs`).
- **Cambios:** que el re-claim del mismo assignee sea idempotente en `in_progress` y `in_review` y re-emita el lease, o que el lease se re-emita al pasar a `in_progress`. Que `next_actions` sólo sugiera acciones que funcionen en ese estado.
- **Criterios de aceptación:**
  - Tras `changes_requested`, el assignee llama `claim_story` y recibe un lease válido.
  - Con ese lease, el gate permite el `git commit` sin `sdlc bypass`.
  - Desde `in_review`, `claim_story` del mismo assignee funciona y permite editar.
  - Otro assignee sigue recibiendo "already claimed".
  - Tests del server y del hook que reproducen los casos 1 y 2.

### 2. Un lease inválido no debe bloquear rutas excluidas

- **Componente:** hook del gate y server (descarte del lease al mergear o cerrar la historia).
- **Cambios:** evaluar primero si la ruta está excluida y no tocar el lease en ese caso. Descartar el lease cuando su historia se mergea o se cierra.
- **Criterios de aceptación:**
  - Con un lease en `branch_mismatch` o `story_inactive`, editar `docs/**.md`, `CLAUDE.md` y `.claude/skills|commands|agents/**` no se niega.
  - Tras mergear una historia, la sesión ya no conserva su lease.
  - Los archivos protegidos (`.claude/settings*.json`, el hook, `.mcp.json`) siguen sin poder editarse.
  - Test que reproduce el caso 4.

### 3. El hook resuelve el repo y la rama del comando, y explica qué miró

- **Componente:** hook del gate.
- **Cambios:** resolver repo y rama a partir del comando (`cd`, `git -C`) o de los paths afectados, no sólo del directorio de la sesión. Todo mensaje de negación nombra el directorio, la rama y la historia que se evaluaron.
- **Criterios de aceptación:**
  - Un `git -C <worktree> commit` con la sesión en la raíz (rama `main`) se evalúa contra la rama del worktree.
  - Un commit realmente sobre `main` sigue negándose.
  - El mensaje de negación incluye directorio, rama e historia (o "sin lease").
  - Si se decide que el comportamiento anterior se mantiene, la documentación lo dice y el mensaje sugiere mover el directorio de la sesión.
  - Test que reproduce el caso 3.

### 4. Diagnóstico sin tocar los archivos protegidos

- **Componente:** CLI (`sdlc gate status`, o ampliar `sdlc doctor`) y mensajes del server.
- **Cambios:**
  - Mostrar el lease vigente (historia, rama, vencimiento, estado) sin leer archivos protegidos.
  - Que el error de `claim_story` por id desconocido diga el formato `flow_id::external_id`, o que `get_flow_state` incluya ese id.
  - Quitar de `sdlc doctor` el aviso de versión del gate en el monorepo.
- **Criterios de aceptación:**
  - Con un lease trabado, `sdlc gate status` muestra la causa y el próximo paso.
  - `claim_story` con "164" responde con el formato esperado.
  - `sdlc doctor` en este repo no pide `sdlc init`.

### 5. Documentar `sdlc bypass`

- **Componente:** documentación (`docs/`).
- **Cambios:** explicar que `sdlc bypass` exige una terminal interactiva y que no lo pueden correr ni un agente ni `!`. Indicar qué hacer cuando el gate niega y qué alcance tiene el permiso (no cubre otras sesiones).
- **Criterios de aceptación:** una página en `docs/` lo describe y el mensaje del gate remite a ella.

## Orden y tamaño

1. Historia 1 (retomar historia): es lo que más frena el flujo. Tamaño M.
2. Historia 2 (lease y rutas excluidas): bloquea hasta la documentación. Tamaño S a M, según cómo se descarte el lease.
3. Historia 3 (cwd del hook): tamaño M, con una decisión de diseño previa.
4. Historia 4 (diagnóstico): tamaño S.
5. Historia 5 (documentación): tamaño S, puede ir en paralelo.

La investigación de causas (sección "Qué no se sabe") va antes de las historias 1 a 3.
