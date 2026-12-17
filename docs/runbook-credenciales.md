# Runbook: credenciales externas de una instancia (Google, Drive, GitHub, Jira, Notion)

Las credenciales que una instancia necesita de afuera, para los dos caminos de [INSTALL.md](../INSTALL.md):

- **Con el CLI** (camino B): `sdlc server init` las guía y cada una se puede saltear y completar después con `npx @nigav/sdlc server credentials google|drive|github|jira|notion --name {instancia}`.
- **Desde el repo** (camino C): se cargan a mano en `infra/.env.local` y se recrea el server.

Cada credencial tiene abajo un bloque por camino. Lo que se hace en la consola de Google o en GitHub es igual en los dos.

**Con el CLI**, el comando `server credentials`:

- muestra el cambio del `.env` con los secretos tapados (solo los últimos 4 caracteres) y pide confirmación;
- guarda el `.env` (0600), recrea el server y espera a que vuelva healthy;
- pide los secretos sin eco y nunca los muestra completos en pantalla ni en la línea de comandos.

**Desde el repo**, después de editar `infra/.env.local` hay que recrear el server, porque un `restart` no relee el archivo:

```
dc up -d --force-recreate server
```

(`dc` es el atajo de INSTALL.md § C: `docker compose --env-file infra/.env.local -f infra/compose.yml`, más `-f infra/compose.tls.yml` en un servidor con https.)

Vale igual para una instancia local (`http://localhost:{puerto}`) y para una en un servidor (`https://{dominio}`). Lo único que cambia es la URL del redirect del login.

Los nombres coinciden en todos los documentos: las integraciones guardan un `secret_ref` y el valor vive en una variable del `.env`.

| Integración | `kind` | `secret_ref` | Variable en el `.env` |
|---|---|---|---|
| Backlog | `github` | `aws-sm://github-token` | `SECRET_GITHUB_TOKEN` |
| Pull requests | `github` | `aws-sm://github-token` | `SECRET_GITHUB_TOKEN` |
| Documentos | `google-drive` | `aws-sm://gdrive-user` | `SECRET_GDRIVE_USER` |
| Backlog (Jira) | `jira` | `aws-sm://jira-prj` | `SECRET_JIRA_PRJ` |
| Backlog (Notion) | `notion` | `aws-sm://notion-prj` | `SECRET_NOTION_PRJ` |

## 1. Login de las personas (Google OIDC)

Sin esto nadie entra al panel ni conecta un repo. En el camino del CLI, `doctor` lo marca como falla.

1. Ir a [Google Cloud Console → APIs y servicios → Credenciales](https://console.cloud.google.com/apis/credentials).
2. Si el proyecto no tiene pantalla de consentimiento, configurarla. Los scopes son `openid` y `email`, que no son sensibles. El tipo depende de la cuenta:
   - **Una cuenta `@gmail.com`:** *Externo*, en modo de prueba, con tu email como usuario de prueba. Sólo entran los usuarios de prueba.
   - **Un Google Workspace:** *Interno*. Evita la verificación de Google y sólo deja entrar a cuentas de tu organización.
3. Ir a **Crear credenciales → ID de cliente de OAuth**, tipo **Aplicación web**.
4. En **URI de redireccionamiento autorizado**, cargar exactamente `{PUBLIC_URL}/oauth/callback`:
   - local: `http://localhost:3100/oauth/callback` (o el puerto que hayas elegido);
   - servidor: `https://sdlc.example.com/oauth/callback`.

   Tiene que coincidir letra por letra con `PUBLIC_URL`: mismo protocolo, mismo puerto y sin barra final. Si no, Google responde `redirect_uri_mismatch`.
5. Guardar el client id y el client secret.

**Restringir el dominio.** En un Workspace conviene limitar quién puede loguearse a tu dominio, además del consentimiento *Interno*:

- con el YAML (camino C): `auth.allowedEmailDomains: [empresa.com]` en `sdlc.config.yaml`;
- con variables: `ALLOWED_EMAIL_DOMAINS=empresa.com`, separado por comas si son varios, en el `.env`.

Vacío es sin restricción de dominio. El archivo gana sobre la variable si declara el campo.

**Con el CLI:** pegar el client id y el client secret cuando el CLI los pida, o más tarde con `sdlc server credentials google`. Quedan en `GOOGLE_CLIENT_ID` y `GOOGLE_CLIENT_SECRET`. Para el dominio permitido, si la instancia se creó con `--config` (CLI 0.0.5 o mayor), poné `auth.allowedEmailDomains` en el `sdlc.config.yaml` de la instancia y hacé `restart server`; si no, agregá `ALLOWED_EMAIL_DOMAINS=empresa.com` al `.env` de la instancia (`~/.sdlc/servers/{nombre}/.env`) y recrear el server desde esa carpeta: `docker compose --project-directory . -f compose.yml up -d --force-recreate server`. Un `upgrade` posterior conserva esa línea.

**Desde el repo:** en `infra/.env.local`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` y `PUBLIC_URL`, y recrear el server.

Quién puede entrar: los `ADMIN_EMAILS` del `.env` (varios, separados por coma) al panel, y los miembros que se dan de alta en el panel por workspace.

## 2. Documentos en Google Drive ("Mi unidad")

Es para que los PRD, RFC y ADR se publiquen como Google Docs.

- **Scope `drive.file`:** el server solo ve los archivos que él mismo crea, nunca el resto del Drive. Al no ser un scope sensible, la app no necesita verificación de Google y el refresh token no vence a los 7 días.
- **Qué cuenta usar.** La que va a ser dueña de los documentos:
  - para que no dependan de una persona, una cuenta de la empresa creada para esto (por ejemplo `sdlc@empresa.com`);
  - o una **unidad compartida**, con `settings.sharedDriveId` en la integración y una service account en lugar de este login.

1. En la misma consola, crear **otro** ID de cliente de OAuth, esta vez de tipo **App de escritorio**. No hace falta registrar un redirect.
2. Obtener la credencial `authorized_user` (con su refresh token) iniciando sesión con la cuenta dueña de los documentos.
3. Dejarla en `SECRET_GDRIVE_USER`.
4. En el panel, crear la integración de doc store del workspace: tipo `google-drive`, `secret_ref: aws-sm://gdrive-user` y `settings.rootFolderId`. Con `drive.file` el valor es `root` o una carpeta creada por el server: no se puede apuntar a una carpeta hecha a mano.

**Con el CLI.** Pegar el client id y el client secret cuando el CLI los pida:

- esos dos valores no se guardan, se usan solo para el login;
- viajan al contenedor por el entorno del proceso (`-e VAR` sin valor), nunca en la línea de comandos;
- el CLI corre dentro de la imagen `node dist/scripts/google-drive-auth.js -` con el puerto `127.0.0.1:8765` publicado: abrir la URL que imprime e iniciar sesión con la cuenta dueña;
- la credencial queda en `SECRET_GDRIVE_USER`.

Si el puerto 8765 está ocupado, el paso falla y se saltea: liberalo y corré `sdlc server credentials drive`.

**Desde el repo.** Hay dos formas de correr el script. La salida va a stdout cuando el argumento es `-`.

- **Con pnpm en tu máquina**, en la raíz del repo:

  ```
  GOOGLE_DRIVE_CLIENT_ID=... GOOGLE_DRIVE_CLIENT_SECRET=... pnpm --filter @sdlc/server drive:auth -
  ```

- **Dentro de la imagen, sin pnpm.** El puerto del redirect tiene que ser fijo y estar publicado, porque el navegador corre en el host. El client id y el secret se pasan por el entorno, nunca en la línea de comandos:

  ```
  export GOOGLE_DRIVE_CLIENT_ID=... GOOGLE_DRIVE_CLIENT_SECRET=...
  dc run --rm --no-deps -p 127.0.0.1:8765:8765 -e DRIVE_AUTH_PORT=8765 -e DRIVE_AUTH_HOST=0.0.0.0 \
    -e GOOGLE_DRIVE_CLIENT_ID -e GOOGLE_DRIVE_CLIENT_SECRET \
    server node dist/scripts/google-drive-auth.js -
  unset GOOGLE_DRIVE_CLIENT_ID GOOGLE_DRIVE_CLIENT_SECRET
  ```

- **En un servidor remoto,** el navegador está en tu máquina: abrí un túnel desde ella antes de iniciar sesión, con el puerto 8765 y la URL que imprime el script:

  ```
  ssh -L 8765:127.0.0.1:8765 usuario@servidor
  ```

La credencial que imprime el script va a `infra/.env.local` en **una sola línea y entre comillas simples**, y después se recrea el server:

```
SECRET_GDRIVE_USER='{"type":"authorized_user","client_id":"...","client_secret":"...","refresh_token":"..."}'
```

## 3. GitHub (issues y pull requests)

Es para que el backlog se cree como issues y para firmar QA y reviews en los PR.

1. Ir a [github.com/settings/personal-access-tokens/new](https://github.com/settings/personal-access-tokens/new) y crear un token **fine-grained**.
2. En **Resource owner**, elegir **la organización** dueña de los repos (no tu usuario personal), para que el token no dependa de una persona. Si la organización exige aprobar los tokens, un owner tiene que aprobarlo.
3. En **Repository access**, elegir *Only select repositories* y marcar solo los repos de los proyectos de esta instancia. En una instancia por cliente, solo los de ese cliente.
4. En **Permissions → Repository**, darle lo mínimo:
   - **Issues:** Read and write;
   - **Pull requests:** Read and write: las firmas propias etiquetan y comentan los PR, así que con solo lectura no alcanza;
   - **Contents:** Read: el review lee `REVIEW.md`, `CLAUDE.md` y `AGENTS.md` de la branch base. Sin este permiso el review sigue con las instrucciones del catálogo y deja un aviso;
   - **Metadata:** Read (viene solo).

   Pull requests en *Read and write* también cubre que el review comente líneas y resuelva hilos. Con Azure DevOps Repos, el PAT lleva **Code (Read)** y **Pull Request Threads (Read & write)**.
5. Ponerle vencimiento y anotarlo en un calendario: cuando vence, el backlog y las firmas dejan de andar. Renovarlo antes, creando un token nuevo con los mismos permisos.
6. En el panel, crear las integraciones del workspace:
   - `task_system` de tipo `github` con `secret_ref: aws-sm://github-token`;
   - `pr_provider` de tipo `github`, con el mismo secret.

**Con el CLI.** Pegar el token cuando el CLI lo pida, o al renovarlo con `sdlc server credentials github`:

- el CLI lo valida con `GET https://api.github.com/user` y muestra la cuenta;
- si GitHub responde 401, no lo guarda;
- queda en `SECRET_GITHUB_TOKEN`.

**Desde el repo.** `SECRET_GITHUB_TOKEN=...` en `infra/.env.local` y recrear el server. Para renovar, reemplazar el valor y recrear.

## 4. Jira (sólo lectura)

Es para que un workspace lea tickets existentes de Jira Cloud (el ancla de una historia de usuario, sus subtareas o links y sus Components). **La integración sólo lee**: no mueve estados ni crea tickets. Comentar en el ticket (`qa_comment`) es opcional.

1. Crear en Jira un **usuario de servicio** (por ejemplo `sdlc-bot@empresa.com`), que no dependa de una persona. Una instancia por cliente, un usuario por cliente.
2. Darle acceso al proyecto con lo mínimo: el permiso **Browse projects**. Sólo si vas a usar `qa_comment`, sumar **Add comments**. No hace falta ningún permiso de escritura más (crear, editar o transicionar tickets).
3. Con ese usuario, entrar a [id.atlassian.com/manage-profile/security/api-tokens](https://id.atlassian.com/manage-profile/security/api-tokens) y crear un **API token** (con vencimiento). Copiarlo: Atlassian lo muestra una sola vez.
4. Anotar el vencimiento en un calendario: cuando vence, la lectura de tickets deja de andar. Renovarlo antes, con un token nuevo del mismo usuario.
5. En el panel, crear la integración del workspace: `task_system` de tipo `jira` con `secret_ref: aws-sm://jira-prj` y los `settings` de la tabla de abajo (el ejemplo completo está en [infra/integrations.example.json](../infra/integrations.example.json)).

**Con el CLI** (camino B):

```
npx @nigav/sdlc server credentials jira --name {instancia}
```

Pide el sitio, la clave del proyecto, el email, el workspace y el API token (sin eco). Antes de guardar valida el token (`GET /rest/api/3/myself`), que el proyecto se vea y los permisos del usuario. Si tiene permisos de escritura que la integración no usa, avisa (no bloquea) y recomienda un usuario con sólo *Browse projects*. Si Jira responde 401, no guarda nada. Escribe `SECRET_JIRA_{WORKSPACE}` con `email:token` y muestra el `secret_ref` a usar. Sin preguntas: `--site`, `--project`, `--email`, `--workspace` y el token por `--token-stdin`.

**Desde el repo** (camino C): `SECRET_JIRA_PRJ='sdlc-bot@empresa.com:ATATT…'` en `infra/.env.local` (una línea, entre comillas simples) y recrear el server. Para renovar, reemplazar el token y recrear.

### Settings de Jira

| Campo | Qué es | Default |
|---|---|---|
| `site` | El host de Jira Cloud, sin esquema ni path (`empresa.atlassian.net`) | obligatorio |
| `project_key` | La clave del proyecto, en mayúsculas (`PRJ`) | obligatorio |
| `component_map` | Cada Component de Jira → `{ repo, base_branch }` (y opcional `kind`). Obligatorio con origen `ticket` | — |
| `component_field` | Campo de Jira que guarda el Component: `components` (el estándar) o un campo custom, `customfield_` y dígitos (`customfield_10334`). Lee opción única o múltiple, texto y el campo Team de Atlassian; vacío cuenta como sin Component | `components` |
| `capabilities` | `["read"]` o `["read", "comment"]` | `["read"]` |
| `children` | `subtasks` (leer subtareas) y `link_types` (tipos de link que cuentan como trabajo) | `true`, `["Relates", "Blocks"]` |
| `blocked_by_link` | Tipo y etiqueta del link de bloqueo | `Blocks`, `is blocked by` |
| `spec` | Encabezados que delimitan el alcance (`scope_headings`) y los criterios (`criteria_headings`), y el marcador de puntos abiertos (`pending_marker`) | encabezados y marcador por defecto |
| `qa_comment` | Deja el resultado del QA como comentario del ticket; exige `comment` en `capabilities` | `false` |

## 5. Notion (lectura y escritura)

Es para que un workspace use una base de Notion como backlog: crea épicas e historias, las mueve de estado, comenta, y puede arrancar un flow desde una página ancla (`start_flow` con `external_ref`). A diferencia de Jira, **la integración escribe**.

**Crear la integración**

1. Entrar a [notion.so/profile/integrations](https://www.notion.so/profile/integrations) (redirige a *Connections* en `app.notion.com/developers/connections`) → **+ New connection**. Poner el *Connection name*, elegir *Authentication method* **API token** y *Create connection*.
2. En la conexión, pestaña *Configuration*: copiar el token del campo **API token** con el botón de copiar. Al final de esa pestaña están las capabilities:
   - **Content**: *Read content*, *Update content* e *Insert content*.
   - **Comments**: *Read comments* e *Insert comments*. Sin ellas, leer o crear comentarios da `403 restricted_resource` (`doctor` e `integrations check` lo avisan). Si no querés comentarios, sacá `comment` de `capabilities`.
   - **User capabilities**: *No user information*. No hace falta más: con eso el token valida igual (se probó contra Notion real con `GET /v1/users/me`).
3. Compartir con la conexión **sólo la base del backlog**: en la conexión, pestaña *Content access* → **Edit access** → marcar la base → **Save**. La conexión sólo ve lo que se le comparte; no compartas el workspace entero. (Desde la página de la base también hay un menú para agregar conexiones, pero el nombre exacto cambia entre versiones de Notion: el camino verificado es el de la conexión.)
4. Copiar el id de la fuente de datos: en la base, el ícono de ajustes de la vista (*Settings*) → **Manage data sources** → **⋯** junto a la fuente → **Copy data source ID**. No es el id de la URL de la base (ese es el de la base, no el de la fuente de datos): contra Notion real, con el id de la URL la API responde 404 aunque la base esté compartida, y `credentials notion` dice que la base no está compartida.

**La base y sus propiedades**

Notion no se crea desde sdlc-mcp: se valida. La base necesita estas propiedades (los nombres por default se cambian con `settings.properties`):

| Propiedad | Tipo | Para qué |
|---|---|---|
| `Name` | título | Título del ítem |
| `Tipo` | select | `Épica`, `Historia` o `Subtarea` (cambian con `type_values`) |
| `Estado` | status | Estado del ítem; tiene que tener una opción por cada estado de sdlc que uses, incluida la de descartada (ver [Componente y estados](#componente-y-estados-en-notion)) |
| `Padre` | relation a la misma base | Épica de la historia, historia de la subtarea |
| `Componente` | select | Componente del ítem: se completa al crear cada historia, y con origen `ticket` se resuelve a un repo con `component_map` |
| `Bloqueado por` | relation a la misma base | Bloqueos entre ítems |
| `Etiquetas` | multi-select | Etiquetas y marcas del server |
| (opcional) estimación | number | Se activa con `settings.properties.estimate` |

**Con el CLI** (camino B):

```
npx @nigav/sdlc server credentials notion --name {instancia} --workspace {workspace} --data-source {id-de-la-base}
```

Pide el token sin eco (o `--token-stdin`). Lo valida con `GET /v1/users/me` y, si pasás `--data-source`, confirma con `GET /v1/data_sources/{id}` que la base está compartida con la integración. Si Notion responde 401, dice que rechazó el token y no guarda nada; si la base no está compartida (404), lo avisa y tampoco guarda. Escribe `SECRET_NOTION_{WORKSPACE}`, recrea el server y muestra el `secret_ref` a usar. Sin preguntas: `--workspace`, `--data-source` y el token por `--token-stdin`.

**Desde el repo** (camino C): `SECRET_NOTION_PRJ=ntn_…` en `infra/.env.local` y recrear el server. Para renovar, reemplazar el token y recrear.

**Después**: crear en el panel la integración del workspace (`task_system` de tipo `notion`, `secret_ref: aws-sm://notion-prj` y los settings de abajo; ejemplo completo en [infra/integrations.example.json](../infra/integrations.example.json)), y verificar con `sdlc server doctor` y `sdlc server integrations check {workspace}`.

### Settings de Notion

| Campo | Qué es | Default |
|---|---|---|
| `data_source_id` | Id de la base (32 hex o UUID) | obligatorio |
| `properties` | Nombre de cada propiedad: `title`, `type`, `status`, `parent`, `component`, `blocked_by`, `labels` y opcional `estimate` | `Name`, `Tipo`, `Estado`, `Padre`, `Componente`, `Bloqueado por`, `Etiquetas` |
| `type_values` | Valor de `Tipo` para `epic`, `story` y `subtask` | `Épica`, `Historia`, `Subtarea` |
| `state_map` | Estado de sdlc → opción de la propiedad de estado (si no está, se usa el nombre tal cual). La opción tiene que existir en la base: no se crea. El server usa `Active`, `Resolved`, `Closed` y `Removed` (descartada) | `{}` |
| `capabilities` | Subconjunto de `read`, `create`, `transition`, `comment`; tiene que incluir `read` | las cuatro |
| `component_map` | Valor de `Componente` → `{ repo, base_branch }`. Obligatorio con origen `ticket`; al crear historias, la clave cuyo repo coincide es la que se completa | — |
| `children`, `blocked_by_link`, `spec`, `qa_comment` | Los mismos que en Jira ([tabla](#settings-de-jira)); con Notion `blocked_by_link` es `Bloqueado por`, `is blocked by` | ver Jira |

### Componente y estados en Notion

**Componente.** Cada historia que el server crea en Notion lleva su componente (el repo donde se implementa) en la propiedad `Componente`. El valor es la clave de `component_map` cuyo repo coincide con el de la historia. Si dos claves apuntan al mismo repo, gana la que tiene el nombre del componente y, si ninguna lo tiene, la primera del mapa. Un nombre sin ninguna coincidencia en `component_map` se escribe tal cual y **agrega una opción nueva al select** `Componente`: si no la querías, sumá el componente a `component_map` y borrá la opción de más desde Notion. Las épicas y las subtareas no llevan componente.

**Estados.** El server mueve las historias con cuatro estados y `state_map` los traduce a opciones de la propiedad `Estado`:

| Estado de sdlc | Cuándo | Ejemplo de opción |
|---|---|---|
| `Active` | Reclamada | `En curso` |
| `Resolved` | En revisión | `En revisión` |
| `Closed` | QA aprobado | `Hecho` |
| `Removed` | Descartada | `Descartada` |

Todas las opciones que nombra `state_map` tienen que existir en la propiedad `Estado`, incluida la de descartada: la API de Notion no crea opciones de estado y, sin ella, `discard_story` falla con "La base de Notion no tiene la opción de estado". Las historias nuevas entran con el estado inicial de la base, que sdlc no mueve. `sdlc server integrations check {workspace}` avisa cuáles faltan. Para agregarlas desde la interfaz:

1. Abrí la base y hacé clic en el título de la columna `Estado`.
2. **Editar propiedad**.
3. En el grupo que corresponde (*Not started*, *In progress* o *Complete*) apretá **+** y escribí el nombre de la opción.
4. No renombres una opción que ya existe: renombrarla cambia todas las filas que la usan. Si querés otro nombre, agregá una nueva y apuntá `state_map` a ella.

`sdlc server integrations validate` rechaza las claves que el esquema no conoce (por ejemplo `properties.statuss`) **sólo en Notion**: en Jira y en los demás, una clave desconocida se ignora sin avisar.

**Comentarios.** En Notion un marcador de anotación (QA, review) edita el último comentario con ese marcador (`PATCH /v1/comments/{id}`): con el mismo texto no hace nada. Sólo si Notion rechaza el edit (400/403/404/405) agrega otro comentario, y vale el último.

## Cómo se resuelven los `secret_ref`

Con `SECRETS_BACKEND=env`, el que usan los dos caminos, el server lee `aws-sm://{nombre}` de la variable `SECRET_{NOMBRE}` del `.env`: mayúsculas, y cualquier otro carácter se convierte en `_`. Por ejemplo, `aws-sm://gdrive-user` se lee de `SECRET_GDRIVE_USER` y `aws-sm://github-token` de `SECRET_GITHUB_TOKEN`, `aws-sm://jira-prj` de `SECRET_JIRA_PRJ` y `aws-sm://notion-prj` de `SECRET_NOTION_PRJ`. Los valores nunca pasan por la base de datos.

Si una integración falla con `Env var SECRET_… not set`, falta la variable en el `.env` o no se recreó el server después de agregarla.

Con `SECRETS_BACKEND=aws` (el deploy en AWS) los `secret_ref` se leen de Secrets Manager: ver [runbook-deploy-prod.md](runbook-deploy-prod.md).

## Rotar o revocar

| Credencial | Rotar | Revocar |
|---|---|---|
| Google (login) | nuevo secret en la consola y después `sdlc server credentials google` (CLI) o editar `GOOGLE_CLIENT_SECRET` y recrear (repo) | borrar el client en la consola |
| Drive | `sdlc server credentials drive` (genera un refresh token nuevo) o repetir el script y reemplazar `SECRET_GDRIVE_USER` | [myaccount.google.com/permissions](https://myaccount.google.com/permissions) → quitar el acceso de la app |
| GitHub | token nuevo y después `sdlc server credentials github` o reemplazar `SECRET_GITHUB_TOKEN` | borrar el token en GitHub |
| Jira | API token nuevo del usuario de servicio y después `sdlc server credentials jira` o reemplazar `SECRET_JIRA_{WORKSPACE}` | revocar el token en [id.atlassian.com](https://id.atlassian.com/manage-profile/security/api-tokens) o quitarle el acceso al proyecto al usuario |
| Notion | token nuevo (*Configuration → API token* de la integración) y después `sdlc server credentials notion` o reemplazar `SECRET_NOTION_{WORKSPACE}` | borrar la integración en Notion o quitarle la conexión a la base |
| `OAUTH_SIGNING_SECRET` / `ADMIN_SESSION_SECRET` | editar el `.env` y recrear el server | — |

Rotar `OAUTH_SIGNING_SECRET` o `ADMIN_SESSION_SECRET` invalida todos los tokens MCP y todas las sesiones: las personas tienen que volver a hacer `sdlc login`.

## Verificar

Con el CLI:

```
npx @nigav/sdlc server doctor --name {instancia}
```

En el chequeo `configuración`:

- **Sin login:** es una falla.
- **Sin doc store o sin PRs:** son advertencias, porque se configuran en el panel por workspace.

Con Jira configurado, `sdlc server doctor` revisa por workspace que el `secret_ref` tenga su variable en el `.env`, que Jira responda y el token vea el proyecto, y avisa si el token tiene permisos de escritura de más. `sdlc server integrations check {workspace}` prueba cada adapter (Jira lee el proyecto, cada repo de `component_map` existe y cada destino de documentos publica y borra un archivo de prueba).

Con Notion configurado, `doctor` suma tres líneas por workspace: `notion responde` (el token vale), `notion base` (la base está compartida con la integración) y `notion propiedades` (existen con su tipo). `integrations check` además revisa las opciones de `state_map` y los permisos de comentarios.

Desde el repo no hay `doctor` de servidor: mirar `curl -s {PUBLIC_URL}/health`, el log `effective config resolved` (`dc logs server`) y entrar al panel con un email de `ADMIN_EMAILS`.
