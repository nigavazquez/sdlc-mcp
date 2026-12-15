---
architecture_mode: reuse
codebase_status: existing
existing_repo: https://github.com/nigavazquez/sdlc-mcp
---

# RFC: Rediseño de UX/UI del panel admin

**Autores:** vazquez.n.g@gmail.com
**Fecha:** 2026-12-14
**Estado:** draft
**PRD origen:** https://docs.google.com/document/d/1Kc0CB8wEN1gyhe6LiGpTLHJJjHmQNnhJ9DclTUl08O0/edit?usp=drivesdk
**Mockup navegable:** https://claude.ai/artifact/QTmLCnoaRxtmemCPWZrYo3

## Context

El PRD (aprobado el 2026-12-14) pide que una persona que no programa entienda el panel admin sin ayuda: nombres legibles para los valores internos, navegación fija, un resumen por workspace, el detalle de flow como recorrido, formularios en vez de JSON y review editable.

El plan original eran dos tandas (13/12 y 18/12). La tanda 1 se atrasó y la persona decidió **lanzar todo el alcance hoy (2026-12-14)** en un solo despliegue. Este RFC junta las dos tandas en un backlog que se puede trabajar en paralelo: tres historias de base que no se pisan y cinco de pantallas que dependen de ellas, cada una con sus propios archivos.

El cambio es casi todo de presentación (`apps/admin`). Del lado del server se suman sólo dos cosas que el PRD necesita y hoy no existen: conteos por workspace para la lista y un guardado parcial de la integración.

## Architecture context

Qué se reusa del panel y del server, y dónde se toca.

### Architecture mode

`reuse`. El panel sigue siendo la misma SPA de React 18 + Vite + react-router (HashRouter) que sirve el server en `/admin/` (`apps/server/src/index.ts:256-269`). No se cambia el stack ni se suma una librería de componentes: los componentes comunes se escriben en el repo (son pocos y así no hay dependencia nueva que auditar). La API admin (`apps/server/src/admin/routes.ts`) se extiende con un endpoint y un campo; el resto queda igual.

### Existing components reused

- `apps/admin/src/api.ts`: cliente HTTP, `ApiError`, `Labels` (nombres configurables de workspace/flow/story).
- `apps/admin/src/process.ts`: armado y validación del formulario de proceso y destinos de documentos (`buildIntegrationConfig`, `normalizeIssues`, `remapDocIssues`, `docStoreBadges`).
- `apps/admin/src/metrics.ts` y `pages/MetricsTab.tsx`: cálculo y filtros de métricas.
- `apps/admin/src/self-signoff.ts`: QA y review propios.
- `apps/server/src/admin/routes.ts`: guard de sesión admin, endpoints de workspaces, miembros, integración, flows y métricas.
- `apps/server/src/integrations/validate.ts` (`validateIntegrationConfig`, `integrationConfigWarnings`) y `integrations/types.ts` (`ProcessConfig`, `ReviewConfig`, `GateProcess`).
- `packages/core/src/flow.ts`, `story.ts`, `roles.ts`: enums que son la fuente de verdad de los textos legibles.

### Codebase context

- Panel: `apps/admin/src` (`App.tsx`, `pages/*`, `styles.css` de 228 líneas con tokens claros sueltos y `system-ui`). Tests en `apps/admin/test` con vitest en entorno node y `renderToStaticMarkup` (sin jsdom ni testing-library). Entra al CI por `turbo typecheck/build/test`.
- Server: rutas en `apps/server/src/admin/routes.ts`; el `PUT /workspaces/:id/integration` reemplaza la fila entera (`integrations/types.ts:177-178`) y su `refine` exige al menos un proveedor, así que hoy no se puede guardar sólo `process`.
- Marca nigav (`../nigav/app/globals.css`): fondo `#0a0a0a`, superficie `#111`/`#1a1a1a`, borde `#2a2a2a`, texto `#f0f0f0`, acento `#6366f1` (texto de acento AA `#818cf8`, fondo bajo texto blanco `#4f46e5`), Inter y JetBrains Mono, foco 2px acento con offset 2px. Sólo tiene tema oscuro: el claro se deriva acá.
- Convenciones: textos de UI en español; identificadores nuevos en inglés; `pr_url` y cualquier link que venga de datos de equipos sólo se abre si es http(s) (`FlowDetail.tsx:6-14`).

### Integration points

- `GET /admin/api/workspaces` suma `active_flows` y `missing_config` (ver API / Contracts).
- Nuevo `PATCH /admin/api/workspaces/:id/integration` con guardado parcial.
- `GET /admin/api/workspaces/:id/integration` sin cambios: el panel lee de ahí `process.review` y `process.gate`.
- `GET /admin/api/flows/:flowId` sin cambios: la línea de tiempo y el recorrido se arman en el cliente con `flow`, `stories` y `events`.
- `@sdlc/core` pasa a ser dependencia del admin para los enums (sólo tipos y constantes, sin código de server).

## Goals

- 0 valores internos mostrados sin texto legible en las pantallas del panel (hoy 10 tipos), verificado por un test que recorre los enums de `@sdlc/core` y falla si alguno no tiene texto.
- 0 configuraciones que sólo se cambian con JSON o CLI entre integración y review (hoy 2).
- Guardar una sección de la configuración no cambia ninguna otra (test de server con la fila completa antes y después).
- Puntaje de accesibilidad de Lighthouse ≥ 95 en workspaces, resumen, flow, gente y configuración, en claro y oscuro.
- Usable desde 360 px sin scroll horizontal de la página.
- Todo mergeado y desplegado en la instancia nigav el 2026-12-14.

## Non-goals

- Editar puertas del gate, groups o aprobar fases desde el panel (fuera de alcance del PRD).
- Tema por instalación o por cliente.
- Cambiar permisos o el modelo de datos del server más allá del endpoint y los conteos descritos.
- Paginación de flows: con el objetivo de 200 flows por workspace la lista entra en una respuesta.
- Tests de interacción con jsdom: se mantienen los tests de lógica pura y de markup.

## Design

El diseño sigue el mockup navegable del encabezado.
Se ordena en base visual, textos legibles y una subsección por pantalla.
Cada subsección es una historia del backlog.

### Architecture overview

```mermaid
flowchart TB
  U[Persona en el navegador] --> S[Shell: menú y migas]
  S --> W[Workspaces]
  S --> R[Resumen del workspace]
  S --> F[Detalle de flow]
  S --> G[Gente y roles]
  S --> C[Configuración]
  S --> M[Métricas]
  W --> CP[copy.ts: textos legibles]
  F --> CP
  G --> CP
  C --> CP
  W --> API[api.ts]
  C --> API
  API --> SRV[Server: /admin/api]
  SRV --> DB[(Postgres)]
```

El panel se divide en un **shell** (menú lateral, migas, avisos) y **una pantalla por ruta**. Cada pantalla vive en su archivo para que varias historias trabajen en paralelo sin tocar el mismo código. Los textos legibles salen de un solo módulo (`copy.ts`). Ver el mockup navegable del encabezado.

### Base visual y shell

Tokens CSS en `apps/admin/src/theme.css`, con `color-scheme: light dark` y `light-dark()` para cada color, así el modo sigue la preferencia del sistema:

| Token | Claro | Oscuro |
|---|---|---|
| `--bg` | `#fafafa` | `#0a0a0a` |
| `--surface` / `--surface-2` | `#ffffff` / `#f4f4f5` | `#111111` / `#1a1a1a` |
| `--border` | `#e4e4e7` | `#2a2a2a` |
| `--ink` / `--muted` | `#18181b` / `#5f5f69` | `#f0f0f0` / `#a1a1aa` |
| `--accent` (bordes, foco) | `#6366f1` | `#6366f1` |
| `--accent-fg` (texto de acento) | `#4f46e5` | `#818cf8` |
| `--accent-strong` (fondo de botón principal, texto blanco) | `#4f46e5` | `#4f46e5` |
| `--ok` / `--warn` / `--bad` | `#15803d` / `#a16207` / `#b91c1c` | `#4ade80` / `#facc15` / `#f87171` |

Todos los pares texto/fondo cumplen AA (≥ 4.5:1). El `--muted` oscuro sube de `#888` (el del sitio) a `#a1a1aa` para llegar a AA sobre `#111`.

- Tipografía: Inter (texto) y JetBrains Mono (ids, código, JSON), empaquetadas con `@fontsource/inter` y `@fontsource/jetbrains-mono` (pesos 400/500/600/700 y 400/500, subset latin). No se cargan de Google Fonts: el panel corre en instalaciones de clientes y no debe depender de terceros.
- Componentes en `apps/admin/src/ui/`: `Button` (principal, secundario, peligro), `Tag` (neutral, acento, ok, warn, bad), `Card`, `Table` (en ≤ 600 px cada fila se apila con su etiqueta), `Notice`, `Toast` (aviso de guardado, `role="status"`), `ConfirmDialog` (sobre `<dialog>`, foco atrapado y `Escape` cancela), `Field` (label, ayuda y error del campo), `EmptyState`, `Loading`, `ErrorState` (qué pasó y próximo paso).
- Shell en `apps/admin/src/shell/`: menú lateral con "Workspaces" y, dentro de un workspace, Resumen, Flows, Gente y roles, Configuración y Métricas; migas de pan en cada pantalla; en < 820 px el menú se abre con un botón. Objetivos táctiles de 40 px o más, foco visible en todo.
- Rutas nuevas (HashRouter): `/`, `/workspaces/:id` (resumen), `/workspaces/:id/flows`, `/workspaces/:id/people`, `/workspaces/:id/settings/:section?`, `/workspaces/:id/metrics`, `/flows/:flowId`. Las rutas viejas `?tab=` redirigen a la nueva.
- Esta historia mueve el contenido actual de `WorkspaceDetail.tsx` a un archivo por pantalla (`pages/WorkspaceSummary.tsx`, `WorkspaceFlows.tsx`, `People.tsx`, `Settings.tsx`, `Metrics.tsx`) sin cambiar su lógica, para que las historias de pantallas no se pisen.
- Login con la base nueva: marca, botón "Entrar con Google" y texto de para qué es el panel.
- El `<title>` del documento dice la pantalla y el workspace (por ejemplo "Gente · sdlc-mcp").

### Textos legibles

`apps/admin/src/copy.ts` es la única fuente. Para cada valor da `label` (nombre corto) y `hint` (una línea que explica):

| Grupo | Fuente de verdad | Ejemplo |
|---|---|---|
| Status de flow (10) | `FLOW_STATUSES` de `packages/core/src/flow.ts` | `rfc_in_review` → "RFC en revisión" · "Esperando que el tech lead apruebe el RFC." |
| Fase (7) | `CURRENT_PHASES` | `shaping` → "Backlog" |
| Status de historia (8) | `packages/core/src/story.ts` | `in_review` → "En revisión" |
| Tipo de iniciativa (4) | `flow.ts` | `fix` → "Arreglo" |
| Rol (7) | `packages/core/src/roles.ts` | `qa` → "QA" · "Prueba cada historia contra sus criterios." |
| Origen, creación, QA funcional | `flow.ts`, `integrations/types.ts` | `external` → "Las crea tu equipo en Jira" |
| Tipo de evento (44) | `FlowEventType` | `approval.granted` → "{actor} aprobó el {artifact}" |
| Fases de métricas y eventos del gate | `metrics/cycle.ts`, `gate/types.ts` | `commit.blocked` → "Commit frenado por el gate" |
| Proveedores | `adapters-contracts` | `google-drive` → "Google Drive" |
| Nivel de review | `ReviewLevel` | `deep` → "Profundo" |

- `nextStep(flow, stories)` devuelve "qué falta" para cada status (por ejemplo `impl_in_review` con 2 de 4 historias mergeadas → "Faltan 2 historias: 1 en desarrollo, 1 esperando QA").
- `describeEvent(event, people)` arma la frase de la línea de tiempo; un tipo sin frase cae en el label del tipo, nunca en el id crudo.
- Valores que el server agregue en el futuro y el panel no conozca se muestran como "Otro (`valor`)" en vez de romper.
- Los enums que hoy están copiados a mano en el admin (`ROLE_IDS`, `FLOW_ORIGINS`, `FUNCTIONAL_QA_VALUES`, `CREATION_VALUES`) pasan a importarse de `@sdlc/core`.

### Lista de workspaces y resumen

- Lista: tabla con nombre (id en mono como dato secundario), gente, flows activos y estado de configuración (`Completa`, `Falta X`, `Sin herramientas`), y botón "Nuevo workspace" que abre un formulario con ayuda en cada campo.
- Resumen (pantalla de entrada del workspace): avisos de lo que falta configurar con link a la sección, tres cifras (flows activos, historias en revisión, gente) y la tabla de flows activos con tipo, fase y "en qué anda" (`nextStep`). El título usa el nombre del workspace, no el id.
- "Flows" lista todos (activos primero), con filtro por estado: activos, terminados, cancelados.
- QA y review propios se mueve a Configuración → Proceso.

### Detalle de flow

- Encabezado: título, tipo, estado legible y el `flow_id` en mono.
- Recorrido de 6 pasos (PRD, RFC, Backlog, Implementación, QA, Review) con los anteriores completos, el actual marcado y una caja "Qué falta" con `nextStep`. `aborted` muestra el recorrido en gris con el aviso "Flow cancelado".
- Historias: título, estado legible, componente si hay más de uno y link al PR (sólo http(s)).
- "Qué pasó": línea de tiempo en lenguaje común, más reciente arriba, con el payload plegado en "Detalle técnico".
- Links a los documentos del flow (PRD, RFC) si existen en `prd_ref`/`rfc_ref` y son http(s).

### Gente y roles

- Tabla de personas con sus roles legibles, "Cambiar roles" y "Quitar".
- Alta y cambio de roles con checkboxes que muestran nombre y explicación de cada rol (al menos uno obligatorio).
- "Quitar" abre `ConfirmDialog` con la consecuencia ("pierde acceso al workspace y no puede reclamar historias"); nunca `window.confirm`.
- Guardado con `Toast`; errores junto al campo.

### Configuración

Una pantalla con secciones: Tareas, Documentos, Pull requests, Proceso, Review, Gate (sólo lectura) y Avanzado (JSON). Cada sección se guarda sola con `PATCH`.

- **Formulario por herramienta** (`apps/admin/src/settings/providers.ts`): un descriptor por `kind` con sus campos, etiqueta, ayuda, si es obligatorio y si es referencia a secreto. Descriptores para `jira`, `azure-devops`, `github`, `linear` (tareas), `google-drive`, `repo`, `github-repo` (documentos) y `github`, `azure-devops-repos` (PRs). Los campos salen del `settings` que hoy lee cada adapter en el server; un `kind` sin descriptor cae en el editor de settings como JSON de esa sola herramienta.
- Las referencias a secretos se cargan como texto con ejemplo (`aws-sm://nombre`, `env://VAR`) y nunca se muestra ni pide el valor.
- **Vista de cambios**: antes de guardar se muestra un diff por clave de lo que cambia; lo que no se tocó se lista como "queda igual".
- **Proceso**: lo que hoy es `ProcessSection` (orígenes, creación, QA funcional, destinos de documentos) más QA y review propios, con textos de `copy.ts`.
- **Review**: activado (sí/no), nivel (rápido, estándar, profundo, con explicación) y comentarios en línea (sí/no). Los overrides por repo (`by_repo`) se muestran en sólo lectura.
- **Gate**: tabla de sólo lectura por repo con rutas protegidas (patrón, motivo, excepción) y release (patrones de tag, roles que aprueban). Texto que explica que se cambian por CLI.
- **Avanzado**: el JSON completo en un editor aparte, con advertencia ("reemplaza toda la configuración"), vista de cambios y confirmación con `ConfirmDialog`. Sigue usando `PUT`.
- Los avisos de `integrationConfigWarnings` que devuelve el `PATCH` se muestran como `Notice` después de guardar.

### Métricas

- `MetricsTab` pasa a la base nueva: cifras grandes con una línea que explica cada métrica, barras HTML para las fases del ciclo, nombres legibles de fases, tipos de iniciativa y eventos del gate.
- Los filtros (7/30/90 días, tipo de iniciativa) siguen en la URL.
- Estados vacío y de error con próximo paso ("Todavía no hay flows terminados en este período").

### Data model

Sin cambios de esquema ni migraciones. `PATCH` escribe la misma fila de `integrations` que el `PUT`.

### API / Contracts

`GET /admin/api/workspaces`, cada elemento suma:

```json
{
  "workspace_id": "kanso",
  "name": "kanso",
  "members": 2,
  "integrations": 1,
  "active_flows": 0,
  "missing_config": ["doc_store"]
}
```

- `active_flows`: flows del workspace con status distinto de `merged` y `aborted` (una consulta agregada, no N+1).
- `missing_config`: subconjunto ordenado de `task_system`, `doc_store`, `pr_provider` que no están configurados; `[]` si está todo.

`PATCH /admin/api/workspaces/:id/integration`:

```json
{
  "task_system": { "kind": "jira", "secret_ref": "aws-sm://jira-empresa", "settings": { "baseUrl": "https://empresa.atlassian.net", "projectKey": "KAN" } },
  "process": { "review": { "enabled": true, "level": "standard", "inline": true } }
}
```

- Claves de primer nivel permitidas: `task_system`, `doc_store`, `pr_provider`, `process`. Una clave presente reemplaza esa parte; una ausente queda igual. Dentro de `process`, cada subclave presente (`flow_origins`, `default_origin`, `creation`, `docs`, `functional_qa`, `review`, `gate`) reemplaza sólo esa subclave. `null` en una clave de primer nivel la borra.
- El resultado combinado pasa por el mismo `IntegrationBody` y `validateIntegrationConfig` que el `PUT`. Si falla, `400` con `issues` (rutas relativas al body combinado) y no se escribe nada.
- Respuesta `200`: `{ "ok": true, "integration": <fila nueva>, "warnings": [...] }` con los avisos de `integrationConfigWarnings`.
- `404` si el workspace no existe. Sin fila previa, el `PATCH` parte de una config vacía.
- El `PUT` y el `DELETE` no cambian.

### Security

- El `PATCH` usa el mismo guard de sesión admin que el resto de `/admin/api`.
- Secretos sólo como referencia: los formularios nunca piden ni muestran el valor, y el `PATCH` pasa por la misma validación de `secret_ref`.
- Links de datos de equipos (PR, PRD, RFC) sólo si son http(s), con `rel="noreferrer"`.
- Fuentes empaquetadas: el panel no hace pedidos a terceros.
- Los textos que vienen de datos (títulos, emails, payloads) se renderizan como texto por React; no se usa `dangerouslySetInnerHTML`.
- Hallazgo del relevamiento, fuera de alcance: `GET /admin/api/flows/:flowId` no filtra por tenant. Se abre como issue aparte.

### Performance

- Cada pantalla principal muestra contenido en < 1 s con la instancia local y 200 flows por workspace.
- `active_flows` en una sola consulta agregada por todos los workspaces.
- Fuentes con `font-display: swap`, sólo subset latin. El bundle del admin puede crecer hasta +150 KB (fuentes incluidas); se mide en el PR de la base visual.

## Alternatives considered

1. **Librería de componentes (Radix, shadcn, MUI)** — Descartada porque suma dependencias y estilos que hay que adaptar a la marca, y el panel necesita unos diez componentes simples.
2. **Tailwind como en el sitio de nigav** — Descartada porque obliga a reescribir todo el CSS en un día y suma build; los tokens como variables CSS dan la misma marca.
3. **Guardado parcial armado en el cliente con el `PUT`** (como hace hoy Proceso) — Descartada porque el cliente puede leer una fila vieja y pisar cambios hechos por CLI entre la lectura y el guardado; el merge en el server lee y escribe en la misma operación.
4. **Mantener las dos tandas** — Descartada por decisión de la persona: lanzar todo el 2026-12-14.
5. **Fuentes desde Google Fonts** — Descartada porque las instalaciones de clientes no deberían depender de un tercero ni filtrarle visitas.

## Risks

| Riesgo | Tipo | Probabilidad | Impacto | Mitigación |
|---|---|---|---|---|
| Hacer todo en un día deja huecos de calidad | integ | H | M | Base primero; pantallas en paralelo con archivos separados; QA y review por historia; si algo no entra, se despliega lo mergeado y el resto queda como historia abierta |
| Historias de pantallas se pisan en `App.tsx` o `styles.css` | integ | M | M | La base deja las rutas y un archivo por pantalla; cada historia mergea `origin/main` antes del QA |
| El `PATCH` pisa partes que no se mandaron | data | M | H | Merge en el server y test que compara la fila completa antes y después para cada sección |
| Un enum nuevo del server se ve crudo | integ | M | M | Test que recorre los enums de `@sdlc/core` y falla si falta un texto; fallback "Otro (`valor`)" |
| Contraste insuficiente en algún par de colores | sec | L | M | Tabla de tokens verificada contra AA; Lighthouse en claro y oscuro antes del deploy |
| La instancia nigav queda rota tras el deploy | integ | L | H | Tag de rollback y backup de la base antes del deploy |

## Rollout

- Fase 1 (CI): cada PR pasa typecheck, build y tests del admin y del server; QA de la historia en la instancia local con el build del PR.
- Fase 2 (instancia nigav): con todas las historias mergeadas, backup de la base, tag `sdlc-mcp:pre-admin-ux`, build desde `origin/main` y `up -d --no-build server`. Chequeo: las 6 pantallas cargan sin errores de consola, guardar una sección de Configuración deja las otras iguales, Lighthouse ≥ 95.
- Fase 3 (100%): la persona repite las 3 tareas cronometradas del PRD. Otras instalaciones toman el cambio en su próximo deploy desde `main`.

## Rollback

1. `docker tag sdlc-mcp:pre-admin-ux sdlc-mcp:local`
2. `docker compose -p nigav --env-file infra/.env.local -f infra/compose.yml up -d --no-build server`
3. Verificar `curl -sf localhost:3100/admin/ > /dev/null && echo ok` y entrar al panel.
4. No hay migraciones: no hace falta restaurar la base. El backup queda por si un `PATCH` dañó una config: `pg_restore` de la tabla `integrations`.

## Observability

- **Métricas:** sin métricas nuevas; la North Star es la prueba cronometrada manual.
- **Logs:** el `PATCH` registra `workspace_id`, claves cambiadas y actor (sin valores de settings ni `secret_ref`) con el logger del server, igual que el `PUT`.
- **Alertas:** ninguna nueva.

### CLI e INSTALL

No se suma configuración del server ni comandos: no cambian `sdlc server`, `sdlc init`, `sdlc doctor`, `.env` ni `sdlc.config.yaml`.

| Documento | Cambio |
|---|---|
| `INSTALL.md` | Sección del panel admin: nombres de las pantallas nuevas y que integración, review y proceso se configuran desde el panel (el JSON queda en "Avanzado") |
| `README.md` | Captura o línea del panel si la menciona; revisar links |
| `docs/ARCHITECTURE.md` | Sumar `PATCH /admin/api/workspaces/:id/integration` |

## ADRs

- Ninguno: no hay decisiones de una sola vía.

## Open Questions

- Ninguna bloqueante. El baseline cronometrado del PRD depende de que la persona haga las 3 tareas antes del deploy.
