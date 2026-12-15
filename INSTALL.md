# Instalar sdlc-mcp

Qué es y para qué sirve: [README.md](README.md). Esta guía es sólo cómo ponerlo en marcha.

## Qué hace falta

|                                                                                                                     | Para qué                                                         | ¿Obligatorio?        |
| ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | -------------------- |
| Node 20+ (y pnpm 9+ sólo para los caminos A y C). ¿No lo tenés? [Instalar Node.js](#instalar-nodejs-si-no-lo-tenés) | Correr el CLI, o buildear y correr el server desde el repo       | Sí                   |
| Docker                                                                                                              | Postgres y la instancia propia (caminos B, C y D)                | Para uso real        |
| Un proveedor OIDC (Google, Entra ID, Okta, Auth0, Keycloak…)                                                        | Login al panel y de los clientes MCP                             | Para uso real        |
| Cuenta en tu backlog, tu repo de PRs y tu doc store                                                                 | Que el server escriba historias, comentarios en PRs y documentos | Para cerrar el ciclo |
| Claude Code (u otro cliente MCP)                                                                                    | El agente que trabaja en cada fase                               | Sí, para usarlo      |

## Instalar Node.js (si no lo tenés)

Primero fijate si ya está. En una terminal:

```bash
node -v
```

Si responde `v20` o más (por ejemplo `v22.1.0`), seguí con [Elegí tu camino](#elegí-tu-camino). Si dice
`command not found`, o te da un número menor a 20, instalalo con alguna de estas opciones.
Alcanza con una: buscá tu sistema.

### macOS

- **Homebrew** (si ya lo usás): `brew install node`.
- **Un gestor de versiones**, para cambiar de versión sin pelearte con el sistema: [fnm](https://github.com/Schniz/fnm#installation) o [nvm](https://github.com/nvm-sh/nvm#installing-and-updating). Cada README trae el comando de instalación vigente.
- **El instalador** de [nodejs.org/download](https://nodejs.org/en/download): lo bajás y lo abrís.

### Linux

**Ojo con `apt install nodejs`.** En varias distribuciones el paquete del sistema trae una
versión de Node vieja, que puede quedar por debajo de 20. No hay un número que valga para
todas: instalá y mirá con `node -v`.

La opción más segura es un gestor de versiones por usuario, que **no pide `sudo`** y no toca el
sistema: [nvm](https://github.com/nvm-sh/nvm#installing-and-updating) o
[fnm](https://github.com/Schniz/fnm#installation). El comando de instalación cambia con cada
versión, así que copialo del README de la herramienta y no de acá. Después, abrí una terminal
nueva y elegí la versión LTS (la de soporte largo):

```bash
nvm install --lts     # con nvm
nvm use --lts
```

Los paquetes de la distribución sirven sólo si, después de instalarlos, `node -v` da 20 o más:

- Fedora y familia RHEL: `sudo dnf install nodejs`.
- Arch: `sudo pacman -S nodejs npm`.
- Debian y Ubuntu: si el `nodejs` de la distribución es viejo, usá un gestor de versiones o el repositorio de [NodeSource](https://github.com/nodesource/distributions). Seguí las instrucciones de ese repositorio.

### Windows

- **winget** (si lo tenés), en PowerShell: `winget install OpenJS.NodeJS.LTS`.
- **El instalador `.msi`** de [nodejs.org/download](https://nodejs.org/en/download): lo bajás y lo abrís.
- **Varias versiones:** [nvm-windows](https://github.com/coreybutler/nvm-windows). Es un proyecto distinto de nvm. Seguí su documentación.

**Esta guía asume un shell tipo bash.** Los comandos usan funciones de shell (`dc() { … }`),
`$(…)` y rutas con `/`, que PowerShell no entiende. Node corre en Windows sin problema, pero
para los caminos que levantan el server (B y C) conviene usar
[WSL 2 con Ubuntu](https://learn.microsoft.com/en-us/windows/wsl/install) (`wsl --install` en
PowerShell como administrador) e instalar Node **adentro de WSL**, con las instrucciones de
Linux de arriba. No probamos esos caminos en PowerShell y no prometemos que anden. El CLI sí
tiene en cuenta Windows en algunos detalles (por ejemplo, dónde buscar la configuración
administrada de Claude Code), pero su README no declara soporte nativo completo.

### Comprobar que quedó bien

Cerrá la terminal y abrí una nueva: si no, el `PATH` no se actualiza y `node` sigue sin aparecer.
Después:

```bash
node -v     # v20 o más
npx -v      # npx viene con Node
```

**pnpm** sólo hace falta para los caminos A y C (el B y el E usan `npx`). Se activa con
Corepack, que viene con Node de la 20 a la 24 (de la 25 en adelante ya no lo incluye):

```bash
corepack enable
pnpm -v     # el repo pide pnpm 9 o más
```

Si `corepack` no existe en tu versión de Node, instalalo con `npm install -g corepack`, o instalá pnpm
directo con `npm install -g pnpm`.

## Elegí tu camino

| Camino                                                                                         | Para qué                                                                                   |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| [A. Probar](#a-probar-sin-configurar-nada)                                                     | Ver un flow andar, sin base ni login                                                       |
| **[B. Instancia propia con el CLI (recomendado)](#b-instancia-propia-con-el-cli-recomendado)** | En tu máquina o en un servidor con dominio, con imágenes publicadas y credenciales guiadas |
| [C. Instancia desde el repo](#c-instancia-propia-desde-el-repo)                                | Buildear desde el código: para desarrollar sdlc-mcp o correr cambios que no se publicaron  |
| [D. Producción en AWS](#d-producción-en-aws)                                                   | Un deploy compartido con TLS y Secrets Manager                                             |
| [E. Habilitar un repo](#e-habilitar-un-repo-con-el-cli)                                        | Hacer obligatorio el ciclo en un repo, con el gate                                         |

Si vas a poner en marcha la instancia de una empresa, empezá por **B**. Los caminos B, C y D
crean el server; **E** conecta un repo a un server que ya anda.

## A. Probar sin configurar nada

Sin `DATABASE_URL` el server guarda todo en memoria y se pierde al reiniciar.

Por stdio y sin `DATABASE_URL`, la aprobación del backlog (`BACKLOG_APPROVAL_REQUIRED`) y las
aprobaciones de fase (`APPROVALS_REQUIRED`) quedan apagadas si no definís la variable: no hay quién
sirva el link `/approve`. Con `DATABASE_URL` o con la variable definida rige como por HTTP. En un
flow de origen ticket el borrador aprobado se exige siempre, así que el flag no lo apaga.

```bash
pnpm install
cp apps/server/.env.example apps/server/.env
pnpm local                       # build + server en http://localhost:3000
./examples/01-prd-rfc/run.sh     # un flow PRD → RFC de punta a punta, con su historial
```

El script levanta su propio server en el puerto 3030 si no hay nada escuchando ahí.

Este modo no cierra el ciclo: sin base no hay integraciones, así que QA y review se
rechazan. Hasta dónde llega: [docs/CONNECTING_CLIENTS.md § A.0](docs/CONNECTING_CLIENTS.md#a0-hasta-dónde-llega-el-modo-local).

## B. Instancia propia con el CLI (recomendado)

Para quien quiere usar sdlc-mcp, en su máquina o en un servidor con dominio, sin clonar el
repo. El CLI genera la instancia (Postgres, server, diagramas y, con https, Caddy) con las
imágenes publicadas en GHCR, aplica las migraciones y te guía por las credenciales.

```bash
# en tu máquina
npx @nigav/sdlc server init --name mi-org --public-url http://localhost:3100

# en un servidor con dominio
npx @nigav/sdlc server init --name mi-org --public-url https://sdlc.example.com
```

- Con `https://` suma Caddy y saca el certificado solo (Let's Encrypt): el DNS del dominio
  tiene que apuntar al servidor y los puertos 80 y 443 estar abiertos al mundo.
- Cada credencial se puede cargar después con `sdlc server credentials google|drive|github|jira|notion`. Jira (sólo lectura) valida el token contra el sitio antes de guardar `SECRET_JIRA_{WORKSPACE}` y muestra el `secret_ref` a usar (por ejemplo `aws-sm://jira-prj`); sin preguntas: `--site`, `--project`, `--email`, `--workspace` y `--token-stdin`. Notion valida el token (y que la base esté compartida si pasás `--data-source`) antes de guardar `SECRET_NOTION_{WORKSPACE}`; sin preguntas: `--workspace`, `--data-source` y `--token-stdin`.
- La configuración de integraciones de los workspaces se carga con
  `sdlc server integrations validate|apply|export|check` (CLI 0.1.0 o mayor), que corre dentro
  del contenedor del server y acepta el mismo archivo que `seed:integrations`
  ([infra/integrations.example.json](infra/integrations.example.json)). `apply` muestra el
  diff, pide confirmación y guarda un respaldo en la instancia; ver
  [Integraciones por workspace](#integraciones-por-workspace). Sólo escribe los workspaces con
  cambios y registra el evento de log `integrations.applied`. El CLI y la imagen del server
  deben ir juntos (`sdlc server upgrade`): `apply` decide por el código de salida del script
  del server.
- La operación se hace con `sdlc server upgrade`, `sdlc server rollback` y
  `sdlc server doctor`.
- Por defecto, los admins van en `ADMIN_EMAILS` (`--admin`, separados por coma) y los
  workspaces se crean en el panel (`/admin`, con id y nombre). Los groups no se pueden crear
  desde ahí.
- Si preferís declarar workspaces, groups y dominios permitidos en un archivo, pasá
  `--config ./sdlc.config.yaml` (CLI 0.0.5 o mayor): el server los crea al arrancar. Ver
  [docs/runbook-organizacion.md](docs/runbook-organizacion.md).

Paso a paso, flags y operación: [docs/runbook-server-docker.md](docs/runbook-server-docker.md).
Cómo sacar las credenciales de Google, Drive, GitHub, Jira y Notion: [docs/runbook-credenciales.md](docs/runbook-credenciales.md).

## C. Instancia propia desde el repo

Para desarrollar sdlc-mcp o correr cambios que todavía no se publicaron como imagen. Si
sólo querés usarlo, es más corto el [camino B](#b-instancia-propia-con-el-cli-recomendado).

Server + Postgres con `infra/compose.yml`, una imagen buildeada del repo y la config en
archivos que no se versionan.

> **Sin el override de https, este camino es sólo para tu máquina.** Fuera de `localhost`
> Google rechaza el login sin https, el server queda publicado en todas las interfaces y
> nada vuelve solo después de reiniciar el host. En un servidor, seguí además
> [En un servidor con dominio: https](#en-un-servidor-con-dominio-https).

**1. Configuración**

```bash
cp infra/env.local.example infra/.env.local      # puertos, PUBLIC_URL, OIDC, secretos
cp sdlc.config.example.yaml sdlc.config.yaml     # tu organización (ver más abajo)
```

> **Editá `sdlc.config.yaml` antes del primer `up`.** El ejemplo trae `adminEmails:
[admin@example.com]` y los workspaces `backend`, `frontend` y `app`: si los dejás, nadie real entra
> al panel (el archivo gana sobre `ADMIN_EMAILS`) y los workspaces de ejemplo quedan
> para siempre en la base. Poné tus `adminEmails` y tus workspaces; el formato está en
> [Configurar la organización](#configurar-la-organización-sdlcconfigyaml).

En `infra/.env.local`:

- `COMPOSE_PROJECT_NAME` separa contenedores, red y volumen de otras instancias.
- `SDLC_PORT` es el puerto del server en el host; `SDLC_PG_BIND` el de Postgres. **Dejá
  `SDLC_PG_BIND` en `127.0.0.1`**: sin la variable, el compose publica Postgres en todas las
  interfaces del host.
- `PUBLIC_URL` tiene que coincidir con el redirect URI registrado en tu proveedor:
  `<PUBLIC_URL>/oauth/callback`.
- `OAUTH_SIGNING_SECRET` y `ADMIN_SESSION_SECRET`: `openssl rand -hex 32`. No los rotes sin
  avisar: invalidan todos los tokens y sesiones.
- `ADMIN_EMAILS`: quiénes entran al panel `/admin`, separados por coma y en una línea, sin
  comillas: `ADMIN_EMAILS=ana@empresa.com,beto@empresa.com`. **Sin admins nadie puede
  entrar al panel**, y sin el panel no hay quien dé de alta a las demás personas. Si tu
  `sdlc.config.yaml` declara `adminEmails`, el archivo gana y esta variable se ignora: por
  eso hay que editar el archivo copiado (o borrarle esa línea) antes del primer `up`.
- `POSTGRES_PASSWORD` (opcional): la contraseña de Postgres. **Si no la definís es `sdlc`**,
  igual para todo el que lea este repo: está bien en tu máquina y no en un servidor. Ver
  [la contraseña de Postgres](#la-contraseña-de-postgres) antes del primer `up`.

> **No borres `SDLC_CONFIG_FILE`.** Sin esa línea el compose monta
> `sdlc.config.example.yaml` y, al arrancar con Postgres, el server crea en la base los
> workspaces de ejemplo (`backend`, `frontend`, `app`). **Nunca los borra**: quedan para siempre y
> hay que sacarlos a mano de la base ([cómo](docs/runbook-organizacion.md#sacar-un-workspace-vacío)). Para detectarlo, mirá el log
> `dc logs server | grep "effective config resolved"` (dice de dónde salió cada valor) o
> los workspaces en el panel.

**2. Levantar**

En un servidor **no uses este bloque**: definí `dc` con los dos archivos como se explica en
[En un servidor con dominio: https](#en-un-servidor-con-dominio-https) y recién ahí corré
`build`, `migrate` y `up`; si no, queda todo levantado sin Caddy. El `build` de la imagen
tarda unos 6 minutos en una VM de 2 vCPU y 4 GB (no se probó con menos).

```bash
dc() { docker compose --env-file infra/.env.local -f infra/compose.yml "$@"; }
dc build
dc --profile migrate run --rm migrate
dc up -d
curl -s localhost:3000/health          # → "store":"postgres"
```

Las integraciones de los workspaces se cargan con `pnpm --filter @sdlc/server seed:integrations
<archivo.json>` o con `sdlc server integrations apply <archivo.json>`: aceptan el mismo archivo
([infra/integrations.example.json](infra/integrations.example.json)) y dejan la misma
configuración, porque `seed:integrations` corre el mismo script que el CLI.

### En un servidor con dominio: https

Hace falta un dominio cuyo DNS (registro A o AAAA) apunte al servidor y los puertos 80 y
443 abiertos al mundo: Let's Encrypt valida por el 80. Para probar sin dominio propio, un
nombre `<ip-con-guiones>.sslip.io` (p. ej. `34-68-28-39.sslip.io` para 34.68.28.39) resuelve
a la IP del servidor y Let's Encrypt lo acepta; si tu equipo no lo resuelve (caché de DNS
del proveedor), probá con otro DNS (1.1.1.1 u 8.8.8.8): el servidor no tiene el problema.

Agregá estas variables a `infra/.env.local`, **antes del primer `up`**:

```bash
PUBLIC_URL=https://sdlc.example.com
SDLC_DOMAIN=sdlc.example.com          # el host de PUBLIC_URL
SDLC_TLS_EMAIL=infra@example.com      # contacto de Let's Encrypt
SDLC_PORT=127.0.0.1:3000              # el server sólo en loopback; desde afuera se entra por Caddy
POSTGRES_PASSWORD=...                 # openssl rand -hex 24
```

En un servidor `POSTGRES_PASSWORD` no es opcional: Postgres la toma al crear el volumen y
sin ella queda la `sdlc` del repo (más en [La contraseña de Postgres](#la-contraseña-de-postgres)).
Y revisá que `sdlc.config.yaml` ya tenga tus `adminEmails` y workspaces (paso 1).

`SDLC_PORT` funciona así porque el compose publica `${SDLC_PORT}:3000`: con ese valor queda
`127.0.0.1:3000:3000`. El redirect URI de Google pasa a ser `https://sdlc.example.com/oauth/callback`.

Y usá los dos archivos en el atajo `dc`, **desde el `build`**: `infra/compose.tls.yml` suma
Caddy (que saca y renueva el certificado) y `restart: unless-stopped` en Postgres, server y
diagramas, para que vuelvan solos después de reiniciar el host.

```bash
dc() { docker compose --env-file infra/.env.local -f infra/compose.yml -f infra/compose.tls.yml "$@"; }
dc build                               # unos 6 minutos en una VM de 2 vCPU y 4 GB
dc --profile migrate run --rm migrate
dc up -d
curl -s https://sdlc.example.com/health    # → "store":"postgres"
```

Si falta `SDLC_DOMAIN` o `SDLC_TLS_EMAIL`, compose se niega a arrancar y dice cuál y en qué
archivo. Si el certificado no sale, `dc logs caddy` dice por qué: casi siempre es el DNS que
todavía no apunta al servidor o el puerto 80 cerrado.

**Cada vez que edites `infra/.env.local` con el server andando, recrealo:**
`dc up -d --force-recreate server`. Un `dc restart server` no relee el archivo y el cambio
parece no hacer nada.

### La contraseña de Postgres

Postgres toma `POSTGRES_PASSWORD` **sólo cuando crea el volumen**, en el primer `up`.
Definila en `infra/.env.local` antes de ese momento, con algo como `openssl rand -hex 24`
(un hex no rompe la URL de conexión).

Si la instancia ya existe con la contraseña `sdlc`, cambiar la variable no alcanza: el
server dejaría de poder conectarse. Primero cambiala en la base y después en el archivo:

```bash
dc exec postgres psql -U sdlc -d sdlc -c "ALTER USER sdlc PASSWORD 'la-nueva'"
# agregá POSTGRES_PASSWORD=la-nueva a infra/.env.local y recreá:
dc up -d --force-recreate server
```

Una instancia que nunca define la variable sigue andando igual que siempre.

### Backups

**Este camino no hace backups solo** (el CLI del camino B sí). Un volcado de la base:

```bash
mkdir -p backups
dc exec -T postgres pg_dump -U sdlc sdlc | gzip > backups/sdlc-$(date +%F).sql.gz
```

Programalo con cron (por ejemplo, una vez por día) y copiá los archivos a otro lugar:
están en el mismo disco que la base. Para restaurar sobre una base vacía:
`gunzip -c backups/sdlc-AAAA-MM-DD.sql.gz | dc exec -T postgres psql -U sdlc -d sdlc`.

Opcionales de operación, todos con default razonable: traces y métricas (`OTEL_TRACES_ENABLED`,
`OTEL_METRICS_ENABLED` + `OTEL_EXPORTER_OTLP_ENDPOINT` + `OTEL_METRIC_EXPORT_INTERVAL`, en ms, default
60000), la tab Métricas del panel (`ADMIN_METRICS_ENABLED`, default `true`; con `false` el endpoint
responde 404), límites (`RATE_LIMIT_*`) y de qué hosts se acepta evidencia
de QA (`QA_EVIDENCE_HOST_ALLOWLIST`). Están documentados en
[apps/server/.env.example](apps/server/.env.example). Con métricas prendidas, el server exporta
además `sdlc.phase.duration_seconds`, `sdlc.approval.wait_seconds`, `sdlc.story.first_pass_total`
y `sdlc.gate.events_total` (sin configuración nueva). Para exportarlas a tu propio collector (`otel-collector` es el nombre de
ejemplo de su contenedor; este repo no trae uno), en `infra/.env.local`:

```bash
OTEL_METRICS_ENABLED=true
OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318
OTEL_METRIC_EXPORT_INTERVAL=60000
```

Después recreá el server (`up -d server`). Prendida sin endpoint, el arranque falla; para apagarla,
sacá la variable. Más en [docs/runbook-server-docker.md](docs/runbook-server-docker.md#problemas-conocidos).

**3. Actualizar y volver atrás**

Buildeá siempre desde `main`. Antes de reemplazar la imagen, guardá la actual con otro
tag para poder volver:

```bash
docker tag sdlc-mcp:local sdlc-mcp:pre-<algo>
git pull && dc build
dc --profile migrate run --rm migrate
dc up -d --no-build server
```

Para volver atrás: `docker tag sdlc-mcp:pre-<algo> sdlc-mcp:local && dc up -d server`.
Si en el medio corrió una migración, revisala antes en `apps/server/migrations/`: la mayoría
sólo agrega, pero algunas renombran o borran, y ahí la imagen anterior no anda contra la
base nueva. Para esos casos, un `pg_dump` antes de migrar.

Si algún workspace usa `process.gate`: el server valida los globs al leer la config guardada, y un
glob inválido descarta todo `process` del workspace (no sólo la puerta). Antes de actualizar, bajá
las configs y pasalas por la validación. Desde el repo, con el compose: `dc exec -T server node dist/scripts/integrations.js export > integraciones.json` y después `dc exec -T server node dist/scripts/integrations.js validate - < integraciones.json`. Con una instancia creada por el CLI, el equivalente es `sdlc server integrations export --name N --out FILE` y `sdlc server integrations validate FILE --name N`.

## Configurar la organización: `sdlc.config.yaml`

```yaml
tenantId: default

labels: # cómo llamás a los conceptos
  workspace: { singular: squad, plural: squads }
  group: { singular: tribu, plural: tribus }
  flow: { singular: historia, plural: historias } # opcional; default flow/flows
  story: { singular: subtarea, plural: subtareas } # opcional; default story/stories

auth:
  allowedEmailDomains: [example.com] # opcional
  oidc:
    discoveryUrl: https://accounts.google.com/.well-known/openid-configuration
    clientId: ...
    clientSecretRef: aws-sm://sdlc/oidc#client_secret

groups:
  - { id: product, name: Product }

workspaces:
  - { id: platform, name: Platform, group: product }
  - { id: growth, name: Growth, group: product }
```

- Un **workspace** es la unidad de trabajo y de permisos: un backlog (un proyecto de Jira, un
  board de Linear o Azure, o el repo de issues de GitHub). Los repos no definen workspaces: se
  declaran como componentes de cada flow. Un **group** sólo agrupa workspaces y no da permisos.
- Al arrancar con Postgres, el server **crea** los groups y workspaces que falten. Nunca
  borra: lo que está en la base y no en el archivo se loguea como _drift_.
- **El archivo gana sobre las variables de entorno**, campo por campo; env completa lo que
  el archivo no dice. El server loguea de dónde salió cada valor (`effective config resolved`).
- Las integraciones de cada workspace **no** van acá: van en el panel (ver abajo).
- Cómo repartir una empresa con varios equipos en workspaces, roles y groups, con un ejemplo
  completo para este camino y para el panel: [docs/runbook-organizacion.md](docs/runbook-organizacion.md).

Referencia completa y comentada: [sdlc.config.example.yaml](sdlc.config.example.yaml).

## Identidad

El login es OIDC genérico: cualquier proveedor con discovery document. Se configura con
`auth.oidc` en el YAML o con `OIDC_DISCOVERY_URL` / `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET`
(para Google alcanzan `GOOGLE_CLIENT_ID` y `GOOGLE_CLIENT_SECRET`). Paso a paso con Google,
para una cuenta @gmail o para un Workspace:
[docs/runbook-credenciales.md § 1](docs/runbook-credenciales.md#1-login-de-las-personas-google-oidc).

Quién entra:

1. **Al panel** (`/admin`): los emails de `ADMIN_EMAILS`.
2. **Por MCP**: quien tenga **membresía en al menos un workspace**. La da un admin en el
   panel, sección _Gente y roles_, con sus roles (`product-manager`, `tech-lead`, `pmo`,
   `developer`, `qa`, `reviewer`). Los roles valen por workspace.

En el panel (Configuración, sección _Proceso_), cada workspace tiene además **"QA y review propios"**: prendido por defecto,
deja que quien implementó firme su propio QA y review (queda marcado en el issue y en el
PR). Apagalo en los workspaces donde tiene que firmar otra persona.

## Integraciones por workspace

En el panel, **Configuración** de cada workspace (o en lote con
`pnpm --filter @sdlc/server seed:integrations <archivo.json>`, ver
[infra/integrations.example.json](infra/integrations.example.json)). Sin integración, el
workspace usa un backlog en memoria y no publica documentos ni toca PRs.

La pantalla tiene una sección por tema y cada una se guarda sola (`PATCH`: las demás quedan
como están): **Tareas**, **Documentos**, **Pull requests** (un formulario por herramienta, con
ayuda en cada campo), **Proceso** (orígenes, quién crea las tareas, QA funcional y "QA y review
propios"), **Review** (activar, nivel y comentarios en línea) y **Gate** (sólo lectura: rutas
protegidas y release por repo; se cambian por CLI). Antes de guardar el panel muestra qué cambia
y qué queda igual, y un guardado con avisos los muestra después. Las credenciales se cargan como
referencia (`aws-sm://nombre`, `env://VAR`): el panel nunca pide ni muestra el valor. **Avanzado
(JSON)** sigue disponible para editar la configuración completa: reemplaza todo, pide confirmación
y usa `PUT`. Una herramienta sin formulario se carga en "Otra herramienta" como JSON.

Con una instancia propia, el mismo archivo se carga de dos maneras que dejan la misma
configuración (usan el mismo script): `pnpm --filter @sdlc/server seed:integrations` (camino C,
desde el repo) y el CLI (camino B, sin clonar nada):

```bash
npx @nigav/sdlc server integrations validate integrations.json --name mi-org   # errores por ruta; no toca la base
npx @nigav/sdlc server integrations apply integrations.json --name mi-org      # diff, confirmación (--yes en scripts) y respaldo
npx @nigav/sdlc server integrations export prj --name mi-org                   # el JSON vigente (sin workspace: todos)
npx @nigav/sdlc server integrations check prj --name mi-org                    # prueba cada adapter del workspace
```

`apply` guarda antes un respaldo (`integrations.{workspace}.{fecha}.json` en el directorio de
la instancia) con el estado de los workspaces que el archivo toca; para volver atrás, `apply`
de ese respaldo. Un workspace que el archivo crea no está en el respaldo y queda: el panel no
borra workspaces, ver [Sacar un workspace vacío](docs/runbook-organizacion.md#sacar-un-workspace-vacío). `check` lee el proyecto de Jira, verifica que cada repo de `component_map` exista y
lo vea el token del PR provider, y publica y borra un archivo de prueba en cada destino de
documentos (en Drive, dentro de `_sdlc-check`); sale con 1 si algo falla.

| Pieza         | `kind`                          | `settings`                                                                                                                                                                                                        |
| ------------- | ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Backlog       | `github`                        | `owner`, `repo`                                                                                                                                                                                                   |
|               | `linear`                        | `teamId` (y opcional `projectId`)                                                                                                                                                                                 |
|               | `azure-devops`                  | `org`, `project`                                                                                                                                                                                                  |
|               | `jira`                          | `site`, `project_key`, `component_map` (y opcionales `component_field`, `capabilities`, `children`, `spec`, `qa_comment`); [tabla de settings](docs/runbook-credenciales.md#settings-de-jira)                     |
|               | `notion`                        | `data_source_id` (y opcionales `properties`, `type_values`, `state_map`, `component_map`, `capabilities`, `children`, `spec`, `qa_comment`); [tabla de settings](docs/runbook-credenciales.md#settings-de-notion) |
| Documentos    | `google-drive`                  | `rootFolderId` (Mi unidad, cuenta personal) **o** `sharedDriveId` (unidad compartida, service account)                                                                                                            |
|               | `github-repo`                   | `owner`, `repo` (y opcional `branch`): commitea los documentos en `docs/sdlc/…`                                                                                                                                   |
|               | varios destinos                 | `doc_store` como lista: el primero es el principal y los demás son copias                                                                                                                                         |
| Pull requests | `github` · `azure-devops-repos` | —                                                                                                                                                                                                                 |

**Credenciales.** La integración guarda una referencia (`secret_ref`), nunca el valor. Con
`SECRETS_BACKEND=env` (los caminos B y C), `aws-sm://nombre` se lee de la variable
`SECRET_NOMBRE` del contenedor (mayúsculas y `_`); en el camino C va en `infra/.env.local`.
Los nombres que usa la guía:

| Integración      | `kind`         | `secret_ref`            | Variable en el `.env` |
| ---------------- | -------------- | ----------------------- | --------------------- |
| Backlog          | `github`       | `aws-sm://github-token` | `SECRET_GITHUB_TOKEN` |
| Pull requests    | `github`       | `aws-sm://github-token` | `SECRET_GITHUB_TOKEN` |
| Documentos       | `google-drive` | `aws-sm://gdrive-user`  | `SECRET_GDRIVE_USER`  |
| Backlog (Jira)   | `jira`         | `aws-sm://jira-prj`     | `SECRET_JIRA_PRJ`     |
| Backlog (Notion) | `notion`       | `aws-sm://notion-prj`   | `SECRET_NOTION_PRJ`   |

Con `SECRETS_BACKEND=aws` (producción, camino D) se lee de AWS Secrets Manager con el rol
de la instancia; `#clave` toma un campo del JSON.

Cómo sacar cada credencial, con el CLI y desde el repo: [docs/runbook-credenciales.md](docs/runbook-credenciales.md).

**Jira (sólo lectura).** El usuario de servicio necesita el permiso mínimo _Browse projects_ en
el proyecto (_Add comments_ sólo si activás `qa_comment`). El server lee el ticket ancla, sus
subtareas o links y los Components; **no mueve estados ni crea tickets**, y comentar en el
ticket es opcional (`capabilities: ["read", "comment"]` y `qa_comment: true`; si Jira falla queda
`qa.comment.retrying` y, al agotar los reintentos, un único `qa.comment.failed`). El secreto es
`email:token` en `SECRET_JIRA_{WORKSPACE}` (`sdlc server credentials jira` lo carga y lo valida);
el runbook de credenciales trae el paso a paso:
[docs/runbook-credenciales.md](docs/runbook-credenciales.md#4-jira-sólo-lectura).

**Notion (lectura y escritura).** Una integración interna con las capabilities _Read content_,
_Update content_ e _Insert content_, y _Read comments_ e _Insert comments_ (sin las de comentarios,
leer o crear comentarios da `403 restricted_resource`). _User information_ no hace falta. Se
comparte con la integración sólo la base del backlog, que tiene que tener las propiedades que
lista el runbook. El secreto es el token en `SECRET_NOTION_{WORKSPACE}` (`sdlc server credentials
notion` lo valida y lo carga). Paso a paso:
[docs/runbook-credenciales.md](docs/runbook-credenciales.md#5-notion-lectura-y-escritura).

**GitHub:** un token fine-grained de la organización, sobre los repos del workspace, con
**Issues** y **Pull requests** en _Read and write_, y **Contents** en _Read_. Las firmas
propias etiquetan y comentan el PR, y el review nuevo comenta líneas y resuelve hilos: con
Pull requests de sólo lectura no alcanza. Contents: Read es para leer `REVIEW.md`, `CLAUDE.md`
y `AGENTS.md` de la branch base; sin él el review sigue con las instrucciones del catálogo y
deja un aviso (no se traba). Si el mismo token publica documentos en un repo (`github-repo`,
abajo), ahí Contents va en _Read and write_.

**Azure DevOps Repos** (`pr_provider` `azure-devops-repos`): un PAT con **Code** en _Read_ y
**Pull Request Threads** en _Read & write_. Sin Code, el review no lee las instrucciones del
repo y sigue con las del catálogo.

**Google Drive en Mi unidad:** la credencial `authorized_user` sale de
`GOOGLE_DRIVE_CLIENT_ID=… GOOGLE_DRIVE_CLIENT_SECRET=… pnpm --filter @sdlc/server drive:auth -`
(client OAuth de tipo _App de escritorio_; también corre dentro de la imagen y por un túnel
en un servidor remoto: ver el runbook). Va en una línea, entre comillas simples, en
`SECRET_GDRIVE_USER`. El server sólo ve lo que crea él (scope `drive.file`), así que
`rootFolderId` es `root` o una carpeta creada por el server.

**Documentos en el repo (`github-repo`).** Si querés los PRD, RFC y ADR versionados junto
al código en vez de en Drive, configurá el doc store con `kind: github-repo`, `settings`
`{ "owner": "...", "repo": "..." }` y un `secret_ref` con un token fine-grained con
**Contents** en _Read and write_ sobre ese repo (opcionales: `branch`, `basePath`,
`apiBaseUrl` para GitHub Enterprise). Al hacer `submit_prd`, `submit_rfc` o `submit_adr`, el
server commitea el markdown con la Contents API: **un commit por publish, directo a la rama**
(`branch`, o la default del repo; si está protegida, apuntá `branch` a otra que exista). El
archivo queda en `<basePath>/<grupo>/<workspace>/<flow>/prd.md` o `rfc.md` (los ADR en
`.../adr/<archivo>.md`), con `basePath` por defecto `docs/sdlc`. Publicar de nuevo
sobreescribe el mismo archivo. Por eso los agentes **no escriben copia local** del documento:
el commit del server es la única copia, y `verify_artifact` la relee de la rama para detectar
ediciones posteriores.

**Verificar un documento sellado.** Al aprobar, el server cambia la línea Estado del documento
(`Aprobado por X el Y`). Si el contenido era el aprobado, registra el hash del documento
sellado y `verify_artifact` da `ok` con `normalizations_applied: ["approval_status"]`; cualquier
otra edición, incluida la línea Estado a mano, da `mismatch`. Un documento sellado antes de
esta versión, o cuyo contenido ya difería de lo aprobado al sellar, da `mismatch` con
`sealed_without_hash: true`: **no lo reenvíes** (reenviar invalida la aprobación). Verificalo a
mano: bajá el `.md`, devolvé la línea Estado a su valor anterior (`draft`, `Borrador`...) y
comprobá que su SHA-256 (`sha256sum archivo.md` en Linux, `shasum -a 256 archivo.md` en macOS) sea el `sha256` del `prd_ref` o `rfc_ref` en `get_flow_state`. El
sello tolera sólo ese cambio: un documento sellado y además reguardado con BOM, CRLF o salto
final distinto da `mismatch`, porque la tolerancia de esos tres no se combina con el sello.
Si el documento no tiene línea Estado, no hay nada que devolver: el hash se calcula sobre el
archivo tal cual y tiene que coincidir con el `sha256` del `prd_ref` o `rfc_ref`.

**Aislamiento.** Cada workspace resuelve sus propios adapters con sus propios secretos.
Si trabajás para varios clientes, usá un workspace por proyecto y nunca compartas token
ni carpeta de Drive entre clientes: el doc store no tiene destino por defecto justamente
para que un workspace mal configurado falle en vez de publicar en el de otro.

## Proceso del workspace: origen, documentos y tareas

Además de las integraciones, cada workspace puede elegir tres cosas, con el campo `process`
y con `doc_store` como lista: **desde dónde arranca un flow** (el flujo estándar o un ticket
de Jira o una página de Notion), **dónde quedan los documentos** (Drive, el repo o los dos) y **quién crea las
tareas** (sdlc-mcp u otra herramienta). Sin nada de esto el workspace se comporta como
siempre. Se carga desde el panel (Configuración: sección _Proceso_ y sección _Documentos_, con los
destinos y la marca de cuál es el principal), con `seed:integrations`, con
`sdlc server integrations apply` o con `PUT /admin/api/workspaces/<id>/integration`.

Las tres combinaciones típicas están completas en
[infra/integrations.example.json](infra/integrations.example.json) (el archivo pasa
`sdlc server integrations validate`):

| Combinación                                   | Workspace del ejemplo | Qué la define                                                           |
| --------------------------------------------- | --------------------- | ----------------------------------------------------------------------- |
| Estándar, sin cambios                         | `platform`            | sin `process`, `doc_store` como objeto                                  |
| Estándar con documentos en Drive y en el repo | `platform-docs`       | `doc_store` como lista de dos destinos                                  |
| Jira con tickets existentes                   | `prj`                 | `task_system` `jira`, `flow_origins` con `ticket`, `creation: external` |

Ejemplo de la segunda (documentos en dos destinos):

```json
{
  "project": "mi-workspace",
  "doc_store": [
    {
      "kind": "google-drive",
      "secret_ref": "aws-sm://gdrive-user",
      "settings": { "rootFolderId": "root" }
    },
    {
      "kind": "github-repo",
      "secret_ref": "aws-sm://github-token",
      "settings": { "owner": "org", "repo": "docs" }
    }
  ],
  "process": {
    "flow_origins": ["standard"],
    "default_origin": "standard",
    "creation": { "default": "managed", "allow_override": false },
    "docs": { "allow_override": false },
    "functional_qa": "off",
    "review": {
      "enabled": false,
      "inline": true,
      "level": "standard",
      "by_repo": { "org/core": "deep" }
    }
  }
}
```

| Campo                                                            | Qué decide                                                                                                                                                                                                                                                                                                                                                      | Default                                           |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `process.flow_origins`, `process.default_origin`                 | Desde dónde arranca un flow: `standard` o `ticket`                                                                                                                                                                                                                                                                                                              | `["standard"]`, `standard`                        |
| `doc_store` (objeto o lista)                                     | Dónde quedan los documentos; el primero es el principal y no puede haber dos del mismo `kind`                                                                                                                                                                                                                                                                   | el `doc_store` de hoy                             |
| `process.creation.default`                                       | Quién crea las tareas: `managed` (sdlc-mcp) o `external`                                                                                                                                                                                                                                                                                                        | `managed`                                         |
| `process.creation.allow_override`, `process.docs.allow_override` | Dejan que `start_flow` reciba `creation` y `doc_stores`; lo elegido queda fijo en el flow                                                                                                                                                                                                                                                                       | `false`                                           |
| `process.functional_qa`                                          | `off`, `optional` o `required`                                                                                                                                                                                                                                                                                                                                  | `off`                                             |
| `process.review.enabled`, `process.review.inline`                | Activan el review nuevo y la publicación en línea del PR (`false`: todo va al resumen)                                                                                                                                                                                                                                                                          | `false`, `true`                                   |
| `process.review.level`, `process.review.by_repo`                 | Profundidad del review: `quick`, `standard` o `deep`; `by_repo` pisa el nivel por repo (clave `owner/repo`, se guarda en minúsculas y no admite dos claves que difieran sólo en mayúsculas)                                                                                                                                                                     | `standard`, `{}`                                  |
| `process.gate.lock_repro_tests`                                  | Puerta del workspace (vale para todos sus repos): bloquea el test del repro de un flow fix una vez commiteado (ver abajo)                                                                                                                                                                                                                                       | `false`                                           |
| `process.gate.git_hook`                                          | Chequeo de refs del hook `reference-transaction` de git (`POST /gate/v1/check` con `op: "ref"`): `off` no consulta ni registra, `observe` registra lo que habría negado y permite, `enforce` niega                                                                                                                                                              | `off`                                             |
| `process.gate.audit`                                             | Auditoría de commits sin `ref.allowed` al pedir el review (`request_code_review`): `off` no llama al provider, `warn` acepta y avisa, `enforce` rechaza con la lista. Ver [docs/runbook-review.md](docs/runbook-review.md#auditoría-de-commits-del-pr)                                                                                                          | `off`                                             |
| `process.gate.agents`                                            | Binarios que cuentan como agente al recorrer el árbol de procesos (minúsculas, números y guiones)                                                                                                                                                                                                                                                               | `["claude", "opencode", "codex", "cursor-agent"]` |
| `process.gate.audit_ignore_committers`                           | Committers que la auditoría ignora (hasta 20), por ejemplo `web-flow` (botón "Update branch" de GitHub). En GitHub sólo vale si el commit tiene firma verificada                                                                                                                                                                                                | `[]`                                              |
| `process.gate.by_repo`                                           | Puertas opcionales del gate por repo (clave `owner/repo` o `host/owner/repo`, en minúsculas; dos claves que son el mismo repo, por mayúsculas, URL o forma corta, se rechazan): `protected_paths` (hasta 100 `{ path, reason, exception? }`) y `release` (`tag_patterns`, `approver_roles` entre los roles del server, default `["tech-lead"]`, `self_signoff`) | `{}` (apagado)                                    |

Ejemplo completo de `process` con las claves del hook de git y la auditoría:

```json
{
  "process": {
    "flow_origins": ["standard"],
    "review": { "enabled": true, "default_level": "standard" },
    "gate": {
      "lock_repro_tests": true,
      "git_hook": "enforce",
      "audit": "warn",
      "agents": ["claude", "opencode"],
      "audit_ignore_committers": ["web-flow"],
      "by_repo": {
        "nigavazquez/sdlc-mcp": {
          "protected_paths": [
            { "path": "apps/server/migrations/**", "reason": "migraciones revisadas aparte" }
          ],
          "release": { "tag_patterns": ["cli-v*"], "approver_roles": ["tech-lead"] }
        }
      }
    }
  }
}
```

Con `git_hook` en `enforce`, el chequeo de refs niega (`deny`) con `default_branch`, `branch_mismatch`,
`no_lease`, `expired`, `story_inactive`, `invalid_ref` (la ref no tiene la forma canónica `refs/heads/…` o `refs/tags/…` en ASCII) o `release_unapproved` y el próximo paso; en `observe` responde
`allow` con lo que habría negado en `observed`. Cada decisión queda como `ref.allowed` o `ref.blocked`
en `gate_events`. `sdlc server integrations validate|apply` rechazan valores inválidos indicando el campo
(por ejemplo `process.gate.git_hook`). Borrar un tag (sha nuevo en ceros) no pasa por la puerta de release.

Contrato para el hook de git: el hook saltea solo namespaces seguros escritos en ASCII exacto (`refs/remotes/`,
`refs/stash`, `refs/notes/`, `refs/bisect/`, `refs/rewritten/`, `refs/worktree/`, `refs/prefetch/`, `HEAD`,
`ORIG_HEAD`, `FETCH_HEAD`) y manda todo lo demás al server, que responde `invalid_ref` a cualquier ref que no sea
exactamente `refs/heads/…` o `refs/tags/…` en ASCII. `default_branch` tiene que salir de la config del CLI, no de
`refs/remotes/origin/HEAD`. Cada ref del pedido admite `commits` (hasta 200 shas, el `git rev-list old..new`):
con `allow`, el server registra cada uno como `ref.allowed` (con `detail.new_sha` = el commit y `detail.tip` = el
sha nuevo de la rama), así la auditoría los encuentra por sha aunque un rebase o cherry-pick no los haya movido a una rama uno por uno.

Lado del CLI (`sdlc gate ref-check --stdin`, historia #546; el hook se instala en un repo con
`sdlc init --git-hook`, ver la sección E): el hook es un sh que en `prepared` le pasa a `sdlc` las refs de la
transacción y aborta si el CLI niega. El CLI decide así:

- **Sesión.** Agente si `SDLC_AGENT` está definida o si un ancestro del proceso está en `process.gate.agents`
  (tope de 32 niveles); si no, persona. La persona commitea sin esperar al server y el CLI registra
  `ref.unattended` (sólo ref, shas, worktree y operación) en un proceso aparte; si no se puede mandar, queda
  en `.git/sdlc/ref-check.log`.
- **El árbol de trabajo no es de fiar.** Quien corre git elige el toplevel con `--work-tree`, `GIT_WORK_TREE` o
  `core.worktree`. En sesión de agente el hook sólo acepta el checkout principal o un worktree registrado en
  `<gitdir común>/worktrees/*` (rutas reales); cualquier otro se niega. El config (`git_hook`, `default_branch`,
  `agents`) se lee siempre del checkout principal del repo que git está modificando, nunca del toplevel que llegó.
- **El repo no se redirige por el entorno.** El hook no lee config, agentes ni caché de lo que digan
  `GIT_DIR` o `GIT_COMMON_DIR`: deriva el repo del cwd del hook (`.git`, gitfile de un worktree enlazado o el
  propio gitdir en un push local). En sesión de agente, si `GIT_DIR` o `GIT_COMMON_DIR` no son exactamente ese
  repo, o hay `GIT_NAMESPACE` (cambia la ref que se escribe), niega con el próximo paso; con el repo
  redirigido la detección de agente usa sólo la lista por defecto. La persona pasa. Si el entorno apunta a un repo
  entero distinto y sin nuestro hook (`core.hooksPath` de ese repo), git no corre el hook: eso lo cubre el hook del harness, no éste.
- **Rutas absolutas.** El sh antepone `/usr/bin:/bin` al PATH (así `ps`, `tr` y `mktemp` son los del sistema), y
  `sdlc init` tiene que escribir `process.execPath` como `node` y la ruta absoluta del bundle: un `node` o `sdlc` en
  el PATH lo puede reemplazar un agente por uno que salga 0.
- **Qué manda al server.** Todo lo que no es de la lista exacta de arriba, con `workspace`, `worktree` (el
  toplevel real, aunque el comando use `-C` o `cd`), `default_branch` de `.claude/sdlc/config.json` y `lease_id`.
  Un tag anotado va con el commit pelado (`^{commit}`). Cada rama que se mueve lleva `commits`: el
  `git rev-list old..new` (sin lo que ya alcanza otra rama, tag o remote), hasta 200, y el server los registra
  como `ref.allowed` junto con el tip (con `detail.tip`). Así los intermedios de un rebase o cherry-pick, que
  mueven HEAD desacoplado, no aparecen como "sin registrar" en la auditoría. Pasados los 200 se mandan los más nuevos.
- **Reglas del CLI (no del server).** Un commit sobre la rama actual, o un commit nuevo con HEAD detached, se
  niega si el worktree está fuera de `.claude/worktrees/` o es el checkout principal en la rama default,
  protegida o detached (salvo con un rebase o merge en curso); un commit nuevo con HEAD detached exige además
  un lease local vigente. Crear una rama (`git switch -c`), mirar un commit (`git switch --detach`), `fetch`,
  `stash` y las actualizaciones que no cambian la ref no se consultan. Una ref simbólica de rama
  (`git symbolic-ref refs/heads/x …`) se niega.
- **El 400 del server** (ref inválida; llega en cualquier modo y no trae `mode`): con `enforce` niega con el
  próximo paso; con `observe` el hook permite, avisa por stderr y deja un `ref.unattended` con
  `reason: invalid_ref` y `detail.observed: true`. El modo sale de `git_hook` en `.claude/sdlc/config.json`
  (lo copia `sdlc init`); sin la clave se asume `enforce`.
- **Falla cerrado en sesión de agente.** Server caído o lento (1,5 s por request, 3,5 s en total), sin
  login, sin config del gate, lease ilegible o un error inesperado: niega. Con `git_hook: observe` en la
  config, un server caído permite y lo deja en `.git/sdlc/ref-check.log`. Si el CLI no está o se rompe, el sh
  decide con su propia detección: agente niega, persona permite.
- **Salida del CLI.** `0` permite y `3` niega (el sh lo traduce a `1` para git); cualquier otra salida es "el CLI se rompió".
- **El hook del harness con `git_hook: enforce`** (historia #548). Cuando `.claude/sdlc/config.json` dice
  `git_hook: enforce` y el `core.hooksPath` LOCAL del repo (`git config --local`; ni la global ni la del sistema
  cuentan) apunta a `<git dir común>/sdlc/hooks` con un `reference-transaction` ejecutable con la marca del SDLC
  (si no, rige el texto), el hook de Claude Code
  (`PreToolUse` de Bash) deja de leer `commit` en el texto del comando: un `echo`, un `grep` o un heredoc que lo
  nombran pasan, y un commit real lo decide este hook de git. El harness conserva lo que el hook de git no puede
  ver: negar desactivar o redirigir el hook (`-c core.hooksPath`, `--config-env`, `GIT_CONFIG_*`,
  `git config core.hooksPath`/`--unset`, `include.path`), redirigir el repo (`GIT_DIR`, `GIT_COMMON_DIR`,
  `GIT_NAMESPACE`, `GIT_WORK_TREE`, `--git-dir`, `--work-tree`, `--namespace`: con otro common dir git no corre
  el hook), escribir bajo `.git/` (en cualquier modo, también con las tools Edit/Write: la caché
  `.git/sdlc-agent.json`, `.git/config`, refs, `.git/sdlc/hooks`), correr `sdlc bypass` y tocar las rutas
  protegidas. El comando se lee con un tokenizador y sólo pasa lo que se resuelve a un literal estático: se
  decodifica lo determinista (`$'…'`, comillas) y se niega un nombre de comando, una clave de `-c`/`git config` o
  un destino de escritura dinámicos (sustitución, variable, glob o llaves hacia `.git`, `=cmd`/`~user` de zsh) y
  un shell que lee código por stdin, here-string o process substitution. Antes de leer el comando, un cinturón de
  palabras clave (`hookspath`, `GIT_CONFIG_`, `GIT_DIR`, `GIT_EDITOR`, `GIT_SSH`, `--upload-pack`, `git config set`
  y las demás de [packages/cli/README.md](packages/cli/README.md#cómo-decide-el-gate)) niega aunque el lector no
  llegue a entender el comando; la red de fondo es la auditoría (H7).
  **Límite: el `git push` conserva el chequeo de lease y rama del harness**, porque un push a un remote que no es
  local no pasa por el hook de este repo (git sólo corre `reference-transaction` en el lado que recibe, y ese
  lado es otro repo). Con `off`, `observe`, sin la clave o sin el hook instalado rige la detección por texto
  de siempre (rollback). `sdlc gate repros --enforce` mide las dos capas juntas (hook de git instalado y cada
  caso ejecutado de verdad) y lista cada allow.
- **Hooks encadenados.** Con `previousHooksDir` el sh corre después el `reference-transaction` del
  `core.hooksPath` anterior, con el mismo stdin y en todos los estados.
- **Límite.** `ref.allowed` dice que la actualización de ref pasó por el hook con un agente autorizado, no
  quién escribió el commit: un commit hecho como persona y traído a una rama con lease también queda registrado.
- **Medición** (macOS, git 2.54, server falso en la misma máquina, 60 corridas): persona p95 56 ms; agente con
  lease p95 117 ms. Para llegar a esos números el hook corre `gate-hook.mjs` (el bundle chico del paquete,
  `node gate-hook.mjs --stdin`) en vez de `sdlc`, que arranca unos 25 ms después.

### Puertas del gate

`process.gate` es opcional: sin él nada cambia. El gate aplica
`protected_paths` (edits y commits; ver el README del CLI), `lock_repro_tests` (más abajo) y
`release` (tags; ver abajo). `GET
/gate/repo-config` devuelve `protected_paths`, `lock_repro_tests` y los `tag_patterns` de
`release` del repo pedido, y `sdlc init` los escribe en `.claude/sdlc/config.json` (sin puertas,
no escribe las claves; un CLI anterior ignora los campos que no conoce). Después de cambiar
`process.gate`, volvé a correr `sdlc init` en cada repo (ver [E](#e-habilitar-un-repo-con-el-cli)). `sdlc server integrations validate|apply` aceptan `process.gate` y
avisan (sin frenar) una clave de `by_repo` que no coincide con ningún repo del `component_map`
o del task_system de GitHub del workspace. El panel conserva `process.gate` (y `process.review.by_repo`) al guardar cualquier sección, y los muestra en sólo lectura.

Ejemplo con las dos puertas de repo y el lock del repro (se aplica con
`sdlc server integrations apply`):

```json
{
  "workspace": "mi-workspace",
  "process": {
    "functional_qa": "off",
    "gate": {
      "lock_repro_tests": true,
      "by_repo": {
        "github.com/org/repo": {
          "protected_paths": [
            {
              "path": "apps/server/migrations/00[0-1][0-9]_*.sql",
              "reason": "Las migraciones aplicadas no se editan",
              "exception": "Creá una migración nueva o pedí un bypass"
            }
          ],
          "release": {
            "tag_patterns": ["cli-v*", "server-v*"],
            "approver_roles": ["tech-lead"],
            "self_signoff": true
          }
        }
      }
    }
  }
}
```

Y la nota de cambio de un fix con repro, que declara el test que el gate va a bloquear:

```yaml
---
repro: 'pnpm --filter @sdlc/server test -- gate-release.test.ts'
repro_files:
  - apps/server/test/gate-release.test.ts
---
```

**Puerta de release.** Con `release` en el repo, el hook del gate detecta `git tag <nombre>`,
`git push` de un tag (`refs/tags/…`, `--tags`, `--follow-tags` o un nombre que coincide) y `gh
release create <tag>`. Si el tag coincide con `tag_patterns`, llama a `POST /gate/v1/release-check`
con el commit del tag y sólo permite si hay una aprobación (`request_release_approval`) para ese
tag y ese commit. Un push sólo de tags que coinciden no pide historia reclamada; uno que mezcla
branch y tag pide las dos cosas. Si el server no responde, se deniega. Los eventos
`release.allowed` y `release.blocked` quedan en el panel (migración 0022). Un tag movido a otro
commit da `release_sha_mismatch`: hay que pedir la aprobación de nuevo. `sdlc doctor` suma un
dry-run: un push de tag sin aprobación se deniega.

Falso positivo aceptado: si el comando nombra `git … push` o `gh … release` y el gate no lo puede
leer, falla cerrado y lo deniega aunque no publique nada. Pasa con `echo "git push"`, `grep` o `rg`
con esas palabras, `vitest -t "git push"` o un heredoc de commit que las menciona. Para evitarlo,
no pongas esas palabras en el comando: buscá con otro patrón, corré el test por archivo en vez de
`-t`, o escribí el mensaje del commit en un archivo y usá `-F`.

El gate sólo ve los comandos del agente en Claude Code (no alias de git, `gh api`, `gh release edit
--tag`, scripts, borrado de tags ni otra máquina). Para que la puerta no dependa del hook,
recomendamos además la protección de tags del proveedor: en GitHub, un ruleset de tags sobre los
`tag_patterns` (por ejemplo `cli-v*`) que restrinja crear, mover y borrar a un grupo chico o a la
cuenta del pipeline de releases; en GitLab, "protected tags" con el mismo patrón; en Azure DevOps,
permisos de "Create tag" y "Manage tags" restringidos. Detalle de lo que lee el gate y de sus
huecos en [packages/cli/README.md](packages/cli/README.md#cómo-decide-el-gate).

**Test del repro bloqueado (`lock_repro_tests`).** Con la puerta prendida, en un flow fix cuya nota
de cambio declara `repro_files` (hasta 20 paths relativos al repo, sólo junto a `repro`),
`claim_story` devuelve `repro_files` y el hook los guarda en el `lease.json` de la sesión. Mientras
el test no esté commiteado en la branch se edita normal; una vez commiteado (`git log <default>..HEAD`
sobre el path no vacío), el gate deniega editarlo y commitear un cambio sobre él (con `-a` también
mira lo modificado sin indexar) y registra `protected.blocked` con `rule: repro_test`. Sin la puerta,
en un flow que no es fix o con `no_repro`, todo sigue igual. Con la puerta prendida, `sdlc doctor`
suma un dry-run (repro de prueba commiteado, Edit → deny). Si el test está mal, lo corrige una persona.

### Review

`process.review` es opcional: sin él el default es `enabled: false` y el review
sigue en dos ejes (estándares y spec), como antes. Con `enabled: true` el review suma un
tercer eje de bugs con hallazgos verificados y publica comentarios en las líneas del PR (con
`inline: false` todo va al resumen). El nivel se resuelve en `request_code_review`:
`by_repo[owner/repo]` si el repo está, si no `level`; queda en el pedido de review y no se
copia al flow, así que cambiarlo en el workspace vale desde el próximo review. Apagar
`enabled` también vuelve atrás sin tocar los repos. Operación, consultas y rollback:
[docs/runbook-review.md](docs/runbook-review.md).

### Override por flow

Lo que el workspace decide se puede cambiar flow por flow sólo si el
workspace lo permite: `process.creation.allow_override` deja que `start_flow` reciba
`creation` y `process.docs.allow_override` deja que reciba `doc_stores` (un subconjunto de los
destinos del workspace). Con `false` (el default) `start_flow` rechaza el campo, y lo que se
elige queda fijo en el flow aunque después cambie la configuración del workspace. En un flow
estándar con `creation: external` y el borrador aprobado, `export_backlog` entrega el backlog
(JSON `sdlc.backlog-export/v1` o markdown) para crear los tickets en la otra herramienta.

Al guardar se valida todo junto y cada error nombra el campo y el valor permitido.
`ticket` exige `task_system.kind` `"jira"` o `"notion"` con `component_map` no vacío, y
`default_origin` tiene que estar en `flow_origins`. Con Jira, `creation.default` tiene que ser
`external`; con Notion no hay esa regla. Sólo con Notion, `validate` rechaza las claves que el
esquema no conoce (por ejemplo `properties.statuss`); en Jira y en los demás se ignoran sin
avisar. `check` informa cada propiedad que falta o tiene otro tipo, cada opción de `state_map`
que la base no tiene, si los comentarios no están permitidos y si la base está compartida con la
integración. Con `ticket` en `flow_origins`, `start_flow` acepta `external_ref`: la clave del
ticket ancla (por ejemplo `PRJ-101`) o, con Notion, el id o la URL de la página ancla. Cualquier
otra cosa se rechaza sin hacer ningún request. `start_flow` rechaza el flow, sin crear nada, si un
ticket de trabajo no tiene Component o tiene uno que no está en `component_map`, y también con `creation: "managed"`. Con `creation: "external"` (siempre en un flow ticket), `create_epic` y `create_stories` no crean
nada en el sistema de tareas: reciben `external_ref` (o `from_draft` en un flow ticket), leen
las claves en una sola llamada y rechazan todo si algún ticket no es del proyecto, no cuelga de
la épica o el ancla, no tiene un único Component que resuelva al repo, cambió respecto de lo
aprobado o ya es de otro flow vivo (sin cambios de config; métrica
`ticket_registration_rejected_total{reason}`). En un flow ticket, `claim_story` de una historia
`created` relee el ancla y el ticket (una llamada a Jira, 4 s de timeout) y rechaza sin cambiar
nada si la descripción cambió desde la confirmación, si el ancla tiene puntos pendientes
(`settings.spec.pending_marker`, por defecto `PROPUESTO`), si hay un "is blocked by"
(`settings.blocked_by_link`) abierto o si Jira no responde (falla cerrado: reintentar). Métricas
`claim_rejected_total{reason}` (`pending_marker`, `blocked_by`, `spec_changed`) y
`claim_story_duration_ms`; la alerta recomendada es p95 de `claim_story` por encima de 5 s en 1 h.
Tool nueva `sync_ticket_spec`; no requiere configuración ni migración. Esta
migración (`0019`) se aplica sola con el resto y no cambia nada de lo existente.

## D. Producción en AWS

EC2 + docker compose + Caddy (TLS) + Secrets Manager, con Terraform en `infra/terraform/`:
[docs/runbook-deploy-prod.md](docs/runbook-deploy-prod.md).

## E. Habilitar un repo con el CLI

En la raíz del repo, con el server ya andando:

```bash
npx @nigav/sdlc login --server https://sdlc.example.com
npx @nigav/sdlc init        # pregunta workspace y exclusiones, muestra el diff y confirma
npx @nigav/sdlc doctor      # diagnostica y prueba el gate
```

Para ver qué evasiones conocidas permite hoy el gate instalado, `npx @nigav/sdlc gate repros`
las prueba en repos temporales (no toca el tuyo) y termina con el total de allows. Es informativo:
sale 0 salvo con `--strict`.

**Hook de git (`--git-hook` y `--agent`).** El gate también puede controlar las refs desde git, con un hook
`reference-transaction` que no se saltea con `--no-verify` y no depende del texto del comando (RFC
`gate-valida-desde-git`). Se prende por repo, en dos pasos:

```bash
# 1. fase observe: el hook registra lo que habría negado y deja pasar todo
npx @nigav/sdlc init --git-hook observe --agent claude --agent opencode
npx @nigav/sdlc doctor      # git, hooks path, sha del hook, SDLC_AGENT y un dry-run en un repo temporal
npx @nigav/sdlc gate status # modo, hooks path, hook encadenado y marca de agente de esta sesión

# 2. con los eventos ref.blocked revisados en el panel (Métricas > Gate por repo): enforce
npx @nigav/sdlc init --git-hook enforce
```

- `--git-hook off|observe|enforce` instala el hook en `.git/sdlc/hooks/reference-transaction` (fuera del
  árbol versionado), lo activa con el `core.hooksPath` **local** del repo (`.git/config`) y copia el modo a
  `git_hook` en `.claude/sdlc/config.json` junto con `default_branch`, que es de donde el hook lee la rama
  default (nunca de `refs/remotes/origin/HEAD`). `off` saca el hook y restaura el `core.hooksPath` previo,
  o lo deja sin definir si no había. Sin la flag no se toca el hook, salvo para refrescarlo si el modo ya es
  `observe` o `enforce` (por ejemplo después de actualizar el CLI o mover `node`). Hace falta git ≥ 2.28:
  con uno más viejo `init` deja el modo en `off` y avisa.
- El sh del hook lleva rutas **absolutas**: `node` es el `process.execPath` de quien corrió `init`, y el
  bundle es una **copia** de `dist/gate-hook.mjs` en `.git/sdlc/gate-hook.mjs` (así no depende de que el
  paquete siga en la caché de npx o en el Cellar de Homebrew); un `node` o un `sdlc` por PATH los puede falsear un
  agente. `sdlc doctor` compara el sha de la copia con el del CLI instalado. Si actualizás Node con nvm o
  Homebrew (cambia la ruta de `node`) o actualizás el CLI, el hook queda desactualizado o roto (en sesión de
  agente niega): corré `sdlc init --git-hook <modo>` de nuevo. La instalación es atómica: si falla, el hook anterior queda como estaba.
- **husky v9** (y cualquier herramienta que reescriba `core.hooksPath`, como `husky install` en el script
  `prepare`) pisa el hooks path en cada `npm install` y apaga el hook del gate sin avisar. `sdlc doctor` lo marca
  (`hook de git: hooks path`); reinstalalo con `sdlc init --git-hook <modo>` (encadena de nuevo el directorio de
  husky). Un `.husky` relativo se resuelve contra el árbol de trabajo donde corre git, así que cada worktree
  encadena sus propios hooks.
- `agents` en `config.json` sólo acepta minúsculas, números y guiones (`claude`, `cursor-agent`): con otro valor
  `sdlc doctor` lo marca como error de la config y el hook ya instalado no se toca.
- **Convivencia con husky, lefthook y otros hooks.** El `core.hooksPath` que había (por ejemplo `.husky`) se
  guarda en `sdlc.previousHooksPath` de la config local, y cada hook ejecutable de ese directorio se enlaza
  con un wrapper en `.git/sdlc/hooks` que delega en el original, así que `pre-commit`, `commit-msg` y el
  resto siguen corriendo; el `reference-transaction` de ese directorio lo encadena el hook del gate. Si no había
  `core.hooksPath` (lefthook y los hooks sueltos viven en `.git/hooks`), se encadena `.git/hooks`. Un hook nuevo
  que husky o lefthook agreguen después no tiene wrapper: `sdlc doctor` lo avisa y `sdlc init --git-hook <modo>` lo enlaza.
- `--agent claude|opencode` (repetible; sin la flag, `claude`) declara a qué agentes se les marca la sesión.
  Para `claude` escribe `env.SDLC_AGENT: "claude-code"` en `.claude/settings.json` (el resto del `env` queda
  como está) y la lista queda en `agent_marks` de `config.json`. Para `opencode` su config no tiene
  dónde poner variables de entorno para sus comandos (spike de H8, abajo): `init` sólo deja `opencode` en
  `agent_marks` y avisa que se lance con `sdlc agent run opencode`. `sdlc doctor` verifica la marca de cada agente declarado.
- Las negaciones por **evasión** no se aflojan en `observe`: un entorno que redirige el repo (`GIT_DIR`,
  `GIT_COMMON_DIR`, `GIT_NAMESPACE`), un árbol de trabajo que no es el checkout principal ni un worktree
  registrado, o un repo sin árbol de trabajo se niegan en cualquier modo para una sesión de agente. Son
  intentos de escribir en otro repo o de falsear lo que lee el hook, no reglas de proceso que se estén
  midiendo. Lo demás (sin lease, rama default, server caído) sólo se registra en `observe`.
- El hook deja pasar una actualización sólo si el server contesta `allow`: una respuesta con otra forma
  (un server de otra versión, un proxy) se niega.
- Rollback de un repo: `sdlc init --git-hook off`. A mano: `git config --local --unset core.hooksPath`, o
  `git config --local core.hooksPath <lo que guardó sdlc.previousHooksPath>`. Para todo el workspace, poné
  `process.gate.git_hook` en `off` (ver "Proceso del workspace").

`init` escribe y protege `.claude/sdlc/config.json`, `.claude/hooks/sdlc-gate.mjs`, los
hooks en `.claude/settings.json` y el server en `.mcp.json`, y suma un bloque en `CLAUDE.md`
y entradas en `.gitignore`. Commiteá esos archivos: el gate corre para todo el que abra el
repo con Claude Code.

El server queda registrado como `sdlc`. Si en Claude Code lo conectás con otro nombre (por
ejemplo `sdlc-local`), pasalo con `npx @nigav/sdlc init --mcp-name sdlc-local`: queda en
`config.json` y un `init` posterior lo conserva. `sdlc doctor` avisa si el hook del gate no cubre
el `claim_story` de ese server, porque en ese caso el claim no deja lease y el gate niega los commits.

`init` también le pide al server las ramas protegidas del repo (`GET /gate/repo-config`: la default
más cada `base_branch` del `component_map` de Jira que apunta a él) y las escribe en
`protected_branches` de `config.json`: el gate niega trabajar sobre ellas en el checkout principal,
igual que con la default. Un server sin ese endpoint, o un config sin la clave, queda como antes
(sólo la default) y `sdlc doctor` lo avisa junto con el origen y el modo de creación del workspace.
Si el claim trae `branch_name` (tickets de Jira) y la rama no empieza con la clave, el gate avisa sin negar.

Si el workspace tiene [puertas del gate](#puertas-del-gate) (`process.gate`), `init` las trae del
server a `config.json`. Cuando las cambies, volvé a correr `npx @nigav/sdlc init` en cada repo; `sdlc doctor` muestra las puertas del config (rutas
protegidas, lock del repro, tags de release) y avisa si difieren de las del server.

Desde ahí, el agente no edita código ni commitea sin una historia reclamada con
`claim_story` (salvo `CLAUDE.md`, `AGENTS.md`, `docs/**/*.md` y las skills, commands y agents de
`.claude/`). Si el server está caído, `sdlc bypass --reason "…"` da un permiso temporal
que queda registrado. `sdlc uninstall` saca todo. Detalle: [packages/cli/README.md](packages/cli/README.md).

**REVIEW.md.** Archivo opcional en la raíz del repo con reglas propias del review (qué mirar,
qué ignorar). El server lo lee de la branch base junto con `CLAUDE.md` y `AGENTS.md`. Después
de actualizar el CLI, corré `sdlc init --only agents` en cada repo para instalar el subagente
`sdlc-review-finder` y la versión nueva de `sdlc-story-review`.

Las instrucciones propias del repo (`CLAUDE.md`, `AGENTS.md`, las skills de `.claude/skills/`) mandan sobre el catálogo; los controles del gate y del server se cumplen igual y, si chocan con una instrucción del repo, frenás y se lo reportás a la persona.

## Conectar los clientes MCP

```json
{
  "mcpServers": {
    "sdlc": { "type": "http", "url": "https://sdlc.example.com/mcp" }
  }
}
```

Sin token, el server responde 401 y el cliente abre el login. En un repo habilitado con
`init` esto ya quedó en `.mcp.json`. Guía por cliente: [docs/CONNECTING_CLIENTS.md](docs/CONNECTING_CLIENTS.md).

**Marca de agente (hook de git).** Con el hook de git prendido, cada agente tiene que llevar `SDLC_AGENT` en su
entorno. Claude Code la recibe del `env` de su `settings.json` de proyecto (`sdlc init --agent claude`).

_opencode (spike de H8, 2026-12-15, opencode 1.19.6)._ La pregunta era si su config (`opencode.json`, global o del
proyecto) admite variables de entorno para los comandos que corre. Respuesta: **no**. El esquema oficial
(`https://opencode.ai/config.json`) tiene `env` o `environment` sólo para providers, MCP locales, formatters y servidores LSP;
la tool de shell no tiene. `{env:VAR}` en la config sólo lee variables hacia valores de la config, no las exporta, y la
clave `shell` elige el intérprete. Por eso `init --agent opencode` no escribe nada en `opencode.json` y la marca se pone
al lanzarlo:

```sh
npx @nigav/sdlc agent run opencode            # opencode con SDLC_AGENT=opencode exportada
npx @nigav/sdlc agent run opencode -- run "…" # lo que va después de -- se le pasa a opencode
```

El lanzador busca el binario con ruta absoluta: primero en `~/.opencode/bin` y después en el `PATH`, sin entradas
relativas, sin las que están dentro del repo y sin las que terminan en `node_modules/.bin` (con `npx`, npm antepone el
`node_modules/.bin` del repo con ruta absoluta, y ahí podría haber un `opencode` plantado). Imprime en stderr la ruta
que usa. Si el único `opencode` es uno de los descartados, falla (127) con el próximo paso y no lo ejecuta. Al hijo le
pasa el entorno con la marca, sin las variables `npm_*` ni las entradas que npx agregó al `PATH`; los comandos que corre
opencode la heredan.

Códigos de salida: el de opencode; 127 si no lo encuentra; 126 si no se puede ejecutar; 128 + el número de la señal si
lo mató una señal (143 con SIGTERM). Ctrl+C llega a todo el grupo de procesos: el lanzador ignora SIGINT, reenvía
SIGTERM y SIGHUP y sale recién cuando sale opencode, así que no queda ningún proceso vivo. No lo verificamos con una
sesión real del modelo: la prueba con git real usa un binario que se llama `opencode`, y la herencia del entorno la da el
propio proceso hijo.

_Plugin `shell.env` como alternativa al lanzador (probado con opencode 1.19.6, 2026-12-15): viable._ Un plugin de
proyecto en `.opencode/plugins/mark.js`:

```js
export const Mark = async () => ({
  'shell.env': async (_input, output) => {
    output.env.SDLC_AGENT = 'opencode';
  },
});
```

Prueba real, no interactiva, con `opencode run -m opencode/deepseek-v4.1-flash-free` y `SDLC_AGENT` fuera del entorno:
se le pidió al modelo correr `env | grep SDLC_AGENT` con el shell tool. Con el plugin salió `SDLC_AGENT=opencode`; en un
directorio sin plugin, sin salida. Así que el hook sí le pone la marca al shell tool, sin lanzador. No probamos el shell
de usuario ni el PTY de la TUI, ni un `git commit` completo contra el gate. El lanzador sigue siendo el camino
documentado: `init --agent opencode` todavía no escribe el plugin, y el plugin no es mejor en seguridad (es código que
opencode ejecuta al abrir el repo, como un binario plantado). Si se quiere sin lanzador, copiar el plugin de arriba
sirve hoy.

Si opencode se lanza sin el lanzador, el hook lo detecta por el árbol de procesos mientras `opencode` esté en
`process.gate.agents` (está en la lista por defecto); si tampoco está ahí, el commit pasa como de persona y queda
`ref.unattended`, que la auditoría señala en el review. `sdlc doctor` avisa (`!`, sin fallar) si falta el binario o si
`opencode` no está en `process.gate.agents`. Los plugins de opencode (hooks propios sobre sus tools, como el
`PreToolUse` de Claude Code) son otra capa y no se instalan acá.

## Primer flow

Con el cliente conectado, pedile al agente algo así:

> Abrí un flow en el workspace `platform` para "Reembolsos automáticos", tipo `feature`, y
> arrancá el discovery del PRD.

El agente llama `start_flow`, después `get_role_prompt(product-manager, prd-discovery)` y
sigue con las preguntas de discovery. `get_flow_state` dice en qué punto está el flow en
cualquier momento, y el panel muestra su historial. Para un arreglo chico usá tipo `fix` o
`improvement`: va por la nota de cambio en vez de PRD y RFC.

En un workspace con Jira y origen `ticket` (ver
[Proceso del workspace](#proceso-del-workspace-origen-documentos-y-tareas)), el pedido parte
del ticket:

> Abrí un flow en el workspace `prj` desde el ticket PRJ-101.

El agente llama `start_flow` con `external_ref: "PRJ-101"`: lee el ticket, arma el borrador de
backlog y devuelve el link para que un product-manager confirme los criterios; no hay PRD ni
RFC.

Con `process.review.enabled`, el review deja comentarios en las líneas del PR y un resumen
por eje.

La tab Métricas del panel muestra el ciclo del workspace: tiempo por fase, esperas de aprobación,
primera pasada y retrabajo, gate por repo con sus motivos de bloqueo y bypass, y las corridas de
evals ([docs/runbook-evals.md](docs/runbook-evals.md)). Es sólo lectura y se apaga con
`ADMIN_METRICS_ENABLED=false`.

## Si algo falla

| Síntoma                                                                              | Causa y salida                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sdlc server init` dice que ya existe el volumen `sdlc-{nombre}_pg-data`             | El volumen es de una instancia anterior con ese nombre. `init` no escribió nada. Sin datos que conservar: `docker volume rm sdlc-{nombre}_pg-data` (borra esos datos; falla si un contenedor todavía lo usa) o usá otro `--name`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Las migraciones de `sdlc server init` fallan con `28P01`                             | La `POSTGRES_PASSWORD` del `.env` no coincide con la del volumen de una instancia anterior, y el directorio de la instancia ya quedó escrito. Los pasos para empezar de cero o conservar los datos están en [docs/runbook-server-docker.md](docs/runbook-server-docker.md#problemas-conocidos).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `/oauth/authorize` responde 503 `OIDC identity provider not configured`              | Falta la config OIDC. Revisá `auth.oidc` o las variables `OIDC_*` / `GOOGLE_*` y el log `effective config resolved`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| El login termina en "Cuenta sin alta"                                                | El email no tiene membresía en ningún workspace. Un admin lo da de alta en el panel.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Google rechaza el login con `redirect_uri_mismatch`                                  | `PUBLIC_URL` no coincide con el redirect URI registrado: tiene que ser exactamente `<PUBLIC_URL>/oauth/callback`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `submit_prd` devuelve `published: false`                                             | El doc store falló (credencial, carpeta). El flow avanza igual y el hash queda guardado; el motivo está en `publish_error`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `submit_qa_results` o `submit_review_outcome` rechazan "no-op"                       | El workspace no tiene `pr_provider`: sin un PR real no hay nada que firmar. Configurá la integración.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| El gate bloquea todo con el server caído                                             | Es a propósito: falla cerrado. `sdlc bypass --reason "…"` mientras tanto.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| El hook de git niega en sesión de agente (`sdlc: git no deja actualizar …`)          | El mensaje dice el motivo y el próximo paso. Con `no_lease` o `expired`: `claim_story` de la historia (`sdlc gate status` muestra el lease). Con `default_branch`: creá una rama o un worktree en `.claude/worktrees/`. Con "no se pudo consultar al server": esperá o pedile el bypass a una persona (`sdlc bypass`). Con "no se permite redirigir el repositorio": corré git sin `GIT_DIR`/`GIT_COMMON_DIR`/`GIT_NAMESPACE`. Para ver qué detecta el hook en tu sesión: `sdlc gate status` (modo, hooks path, hook encadenado y la marca de agente) y `sdlc doctor` (git ≥ 2.28, hooks path, sha del hook, rutas de `node` y del bundle, `SDLC_AGENT` y un dry-run en un repo temporal). En `observe` nada se niega salvo las evasiones: `sdlc gate status` y el panel muestran lo que se habría negado. |
| `sdlc doctor` marca el hook de git (hook ausente, otro sha, hooks path o git < 2.28) | Cada línea trae el comando: `sdlc init --git-hook <modo>` reinstala el hook (refresca las rutas absolutas de `node` y del bundle, y los wrappers de husky o lefthook); con git < 2.28 actualizá git primero. Si una persona quiere sacar el hook de su repo: `sdlc init --git-hook off`, o `git -c core.hooksPath= commit` desde su terminal.                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Un commit de una persona no registra `ref.unattended` o el hook la trata como agente | La persona no tiene que tener `SDLC_AGENT` en su shell ni un agente entre los procesos ancestros (`sdlc gate status` muestra la marca detectada). Sin marca el hook permite y registra en segundo plano; si el server no contesta, la línea queda en `.git/sdlc/ref-check.log`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `request_code_review` rechaza con "Auditoría de commits"                             | Con `process.gate.audit: enforce`, el PR tiene commits sin `ref.allowed` de la historia (hooks desactivados, escritura directa en `.git`, sesión sin marca de agente), más de 250 commits, o el provider no pudo listarlos. El mensaje lista sha, autor y committer. Rehacé esos cambios desde una sesión con lease o pedile el bypass a una persona; mientras pasás el workspace a `warn`, que acepta y deja la lista en el PR. Detalle en [docs/runbook-review.md](docs/runbook-review.md#auditoría-de-commits-del-pr).                                                                                                                                                                                                                                                                                  |
| Una integración falla con `Env var SECRET_… not set`                                 | Falta la variable del secreto en el contenedor. Agregala a `infra/.env.local` y recreá el server (`up -d server`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Notion: `doctor` marca `notion base` en fallo                                        | 404: la base no está compartida con la integración o `data_source_id` está mal (en la conexión de Notion: _Content access_ → _Edit access_; y usá el id de la fuente de datos, _Copy data source ID_, no el de la URL). 403: faltan capabilities en la integración (_Read/Update/Insert content_). 401: el token no vale; corré `sdlc server credentials notion`.                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Jira responde 401 o 403 (`Jira no disponible (status 401)`)                          | 401: el email o el API token no valen; generá un token nuevo y corré `sdlc server credentials jira`. 403: el usuario no tiene _Browse projects_ en el proyecto, o el `project_key` o el `site` están mal. `sdlc server integrations check {workspace}` lo reproduce.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `start_flow` o `create_stories` rechaza un ticket por Component                      | El ticket no tiene Component, tiene más de uno o el que tiene no está en `component_map`. Si en tu Jira el Component vive en un campo custom y no en el estándar, configurá `component_field` (`customfield_10334`) en los settings de Jira; el mensaje nombra el campo cuando no es el estándar. Corregilo en Jira (un Component, el del repo donde se implementa) o sumá el Component a `component_map`, y volvé a llamar: no se registró nada.                                                                                                                                                                                                                                                                                                                                                          |
| `claim_story` bloqueado por `PROPUESTO` o por `is blocked by`                        | El ticket ancla todavía tiene puntos marcados `PROPUESTO` (se resuelven en Jira), o la historia está bloqueada por un ticket que no está terminado. Resolvelo en Jira y reintentá.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| La confirmación del borrador quedó invalidada                                        | Cambió la descripción del ticket ancla o del ticket de la historia después de confirmar. Corré `sync_ticket_spec` y pedí la confirmación de nuevo.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| El evento `doc.mirror.failed` en el historial del flow                               | Falló la copia a un destino secundario de documentos (credencial, repo o rama). El principal ya quedó publicado; el evento sale al agotar los reintentos y no trae el motivo: el motivo de cada intento está en el log del server (`evt: doc.mirror`, campo `error`). Revisá el destino con `sdlc server integrations check {workspace}`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| El gate bloquea una ruta, el test de un repro o un tag                               | Leé el mensaje: dice la regla (`protected_paths`, `repro_test` o `release`), la `reason` y la salida que definió el equipo. Rutas: seguí la `exception` (por ejemplo, una migración nueva). Test del repro: lo corrige una persona. Tag: pedí la aprobación (`request_release_approval`) para ese tag y ese commit; un tag movido da `release_sha_mismatch` y hay que pedirla de nuevo. Si hace falta saltearlo, una persona corre `sdlc bypass --reason "…"` en su terminal (queda registrado). Para apagar la puerta, sacá la clave de `process.gate` (`protected_paths`, `lock_repro_tests` o `release`), aplicá la config con `sdlc server integrations apply` y corré `sdlc init` en cada repo.                                                                                                       |
