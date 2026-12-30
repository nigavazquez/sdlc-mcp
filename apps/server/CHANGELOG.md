# Changelog del server (sdlc-mcp)

Cubre las imágenes `ghcr.io/nigavazquez/sdlc-mcp` y `sdlc-diagrams`, e incluye el panel admin y el catálogo de prompts.

## 0.5.0 — 2026-12-30

### Al actualizar

- **Migraciones `0025_story_description` y `0026_story_rework`**: las aplica `sdlc server upgrade` después del backup (o `dc --profile migrate run --rm migrate` en una instancia desde el repo). La 0025 suma la columna `stories.description`, nula. La 0026 suma `stories.rework` (0 en las filas existentes) y cambia la unicidad de `(flow_id, external_id)` por `(flow_id, external_id, rework)`. Ninguna borra filas y las dos son idempotentes.
- **Antes de volver a una versión anterior, sacá `none` de la config.** Un server anterior no lo conoce: con `creation.default: "none"` descarta todo `process` del workspace y usa los defaults (se pierden también `review` y `gate`), y `creation.by_repo` lo ignora, así que crea tickets para esos repos. Además intentaría escribir en el tablero las historias `local-` que sigan abiertas. Seguí los pasos de [Volver atrás](https://github.com/nigavazquez/sdlc-mcp/blob/main/INSTALL.md#historias-sin-tickets) antes del rollback. Las columnas nuevas pueden quedar; con la versión anterior, reabrir una historia vuelve a fallar en Postgres (#713).

### Nuevo

- **Historias sin tickets: `process.creation` admite `none`** y suma `by_repo`, que pisa `default` por repo con `none` o `managed`. Esas historias quedan sólo en sdlc-mcp, con id `local-<slug>-<n>`, y no crean ni mueven nada en el tablero. La épica va al tablero si al menos un componente del flow usa tickets. Un flow `external` no aplica `by_repo`, y `start_flow` no recibe `none`. Con Jira se admite `external` o `none`. Ejemplo y reglas en [Historias sin tickets](https://github.com/nigavazquez/sdlc-mcp/blob/main/INSTALL.md#historias-sin-tickets).
- **Las tools con historias sin ticket**: `claim_story` y `get_implementation_context` entregan la descripción, `get_flow_state` las lista en `stories_without_ticket` y `link_subtasks` las rechaza. `sdlc doctor` muestra el valor de `creation` que aplica al repo, y `sdlc server integrations validate` avisa una clave de `by_repo` que no coincide con ningún repo del workspace.
- **Panel**: la sección Proceso permite elegir `none` y las excepciones por repo. Al guardar relee la config vigente y aplica sobre ella sólo lo que se cambió de `creation`.
- **Catálogo 0.28.7**: las fases `shaping`, `change-note` e `implement` explican las historias sin ticket.

### Arreglos

- **Reabrir una historia en Postgres ya no falla**: `create_stories` con `reopen_of` chocaba con la unicidad de `external_id` (#713).
- **`submit_change_note` valida las historias antes de escribir**: un criterio de aceptación sin contenido, o un `component` faltante o no declarado, se rechazan sin dejar la épica creada.

## 0.4.1 — 2026-12-26

### Al actualizar

- **Actualizá directo a 0.4.1.** De la 0.4.0 sólo se publicó `sdlc-diagrams`; la imagen `sdlc-mcp` no llegó a salir. La 0.4.1 trae lo mismo que la 0.4.0: valen su orden de actualización y sus cambios, que están abajo.

### Arreglos

- **La release ya no se cuelga al armar la imagen arm64**: las dependencias y la compilación corren en la plataforma del runner, sin emulación, y el job corta a los 20 minutos. La imagen final deja de traer pnpm, que el server no usa.

## 0.4.0 — 2026-12-26

### Al actualizar

- **Orden: primero el server, después el CLI, y en cada repo `sdlc init --git-hook <modo>`.** Este server va primero, con `sdlc server upgrade` (RFC `gate-observe-a-enforce`). Con este server un CLI anterior responde igual que antes (los campos nuevos son opcionales). Al revés no: el CLI nuevo manda `remote_refs` y `local_mode`, y un server anterior los rechaza con 400 porque el pedido del ref-check es `.strict()`; en `enforce` eso niega todo, así que no se publica el CLI hasta tener este server en `sdlc server upgrade`. El orden y el rollback están en [docs/runbook-gate-baseline.md](https://github.com/nigavazquez/sdlc-mcp/blob/main/docs/runbook-gate-baseline.md).

### Nuevo

- **Ref-check con orden nuevo y "sin trabajo nuevo" por procedencia**: por ref, primero `workspace_merged` e `invalid_ref`, después el tag de release (se decide sólo por la aprobación y, si pasa, el motivo es `release_approved`), el borrado de una rama no protegida, la rama default o protegida (sólo si el remoto confirma el sha) y, para el resto, `no_new_work` si el sha ya lo vio el proceso o lo confirma el remoto; sin eso, el lease. Los `no_new_work` se registran como `ref.allowed` sin historia ni lease.
- **Confirmación en el proveedor**: el pedido admite `remote_refs` por ref (hasta 5 `refs/remotes/*` que contienen el sha) y el server pregunta al proveedor, con timeout propio y sin seguir redirects, si esa rama existe y contiene el sha. Sólo para repos registrados en el workspace.
- **`local_mode` en el ref-check**: el modo del archivo local del repo. El server aplica el más estricto entre ese y `process.gate.git_hook` (`off` < `observe` < `enforce`), que pasa a ser el piso del workspace.
- **`claim_story` acepta `branch`** y lo devuelve en `gate_lease.branch`: el lease nace atado a esa rama. Un claim sin rama, hecho desde la default, no sirve para commitear.
- **Reporte del gate por repo, motivo y modo**: el summary del gate suma `ref_report` (permitidas por motivo, las que se habrían negado en observe y las negadas en enforce). Lo consume `sdlc gate report` del CLI.

## 0.3.1 — 2026-12-21

### Seguridad

- **Panel admin: el detalle de un flow de otro tenant responde 404**: `GET /admin/api/flows/:flowId` responde igual que con un flow inexistente si el flow es de otro tenant, sin leer sus historias ni sus eventos. Antes devolvía el detalle (#501).
- **Review v1 guarda el envelope redactado**: con review v1, el evento `review.outcome.submitted` y el `review_envelope` de la historia guardan el envelope redactado y no el texto original de la entrada (#532).

### Cambios

- **`start_flow` tope de 200 caracteres en el título**: un título más largo se rechaza con un error que nombra el tope; con 200 exactos crea el flow. Vale también para el origen ticket, que usa el mismo input. Así la respuesta de `find_flows` (hasta 10 flows) queda acotada en tamaño (#665).
- **`create_stories` rechaza un flow `merged`**: si el flow ya cerró, devuelve un error que lo dice, no crea ninguna historia y manda a abrir un flow nuevo con `start_flow`. Los re-registros `reopen_of` de un QA funcional fallido no se ven afectados (#612).

## 0.3.0 — 2026-12-18

### Al actualizar

- **Reconectá el MCP**: `find_flows` es una tool nueva, así que las sesiones de agente abiertas tienen que reconectar para verla. Esta tool no necesita migración (#659, #660, #661).
- **Migración `0024_workspace_merge`**: la aplica `sdlc server upgrade` después del backup (o `dc --profile migrate run --rm migrate` en una instancia desde el repo). Es aditiva e idempotente: suma `workspaces.merged_into`, `workspaces.merged_at` y `flows.merged_from`, todas nulas, y no cambia ninguna fila. Un server que no unió nada se comporta igual que antes (#630).
- **`sdlc server workspaces merge` del CLI necesita este server** (0.3.0 o mayor): corre `dist/scripts/workspaces.js` de la imagen. Con un server anterior el CLI lo dice y no toca nada. El procedimiento está en [Unir workspaces](https://github.com/nigavazquez/sdlc-mcp/blob/main/docs/runbook-organizacion.md#unir-workspaces) (#632, #633).
- **Notion**: si un workspace usa `state_map`, la opción de `Removed` (descartada) tiene que existir en la propiedad `Estado`, además de las de `Active`, `Resolved` y `Closed`. Y las historias nuevas completan `Componente`: un nombre sin coincidencia en `component_map` agrega una opción al select. Ver [Componente y estados en Notion](https://github.com/nigavazquez/sdlc-mcp/blob/main/docs/runbook-credenciales.md#componente-y-estados-en-notion) (#635).

### Nuevo

- **Tool `find_flows`**: encuentra flows por palabras del título o del slug, o por la clave de un ticket (de origen, épica o historia), sin conocer el id. Compara sin mayúsculas ni tildes y con todas las palabras en cualquier orden. Las palabras con forma de clave (`649`, `#649`, `prj-12`) coinciden como palabra entera o como clave igual: `prj-12` no trae `PRJ-123` ni `649` trae `fix-1649`. Devuelve hasta 10 flows con `flow_id`, título, workspace, fase, estado, última actualización y links al PRD, RFC o nota de cambio, más `total`, `has_more` y `searched_workspaces`. El parámetro opcional `workspace` acota la búsqueda a uno del token; si se unió a otro, busca en su historial. Cualquier miembro puede buscar (#659, #660).
- **Qué ve cada token**: sólo cuenta lo que el token ve, con la misma regla que la consulta por slug (un flow archivado, sólo siendo miembro del destino), y se filtra antes de comparar, contar y ordenar. Sin membresía en `workspace` responde igual exista o no. Sin el claim `workspaces` rechaza y pide volver a iniciar sesión (#659, #660).
- **Mensajes que llevan a `find_flows`**: un slug o un id de uno de tus workspaces que no existe sugiere `find_flows` en cualquier tool que reciba un `flow_id`, con el mismo texto si el flow es ajeno o no existe. Un id completo de un workspace donde no sos miembro sigue dando el rechazo por falta de membresía, sin la sugerencia. Sin el claim `workspaces`, el error por slug pide volver a iniciar sesión y no dice que el flow no existe. Con un slug repetido entre un flow vigente y uno archivado, la lista marca cuál es el archivado y de qué workspace viene, sólo a quien ve los dos (#661).
- **Log `flow.search`** (también en el server stdio): trae `results`, `has_more`, `workspaces_count` y `duration_ms`, sin el texto buscado, los títulos ni los ids (#660).
- **Flows de un workspace unido, con su id original**: si el workspace del id se unió a otro, la membresía se evalúa contra el destino, con el mismo mensaje de siempre para quien no es miembro. Los flows unidos quedan como historial de sólo lectura: `get_flow_state`, `export_backlog`, `get_implementation_context`, `verify_artifact`, `get_role_prompt`, `validate_prd` y `validate_rfc` los leen, y el resto de las tools (también las futuras) los rechaza nombrando el workspace destino y, si hay, el link original de la tarea. El link de aprobación de un flow archivado responde 410 y el provider de tareas lo rechaza como segunda barrera. Las trazas toman el workspace del flow resuelto y se loguea `flow.archived_write_rejected` (#630).
- **Un workspace unido no recibe trabajo nuevo**: `start_flow`, el bypass del gate, el alta de miembros, la edición de integración y `integrations apply` lo rechazan nombrando el destino. Al arrancar, el server no vuelve a crear un workspace unido aunque siga en `sdlc.config.yaml`: lo ignora, avisa en el log y no lo cuenta como drift (#631).
- **El gate y la puerta de release con un workspace unido**: el gate responde que hay que correr `sdlc init --workspace {destino}`. El chequeo de refs y la puerta de release responden `workspace_merged` con ese próximo paso: el de refs niega aunque `git_hook` esté apagado, y la puerta de release no queda abierta. Vale para quien es miembro del workspace viejo o del destino; al resto le llega la denegación de siempre. Cuando `start_flow` o el bypass no pueden nombrar el destino, piden el workspace nuevo a un admin y volver a iniciar sesión (#631, #633).
- **Panel y workspaces unidos**: sumar o editar miembros, cambiar los ajustes (como `self_signoff`) y editar la integración de un workspace unido responden 409 con el destino. Quitar un miembro o borrar la integración no se bloquea (#631, #633).
- **Panel**: la lista no muestra los workspaces unidos (el enlace "Ver unidos" los lista con su destino, y se abren por URL directa), y el detalle de un flow archivado muestra "Historial de {origen}" con cada historia y su link original (#631, #634).
- **Notion completa `Componente` al crear historias** (`create_stories` y `submit_change_note`): la clave de `component_map` cuyo repo coincide o, si no hay, el nombre del componente. Con dos claves al mismo repo gana la del nombre del componente y, si no, la primera. `StoryInput` suma `component`, opcional; GitHub, Azure DevOps y Linear no cambian. El ejemplo de Notion de `infra/integrations.example.json` usa los estados que el server emite (#635).
- **Consulta de un flow con el slug solo**: `get_flow_state` y `verify_artifact` aceptan `flow_id` como slug (sin `tenant:workspace:`) y lo buscan entre los workspaces del token. Si está en varios, devuelven `ok:false` con los ids completos; si no hay coincidencia (o es de un workspace ajeno), `Unknown flow: <slug>` con el formato del id. Un flow archivado se encuentra siendo miembro del destino. Las demás tools siguen exigiendo el id completo y ahora lo explican. Sin migración (#649).
- **Unión de workspaces**: script `dist/scripts/workspaces.js` (`plan` y `merge`, con `--from`, `--into`, `--copy-members`, `--json`). Une workspaces en una sola transacción, con las tablas bloqueadas para escritura y huellas (filas y md5 por tabla) antes y después: si algo difiere, rollback completo. Los flows conservan su id y quedan con `merged_from`; se revocan los leases, los tokens de evals y las sesiones OAuth de los orígenes (de miembros y de ex miembros que aún los listan). No se encadenan uniones, y filas de un origen con otro tenant frenan el plan. Con `--json` sale un solo objeto también si falta `DATABASE_URL`, falla la conexión o hay una excepción (con `error`; `counts` y `members` son opcionales, mirá `error` primero). Con argumentos inválidos no escribe nada en stdout y sale con código 2 (#632, #633).

## 0.2.0 — 2026-12-15

### Al actualizar

- **Migraciones `0020` a `0023`**: `0020_release_approvals`, `0021_eval_runs`, `0022_gate_release_kinds` y `0023_gate_ref_kinds`. Las aplica `sdlc server upgrade` después del backup. Agregan las tablas de aprobaciones de release y de corridas de evals, y amplían los tipos de evento del gate (con un índice por sha) (#442, #446, #445, #551).
- **Variables nuevas, todas opcionales** (#434, #439, #565):
  - `ADMIN_METRICS_ENABLED`: viene prendida (`true`). Con `false`, `GET /admin/api/workspaces/:id/metrics` responde 404 y el resto del panel sigue igual.
  - `OTEL_METRICS_ENABLED`: viene apagada. Si la prendés sin `OTEL_EXPORTER_OTLP_ENDPOINT`, **el server no arranca**.
  - `OTEL_METRIC_EXPORT_INTERVAL`: milisegundos entre exports, default `60000`. Un valor que no sea un número mayor a 0 también impide el arranque (sólo cuando las métricas están prendidas).
- **Configuración nueva por workspace, apagada por default**: `process.review` (`enabled: false`) y `process.gate` (`lock_repro_tests: false`, `git_hook: off`, `audit: off`, sin rutas protegidas ni puerta de release). Un workspace que no la toca se comporta como antes (#396, #436, #551).
- Antes de actualizar, si vas a cargar `process.review` o `process.gate`: un glob inválido, o dos claves de `by_repo` que resuelven al mismo repo (mayúsculas, URL o forma corta), descartan todo el `process` del workspace al leerlo; una clave de `by_repo` que no se puede interpretar no lo descarta. Validá con `sdlc server integrations validate`. Las claves de `by_repo` se normalizan a `owner/repo` en minúsculas (#396, #436, #527).
- **Respuestas compactas**: `get_implementation_context` (también con `for: "review"`) y `get_flow_state` devuelven menos campos por default. Para la forma anterior, `verbose: true` en la llamada, o el workspace en `VERBOSE_RESPONSES`. Un cliente o prompt propio que lea campos como `target_repo`, `pr_url` o `tenant_id` de esas respuestas tiene que pasar a `verbose` (#580, #593, #611, #617).
- **QA atado al head del PR**: `submit_qa_results` guarda el sha del PR, y `request_code_review` y la aprobación del review lo exigen. Si se pushea después del QA, hay que volver a correr el QA (#525).
- **Rol nuevo `release-manager`**: aprueba los releases cuando un workspace configura la puerta de release. Se asigna como cualquier otro rol (#442).
- **Por stdio**, `BACKLOG_APPROVAL_REQUIRED` y `APPROVALS_REQUIRED` ahora se respetan igual que por HTTP. Con `DATABASE_URL` y sin la variable, se exige el borrador de backlog aprobado; en modo local (sin `DATABASE_URL`) sigue apagado, salvo en flows de origen `ticket` (#479).
- Algunos comandos del CLI 0.2.x necesitan este server: `sdlc eval --report` (`POST /evals/v1/runs`), `sdlc server eval-token` (corre un script de la imagen) y `sdlc gate ref-check` / hook de git (`op: "ref"`). Con un server 0.1.x, `--report` no registra la corrida y el hook de git niega en `enforce` y deja pasar en `observe`. El resto del CLI 0.2.x funciona con 0.1.x, con las puertas de `process.gate` apagadas (#446, #551, #556).

### Nuevo

- **Review que busca bugs**: configuración `process.review` (nivel, `by_repo` e `inline`), envelope `sdlc.review/v2` y su validación, tool `submit_review_candidates`, `request_code_review` con nivel, ronda e instrucciones de `REVIEW.md`/`CLAUDE.md`/`AGENTS.md` de la base, y `submit_review_outcome` v2, que publica el review con comentarios en línea en GitHub y resuelve los hilos. Los adaptadores de PR suman `base_sha`, archivo en un ref y líneas cambiadas. El catálogo trae la fase de review con subagentes que buscan y verifican, y los niveles salen del catálogo (#396, #397, #398, #401, #402, #404, #405, #411, #489, #482, #508).
- **Puertas del gate** (`process.gate`): rutas protegidas, bloqueo del test del repro en flows de fix (`lock_repro_tests`), puerta de release para tags y `gh release`, chequeo de refs para el hook de git (`POST /gate/v1/check` con `op: "ref"`) y auditoría de los commits del PR en `request_code_review` (`audit: off|warn|enforce`). El gate registra qué regla y qué segmento disparó cada bloqueo por texto (#436, #443, #444, #445, #551, #552, #555, #556, #558).
- **Aprobación de release**: tool `request_release_approval`, rol `release-manager` y pantalla de aprobación con el tag, el commit y las notas (#442).
- **Métricas del ciclo**: cálculo desde los eventos, endpoint por workspace, tab "Métricas" en el panel y exportación OTLP de métricas (histogramas y contadores del ciclo). `get_flow_state` acepta `event_types` (#433, #434, #437, #438, #439, #441).
- **Evals**: registro de corridas (`POST /evals/v1/runs`) con tokens de reporte para el CI, y un set inicial de evals del catálogo con su workflow (#446, #447).
- **Notion** como sistema de tareas y como origen `ticket`: adaptador con lectura y escritura, y validación de la configuración (#478, #487, #494, #528, #539, #540).
- **Panel admin rediseñado**: base visual y shell, textos legibles, workspaces, resumen, flows, detalle de flow, Gente y roles, Configuración por formulario y métricas. Suma conteos por workspace y `PATCH /admin/api/workspaces/:id/integration` (#502, #503, #504, #509, #510, #511, #512, #513).

### Cambios

- `get_flow_state` devuelve `story_status` por historia y los ids de las historias también en compacto (#593, #483).
- `claim_story` acepta una clave sola (`KAN-5`, `380`) si es única entre tus workspaces, y la misma persona puede reclamar de nuevo una historia en `in_review` que todavía no tiene resultado de QA (#483).
- Lo común del origen `ticket` salió de Jira a un `TicketSource` compartido por Jira y Notion (#461).
- El agente de review y el catálogo se ajustaron junto con el arreglo del claim desde un server MCP con otro nombre (la parte principal es del CLI) (#408).
- La documentación de variables y puertas del gate se actualizó (`.env.example`, runbooks) (#565).

### Arreglos

- Jira: el comentario de QA sale con formato ADF (tablas, encabezados, links) en vez de markdown crudo; también URLs con paréntesis, código con backticks y capturas (#377, #464).
- Review: redacción de secretos en v1, `in_summary` correcto, firma propia una sola vez, recorte de la respuesta a 40 KB, status 429 y paridad de identidad entre CLI y server (#480, #524, #526).
- Auditoría de commits del PR: paginación en Azure DevOps, login verificado, `Update branch` de GitHub como única excepción de `web-flow`, commits bajo bypass en lista aparte y consulta por sha con índice (#572, #573, #579).
- `create_stories` ya no rechaza un flow del track liviano cuando las aprobaciones están prendidas (#610).
- `create_epic` en un flow de origen `ticket` explica que la épica es el ticket ancla (#479).
- Métricas: la transición a `merged` no se pierde si falla la lectura del flow, no se cuenta dos veces, el motivo vacío no cuenta, y `catalog_version` del reporte de evals se valida como semver (#603). En el panel de métricas, la fila total de "Tiempo por fase" no muestra barra, la consulta de opciones con `?initiative=` se hace una sola vez y los textos usan la etiqueta configurada para "workspace" (#600).
- Panel: Gente y roles (foco, candado de pedido en curso, errores con próximo paso) y Configuración relee el server antes de guardar el review (#533, #534).
- Tests: paridad de la validez de globs entre server y CLI, y un benchmark del gate que no depende de la carga de la máquina (#602).
