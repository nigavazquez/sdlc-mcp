---
id: skill-flow-from-ticket
version: 0.1.1
description: "Cuando la persona pide abrir un flow desde un ticket de Jira que ya existe (workspace con origen ticket): cómo arrancarlo con start_flow y external_ref, revisar el borrador, conseguir la confirmación, registrar las historias con from_draft y qué hacer si el ticket cambia."
---

# Skill: Flow desde un ticket

El workspace con origen `ticket` parte de una historia de usuario que ya está escrita en
Jira. No hay PRD ni RFC: la especificación es el ticket ancla, y el trabajo son sus
subtareas (o el ancla más los tickets enlazados que el workspace configuró). sdlc-mcp lee
Jira y no escribe nada allá.

1. **Abrí el flow** con `start_flow({project, title, external_ref})`, con la clave del ancla
   (`PRJ-101`) y un título. Sin `initiative_type`. Lo puede hacer un product-manager, un tech-lead o el
   pmo. Terminaste cuando el flow queda en `status=spec_ready`, fase `shaping`, con
   `data.backlog` (sha256, `doc_url`, `approval`) y `data.work` (un ticket por historia, con
   su componente, `criteria_inherited` y `blocked_by`).
2. **Si rechaza, el error dice qué corregir en Jira**: falta la sección de alcance o un
   criterio de aceptación en el ancla; un ticket de trabajo sin Component, con más de uno o
   con uno que el workspace no mapea a un repo; el ancla ya es de otro flow vivo. Corregilo
   en Jira (o abortá el otro flow con `abort_flow`) y volvé a llamar: un rechazo no deja
   nada creado.
3. **Revisá el borrador con la persona**: historias, criterios, componente de cada una y las
   que heredan los criterios del ancla (`criteria_inherited`). Si `pending_points` trae
   marcadores PROPUESTO, hay que cerrarlos en Jira: mientras sigan, `claim_story` rechaza.
4. **Mostrá el link de aprobación** (`data.backlog.approval.url`) con `skill-approval-link`.
   En un flow ticket la confirmación de los criterios es obligatoria aunque el workspace no
   tenga `BACKLOG_APPROVAL_REQUIRED`; la firma un product-manager o, en su lugar, un
   tech-lead. No abras el link. Pedilo de nuevo con `request_approval({flow_id, artifact})`
   si venció.
5. **Registrá las historias** con `create_stories({flow_id, from_draft})`, con
   `from_draft: true`: toma el borrador aprobado tal cual. No hay `create_epic` (la épica es
   el ancla) y no se crea nada en Jira. El server verifica todo antes de escribir (proyecto,
   que cuelguen del ancla, Component, que la descripción sea la que se aprobó) y es todo o
   nada: si algo falla, el error lista ticket por ticket qué no coincide. Cerrá con
   `sync_backlog({flow_id})`: el flow pasa a `backlog_ready`. Sólo `pmo` o `tech-lead` pueden
   llamarlo: si abriste el flow como product-manager, pedile ese último paso a uno de ellos.
6. **Si el ticket cambia después de aprobar** (`claim_story` rechaza porque la descripción
   cambió, o editaste Jira durante la revisión), llamá `sync_ticket_spec({flow_id})`: relee
   el ancla, rearma el borrador y devuelve un link nuevo. Mostralo, esperá la aprobación y
   registrá con `create_stories` sólo los tickets nuevos que informa. Una historia ya
   tomada que salió del ticket no se toca: se descarta con `discard_story` si no se va a hacer.

Después de `backlog_ready` el camino es el de siempre (developer, QA, review). Cuando todas
las historias están mergeadas, el QA funcional de la historia de usuario entera lo firma el
rol qa con `submit_flow_qa_results` (fase `qa`).
