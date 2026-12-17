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
  - id: producto
    name: Producto

workspaces:
  - id: backend
    name: Backend
    group: producto
  - id: frontend
    name: Frontend
    group: producto
  - id: app
    name: App móvil
    group: producto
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

Juntar varios workspaces en uno conserva todo el historial. Los flows mantienen su id, pasan al
workspace destino como historial de sólo lectura (`merged_from`) y los workspaces viejos quedan
marcados como unidos (`merged_into`): quien es miembro del destino lee los flows viejos con su id
original. Los flows nuevos se abren en el destino. Los ejemplos usan `mi-org` (la instancia),
`equipo-a` y `equipo-b` (los orígenes) y `equipo` (el destino).

La unión corre en una sola transacción, con las tablas bloqueadas para escritura, y compara
filas y huellas por tabla antes y después: si algo difiere, se deshace entera. Una vez
confirmada no se deshace con un comando: se vuelve al backup (ver
[Volver atrás de una unión](#volver-atrás-de-una-unión)).

Los comandos de `docker` de estos bloques leen la entrada estándar. Por eso llevan `</dev/null`
(menos el `psql` de la restauración, que recibe el volcado por el pipe): sin él, al pegar un bloque
entero en una terminal se comen las líneas que siguen. Pegá un bloque por vez y esperá a que
termine (que vuelva el prompt) antes de pegar el siguiente: varios pegados juntos se pisan, y
con un `docker compose` en el medio el segundo arranca antes de que el primero acabe.

Los tiempos de este procedimiento se midieron en un ensayo sobre una copia de los datos reales:
[ensayo-union-workspaces.md](spikes/ensayo-union-workspaces.md). Con el server frenado la unión
tarda segundos; la ventana de 30 minutos alcanza si el destino, los avisos y los flows abiertos
ya están resueltos antes del corte.

### Crear el destino

El destino es un workspace nuevo y tiene que existir, con su integración, **antes** de la unión: el
plan lo rechaza si no (`target_not_found`, `target_without_integration`). Es parte del corte, así que
se hace una vez y se verifica antes del día. Primero actualizá el server a 0.3.0 (paso 1 de
[Antes de empezar](#antes-de-empezar)): uno anterior no completa `Componente` en Notion. Con Notion
como sistema de tareas:

1. **El workspace.** Camino B o C con YAML: agregalo a `workspaces` de `sdlc.config.yaml`
   (con su `group` si usás) y reiniciá el server (`dc restart server`; el archivo se monta, no
   hace falta recrear). También se crea desde el panel (id y nombre).

   ```yaml
   workspaces:
     - id: equipo
       name: equipo
   ```

2. **El token de Notion**, de una integración con acceso a la base del backlog
   ([credenciales](runbook-credenciales.md#5-notion-lectura-y-escritura)). Camino B:
   `sdlc server credentials notion --name mi-org --workspace equipo --data-source {id-de-la-base}`.
   Camino C: `SECRET_NOTION_EQUIPO=…` en `infra/.env.local` y `dc up -d --force-recreate server`
   (un `restart` no relee el archivo).
3. **La integración**, en un archivo JSON (`equipo.json`) con una clave de `component_map` **por cada
   repo de los orígenes**: la historia que se abre en el destino sale de la clave cuyo repo coincide,
   y con un repo sin clave el server escribe el nombre del componente tal cual, lo que agrega una
   opción nueva al select `Componente` de la base.

   ```json
   {
     "tenants": [
       {
         "tenant_id": "default",
         "projects": [
           {
             "project": "equipo",
             "task_system": {
               "kind": "notion",
               "secret_ref": "aws-sm://notion-equipo",
               "settings": {
                 "data_source_id": "0123456789abcdef0123456789abcdef",
                 "state_map": { "Active": "En curso", "Resolved": "En revisión", "Closed": "Hecho", "Removed": "Descartada" },
                 "qa_comment": true,
                 "component_map": {
                   "equipo-a": { "repo": "https://github.com/mi-org/repo-a", "base_branch": "main" },
                   "equipo-b": { "repo": "https://github.com/mi-org/repo-b", "base_branch": "main" }
                 }
               }
             },
             "pr_provider": { "kind": "github", "secret_ref": "aws-sm://github-token", "settings": {} }
           }
         ]
       }
     ]
   }
   ```

   - `qa_comment: true` es lo que deja el resultado del QA como comentario de la historia en
     Notion; sin él (el default es `false`) el QA pasa pero Notion no recibe nada.
   - `pr_provider` hace falta para trabajar: sin él se rechaza todo review, y el QA sólo pasa si lo
     firma otra persona (una firma propia tiene que quedar marcada en el PR). Usá el mismo
     `secret_ref` que los orígenes: lo muestra `sdlc server integrations export equipo-a --name mi-org`
     (camino C: `dc exec -T server node dist/scripts/integrations.js export equipo-a </dev/null`).
   - Si los orígenes tenían `process` (modo del hook de git, review, creación), copialo del
     `export` de uno de ellos: lo que no pongas queda en el default.
   - Con `doc_store`, los documentos de los flows nuevos se publican ahí; sin él no se publican
     (el flow sigue). Copialo de un origen si querés lo mismo.
   - El destino no hereda la opción "QA y review propios": nace prendida. Si los orígenes la tenían
     apagada, apagala también en el destino. Y si `APPROVALS_REQUIRED` o `BACKLOG_APPROVAL_REQUIRED`
     listan workspaces por id, sumá el destino.
4. **Cargarla y verificarla.** Camino B:
   `sdlc server integrations validate equipo.json --name mi-org`, `sdlc server integrations apply equipo.json --name mi-org`
   y `sdlc server integrations check equipo --name mi-org`. Camino C, con el `dc` de INSTALL:

   ```bash
   dc exec -T server node dist/scripts/integrations.js validate - < equipo.json
   ```

   ```bash
   dc exec -T server node dist/scripts/integrations.js apply - --yes < equipo.json
   ```

   ```bash
   dc exec -T server node dist/scripts/integrations.js check equipo </dev/null
   ```

   `check` tiene que terminar con "Todos los chequeos pasaron" (los avisos por repos que no
   puede verificar sin un `pr_provider` no son fallas). Las opciones de `Estado` de `state_map`
   tienen que existir en la base de Notion, incluida `Descartada`.
5. **Probarla con un flow de prueba.** Antes, date de alta como miembro del destino en el panel, con
   los roles que vayas a usar, y volvé a iniciar sesión. Un flow `improvement` con
   `submit_change_note` crea la épica y la historia en Notion; la historia pasa por `En curso` y
   `En revisión` hasta `Hecho` con el QA aprobado, y recibe el comentario. Hace falta:
   - un repo de los del `component_map`, declarado en la nota de cambio, y el componente de la
     historia con ese mismo repo;
   - un PR real en ese repo, para pasar a revisión y para la firma propia;
   - en el QA, la evidencia completa y una `evidence_url` que exista (`example.com` se rechaza).

   Al final cerrá el flow (o abandonalo con `abort_flow`), cerrá el PR y archivá esas páginas en
   Notion a mano.

### Antes de empezar

1. **Versión y migración.** Server 0.3.0 o mayor, con la migración `0024` aplicada, y un CLI que
   traiga `sdlc server workspaces merge`. Antes de actualizar, leé el "Al actualizar" de esa
   versión en `apps/server/CHANGELOG.md`.
   - Camino B: `sdlc server upgrade --name mi-org` hace el backup, cambia la imagen y migra. Con un
     server anterior, el comando de unión lo dice y no toca nada.
   - Camino C: con un backup como el del paso 2 del camino C, los mismos pasos de "Actualizar y
     volver atrás" de [INSTALL.md](../INSTALL.md), con el `dc` de ese camino:

     ```bash
     docker tag sdlc-mcp:local sdlc-mcp:pre-unir-$(date +%F-%H%M%S) && git pull && dc build && dc --profile migrate run --rm migrate && dc up -d --no-build server || { echo "NO se actualizó: falló un paso de arriba. Si fue el build o el migrate, el server sigue con la imagen anterior; si fue el último up, mirá dc ps y dc logs server."; false; }
     ```

     Pegado entero, el primer paso que falla corta la cadena y imprime el mensaje (el bloque sale
     con código distinto de 0). El tag lleva fecha y segundos: repetir la cadena no pisa la referencia a la imagen anterior (para volver, `docker tag sdlc-mcp:pre-unir-{fecha-hora} sdlc-mcp:local`, como en
     "Actualizar y volver atrás" de INSTALL). Si falló el `build` o el `migrate`, el server sigue con la imagen
     anterior (no se recreó): no unas workspaces hasta que el `migrate` termine bien.

     Si el script corre contra una base sin la `0024` (se actualizó la imagen y falta migrar),
     falla sin tocar nada con `workspaces falló: PostgresError (42703). La base quedó como estaba.`
     y sale 1 (es la columna `merged_into` o `merged_from` que no existe). Corré el `migrate` de
     arriba y repetí el plan.
2. **Flows abiertos cerrados.** Todo flow de los orígenes tiene que estar `merged` o `aborted`.
   El plan los lista. Una historia trabada porque el PR se mergeó antes de firmar el review se
   cierra con [Historia trabada](runbook-review.md#historia-trabada-el-pr-se-mergeó-antes-de-firmar-el-review)
   (hace falta el `pr_provider` del origen: el server lee el PR). Un flow que no se va a terminar se
   abandona con `abort_flow({flow_id, reason})`, con rol `tech-lead` o `pmo`: no toca las
   historias ni el sistema de tareas, sólo deja el flow `aborted` (no se deshace). El trabajo que
   falte se retoma con un flow nuevo en el destino.
3. **El destino ya existe y tiene integración** ([Crear el destino](#crear-el-destino)). Sin sistema de tareas configurado el destino usaría el de
   memoria y el plan lo rechaza (`target_without_integration`). Verificalo con
   `sdlc server integrations export equipo --name mi-org` y
   `sdlc server integrations check equipo --name mi-org` (camino C: `dc exec -T server node dist/scripts/integrations.js export equipo` y
   `dc exec -T server node dist/scripts/integrations.js check equipo`). Los
   orígenes pierden su integración al unirse (queda copiada en la auditoría del workspace).
4. **Sesiones activas y aviso previo.** La unión revoca los leases del gate, los tokens de evals y
   los refresh tokens de los orígenes, así que cada persona tiene que volver a iniciar sesión.
   Avisales **antes** y decile a cada una a qué workspace le toca pasar: el server sólo nombra el
   destino a quien ya es miembro de él. Un access token viejo (vive hasta una hora) todavía trae el
   workspace anterior: ahí `start_flow` responde `El workspace "equipo-a" se unió a otro workspace
   y ya no recibe trabajo nuevo. Pedile a un admin el workspace al que te toca pasar y volvé a
   iniciar sesión.` y el gate dice lo mismo para el repo. Con una sesión que ya es miembro del
   destino, los dos nombran el destino (`Usá "equipo"`). Nadie debería trabajar durante el corte:
   el server queda frenado.
5. **Miembros.** Sin `--copy-members` nadie se agrega al destino. Con la bandera, quien tenía un
   rol en un origen lo tiene sobre todos los repos del destino: el plan muestra los roles
   resultantes (con los emails tapados). Revisalos antes de seguir.
6. **Plan.** `--dry-run` en el camino B y `plan` en el C sólo leen: corrélos las veces que
   quieras. Salen con 1 y no cambian nada si hay problemas (`open_flows`, `already_merged`,
   `target_without_integration`, `release_approval_conflict`, `ticket_anchor_conflict` o filas
   de otro tenant).

### Camino B: instancia del CLI

1. **Plan.**

   ```bash
   sdlc server workspaces merge --name mi-org --from equipo-a,equipo-b --into equipo --copy-members --dry-run
   ```

   Con todo en orden termina con "Sin problemas. Es --dry-run". Anotá los conteos de flows y
   de historias.
2. **Unión**, con la misma línea sin `--dry-run`:

   ```bash
   sdlc server workspaces merge --name mi-org --from equipo-a,equipo-b --into equipo --copy-members
   ```

   Muestra el plan, pide escribir el nombre del destino (`equipo`; en un script, `--yes`), hace el
   backup en `~/.sdlc/servers/mi-org/backups/` y lo verifica, frena el server, une y lo vuelve a
   levantar. El backup va después de confirmar para que no envejezca esperando la respuesta, y
   para no dejar uno sin uso si cancelás. Al final muestra la ruta del backup y los comandos
   para volver atrás.
3. **Si algo falla**, el server se vuelve a levantar igual. Si el mensaje dice que la base quedó
   como estaba, es así: la unión es una transacción. Si dice que no se sabe si se confirmó (el
   comando se cortó o el script no devolvió un resultado claro), no lo des por hecho: verificalo
   con `--dry-run`. Si el plan dice `already_merged`, se confirmó; si lista los flows sin
   problemas, no. Si el server no queda sano, el mensaje trae el comando para levantarlo y el
   comando sale con 3.
4. **Verificación.**

   ```bash
   D=~/.sdlc/servers/mi-org
   dc() { docker compose --project-directory "$D" -f "$D/compose.yml" "$@"; }
   dc exec -T postgres psql -U sdlc -d sdlc </dev/null \
     -c "SELECT project, merged_from, count(*) FROM flows GROUP BY 1, 2 ORDER BY 1, 2" \
     -c "SELECT count(*) AS historias_de_los_origenes FROM stories s JOIN flows f USING (flow_id) WHERE f.merged_from IS NOT NULL"
   curl -fsS --retry 10 --retry-all-errors --retry-delay 2 http://localhost:3100/health
   sdlc server doctor --name mi-org
   ```

   (`3100` es el puerto de la instancia.)

   Los flows por `merged_from` y las historias de los orígenes tienen que dar los conteos del
   plan (el destino puede tener flows e historias propios, que no entran en esa cuenta). Leé un flow de cada origen: desde un repo con la sesión nueva, `get_flow_state` con el
   id original, o en el panel el enlace "Ver unidos" y el detalle del flow ("Historial de
   equipo-a"). `sdlc server doctor` no chequea los workspaces unidos: ya no tienen integración.
5. **`sdlc.config.yaml`.** Sacá los orígenes de `~/.sdlc/servers/mi-org/sdlc.config.yaml`, dejá el
   destino y reiniciá con `dc restart server`. Si los dejás, no pasa nada grave: al arrancar, el
   server ve que los orígenes tienen la marca de unidos, no los vuelve a crear ni los toca, y avisa
   en el log (`se unió a "equipo"; se ignora lo que dice el YAML`) en cada arranque. Hacelo después
   de verificar, así una vuelta atrás no necesita tocar el archivo.

### Camino C: instancia levantada desde el repo

Con el `dc` de [INSTALL.md](../INSTALL.md) (camino C), desde la raíz del repo y con el repo y la
imagen en 0.3.0 o mayor. El script es el mismo que usa el CLI.

1. **Plan.**

   ```bash
   dc run --rm --no-deps -T server node dist/scripts/workspaces.js plan --from equipo-a,equipo-b --into equipo --copy-members </dev/null
   ```

   Sale 0 con "Sin problemas. No se cambió nada." y 1 si hay problemas. Anotá los conteos.
2. **Backup verificado.** Este camino no hace backups solo. El volcado trae todos los datos de la
   base y el `.env.local` trae secretos: guardalos **fuera del repo**, en un directorio sólo tuyo
   (700, que el bloque fija aunque ya existiera) y con archivos 600. El backup y las copias del YAML y del `.env.local` llevan la misma
   marca de fecha y hora. Las copias del YAML y del `.env.local` quedan de referencia: la unión no modifica esos archivos y la vuelta atrás tampoco los toca. Pegá el bloque entero: si algo falla
   imprime `NO hay backup verificado` y sale con código distinto de 0; en ese caso no sigas.

   ```bash
   verificar() { gunzip -t "$1" && gunzip -c "$1" | tail -n 20 | grep -q 'PostgreSQL database dump complete'; }
   B=~/.sdlc/backups/mi-org
   T=$(date +%F-%H%M%S)
   BK=$B/sdlc-$T.sql.gz
   mkdir -p "$B" && chmod 700 "$B" && (umask 077; dc exec -T postgres pg_dump -U sdlc sdlc </dev/null | gzip > "$BK") && verificar "$BK" && (umask 077; cp sdlc.config.yaml "$B/sdlc-$T.config.yaml" && cp infra/.env.local "$B/sdlc-$T.env.local") && echo "Backup verificado: $BK" || { echo "NO hay backup verificado: no sigas."; false; }
   ```

   `verificar` comprueba que el `.gz` no esté cortado y que el volcado traiga la marca de cierre de
   `pg_dump` (sin `pipefail`, un `pg_dump | gzip` que falla igual devuelve 0: por eso se mira el
   archivo).
3. **Unión**, en la misma terminal que el paso 2 (usa `verificar` y `BK`). Sólo une si el backup
   se verifica, frena el server, une y lo levanta siempre, y informa por separado el resultado de la
   unión y el estado del server; sale con código distinto de 0 si cualquiera de los dos falló:

   ```bash
   unir() {
     verificar "$BK" || { echo "NO se unió: no hay un backup verificado en $BK. No se tocó nada."; return 1; }
     dc stop server || { echo "NO se unió: no pude frenar el server. No se tocó la base."; return 1; }
     dc run --rm --no-deps -T server node dist/scripts/workspaces.js merge --from equipo-a,equipo-b --into equipo --copy-members --yes </dev/null
     local rc=$?
     dc up -d --wait --wait-timeout 120 server
     local up=$?
     if [ $rc -eq 0 ]; then echo "Unión confirmada."; else echo "No llegó la confirmación de la unión (código $rc). Si el script dijo que la rechazó o la revirtió, la base está como estaba; si se cortó sin un mensaje claro, no se sabe: verificalo con el plan del paso 1."; fi
     if [ $up -eq 0 ]; then echo "El server está levantado y sano."; else echo "El server no levantó o no quedó sano: mirá dc logs server."; fi
     [ $rc -eq 0 ] && [ $up -eq 0 ]
   }
   unir
   ```

   El script repite las validaciones adentro de la transacción. Si falla o la verificación de
   huellas difiere, hace rollback y la base queda como estaba. Si se cortó sin decir "Unión
   confirmada" ni rechazarla, no se sabe si se confirmó: verificalo con el `plan` del paso 1
   (con `already_merged`, se confirmó).
4. **Verificación**, con los mismos conteos y la misma lectura que en el camino B:

   ```bash
   dc exec -T postgres psql -U sdlc -d sdlc </dev/null \
     -c "SELECT project, merged_from, count(*) FROM flows GROUP BY 1, 2 ORDER BY 1, 2" \
     -c "SELECT count(*) AS historias_de_los_origenes FROM stories s JOIN flows f USING (flow_id) WHERE f.merged_from IS NOT NULL"
   dc ps server
   ```

   `dc ps` tiene que mostrar el server `healthy`.
5. **`sdlc.config.yaml`.** Igual que en el camino B: sacá los orígenes después de verificar y
   reiniciá con `dc restart server` (el archivo se monta, no hace falta recrear). Con los orígenes
   en el archivo el server arranca igual, no los recrea y avisa en el log.

### Después: cada persona

1. Volver a iniciar sesión (los refresh tokens de los orígenes están revocados).
2. En cada repo, `sdlc init --workspace equipo` y commitear lo que cambie. `sdlc doctor` marca
   `workspace unido` en los repos que todavía apuntan a un origen, y `sdlc init` avisa lo mismo y,
   con `--workspace` hacia un origen, se niega. Los dos nombran el destino sólo si la sesión ya es
   miembro de él; si no, dicen "se unió a otro workspace: pedile a un admin el workspace
   destino". Con un token anterior a la unión, volvé a iniciar sesión primero.
3. Los flows viejos se leen, no se modifican: lo que faltó se retoma abriendo un flow nuevo en el
   destino.

### Volver atrás de una unión

La unión no se deshace con un comando: se vuelve al backup, y se pierde lo registrado después.
Pegá las líneas de tu camino y después el bloque común, en la misma terminal bash o zsh (sin `exit` ni `set -e`: no te
cierran la terminal). Define `verificar` y `restaurar` y las corre encadenadas, de modo que cualquier
falla frena lo que sigue, imprime `NO se restauró: …` y deja un código distinto de 0:

1. Verifica el backup antes de tocar nada: `gunzip -t` (el `.gz` no está cortado) y la marca
   `PostgreSQL database dump complete` en las últimas 20 líneas. Un `.gz` válido puede traer un
   volcado cortado entre dos sentencias, que `gunzip -t` no ve y que dejaría la base a medias. Se
   mira con `tail` y no con `grep -q` sobre el pipe de `gunzip` para no cortarle la salida (falla
   con `pipefail`), y en las últimas líneas porque `pg_dump` puede escribir algo después de la marca.
2. Frena el server y guarda el estado actual en `antes-de-volver-{fecha-hora}.sql.gz`, junto al
   backup: con fecha y segundos, para que repetir el bloque nunca pise un respaldo anterior. Lo
   verifica igual que al backup y, si no sirve (por ejemplo, `pg_dump` falló o esperó más de 30 s
   un lock de una sesión trabada), no sigue. Se mira el archivo y no el código de `pg_dump`
   porque, sin `pipefail`, `pg_dump | gzip` devuelve 0 aunque `pg_dump` falle.
3. Restaura en una transacción: `BEGIN` al principio y `COMMIT` sólo si `gunzip` leyó el volcado
   completo, y da la restauración por buena sólo si psql imprime la marca final. Con un lock
   trabado espera 30 s y falla; un corte a mitad (Ctrl+C, un error de SQL) no confirma nada.
   Antes del `COMMIT` repone `USAGE` del schema `public` para `PUBLIC`: el `DROP SCHEMA … CASCADE`
   lo deja sin ese permiso, y va después del volcado porque uno tomado sin él trae su propio
   `REVOKE`. Ojo: el `GRANT … TO PUBLIC` también se lo repone a quien se lo había quitado a
   propósito; si tu instancia lo restringe, volvé a quitarlo después de restaurar. No uses `--single-transaction`: ante un corte, psql ve el fin de la entrada y confirma lo que
   recibió, que es una restauración a medias.

Mientras restaura, `psql` imprime `NOTICE: drop cascades to N other objects` y la lista de tablas
del `DROP SCHEMA … CASCADE`: es normal y no es un error. La restauración sólo vale si el bloque
termina con `Base restaurada.`

Si falla antes de restaurar (el backup no sirve, no se pudo guardar el estado actual), el server
queda **frenado** y la base como estaba: el mensaje lo dice. Si falla la restauración misma y no
llega la marca final, el mensaje no puede afirmarlo: lo más probable es que la base esté como
estaba, pero una conexión que se cae justo después del `COMMIT` dejaría la restauración hecha sin
que llegue la confirmación. Se comprueba con la marca de los orígenes de esta unión
(`workspaces.merged_into`, que no depende de que haya habido otra unión antes ni de que los
orígenes tuvieran flows): con `merged_into` lleno sigue unida, vacío se restauró. Si el backup
que usaste es posterior a una unión, se lee al revés.

```bash
dc exec -T postgres psql -U sdlc -d sdlc </dev/null -c "SELECT workspace_id, merged_into FROM workspaces WHERE workspace_id IN ($O)"
```

Con el resultado a la vista, se levanta el server con `dc up -d server` o se reintenta el bloque.
Si la base sí se restauró pero el server no levanta o no queda sano, el bloque lo dice, deja la
base restaurada y sale con código distinto de 0. `levantar` espera el healthcheck del servicio
(`up --wait`), así que no depende del puerto publicado.

El bloque no toca `sdlc.config.yaml` ni `.env.local`: la unión no los modifica, así que no hay
nada que restaurar de ellos. Un secreto agregado al `.env.local` después de la unión sigue ahí
después de volver atrás.

Las líneas de tu camino (`BK` es la ruta del backup; `O` son los orígenes de la unión, para la
comprobación):

**Camino B** (el comando de la unión imprime todo, con las rutas reales):

```bash
D=~/.sdlc/servers/mi-org
BK=$D/backups/{archivo}.sql.gz
O="'equipo-a','equipo-b'"
dc() { docker compose --project-directory "$D" -f "$D/compose.yml" "$@"; }
```

**Camino C** (con el `dc` de INSTALL; `BK` apunta al backup del paso 2, `sdlc-{fecha-hora}.sql.gz`
en `~/.sdlc/backups/mi-org`):

```bash
BK=~/.sdlc/backups/mi-org/sdlc-{fecha-hora}.sql.gz
O="'equipo-a','equipo-b'"
```

**El bloque común** (igual para los dos caminos):

```bash
verificar() { gunzip -t "$1" && gunzip -c "$1" | tail -n 20 | grep -q 'PostgreSQL database dump complete'; }
restaurar() {
  verificar "$BK" || { echo "NO se restauró: $BK está cortado o incompleto. No se tocó nada."; return 1; }
  dc stop server || { echo "NO se restauró: no pude frenar el server. No se tocó la base."; return 1; }
  AV=$(dirname "$BK")/antes-de-volver-$(date +%F-%H%M%S).sql.gz
  (umask 077; dc exec -T postgres pg_dump -U sdlc --lock-wait-timeout=30s sdlc </dev/null | gzip > "$AV")
  verificar "$AV" || { rm -f "$AV"; echo "NO se restauró: no pude guardar el estado actual en $AV (¿hay una sesión trabada?). La base está como estaba y el server frenado: levantalo con dc up -d server, o cerrá la sesión trabada y reintentá."; return 1; }
  (echo "SET lock_timeout = '30s'; BEGIN; DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;"; gunzip -c "$BK" && echo "GRANT USAGE ON SCHEMA public TO PUBLIC; COMMIT; SELECT 'restaurado-ok';") | dc exec -T postgres psql -U sdlc -d sdlc -tA -v ON_ERROR_STOP=1 -q | grep -qx restaurado-ok || { echo "NO se restauró: no llegó la confirmación de la restauración (falló, se cortó o se cayó la conexión). Lo más probable es que la base esté como estaba, pero comprobalo: dc exec -T postgres psql -U sdlc -d sdlc -c \"SELECT workspace_id, merged_into FROM workspaces WHERE workspace_id IN ($O)\" </dev/null; con merged_into lleno en los orígenes sigue unida, vacío se restauró (si el backup que usaste es posterior a una unión, es al revés). El server sigue frenado: levantalo con dc up -d server, o cerrá la sesión trabada y reintentá."; return 1; }
  echo "Base restaurada. El estado anterior quedó en $AV."
}
levantar() {
  dc up -d --wait --wait-timeout 120 server || { echo "La base se restauró, pero el server no levantó o no quedó sano: mirá dc logs server."; return 1; }
  echo "Server levantado y sano."
}
restaurar && levantar
```

**Si te arrepentís de la vuelta atrás.** El `antes-de-volver-{fecha-hora}.sql.gz` es un volcado
completo del estado previo: se restaura con el mismo bloque, apuntando `BK` a ese archivo (en el
camino C no hay nada más que hacer: el bloque no toca la config). En la comprobación del mensaje
de falla, `merged_into` lleno quiere decir que se restauró.

**Qué pasa si el YAML no coincide con la base.** Comprobado en los dos sentidos con un server 0.3.0:
- Volviste atrás (base sin unir) y ya habías sacado los orígenes de `sdlc.config.yaml` (paso 5):
  el server arranca igual y no borra nada. Los orígenes siguen en la base, con sus flows y sus
  miembros; en el log sólo avisa `drift detected — workspace "equipo-a" exists in store but not in
  config`. No hace falta tocar el archivo. Si querés que lo declare otra vez, comparalo con la
  copia del paso 2 (`diff ~/.sdlc/backups/mi-org/sdlc-{fecha-hora}.config.yaml sdlc.config.yaml`)
  y reponé los orígenes que sacaste; después `dc restart server`.
- Te arrepentiste (base unida) con los orígenes todavía en el YAML: el server los ve con la marca de
  unidos, no los recrea y avisa en el log.

El `.env.local` no cambia con la unión ni con la vuelta atrás (en el camino B, tampoco el `.env`
de la instancia).

El CLI, en cambio, conserva sólo los
últimos 5 backups que hace (`sdlc server upgrade` y `workspaces merge` cuentan juntos) y borra los
más viejos del disco: puede borrar el backup de la unión después de cinco operaciones más. Los
`antes-de-volver-*` y los archivos del camino C no están en esa lista y no se borran solos. Si
querés conservar el backup de la unión, copialo afuera (a un directorio 700, como
`~/.sdlc/backups/mi-org`).

**Si cortaste la restauración (Ctrl+C) o se cayó la conexión.** Lo más probable es que no se haya
confirmado nada (comprobalo con el conteo de arriba), pero el
`psql` que corre dentro del contenedor puede quedar vivo con la transacción abierta y el
`DROP SCHEMA` tomado: bloquea a `pg_dump` y a cualquier consulta, y no se cierra solo (el propio
volcado trae `SET idle_in_transaction_session_timeout = 0`). Según dónde llegó el corte, la sesión
figura como `idle in transaction`, como `idle in transaction (aborted)` (si hubo un error antes) o
como `active` con `wait_event` `ClientRead` (en medio de un `COPY … FROM stdin`, donde se va la
mayor parte de una restauración). Con el server frenado, antes de reintentar o de levantarlo,
mirá si hay alguna y cerrala (con el mismo `dc` de cada camino) y después reintentá el bloque:

```bash
dc exec -T postgres psql -U sdlc -d sdlc </dev/null -c "SELECT pid, application_name, state, wait_event, now() - xact_start AS abierta, left(query, 45) AS ultima FROM pg_stat_activity WHERE datname = 'sdlc' AND application_name = 'psql' AND state <> 'idle' AND pid <> pg_backend_pid()"
dc exec -T postgres psql -U sdlc -d sdlc </dev/null -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'sdlc' AND application_name = 'psql' AND state <> 'idle' AND pid <> pg_backend_pid()"
```

La segunda consulta usa el mismo filtro que la primera: cierra las sesiones de `psql` que no están
inactivas, en cualquiera de esos tres estados. No toca las del server (`postgres.js`), la de
`pg_dump` ni la consulta que la cierra; en cambio, si hay otra persona con un `psql` trabajando en
esa base, también la cierra: la primera consulta te muestra qué va a cerrar la segunda. Al cerrarla,
la transacción se deshace y la base queda como estaba. Después reintentá desde el paso que cortaste.

Después, en los repos que ya corrieron `sdlc init --workspace equipo`, revertí ese commit y volvé a
iniciar sesión. La imagen nueva funciona con la base restaurada: las columnas de la migración 0024
ya estaban en el backup, vacías. `sdlc server rollback --restore-db` sólo sirve si la instancia
tiene una versión anterior registrada y además cambia la imagen a esa versión: para deshacer sólo
la unión usá los pasos de arriba.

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
