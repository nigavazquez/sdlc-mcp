---
architecture_mode: hybrid
codebase_status: existing
existing_repo: https://github.com/nigavazquez/sdlc-mcp
---

# RFC: `sdlc server`: crear, actualizar, volver atrás y diagnosticar una instancia

**Autores:** Nicolas Vazquez
**Fecha:** 2026-11-26
**Estado:** Aprobado (2026-11-27)
**PRD origen:** https://docs.google.com/document/d/1k7fYo__xiDTO-Bl089RKb_RUh-mLdxhVX-SICbebZ7Q/edit?usp=drivesdk

## Context

El PRD `cli-sdlc-server` (aprobado el 2026-11-26) pide que una persona, de nigav o de afuera, tenga una instancia de sdlc funcionando en menos de 15 minutos, local o en cualquier host con Docker, y que actualizar sea repetible y con vuelta atrás. Hoy la instancia nigav se levanta con `infra/compose.yml` construyendo la imagen desde el código, y la de producción con `infra/compose.prod.yml` + `infra/scripts/deploy.sh`, atada a AWS (ECR, Secrets Manager, instance role).

El camino ya existe a medias: una imagen única con server, panel y migraciones; un runner de migraciones idempotente; un health check; Caddy para TLS. Falta publicarla, sacarle la dependencia de AWS y envolverla en un asistente que genere configuración y secretos, guíe las credenciales externas y verifique el resultado.

## Architecture context

### Architecture mode

`hybrid`. Se reusan la imagen (`infra/docker/Dockerfile`), el runner de migraciones, el health check, la secuencia de `deploy.sh` y la terminación TLS con Caddy. Lo nuevo son los comandos `sdlc server *` dentro de `@nigav/sdlc`, la plantilla de compose que generan, la publicación de la imagen en GHCR y dos agregados chicos al server (`--check` en migraciones y un resumen de configuración en `/health`).

### Existing components reused

- `infra/docker/Dockerfile`: imagen única (server + panel + migraciones); se publica tal cual.
- `apps/server/src/state/migrate-cli.ts` y `migrate.ts`: migraciones idempotentes anotadas en `_sdlc_migrations`.
- `apps/server/src/secrets/env.ts`: backend `env` que resuelve `aws-sm://{name}` desde `SECRET_{NAME}`. Las instancias nuevas lo usan, sin AWS.
- `apps/server/src/config/secret-env.ts`: los campos que aceptan secret-ref.
- `infra/compose.prod.yml`: base de la plantilla (read-only, `no-new-privileges`, logging con rotación, Postgres sin puertos publicados).
- `infra/caddy/Caddyfile`: TLS automático con Let's Encrypt.
- `infra/scripts/deploy.sh`: orden pull → migrar → up → esperar healthy, que `upgrade` reimplementa en TypeScript.
- `apps/server/scripts/google-drive-auth.ts`: autorización de Drive en Mi unidad.
- `packages/cli` (`init`, `doctor`, `Prompter`, `terminalPrompter`): patrón de asistente con diff y confirmación.

### Codebase context

- CLI: `packages/cli/src/server/` nuevo (`init.ts`, `upgrade.ts`, `rollback.ts`, `doctor.ts`, `compose.ts`, `docker.ts`, `state.ts`), registrado en `cli.ts` como `sdlc server {sub}`. Sin dependencias nuevas: `node:child_process` para `docker compose`, `node:crypto` para secretos. Las plantillas (compose, Caddyfile, `sdlc.config.yaml`) se embeben como strings en el bundle de esbuild.
- Server: `migrate-cli.ts` suma `--check`; `GET /health` suma `version` y `setup`. Tests con vitest, mensajes en español.
- CI: workflow nuevo `.github/workflows/release-server.yml`, por tag `server-v*`.
- Docs: `docs/runbook-server-docker.md` (local y nube) y `docs/runbook-credenciales.md` (Google OAuth, Drive y GitHub). `docs/runbook-deploy-prod.md` queda para el deploy en AWS existente.

### Integration points

- **Imagen**: `ghcr.io/nigavazquez/sdlc-mcp:{versión}`, inmutable. La consumen la plantilla de compose y `upgrade`/`rollback`.
- **`docker compose`** (v2) en el host: la única dependencia del CLI para manejar la instancia. `doctor` y `init` verifican que exista.
- **`/health`**: lo consumen `doctor`, `upgrade` (esperar healthy) y el healthcheck de compose.
- **Migraciones**: `node dist/state/migrate-cli.js [--check]` dentro de la misma imagen, vía el servicio `migrate` del compose.
- **Autorización de Drive**: `node dist/scripts/google-drive-auth.js` dentro de la imagen (se agrega al build del server).
- **`sdlc init`** (repos): sin cambios; al final de `server init` se imprime la URL que se le pasa a `sdlc init --server`.

## Goals

- Instancia nueva funcionando, con credenciales externas listas, en < 15 min (PRD), medido desde `sdlc server init` hasta `doctor` sin fallas.
- `upgrade` con downtime < 5 min y `rollback` a la versión anterior en < 5 min, sin rebuild.
- `doctor` sobre una instancia sana en < 10 s.
- Cero secretos en texto plano en un repo o en la salida del CLI: los secretos viven en un archivo 0600 fuera de cualquier repo y se muestran truncados.
- La misma imagen y la misma plantilla sirven en local y en cualquier host Linux con Docker.

## Non-goals

- Automatizar un proveedor (Terraform, Cloud Run, ECS, Fly). `infra/terraform` sigue siendo el deploy AWS de nigav.
- Alta disponibilidad: una instancia es un host con Postgres en el mismo compose.
- Gestores de secretos externos para instancias nuevas (Secrets Manager, Vault): el backend `aws` existente no cambia.
- Crear automáticamente el client OAuth de Google o el PAT de GitHub: se guía y se verifica, no se crea.
- Restaurar la base automáticamente en un `rollback`: las migraciones son aditivas; la restauración es un paso explícito.

## Design

### Architecture overview

```mermaid
flowchart TB
  persona["Persona o agente"]
  cli["CLI: sdlc server"]
  ghcr[("GHCR: imágenes")]
  cli -->|genera| dir["Directorio 0700"]
  subgraph servicios["docker compose"]
    caddy["caddy (https)"] --> server["server"]
    server --> pg[("postgres")]
    server -.-> diagrams["diagrams"]
  end
  persona -->|https| caddy
  cli -->|pull, migrar, up| servicios
  ghcr -->|por versión| servicios
  server --> ext["Google y GitHub"]
```

Una instancia es un directorio en el host (laptop o VM con Docker) más un proyecto de `docker compose`. El directorio es `~/.sdlc/servers/{nombre}/`, con permisos 0700 y fuera de cualquier repo.

| Archivo | Permisos | Qué tiene |
|---|---|---|
| `compose.yml` | 0600 | Generado por `init`; usa la imagen `ghcr.io/nigavazquez/sdlc-mcp:{versión}` |
| `.env` | 0600 | Secretos, `PUBLIC_URL` y versión de la imagen |
| `sdlc.config.yaml` | 0600 | Tenant, administradores y auth OIDC, sin secretos |
| `Caddyfile` | 0600 | Sólo si `PUBLIC_URL` es https |
| `state.json` | 0600 | Versión actual y anterior, backups e historial |
| `backups/{fecha}-{versión}.sql.gz` | 0600 | Dump de la base previo a cada `upgrade` |

| Servicio del compose | Cuándo corre | Qué hace |
|---|---|---|
| `postgres` | Siempre | Base de datos, sin puertos publicados |
| `migrate` | A demanda (profile `migrate`) | Aplica las migraciones con la misma imagen y sale |
| `server` | Siempre | MCP, panel y `/health`; en local publica `127.0.0.1:{puerto}` |
| `caddy` | Sólo con https (profile `tls`) | TLS con Let's Encrypt en los puertos 80 y 443 |

Comandos:

- `sdlc server init [--name nigav] [--public-url URL] [--admin email,...] [--version X] [--yes]`
  1. Verifica `docker compose version` y que el directorio no exista (si existe, propone `upgrade`).
  2. Pregunta nombre, URL pública y administradores.
  3. Genera `OAUTH_SIGNING_SECRET`, `ADMIN_SESSION_SECRET` y `POSTGRES_PASSWORD` con `crypto.randomBytes(32)`.
  4. Guía Google OAuth: imprime el redirect URI exacto (`{PUBLIC_URL}/oauth/callback`) y pide client id y secret, con entrada oculta.
  5. Escribe los archivos, mostrando el diff (patrón de `sdlc init`), y pide confirmación.
  6. `docker compose pull`, después `run --rm migrate`, después `up -d` y espera healthy.
  7. Guía Drive (`docker compose run --rm -it server node dist/scripts/google-drive-auth.js`; el resultado va a `SECRET_GDRIVE_USER`) y GitHub (PAT fine-grained con Issues y Pull requests de lectura y escritura; va a `SECRET_GITHUB_TOKEN`). Las dos se pueden saltear y completar después con `sdlc server credentials drive|github|google`.
  8. Corre `doctor` e imprime la URL del panel y el comando `npx @nigav/sdlc init --server {URL}`.
- `sdlc server upgrade [{versión}] [--name]`: lee `state.json`, hace un backup de la base (`pg_dump` dentro del contenedor, gzip), pull, migrar, cambiar la versión en `.env`, `up -d server` y esperar healthy (90 s). Si no llega a healthy, ofrece `rollback` en el acto.
- `sdlc server rollback [--name] [--restore-db {backup}]`: vuelve `.env` a la versión anterior de `state.json` y hace `up -d server`. Con `--restore-db` frena el server, restaura el backup y lo levanta; pide confirmación porque pierde los datos posteriores.
- `sdlc server doctor [--name]`: chequea docker, contenedores healthy, `/health` (versión igual a la de `state.json`), migraciones (`migrate --check`), `setup` de `/health`, https si la URL no es localhost, permisos 0600/0700 y antigüedad del último backup.
- `sdlc server credentials google|drive|github`: re-ejecuta el paso guiado de esa credencial y reinicia el server.

Local y nube usan el mismo flujo. Con `PUBLIC_URL=http://localhost:{puerto}` no hay Caddy y el server publica `127.0.0.1:{puerto}`. Con `https://{dominio}` se activa el profile `tls` y Caddy toma el 80 y el 443. En la nube, la persona crea una VM con Docker, apunta el DNS y corre `npx @nigav/sdlc server init` en la VM.

### Data model

`state.json` (0600):

```ts
type ServerState = {
  version: 1;
  name: string;                 // "nigav"
  image: string;                // "ghcr.io/nigavazquez/sdlc-mcp"
  current: string;              // "0.5.0"
  previous?: string;            // versión a la que vuelve rollback
  public_url: string;
  created_at: string;           // ISO
  backups: { file: string; version: string; at: string }[];  // últimos 5
  history: { op: 'init' | 'upgrade' | 'rollback'; from?: string; to: string; ok: boolean; ms: number; at: string }[];  // últimas 20
};
```

`.env` (0600), sólo claves conocidas:

```
SDLC_IMAGE=ghcr.io/nigavazquez/sdlc-mcp:0.5.0
PUBLIC_URL=https://sdlc.example.com
SDLC_DOMAIN=sdlc.example.com          # sólo con https
SDLC_TLS_EMAIL=admin@example.com      # sólo con https
POSTGRES_PASSWORD={hex 64}
OAUTH_SIGNING_SECRET={hex 64}
ADMIN_SESSION_SECRET={hex 64}
GOOGLE_CLIENT_ID=...
GOOGLE_CLIENT_SECRET=...
SECRET_GDRIVE_USER='{"type":"authorized_user",...}'
SECRET_GITHUB_TOKEN=github_pat_...
```

Server: `DATABASE_URL` se arma en el compose con `POSTGRES_PASSWORD`; `SECRETS_BACKEND=env`.

### API / Contracts

`GET /health` (público), aditivo:

```ts
type Health = {
  ok: true;
  catalog_version: string;
  store: 'postgres' | 'in-memory';
  version: string;                    // nuevo: versión de la imagen (SDLC_VERSION, inyectada en el build)
  setup: {                            // nuevo: sólo booleanos, nunca valores
    oidc: boolean;                    // client id y secret presentes
    docstore: boolean;                // integración de doc store configurada
    pr_provider: boolean;             // integración de PR provider configurada
    https: boolean;                   // PUBLIC_URL empieza con https://
  };
};
```

`node dist/state/migrate-cli.js --check`: no aplica nada; sale 0 si no hay migraciones pendientes y 3 si las hay, listándolas por stdout.

Imagen: `ghcr.io/nigavazquez/sdlc-mcp:{semver}` y `:{git-sha}`, linux/amd64 y linux/arm64, con attestation de build provenance (`actions/attest-build-provenance`). Nunca se publica `latest`; `init` sin `--version` resuelve la última semver desde la API de GHCR.

Salidas del CLI: `0` OK; `1` error; `2` `doctor` con fallas; `3` `upgrade` no llegó a healthy (rollback ofrecido).

### Security

- Secretos generados localmente con `crypto.randomBytes(32)`; directorio 0700 y `.env`/`state.json` 0600, verificados por `doctor`. El CLI se niega a crear el directorio adentro de un repo git.
- Entradas de secretos con eco apagado. En pantalla, sólo los últimos 4 caracteres.
- `/health.setup` expone sólo booleanos de configuración, nunca valores ni ids. Es información de bajo riesgo y le sirve al operador.
- Postgres sin puertos publicados (como `compose.prod.yml`); el server con `read_only`, `no-new-privileges` y usuario `node`.
- Con una URL pública que no es localhost y sin https, `init` no sigue sin `--insecure` explícito, y `doctor` falla. El login OIDC exige https en el redirect.
- Imagen con provenance verificable: `gh attestation verify oci://ghcr.io/nigavazquez/sdlc-mcp:{v} --owner nigavazquez`, que `doctor` sugiere.
- Aislamiento entre clientes: una instancia (directorio + proyecto de compose + volumen) por cliente. Los nombres de proyecto de compose se derivan de `--name`, así que dos instancias en un host no comparten red ni volumen.

### Performance

- `doctor`: unas 6 llamadas locales (docker y HTTP a localhost), presupuesto < 10 s; cada chequeo con timeout de 3 s.
- `upgrade`: el tiempo lo domina el pull (unos 150 MB comprimidos) y las migraciones (hoy 17, segundos). Downtime = recreación del contenedor del server más el arranque (start_period 30 s): < 1 min esperado, < 5 min de presupuesto.
- `init`: sin las credenciales externas, < 3 min; el resto del objetivo de 15 min es para Google y GitHub, que la guía acorta.

## Alternatives considered

1. **Un instalador shell (`curl | bash`) en vez del CLI.** Descartada: el PRD pide el mismo `@nigav/sdlc`. Además un script no reusa el `Prompter`, el diff ni los tests de `init`, y ejecutar un script remoto con privilegios es peor para la seguridad que un paquete npm con provenance.
2. **Automatizar un proveedor (Terraform para AWS o GCP) como camino principal.** Descartada por Discovery, que eligió agnóstico. Ata el primer paso a una cuenta cloud y a permisos de IAM, lo que aleja el objetivo de 15 minutos. `infra/terraform` queda para quien ya usa AWS.
3. **Kubernetes / Helm chart.** Descartada: una instancia de sdlc es un server más Postgres con carga baja; sumar un cluster agrega operación que nadie pidió.
4. **Que el CLI corra el server con Node, sin Docker.** Descartada: exige Postgres instalado en el host y Node en la versión justa, y rompe la garantía de "misma imagen migra y sirve".

## Risks

| Riesgo | Tipo | Probabilidad | Impacto | Mitigación |
|---|---|---|---|---|
| Una migración no aditiva hace que `rollback` deje el server viejo contra un schema nuevo | data | M | H | Política de migraciones aditivas (chequeo en CI que rechaza `DROP`/`RENAME` sin la marca `-- breaking`); backup antes de cada `upgrade`; `--restore-db` |
| Las credenciales de Google y GitHub se llevan los 15 minutos | integ | H | M | Guía con el redirect URI exacto y los permisos mínimos; `credentials` para completarlas después; `doctor` verifica cada una |
| Un tercero expone la instancia sin TLS o con la base publicada | sec | M | H | Plantilla sin puertos de Postgres; `init` exige https fuera de localhost; `doctor` falla si no |
| Diferencias entre versiones de `docker compose` rompen la plantilla | integ | M | M | `init` y `doctor` exigen compose v2.20 o mayor; la plantilla evita features nuevas |
| El `.env` con secretos termina en un backup o un repo | sec | L | H | Directorio fuera de repos (verificado), 0600, y `backups/` sólo guarda la base |
| GHCR caído o con rate limit al hacer `upgrade` | integ | L | M | El pull va antes de tocar nada; si falla, `upgrade` sale sin cambios |

## Rollout

- **Fase 1 (instancia de prueba en la máquina de nigav)**: `server init` con `PUBLIC_URL=http://localhost:3300`, credenciales reales. Se cronometra para tener el baseline del PRD. Avanza si `doctor` pasa y `upgrade` y `rollback` entre dos versiones publicadas funcionan con downtime < 5 min.
- **Fase 2 (VM en la nube con dominio y https)**: el mismo flujo en una VM Linux con Docker, siguiendo sólo `docs/runbook-server-docker.md`. Avanza si se cumple el objetivo de < 15 min y el certificado se emite solo.
- **Fase 3 (instancia nigav y primer tercero)**: la instancia local de nigav migra a una instancia administrada por `sdlc server`, importando su base con `pg_dump`/`pg_restore` y su configuración. Se ofrece a un tercero. El gate final es la North Star del PRD: al menos 2 instancias a 60 días.

## Rollback

En la instancia, si una actualización sale mal (por ejemplo, a las 3 am):

1. `npx @nigav/sdlc server rollback --name {nombre}`. Vuelve `.env` a `SDLC_IMAGE={previous}` de `state.json` y recrea el server. Verificar con `npx @nigav/sdlc server doctor --name {nombre}`.
2. Si el server viejo no arranca contra el schema nuevo: `npx @nigav/sdlc server rollback --name {nombre} --restore-db ~/.sdlc/servers/{nombre}/backups/{último}.sql.gz`. Frena el server, restaura la base del backup previo al upgrade y lo levanta. Los datos escritos después del upgrade se pierden; el comando pide confirmación.
3. Sin el CLI: `cd ~/.sdlc/servers/{nombre} && sed -i 's|^SDLC_IMAGE=.*|SDLC_IMAGE=ghcr.io/nigavazquez/sdlc-mcp:{previous}|' .env && docker compose up -d server`. El tag anterior está en `state.json` (`previous`).

Del lado del repo de sdlc-mcp:

1. Una versión de imagen mala se marca reemplazándola por una nueva semver; los tags publicados no se borran, para no romper instancias que los usan. `init` resuelve la última semver.
2. Los agregados del server (`--check`, `/health.version`, `/health.setup`) son aditivos: revertir el commit no afecta a los clientes existentes.
3. Una versión mala del CLI se resuelve con `npm deprecate @nigav/sdlc@{v}` y un patch; las instancias no dependen de la versión del CLI para seguir corriendo.

## Observability

- **Métricas** (desde el CLI, locales; no hay telemetría hacia nigav):
  - duración de `init`, separada en pasos;
  - duración y resultado de `upgrade` y `rollback`, en `state.json` (`history`);
  - downtime medido como tiempo hasta healthy.
- **Logs**: el server ya loguea JSON con pino; `server init|upgrade` imprimen pasos con hora y duración, y con `--json` sacan una línea por paso: `{ step, ok, ms, version }`. Nunca valores de secretos.
- **Alertas**: no hay destino de alertas para instancias de terceros. `doctor` es el chequeo manual, y la guía sugiere correrlo con cron y avisar si sale distinto de 0. El healthcheck de compose con `restart: unless-stopped` cubre caídas del proceso.

## ADRs

- ADR-0003: Instancias fuera de AWS con imagen pública en GHCR (semver inmutable, con provenance) y secretos en un `.env` 0600 fuera del repo, resueltos con el backend `env`.

## Open Questions

- Recomendación para terceros: ¿una instancia por cliente, o una instancia con workspaces aislados por cliente? Default del RFC: una instancia por cliente. Dueño: Nicolas Vazquez. Fecha: 2026-12-05.
- ¿`google-drive-auth` puede correr sin navegador en la VM (flujo de dispositivo o URL para copiar y pegar)? Se valida en la Fase 2. Dueño: Tech Lead. Fecha: 2026-12-10.
- Baseline del tiempo de instalación desde cero (PRD): se mide en la Fase 1. Dueño: Nicolas Vazquez. Fecha: 2026-12-05.
