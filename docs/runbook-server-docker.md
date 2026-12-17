# Runbook: instancia del server con `sdlc server` (local o nube)

Cómo crear, actualizar, volver atrás y diagnosticar una instancia del server sdlc con el CLI `@nigav/sdlc`. Sirve igual en una laptop y en una VM: el CLI genera un directorio con un `docker compose` y usa las imágenes publicadas en GHCR.

Para las credenciales externas (Google, Drive, GitHub), ver [runbook-credenciales.md](runbook-credenciales.md).

## Qué hace falta

- Docker con compose v2.20 o mayor. Comprobarlo con `docker compose version`.
- Node 20 o mayor, para `npx @nigav/sdlc`.
- **En la nube, además:**
  - una VM con Docker (alcanza 2 vCPU y 2 GB);
  - un dominio cuyo DNS (registro A o AAAA) apunte a la VM;
  - los puertos 80 y 443 abiertos al mundo. Let's Encrypt valida por el 80 (ACME HTTP-01).

## Dónde queda la instancia

```
~/.sdlc/servers/{nombre}/        0700
├── compose.yml                  0600  generado; la imagen sale del .env
├── .env                         0600  secretos, PUBLIC_URL, versión de la imagen
├── state.json                   0600  versión actual y anterior, backups, historial
├── Caddyfile                    0600  sólo con https
├── sdlc.config.yaml             0644  sólo con --config; se monta en el server (solo lectura)
└── backups/                     0700  {fecha}-{versión}.sql.gz (0600), los últimos 5
```

- El proyecto de compose se llama `sdlc-{nombre}`. Dos instancias en el mismo host no comparten red ni volumen, así que conviene usar una por cliente.
- `init` se niega a crear el directorio adentro de un repo git, para que los secretos nunca terminen versionados.

## Crear una instancia

### Local

```
npx @nigav/sdlc server init --name nigav --public-url http://localhost:3100 --admin vos@ejemplo.com
```

- El server queda en `127.0.0.1:3100` y Postgres no publica puertos.
- Sin `--version` usa la última versión de GHCR.
- Muestra el diff de los archivos, con los secretos tapados (solo los últimos 4 caracteres), y pide confirmación.
- Después baja las imágenes, migra, levanta y espera a que responda healthy.
- Por último guía las credenciales. Cada paso se puede saltear.

### Nube (https con Caddy)

En la VM:

```
npx @nigav/sdlc server init --name nigav --public-url https://sdlc.ejemplo.com --admin vos@ejemplo.com
```

- Con `https://` se suma el servicio `caddy` (profile `tls`). Caddy saca y renueva el certificado solo, y el server queda en loopback (`127.0.0.1:3100`, cambiable con `--port`).
- El contacto de Let's Encrypt por default es el primer admin. Se cambia con `--tls-email`.
- Una URL pública sin https no avanza si no se pasa `--insecure`. Con ese flag el panel tampoco anda, porque la cookie de sesión es `Secure`, así que solo sirve para pruebas en una red cerrada.

> Estado: probado el 2026-12-01 en una VM e2-micro de GCP con `https://{ip}.sslip.io`: Caddy sacó el certificado de Let's Encrypt solo y `http://` redirige a `https://`. Los puertos 80 y 443 tienen que llegar desde internet (firewall de la nube, o reenvío en el router si es una máquina en casa).

### Sin preguntas (scripts)

```
npx @nigav/sdlc server init --name N --public-url URL --admin a@x.com --version 0.0.2 --yes
```

`--yes` saltea las credenciales: se cargan después con `sdlc server credentials`. También deja los diagramas apagados; sumá `--diagrams` para prenderlos.

### Diagramas

Los PRD y RFC pueden tener diagramas mermaid. Para publicarlos como imagen en Drive hace falta el servicio `diagrams`, que trae Chromium y es la imagen más pesada. Por eso `init` pregunta y, por default, no lo levanta: sin él, el diagrama va como bloque de código en el documento.

Para prenderlo después, en `~/.sdlc/servers/{nombre}/`:

1. En `.env`, sumá `diagrams` a `COMPOSE_PROFILES` (`COMPOSE_PROFILES=diagrams`, o `tls,diagrams` con https) y agregá `DIAGRAMS_URL=http://diagrams:3100`.
2. En `state.json`, poné `"diagrams": true`, así `upgrade` y `rollback` lo actualizan.
3. Corré `docker compose up -d`.

Para apagarlo, lo inverso, y `docker compose up -d --remove-orphans`.

**Instancias creadas antes de #126** (diagramas opcionales): su `compose.yml` tiene el servicio `diagrams` sin `profiles: ["diagrams"]` y, en `server`, `DIAGRAMS_URL: http://diagrams:3100` fijo. Ahí tocar `.env` no alcanza: `diagrams` se levanta igual y el server le sigue pidiendo las imágenes. `upgrade` no regenera `compose.yml` (sólo cambia las imágenes en `.env`), así que para apagar diagramas en esas instancias hay que regenerarlo a mano, igualándolo con el que genera `init` hoy:

1. En el servicio `diagrams`, agregá `profiles: ["diagrams"]` debajo de `image:`.
2. En `server`, cambiá `DIAGRAMS_URL: http://diagrams:3100` por `DIAGRAMS_URL: ${DIAGRAMS_URL:-}` (vacío = sin renderer, el diagrama va como código).
3. Seguí los pasos de apagado de arriba: sacá `diagrams` de `COMPOSE_PROFILES` y `DIAGRAMS_URL` de `.env`, `"diagrams": false` en `state.json` y `docker compose up -d --remove-orphans`.

Para saber si una instancia es de antes: `grep -c 'profiles: \["diagrams"\]' ~/.sdlc/servers/{nombre}/compose.yml` devuelve `0`.

El servicio cierra Chromium después de `BROWSER_IDLE_MS` (default 60 s) sin pedidos y lo relanza en el próximo. Cada Chromium usa un perfil temporal `/tmp/chromium-*` (tmpfs, en memoria) que se borra al cerrarlo (#174; antes quedaba uno por cada relanzamiento). Con el servicio sin pedidos por más de `BROWSER_IDLE_MS`, `docker exec <contenedor> ls /tmp` no tiene que mostrar ningún `chromium-*`; si muestra, es un bug.

### Con workspaces desde un YAML (`--config`)

```
npx @nigav/sdlc server init --name N --public-url URL --admin a@x.com --config ./sdlc.config.yaml
```

En modo interactivo, `init` pregunta la ruta (Enter para no usar uno). Antes de crear nada valida el archivo (existe, claves conocidas, cada workspace con `id` y `name`) y se niega con el motivo si no sirve. Lo copia a la instancia con permisos 0644, y el compose monta `./sdlc.config.yaml:/app/sdlc.config.yaml:ro` en el servicio `server` con `SDLC_CONFIG=/app/sdlc.config.yaml`: el server crea los workspaces, grupos y dominios permitidos al arrancar, sin pasos manuales. Sin `--config` el compose es el mismo de siempre.

- La copia de la instancia es la que manda: para cambiarla, editá `~/.sdlc/servers/{n}/sdlc.config.yaml` y corré `docker compose -p sdlc-{n} restart server` (se lee al arrancar).
- Modo 0644, a propósito (el resto de los archivos son 0600): el server corre dentro del contenedor como `node` (uid 1000) y lee el archivo por el bind mount; en un host Linux donde quien corrió `init` tiene otro uid, un 0600 no se podría leer y el server arrancaría sin la config. No expone secretos: el YAML sólo lleva referencias (`clientSecretRef: aws-sm://…`), y la carpeta de la instancia es 0700, así que otros usuarios del host no llegan a él. Si la instancia es de antes de este cambio: `chmod 644 ~/.sdlc/servers/{n}/sdlc.config.yaml` (`doctor` lo detecta).
- Las instancias creadas antes de esta opción no lo tienen montado: `doctor` avisa si hay un YAML sin montar.

### Baseline

El 2026-11-29 se midió en Docker Desktop sobre macOS, sin imágenes en local: **51 s** desde `init` hasta healthy, sin contar las credenciales.

El 2026-12-01, en una VM e2-micro de GCP (1 GB de RAM, 2 GB de swap) y con diagramas: **774 s**, casi todo bajando la imagen de diagramas. Sin diagramas no se baja.

## Conectar un repo

Al final, `init` imprime el comando:

```
npx @nigav/sdlc init --server {PUBLIC_URL}
```

Los workspaces se crean desde el panel (`{PUBLIC_URL}/admin`, con id y nombre); los groups no: salen únicamente de `sdlc.config.yaml` (`sdlc server init --config`, ver `docs/runbook-organizacion.md`). Los admins son los emails de `--admin`, que van en `ADMIN_EMAILS` del `.env`.

## Diagnosticar

```
npx @nigav/sdlc server doctor --name nigav
```

No cambia nada. En una instancia sana tarda unos segundos; cada chequeo espera hasta 10 s (migraciones, 30 s). Si en una máquina chica algún chequeo dice "no respondió en N s" con la instancia andando, repetilo con `--timeout 60`. Sale con 0 si está todo bien (las advertencias no cuentan) y con 2 nombrando los chequeos que fallan.

| Chequeo | Falla cuando | Arreglo |
|---|---|---|
| docker | no hay `docker compose` | instalar Docker |
| contenedores | alguno no corre o no está healthy. `starting` es solo una advertencia. Con https, también exige `caddy` | `docker compose -p sdlc-{n} ps` y `logs server` |
| health / versión | `/health` no responde, o su versión no es la de `state.json` | `sdlc server upgrade {versión}` o `rollback` |
| migraciones | `migrate --check` lista pendientes | `docker compose -p sdlc-{n} --profile migrate run --rm migrate` |
| configuración | falta el login. Sin doc store o sin PRs es solo una advertencia | `sdlc server credentials google`; integraciones en el panel |
| https | la URL es pública y no es https | recrear la instancia con `https://` |
| permisos | el directorio no es 0700, o los archivos no son 0600 (el `sdlc.config.yaml` es 0644) | el `chmod` que imprime el chequeo |
| sdlc.config.yaml | el YAML de la instancia es inválido (falla). Informa si hay uno y cuántos workspaces declara; advertencia si está sin montar en `compose.yml` | corregir el archivo y `restart server` |
| backups | advertencia: no hay backups o el último tiene más de 30 días | `sdlc server upgrade` hace uno |
| workspace {id}: jira | el `secret_ref` de Jira no tiene su variable en el `.env`, Jira no responde, el token no ve el proyecto o el `site` no es `*.atlassian.net`. Advertencia si el token puede escribir (ADD_COMMENTS, CREATE_ISSUES, EDIT_ISSUES, TRANSITION_ISSUES) | `sdlc server credentials jira --workspace {id}`; usuario de servicio con sólo "Browse projects" |
| workspace {id}: component_map / doc_store[n] | `flow_origins` incluye `ticket` con `component_map` vacío, o un destino de `doc_store` no resuelve (campo faltante o variable del secreto ausente en el `.env`). Sólo se chequean los workspaces con Jira, `process` o varios destinos | corregir el campo que nombra el chequeo, en el panel |

El doctor también imprime el comando para verificar la procedencia de la imagen:

```
gh attestation verify oci://ghcr.io/nigavazquez/sdlc-mcp:{versión} --owner nigavazquez
```

## Integraciones

La configuración de los workspaces (Jira, destinos de documentos, PR provider y `process`) se carga con un archivo JSON, el mismo de `infra/integrations.example.json` y de `seed:integrations`. El server tiene que estar corriendo.

```
npx @nigav/sdlc server integrations validate integrations.json --name nigav   # errores por ruta; no toca la base
npx @nigav/sdlc server integrations apply integrations.json --name nigav      # diff, confirmación y respaldo
npx @nigav/sdlc server integrations export prj --name nigav                   # el JSON vigente (sin workspace: todos)
npx @nigav/sdlc server integrations check prj --name nigav                    # prueba los adapters
```

- `apply` muestra el diff por workspace, pide confirmación (`--yes` en scripts) y antes de escribir guarda `integrations.{workspace}.{fecha}.json` (0600) en el directorio de la instancia con lo que había en los workspaces que el archivo toca.
- `check` publica y borra un archivo de prueba en cada destino de documentos. En Drive deja la carpeta `_sdlc-check` (vacía). Si el borrado falla, el chequeo dice cuál archivo quedó para borrarlo a mano.
- **Volver atrás**: `export` antes de cambiar (o el respaldo que dejó `apply`) y `apply` de ese archivo después. Los workspaces que el cambio creó no están en el respaldo y quedan: el panel no los borra, ver [Sacar un workspace vacío](runbook-organizacion.md#sacar-un-workspace-vacío).

## Unir workspaces

`sdlc server workspaces merge --name mi-org --from equipo-a,equipo-b --into equipo [--copy-members] [--dry-run] [--yes]` (CLI y
server 0.3.0 o mayor). Muestra el plan, pide escribir el nombre del destino, hace el backup y lo verifica, frena el server,
une y lo vuelve a levantar. El backup queda en `backups/` de la instancia y el comando muestra al final cómo volver a él
(se pierde lo registrado después). Procedimiento, verificación y vuelta atrás, para esta instancia y para la del repo, en
[Unir workspaces](runbook-organizacion.md#unir-workspaces).

## Actualizar

Antes de actualizar, leé la sección "Al actualizar" de esa versión en `apps/server/CHANGELOG.md` o en el Release `server-vX.Y.Z`.

```
npx @nigav/sdlc server upgrade 0.0.3 --name nigav     # sin versión: la última de GHCR
```

1. Baja las imágenes nuevas. Si el pull falla, la instancia queda igual y no se tocó nada.
2. Hace un backup de la base en `backups/` (`pg_dump --clean`, gzip, 0600) y guarda los últimos 5.
3. Cambia la versión en el `.env` y aplica las migraciones con la imagen nueva. Si fallan, el `.env` vuelve a la versión anterior y el server no se toca.
4. Recrea `server` (y `diagrams`, si la instancia lo usa) y espera hasta 90 s a que respondan healthy con la versión nueva.
5. Si no llegan, ofrece el rollback en el momento y sale con **3**.

Antes de actualizar, con `process.gate` en algún workspace: el server valida los globs al leer la config
guardada, y un glob inválido descarta todo `process` del workspace. Bajá las configs con
`sdlc server integrations export --name {n} --out integraciones.json` y validalas con
`sdlc server integrations validate integraciones.json --name {n}`.

`upgrade` y `rollback` nunca regeneran `compose.yml`: sólo cambian las imágenes del `.env`. Por eso el montaje del `sdlc.config.yaml` y el YAML de la instancia se conservan.

Medido entre 0.0.1 y 0.0.2: 51 s con el pull y unos 5 s con las imágenes ya bajadas.

## Volver atrás

```
npx @nigav/sdlc server rollback --name nigav
```

- Vuelve a la versión `previous` de `state.json` cambiando solo el tag de la imagen, sin build, en unos 3 a 6 s.
- La base queda como está, con el esquema de la versión nueva. Mientras las migraciones sean aditivas, la versión anterior funciona igual.

Si el problema son las respuestas compactas de las tools (a un agente le faltan datos), tampoco hace falta volver de versión: agregá `VERBOSE_RESPONSES=*` (o una lista de workspaces) al `.env` de la instancia y recreá sólo el server con `docker compose up -d server`. Al arrancar loguea `verbose MCP responses` con los workspaces, y cada respuesta sale con `"mode":"verbose"` en el log `evt:"response"`. Para volver al compacto, sacá la línea y recreá de nuevo.

Si lo que cambió fue la configuración de los workspaces, no hace falta volver de versión: `integrations export` antes de cambiar y `integrations apply` del respaldo para volver (ver [Integraciones](#integraciones)).

Si la versión nueva traía una migración destructiva, o si hay que deshacer datos:

```
npx @nigav/sdlc server rollback --name nigav --restore-db latest        # o el archivo de backups/
```

- Pide escribir el nombre de la instancia, aunque se pase `--yes`, porque **se pierde todo lo que pasó en la base después del backup**.
- Frena el server, vacía el schema, restaura el dump y lo vuelve a levantar.

## Problemas conocidos

- **Si `init` falla a mitad de camino (pull, migraciones o up):** los archivos quedan escritos. Corregí la causa y borrá el directorio para volver a empezar, o seguí con `docker compose` en ese directorio.
- **`init` dice que ya existe el volumen `sdlc-{nombre}_pg-data`:** quedó de una instancia anterior con ese nombre (el directorio se borró pero el volumen no) y tiene otra contraseña de Postgres. `init` sale antes de escribir nada. Para seguir: `docker volume rm sdlc-{nombre}_pg-data` (borra esos datos de forma permanente: sólo si no los necesitás) o elegí otro `--name`. Si Docker no responde a la consulta del volumen, `init` sigue como siempre.
- **Las migraciones fallan con `28P01` (`password authentication failed`):** la `POSTGRES_PASSWORD` del `.env` no coincide con la del volumen, que viene de una instancia anterior. `init` ya escribió el directorio de la instancia, así que un `init` nuevo con el mismo nombre se niega ("ya existe"). Sin datos que conservar: `docker compose -p sdlc-{nombre} down -v && rm -rf ~/.sdlc/servers/{nombre}` (con `--root`, el directorio a borrar es `{root}/{nombre}`, el que imprime el aviso, no el de por defecto) y volvé a correr `init` (borra el volumen y sus datos). Con datos que conservar: poné en el `.env` la `POSTGRES_PASSWORD` original y seguí desde el directorio de la instancia (`cd` ahí: está el `compose.yml`) con `docker compose -p sdlc-{nombre} --profile migrate run --rm migrate && docker compose -p sdlc-{nombre} up -d`.
- **El paso de Drive usa el puerto 8765 del host:** si está ocupado, el paso se saltea.
- **Métricas:** con `OTEL_METRICS_ENABLED=true` y `OTEL_EXPORTER_OTLP_ENDPOINT` el server exporta por OTLP/HTTP (`/v1/metrics`) todos sus contadores e histogramas, cada `OTEL_METRIC_EXPORT_INTERVAL` ms (default 60000). Sin la variable no se registra ningún MeterProvider y el server se comporta como siempre. Prendida sin endpoint, el arranque falla. Si el collector no responde, las tools siguen y el log trae `otel.metrics.export_failed` (warn, a lo sumo una vez por minuto). Para apagarlo: sacar `OTEL_METRICS_ENABLED` del `.env` y recrear el server. Sin exporter, las fuentes siguen siendo los eventos de los flows y los logs (`docker compose -p sdlc-{n} logs server`).
