# Idea: el runbook de organización tiene que decir "un workspace por backlog", no "por repo"

| Campo | Valor |
|---|---|
| Estado | Implementada: historia 19 de la épica #259 (#278, documentación de los tres ejes) |
| Fecha | 2026-12-02 |
| Origen | Análisis del caso de una empresa cliente (Jira como roadmap, historias de usuario con subtareas por repo) |
| Tipo | Docs (sin código) |

## Problema observado

`docs/runbook-organizacion.md` mezcla dos reglas distintas:

- Regla 1 (líneas 9-10): "Un workspace por backlog" es correcta. Pero sigue con "Si dos equipos trabajan en repos distintos, son dos workspaces", y eso sólo vale cuando el backlog es GitHub Issues, donde el backlog vive dentro de un repo.
- "Features que cruzan equipos" (líneas 126-132) dice que una feature que toca backend y app se parte en una historia **por workspace**, y que no hay forma de coordinarlas salvo a mano.

`sdlc.config.example.yaml` (línea ~58) repite lo mismo: "el task_system de cada workspace apunta a un solo repo/board", con backend, frontend y app como tres workspaces.

Eso ya no describe al producto:

- Un flow puede declarar varios repos con `components:` en el RFC o en la nota de cambio. Cada historia apunta a un componente: un repo, un PR. Lo cubre `apps/server/test/multi-repo-e2e.test.ts` (dos componentes en repos distintos dentro de un mismo flow).
- El review compara el PR con el repo del componente de la historia, no con el repo del backlog.
- Con Jira, Linear o Azure Boards, el backlog es el proyecto o board, no un repo. En la empresa, el proyecto Jira `PRJ` cubre `backoffice` y `app`, y una historia de usuario tiene una subtarea por repo.

Un operador que siga el runbook al pie de la letra parte un backlog en varios workspaces sin necesidad. Pierde la historia de usuario como unidad y tiene que coordinar a mano lo que el flow ya coordina.

## Qué cambiar

1. **Regla 1:** un workspace por backlog, donde el backlog es el proyecto o board del sistema de tareas. Los repos no definen workspaces: se declaran como `components` en cada flow. Aclarar el caso GitHub Issues: ahí el backlog vive en un repo, pero los PRs pueden ir a otros.
2. **"Features que cruzan equipos":** reescribirla. Una feature (o historia de usuario) es **un flow**. Cada repo que toca es un componente, y cada subtarea es una historia del flow con su PR. Dos workspaces sólo hacen falta si hay dos backlogs (o dos clientes, que nunca comparten workspace).
3. **El ejemplo de 4 equipos:** sumar una variante con un backlog en Jira y tres repos (un workspace, tres componentes), o cambiar el ejemplo. Dejar claro cuándo conviene cada modelo.
4. **Terminología:** una tabla de equivalencias. Historia de usuario de Jira = flow; subtarea = historia de sdlc-mcp; épica de área = contexto del flow.
5. **`sdlc.config.example.yaml`:** alinear el comentario de la regla con el runbook.

## Documentación a actualizar

- **INSTALL.md:**
  - Líneas ~171 y ~197 (aviso de los workspaces de ejemplo `backend`, `frontend`, `app`): alinearlas si cambia el ejemplo.
  - Línea ~338 ("Un workspace es la unidad de trabajo y de permisos (un proyecto, un equipo)"): agregar "un backlog".
  - Línea ~345: el link a `docs/runbook-organizacion.md` sigue valiendo, pero el texto que lo presenta tiene que reflejar la regla nueva.
- **README.md:** no repite la regla. Revisar sólo que la tabla "Documentación" siga describiendo bien al runbook.

## Dependencias

- Los puntos 1, 2 y 5 se pueden hacer ya: el soporte multi-repo por flow existe.
- El ejemplo con Jira (punto 3) conviene escribirlo cuando exista el adapter `jira` y el modo `creation: external` (tomar tickets que ya existen en vez de crearlos). Hasta entonces, se puede mencionar como "próximamente" o usar Linear o Azure Boards como ejemplo.

## Pendiente

- Decidir si se cambia el ejemplo de 4 equipos o se agrega uno nuevo.
- Revisar que INSTALL.md y `docs/CONNECTING_CLIENTS.md` no repitan la regla vieja.
