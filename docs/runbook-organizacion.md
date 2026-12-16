# Modelar tu organización

Cómo traducir una empresa con varios equipos a workspaces, roles y groups de sdlc-mcp. Se
lee después de tener el server andando ([INSTALL.md](../INSTALL.md), caminos B o C) y antes
de dar de alta a las personas.

## Las reglas

1. **Un workspace por backlog, no por repo.** La integración de backlog (`task_system`) de un
   workspace apunta a un solo backlog: un proyecto de Jira, un board de Linear o Azure, o el
   repo de issues de GitHub. Si dos equipos trabajan sobre backlogs distintos, son dos
   workspaces. Los repos **no** definen workspaces: un workspace con un backlog puede tocar
   varios repos, que se declaran como componentes de cada flow.
2. **El group sólo agrupa.** Es metadato para ordenar la lista: no da permisos ni comparte
   miembros ni comparte backlog.
3. **Los roles valen por workspace.** La membresía es `(email, workspace) → roles`. Una
   persona puede estar en varios workspaces con roles distintos, y el alta en uno no le da
   nada en los otros.
4. **Un equipo que es un rol no es un workspace.** El QA manual no tiene un repo propio:
   trabaja sobre las historias de los otros equipos. Se modela dándole el rol `qa` en cada
   workspace donde prueba.

Los roles que existen son `product-manager`, `tech-lead`, `pmo`, `developer`, `qa` y
`reviewer`. Para el circuito de este documento importan tres: `developer` implementa,
`qa` (o `tech-lead`) firma el QA, y `reviewer` (o `tech-lead`) firma el review.

## El ejemplo: una empresa con 4 equipos

Empresa genérica con tres equipos de desarrollo, cada uno con su repo, y un equipo de QA
manual que prueba para los tres.

| Equipo | Qué es en sdlc-mcp | Repo de su backlog |
|---|---|---|
| Backend | workspace `backend` | `empresa/backend` |
| Frontend | workspace `frontend` | `empresa/frontend` |
| App móvil | workspace `app` | `empresa/app` |
| QA manual | **rol `qa`** en los tres | (usa el de cada workspace) |

Personas de ejemplo (todas con el dominio `empresa.com`):

| Persona | `backend` | `frontend` | `app` |
|---|---|---|---|
| `ana@empresa.com` (líder de backend) | `tech-lead`, `developer` | | |
| `beto@empresa.com` (dev backend) | `developer` | | |
| `carla@empresa.com` (dev frontend) | | `developer` | |
| `dani@empresa.com` (dev app) | | | `developer` |
| `eva@empresa.com` (QA manual) | `qa` | `qa` | `qa` |
| `fede@empresa.com` (reviewer de producto) | `reviewer` | `reviewer` | `reviewer` |

### Camino C: el YAML

Es [sdlc.config.example.yaml](../sdlc.config.example.yaml). Lo que importa:

```yaml
tenantId: default

adminEmails:
  - admin@empresa.com

auth:
  allowedEmailDomains:
    - empresa.com

groups:
  - { id: producto, name: Producto }

workspaces:
  - { id: backend,  name: Backend,   group: producto }
  - { id: frontend, name: Frontend,  group: producto }
  - { id: app,      name: App móvil, group: producto }
```

Al arrancar con Postgres el server crea los workspaces y el group que falten (no borra
nada). Pero el YAML **no tiene** miembros, roles, integraciones ni el interruptor de QA y
review propios: eso se carga en el panel con los pasos de abajo, a partir del paso 4.

### Camino B: los pasos del panel

El camino B, por defecto, no usa `sdlc.config.yaml`: todo se hace en `{PUBLIC_URL}/admin`, con un email
de `ADMIN_EMAILS`. Los groups no se crean desde el panel: si los necesitás, pasá
`--config ./sdlc.config.yaml` a `sdlc server init` (CLI 0.0.5 o mayor) y el server los crea al arrancar.

1. **Crear los workspaces.** Página de inicio del panel (la lista *Workspaces*), tarjeta *Nuevo workspace*: `workspace_id`
   en kebab-case (`backend`) y *Nombre* (`Backend`), botón *Crear*. Repetilo para
   `frontend` y `app`.
2. **Groups.** El panel no crea ni asigna groups. Como sólo agrupan, en el camino B podés
   prescindir de ellos; si los querés, pasá `--config` a `server init` o usá el camino C.
3. **Integración de cada workspace.** Entrá al workspace, *Configuración* → *Avanzado (JSON)*:
   pegá el JSON, revisá los cambios y *Reemplazar configuración* (o cargá cada herramienta en
   sus secciones *Tareas*, *Documentos* y *Pull requests*). Para `backend`:

   ```json
   {
     "task_system": { "kind": "github", "secret_ref": "aws-sm://github-empresa", "settings": { "owner": "empresa", "repo": "backend" } },
     "pr_provider": { "kind": "github", "secret_ref": "aws-sm://github-empresa", "settings": {} }
   }
   ```

   En `frontend` y `app` cambia sólo `repo`. Los `kind` y `settings` válidos, y cómo se
   resuelve `secret_ref`, están en [INSTALL.md](../INSTALL.md#integraciones-por-workspace).
4. **Miembros.** En cada workspace, *Gente y roles*, alta o cambio de
   miembro: email, tildar los roles y *Guardar*. Con la tabla de personas de arriba, en
   `backend` van `ana` (`tech-lead` + `developer`), `beto` (`developer`), `eva` (`qa`) y
   `fede` (`reviewer`); en `frontend`, `carla`, `eva` y `fede`; en `app`, `dani`, `eva` y
   `fede`. Eva y Fede se dan de alta tres veces, una por workspace. El alta es lo que
   autoriza el login por MCP.
5. **QA y review propios.** En cada workspace, la tarjeta *QA y review propios* (ver la
   sección siguiente).

## Sacar un workspace vacío

Ni el panel ni `sdlc.config.yaml` borran workspaces: el panel no tiene esa acción y el
archivo sólo crea los que faltan. Toda base nueva trae además el workspace `platform`, que
crea la migración `0008_squads.sql`. Un workspace sin miembros ni integración no hace nada
(nadie entra por MCP a él) y se puede dejar; si molesta en la lista, se saca de la base.

Sólo un workspace **vacío**: sin miembros y sin flows. El SQL lo verifica y, si no está
vacío, aborta sin tocar nada. Cambiá `platform` por el id que quieras sacar:

```sql
BEGIN;
DO $$
DECLARE ws text := 'platform';
BEGIN
  IF EXISTS (SELECT 1 FROM workspace_members WHERE workspace_id = ws)
     OR EXISTS (SELECT 1 FROM flows WHERE project = ws) THEN
    RAISE EXCEPTION 'el workspace % tiene miembros o flows: no se borra', ws;
  END IF;
  DELETE FROM tenant_integrations WHERE project = ws;
  DELETE FROM workspaces WHERE workspace_id = ws;
END $$;
COMMIT;
```

Dónde correrlo:

- **Camino B** (instancia del CLI), en `~/.sdlc/servers/{nombre}`:
  `docker compose --project-directory . -f compose.yml exec -T postgres psql -U sdlc -d sdlc -v ON_ERROR_STOP=1 < borrar-workspace.sql`
- **Camino C** (desde el repo): `dc exec -T postgres psql -U sdlc -d sdlc -v ON_ERROR_STOP=1 < borrar-workspace.sql`,
  con el `dc` de [INSTALL.md](../INSTALL.md).

Si el workspace está en `sdlc.config.yaml`, sacalo antes del archivo: si no, el server lo
vuelve a crear al arrancar.

## Unir workspaces

Juntar varios workspaces en uno conserva todo el historial: los flows mantienen su id, quedan
como historial de sólo lectura (`merged_from`) y los workspaces viejos quedan marcados como
unidos. Hay que tener el server en 0.3.0 o mayor y que el destino ya tenga integración.

Con una instancia del CLI (camino B):

```bash
sdlc server workspaces merge --name mi-org --from equipo-a,equipo-b --into equipo --copy-members --dry-run
sdlc server workspaces merge --name mi-org --from equipo-a,equipo-b --into equipo --copy-members
```

1. `--dry-run` sólo muestra el plan: no frena el server, no hace backup, no cambia datos. Si hay
   problemas (flows abiertos, ya unidos, sin integración en el destino, conflictos de release o
   de ticket ancla, filas de otro tenant), sale con 1 y no se cambió nada.
2. Sin `--dry-run`: plan, confirmación escribiendo el nombre del destino (o `--yes`), backup en
   `backups/` (se verifica antes de seguir), server frenado, unión y server levantado otra vez. El
   backup va después de confirmar para que no envejezca esperando la respuesta (la vuelta atrás
   pierde lo escrito entre el backup y la unión) y para no dejar uno sin uso si se cancela.
3. Si algo falla en el medio, el server se vuelve a levantar igual y la base queda como estaba.
   Si no llega a estar sano, el mensaje trae el comando para levantarlo y sale con 3.
4. Después: dejá sólo el destino en `sdlc.config.yaml`, pedí volver a iniciar sesión y corré
   `sdlc init --workspace equipo` en cada repo. `sdlc doctor` e `sdlc init` avisan de los repos que
   apuntan a un workspace unido y nombran el destino; `sdlc server doctor` no chequea los unidos.

**Volver atrás**: la unión no se deshace con un comando, se vuelve al backup que el comando
muestra al final (se pierde lo registrado después). Con la instancia del CLI:

```bash
D=~/.sdlc/servers/mi-org; BK=$D/backups/{archivo}.sql.gz
dc() { docker compose --project-directory "$D" -f "$D/compose.yml" "$@"; }
dc stop server
gunzip -t "$BK" && (echo 'BEGIN; DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;'; gunzip -c "$BK" && echo 'COMMIT;') | dc exec -T postgres psql -U sdlc -d sdlc -v ON_ERROR_STOP=1 -q
# sólo si el paso anterior terminó bien:
dc up -d server
```

El `COMMIT` sólo se manda si `gunzip` leyó el volcado completo. Si el corte llega a mitad (Ctrl+C,
un `.gz` cortado, un error de SQL), psql termina con la transacción abierta y la base queda como
estaba. No uses `--single-transaction`: ante un corte, psql ve el fin de la entrada y confirma lo que
recibió, que es una restauración a medias. `gunzip -t` frena antes de tocar nada si el archivo está
cortado y deja un código de salida distinto de 0; el paso `dc up -d server` va sólo si el anterior
terminó bien.
`sdlc server rollback --restore-db` sólo sirve si la instancia tiene una versión anterior
registrada y además cambia la imagen a esa versión: para deshacer sólo la unión usá los pasos de arriba.

## Cuándo apagar "QA y review propios"

La opción (`self_signoff`) está **prendida por defecto**: quien implementó una historia
puede firmar su propio QA y su propio review, y queda marcado en el issue y en el PR
(`sdlc:qa-propio`, `sdlc:review-propio`).

- **Dejala prendida** si el workspace lo trabaja una persona sola, o un equipo tan chico
  que no hay quién más firme. Apagarla ahí deja las historias trabadas.
- **Apagala** cuando hay equipo: ahí el QA y el review los tiene que firmar otra persona,
  y por eso en el ejemplo `eva` y `fede` tienen los roles `qa` y `reviewer`. Se apaga en la
  tarjeta *QA y review propios* de cada workspace (la tabla *Workspaces* muestra el estado
  en la columna del mismo nombre).
- Apagarla no crea a esas personas: antes de apagarla, verificá que el workspace tiene al
  menos una persona con `qa` (o `tech-lead`) y una con `reviewer` (o `tech-lead`) que no
  sea quien implementa.

Un operador puede además forzar el apagado en toda la instancia con
`SELF_SIGNOFF_ENABLED=false`, sin tocar la base.

## Features que cruzan equipos

Una **historia de usuario es un flow**, y un flow pertenece a un workspace (un backlog). Si la
historia toca más de un repo, cada repo es un **componente** del flow: cada historia del
flow se asigna a un componente y tiene su PR en su repo (y su rama base), con su propio
circuito de QA y review. Una feature que toca el backoffice y la app es **un flow con dos
componentes**, no dos flows ni dos workspaces.

Lo que sí es de otro workspace es una feature que cruza **backlogs** distintos. Ahí hay un
flow por workspace, y la coordinación (qué va primero, qué contrato acuerdan) se escribe en
la descripción de cada historia y se enlaza a mano.

### Ejemplo: un backlog en Jira y dos repos

Una empresa escribe las historias de usuario en un proyecto de Jira (`PRJ`) y las implementa
en dos repos, `backoffice` y `app`.

- Un workspace, `prj`, con `task_system` de tipo `jira`. Los repos se declaran en el
  `component_map` del backlog: el Component `Backoffice` resuelve a `org/backoffice` (rama base
  `release`) y `App` a `org/app` (rama base `master`).
- La historia de usuario es el ticket ancla (`PRJ-101`) y se parte en un ticket por repo
  (subtareas o tickets enlazados), cada uno con un solo Component.
- Alguien con rol `product-manager`, `tech-lead` o `pmo` abre el flow desde el ticket
  (`start_flow` con `external_ref: "PRJ-101"`); el flow trae un componente por repo.

```yaml
# sdlc.config.yaml
workspaces:
  - id: prj
    name: Proyecto PRJ
```

La configuración completa del workspace (Jira, documentos, `process`) es la del ejemplo `prj`
de [infra/integrations.example.json](../infra/integrations.example.json); el token de Jira,
el de [docs/runbook-credenciales.md](runbook-credenciales.md#4-jira-sólo-lectura).

### Equivalencias

| En la empresa | En sdlc-mcp |
|---|---|
| Historia de usuario | flow |
| Subtarea o ticket hermano de la historia | historia (story) del flow, con su componente |
| Repo donde se implementa | componente del flow |
| Épica de área | contexto: no es un flow ni un workspace |
| Proyecto de Jira, board o repo de issues | workspace |

## El circuito de QA manual

La persona de QA tiene el rol `qa` en el workspace de la historia. Para cada historia en
revisión:

1. **`generate_qa_plan`** con el `story_id`: arma un plan determinístico a partir de los
   criterios de aceptación.
2. **Probar en el entorno del PR** (preview, staging o el branch levantado): un caso por
   criterio, más los bordes.
3. **`submit_qa_results`** con el veredicto (`passed` o `blocked`), un resultado por caso y
   un `evidence_url` http(s) en **todos** los casos, pasen o fallen: el video, la captura
   en Drive, el ticket, la corrida. Va con el envelope `sdlc.qa-result/v1` (`test_command`,
   `test_exit_code`, `test_output_hash`, `acceptance_criteria "N/M"`). Un `passed` exige
   cobertura total y código de salida 0.

### Cuándo hace falta `QA_EVIDENCE_HOST_ALLOWLIST`

Sin la variable, el server acepta cualquier URL http(s) a un sistema real y rechaza los
hosts de relleno: `example.com` y sus subdominios, `localhost`, IPs privadas y de loopback,
dominios `.test`/`.local`/`.internal` y cualquier host sin punto. Eso alcanza para empezar.

Seteala cuando quieras **acotar dónde puede vivir la evidencia**, por ejemplo para que
nadie pegue links a un sitio que el resto del equipo no puede abrir. Es una lista de hosts
separados por coma; el host de la URL tiene que ser uno de la lista o un subdominio suyo
(sin distinguir mayúsculas):

```bash
# infra/.env.local (camino C) o .env de la instancia (camino B)
QA_EVIDENCE_HOST_ALLOWLIST=drive.google.com,staging.empresa.com
```

Con eso `https://drive.google.com/file/d/abc/view` y `https://app.staging.empresa.com/pr/42`
pasan, y `https://wetransfer.com/x` se rechaza con un mensaje que nombra la variable. Si
tu QA sube la evidencia a otro lado (Azure DevOps, un CI), sumá ese host. Después de
editar el archivo, recreá el contenedor del server para que lo tome.

Si la evidencia vive en Jira (adjuntos o links del ticket), sumá el host del site
configurado en `task_system.settings.site`, por ejemplo `empresa.atlassian.net`.

### QA publicado como comentario en Jira

Con `task_system.settings.capabilities` que incluya `comment` y `qa_comment: true`,
`submit_qa_results` y `submit_flow_qa_results` dejan un comentario en el ticket de la
historia (o en el ancla del flow) con ambiente, módulo, resultado, criterios cubiertos y
links de evidencia. Las dos tools aceptan `environment` y `module` opcionales. Reenviar el
QA actualiza el mismo comentario (sin avisar de nuevo a quienes siguen el ticket) y no lo
duplica (si el ticket tiene duplicados con el mismo marcador, actualiza el más nuevo). Si Jira
falla, el QA queda registrado igual: el evento `qa.comment.retrying` deja el primer fallo a
la vista y el server reintenta con el mismo backoff que el estado de los documentos
(1, 5, 20 y 60 segundos); sólo si se agotan queda `qa.comment.failed`, una vez por entrega
(es el que conviene alertar). `qa_comment: true` sin `comment` se rechaza al guardar la
configuración; sin `comment` o con `qa_comment: false` no hay ninguna llamada a Jira.

## Una instancia por cliente o groups dentro de una instancia

- **Una instancia por cliente** cuando el cliente es otra organización: otro login (su
  propio Google Workspace), otros secretos, otra base, y ningún dato compartido. Es el
  aislamiento más fuerte y el único que permite que el cliente administre lo suyo.
- **Groups dentro de una instancia** cuando son áreas de la misma empresa: comparten el
  login, los admins y la operación. Recordá que el group no aísla nada; lo que separa
  datos y permisos entre áreas son los workspaces y, debajo, sus integraciones y secretos.
- Si en una misma instancia trabajás para varios clientes, un workspace por proyecto y
  nunca compartas token ni carpeta de Drive entre ellos
  ([INSTALL.md](../INSTALL.md#integraciones-por-workspace)).
