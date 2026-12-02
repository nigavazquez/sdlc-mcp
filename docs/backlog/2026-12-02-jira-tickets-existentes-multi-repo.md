# Idea: trabajar con Jira tomando los tickets que ya existen (una historia de usuario, varios repos)

| Campo | Valor |
|---|---|
| Estado | Implementada: épica #259 (flow `jira-y-flujo-configurable`, historias #260–#278) |
| Fecha | 2026-12-02 |
| Origen | Caso de una empresa cliente: Jira como roadmap, historias escritas por su segunda memoria |
| Tipo | Feature |
| Relacionado | `2026-12-02-runbook-workspace-por-backlog-no-por-repo.md` |

> Esta nota es el punto de partida. El PRD y el RFC `jira-y-flujo-configurable` (aprobados el 2026-12-02) mandan donde difieren. Entre otras cosas:
> - la primera entrega de Jira es de sólo lectura, sin `status_map`;
> - `creation` va en `process`, no en `task_system`;
> - los documentos secundarios van en `mirrors` y `prd_ref` no pasa a lista;
> - el secreto es `SECRET_JIRA_{WORKSPACE}`.

## Cómo trabaja la empresa hoy (no debe cambiar)

- Proyecto Jira `PRJ` con épicas de área que duran meses (por ejemplo, PRJ-10).
- La segunda memoria escribe la historia funcional completa: reglas de negocio, criterios, casos de test, contexto de código revisado y "Abierto con el cliente" con puntos PROPUESTO.
- El trabajo técnico va en un ticket por repo:
  - `backoffice` (rama `release`);
  - `app` (rama `master`).
- Los repos están en GitHub. El PR lleva la clave en el título (`PRJ-92 | …`), así aparece en el panel *Development* de Jira.
- La persona de QA comenta en el ticket: ambiente, módulo, resultado. A veces un ticket de backend se prueba a través del de App.
- Estados propios, entre ellos ON HOLD, mientras hay puntos abiertos con el cliente.

## Decisiones tomadas

1. **El workspace es el proyecto Jira**, no el repo. Un workspace `prj`; los repos son `components` del flow.
2. **Una historia de usuario es un flow; cada ticket por repo es una historia de sdlc-mcp** (un repo, un PR). Varios tickets pueden ir al mismo repo.
3. **Hay que soportar las dos estructuras** que usa el equipo:
   - **subtareas reales** de Jira, con `parent` igual a la historia;
   - **tickets hermanos** bajo la épica, unidos por links (`relates to`, `blocks`).
4. **El repo sale del campo Component de Jira.** La integración mapea el nombre del componente a un repo y su rama base.
5. **PRs en GitHub:** se usa el `pr_provider: github` que ya existe.
6. **Quién crea los tickets es configurable** (`creation`): otra herramienta (la segunda memoria, el MCP de Atlassian o una persona), y sdlc-mcp los **registra y verifica** (`external`); o sdlc-mcp los crea (`managed`).
7. **El origen del flow y dónde quedan los documentos también son configurables:** flow desde un ticket o estándar con PRD y RFC; documentos en Drive, en el repo o en los dos. Ver "Modelo flexible".

## Integración propuesta

```json
"task_system": {
  "kind": "jira",
  "secret_ref": "aws-sm://jira-empresa",
  "creation": "external",
  "settings": {
    "site": "empresa.atlassian.net",
    "project_key": "PRJ",
    "children": { "subtasks": true, "link_types": ["relates to", "blocks"] },
    "component_map": {
      "Backoffice": { "repo": "https://github.com/<org>/backoffice", "base_branch": "release" },
      "App":        { "repo": "https://github.com/<org>/app",     "base_branch": "master" }
    },
    "status_map": { "blocked": "ON HOLD", "in_progress": "In Progress", "in_review": "In Review", "done": "Done" }
  }
}
```

## Cómo se arma el flow desde un ticket

`start_flow` con `external_ref: "PRJ-XXXX"` (el ticket ancla):

1. Lee el ancla: descripción, criterios, puntos PROPUESTO y épica padre (sólo como contexto).
2. Junta los tickets de trabajo:
   - **Subtareas:** los hijos del ancla. El ancla es la historia y no lleva PR propio.
   - **Hermanos:** el ancla más los tickets unidos por los `link_types` configurados. Sólo links directos, sin recorrer el grafo. En este caso el ancla también es un ticket de trabajo con su repo.
   - Si el ancla tiene subtareas, manda la estructura de subtareas.
3. **Separa trabajo de contexto.** Un ticket enlazado que ya está resuelto (Done) es antecedente, no trabajo. En PRJ-101, los tres `relates to` (PRJ-90, PRJ-91, PRJ-92) ya estaban Done.
4. A cada ticket de trabajo le resuelve el repo por el Component. Si un ticket viene sin Component, con uno que no está en `component_map` o con dos, se rechaza: un ticket es un repo.
5. Arma el borrador del backlog. La persona lo confirma (fase de confirmación de criterios) antes de crear las historias. El borrador muestra qué quedó como trabajo, qué como contexto y qué repo sale para cada ticket.
6. Un link `is blocked by` hacia un ticket abierto se vuelve dependencia: `claim_story` se niega mientras siga abierto. Lo mismo con los puntos PROPUESTO sin confirmar en el ancla, que equivalen a ON HOLD.

## Durante la implementación

- La rama y el título del PR llevan la clave del ticket (`PRJ-101-apagar-luz`, `PRJ-101 | …`). El panel *Development* de Jira sigue andando sin tocar Jira.
- La rama base sale del componente (`release`), no del default del repo.
- Las transiciones de estado se mapean con `status_map`. Mover estados es opcional: con permisos de sólo lectura, sdlc-mcp no mueve nada y lo dice.
- El QA se publica como comentario en el ticket con el formato del equipo; `empresa.atlassian.net` va a `QA_EVIDENCE_HOST_ALLOWLIST`.

## Cambios en el código

1. **Contrato de adapters por capacidades:** `TaskSystemAdapter` declara qué sabe hacer (leer, crear, mover estados, comentar). Hoy exige todos los métodos.
2. **Adapter `jira`:** primero lectura (`getItem`, `search`, hijos y links, Component); después mover estados y comentar.
3. **`creation: external`:** `create_epic`, `create_stories` y `link_subtasks` reciben `external_ref`, verifican con una lectura y fallan cerrado (proyecto, padre o link, Component válido, no tomado por otro flow).
4. **`start_flow` desde un ticket** y armado del borrador de backlog (subtareas o hermanos).
5. **Dependencias entre historias** (`blocked_by`) con guarda en `claim_story`.
6. **Rama base y nombre de rama/PR** por componente y clave externa.
7. **QA a nivel flow:** una prueba funcional sobre la historia de usuario que cubre varias historias de sdlc (backend probado desde la App).
8. **Ejes configurables por workspace:** `flow_origins`, `doc_store` como lista y `creation` con override por flow. Panel admin y `seed:integrations` para cargarlos.
9. **Backlog aprobado exportable** para que otra herramienta cree los tickets, y verificación de lo creado contra lo aprobado.
10. **Nombres en el panel y en los mensajes:** `labels` también para flow ("historia") y story ("subtarea").

## Modelo flexible: tres ejes configurables

La forma de trabajo de la empresa no reemplaza al flow estándar: conviven. Cada eje se configura por workspace (qué está permitido y qué es el default) y, cuando el workspace permite más de una opción, se elige al arrancar cada flow.

| Eje | Opciones | Dónde se configura |
|---|---|---|
| **1. Origen del flow** | `ticket`: arranca desde un ticket de Jira que ya trae la especificación (track `external-spec`, sin PRD ni RFC). `standard`: PRD → RFC (feature, refactor) o nota de cambio (fix, mejora), como hoy. | `start_flow` con `external_ref` (ticket) o sin él (standard). El workspace declara `flow_origins: ["ticket", "standard"]`. |
| **2. Dónde quedan los documentos** (PRD, RFC, ADR, nota de cambio) | `google-drive`, `github-repo` o **los dos a la vez**. | `doc_store` pasa a aceptar una lista. Hoy admite uno solo. |
| **3. Quién crea las tareas** | `managed`: sdlc-mcp crea épica, historias y subtareas en Jira (o el backlog que sea), como hoy con GitHub, Linear y Azure Boards. `external`: otra herramienta las crea (la segunda memoria, el MCP de Atlassian, una persona) y sdlc-mcp las registra por clave y las verifica. | `task_system.creation: "managed" \| "external"`, default del workspace, con override por flow si el workspace lo permite. |

Combinaciones típicas:

| Caso | Origen | Documentos | Tareas |
|---|---|---|---|
| Empresa, historia escrita por la segunda memoria (PRJ-101) | `ticket` | — (el ticket es el documento) | `external` (ya existen) |
| Empresa, feature grande que necesita diseño | `standard` (PRD + RFC) | Drive + repo | `external` (las crea su segunda memoria desde el backlog aprobado) o `managed` |
| Workspace como los de nigav | `standard` | Drive | `managed` (GitHub Issues) |

### Eje 1 con `standard` + eje 3 con `external`: cómo se cruzan

1. El flow pasa por PRD y RFC (o nota de cambio) y por el borrador del backlog, igual que hoy. La persona confirma los criterios.
2. sdlc-mcp no crea nada: devuelve el backlog aprobado (historias, criterios, componente/repo de cada una) en un formato que la otra herramienta pueda consumir.
3. La otra herramienta crea los tickets en Jira (historia, subtareas o hermanos con su Component).
4. Se registran con `create_stories` y `external_ref` por historia. sdlc-mcp verifica cada ticket contra el borrador aprobado:
   - el título y los criterios coinciden (comparación canónica, como hoy con el borrador);
   - el Component corresponde al repo de la historia;
   - cuelga de la historia o épica indicada.

   Si no coincide, rechaza: no se implementa un ticket distinto del que se aprobó.

### Eje 2 con los dos destinos a la vez

- Se publica primero en el destino principal y después en el secundario.
- El flow guarda una referencia por destino (`prd_ref` pasa a lista, o `refs` por store).
- Si falla el secundario, el flow no se traba: queda registrado y se reintenta, como hoy con el estado del documento en Drive (5 reintentos).
- La aprobación vale sobre el sha256 del contenido, que es el mismo en los dos destinos.

## Sin PRD ni RFC: el ticket es la especificación

La empresa no escribe PRDs ni RFCs: la segunda memoria escribe la historia de usuario completa en Jira. En sdlc-mcp eso es un **track nuevo, `external-spec`**:

- Lo elige el workspace (setting de la integración), no el `initiative_type`. Una feature de la empresa tampoco pasa por PRD/RFC.
- El ticket ancla se registra como el documento de la fase, igual que hoy la nota de cambio. Guarda la URL del ticket y el sha256 de la descripción, así siguen andando la invalidación de aprobaciones y la verificación de repo.
- La validación lee las secciones que ya escribe la segunda memoria: "En 30 segundos" (alcance), reglas de negocio, criterios de aceptación, casos para los tests y "Abierto con el cliente". Faltan criterios → no se toma.
- Si la descripción cambia en Jira después de confirmada (otro sha256), la confirmación se invalida y hay que confirmar de nuevo.

## El flujo, con PRJ-101 como ejemplo

PRJ-101 "Backend. botón Apagar luz (encendido de 1 minuto)". Está ON HOLD por cuatro puntos PROPUESTO de §9; el principal es confirmar con el proveedor de hardware que un encendido nuevo reemplaza el tiempo que quedaba.

| # | Quién | Dónde | Qué pasa |
|---|---|---|---|
| 0 | Segunda memoria + PO | Jira | Escribe PRJ-101 como hoy. Le pone Component `Backoffice` y los links (`relates to` PRJ-90, PRJ-91, PRJ-92). |
| 1 | PO o tech lead | Claude Code | `start_flow` en el workspace `prj` con `external_ref: PRJ-101`. sdlc-mcp lee el ticket, valida la especificación y arma el borrador. Trabajo: PRJ-101 → `backoffice@release`. Contexto: PRJ-90, PRJ-91 y PRJ-92 (Done). Detecta los 4 PROPUESTO y "Depende de: proveedor": el flow queda esperando confirmación; Jira sigue en ON HOLD. |
| 2 | PO | Jira y luego Claude Code | El proveedor confirma. El PO pasa los PROPUESTO a confirmados en el ticket y confirma el borrador (los 7 criterios). La historia de sdlc queda atada a PRJ-101: no se crea ningún ticket. |
| 3 | Dev backend | Claude Code | `claim_story` (lease del gate). Rama `PRJ-101-apagar-luz` desde `release`. `get_implementation_context` le da reglas R1-R7, criterios, §7 (contexto revisado) y §8 (casos de test). Implementa con esos casos como tests. PR `PRJ-101 \| …` contra `release`: aparece en el panel *Development*. Jira pasa a In Progress e In Review (si el token puede mover estados). |
| 4 | QA | Claude Code + ambiente de test | `generate_qa_plan` desde los 7 criterios y los casos de §8. Prueba en Backoffice/App de test. `submit_qa_results` deja el comentario en PRJ-101 con su formato (ambiente, módulo, resultado) y la evidencia. |
| 5 | Reviewer | Claude Code | Contrasta el PR con los criterios y las reglas R1-R7 del ticket (en lugar del RFC) y verifica que el PR sea de `backoffice`. `submit_review_outcome`. |
| 6 | Quien mergea | GitHub | Merge a `release` → historia done → Jira Done. |

**Si la historia tocara también la App** (por ejemplo, la mejora opcional "ocultar el selector de duración para Apagar"), sería otro ticket con Component `App`: subtarea de PRJ-101 o hermano enlazado. Entra en el mismo flow como segunda historia de sdlc, con su PR en `app`. El QA funcional de la historia de usuario cubre las dos.

## Documentación a actualizar

- **README.md**
  - "Qué es y qué no es" dice "No reemplaza a Jira, GitHub o Drive. Escribe en ellos": hoy no hay adapter de Jira, y con `creation: external` lee en vez de escribir.
  - "Estado": sumar Jira cuando exista y aclarar su nivel de uso.
  - Explicar el track `external-spec` donde se describen las fases.
- **INSTALL.md**
  - Tabla "Integraciones por workspace": fila `jira` con `site`, `project_key`, `children`, `component_map`, `status_map` y `creation`.
  - Documentar los tres ejes (`flow_origins`, `doc_store` como lista, `creation`) con sus defaults: un workspace que no configura nada tiene que seguir funcionando como hoy.
  - Tabla de credenciales: `aws-sm://jira-token` → `SECRET_JIRA_TOKEN` (email + API token de Atlassian).
  - Revisar que los links a `docs/runbook-organizacion.md` y `docs/runbook-credenciales.md` sigan apuntando a secciones que existen.
- **docs/runbook-credenciales.md:** cómo sacar el token de Jira y qué permisos (sólo lectura al principio).
- **docs/runbook-organizacion.md** y **sdlc.config.example.yaml:** ver la nota del runbook.
- **infra/integrations.example.json:** un ejemplo de workspace con Jira.

## Fuera de alcance (por ahora)

- Distinguir "mergeado" de "desplegado en producción". Pasó con PRJ-92: Done en Jira pero sólo en la rama `test`.
- Sumar el contexto de la segunda memoria a `get_implementation_context`.
- Crear tickets en Jira desde sdlc-mcp (`creation: managed`).

## Pendiente

- Discovery con el rol PM: métricas (tiempo de ticket a PR, rechazos por Component faltante) y quién confirma el borrador en la empresa.
- Confirmar los nombres reales de los Components en el proyecto PRJ y los estados de su workflow.
- Confirmar el permiso del token de Jira (sólo lectura al principio).
