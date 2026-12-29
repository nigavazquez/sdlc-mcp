# sdlc-mcp

**Hace que los agentes de código (Claude Code, Cursor, …) trabajen dentro del ciclo de
desarrollo de tu equipo y no por fuera de él.**

PRD → RFC → historias en el backlog → implementación → QA → code review: el mismo ciclo
de siempre, pero cada fase la hace una persona con su agente, el agente recibe el prompt
que tu equipo curó para ese rol y esa fase, y el server registra, valida y publica lo que
sale de cada paso.

- **Licencia:** MIT · **Requisitos:** Node 20+, pnpm 9+ · Postgres para uso real
- **Instalar:** [INSTALL.md](INSTALL.md)
- **Sitio:** [nigav.net/en/projects/sdlc-mcp](https://www.nigav.net/en/projects/sdlc-mcp)

## El problema

Con un agente, el código llega antes que la decisión. Se puede tener un PR en diez minutos
sin que nadie haya escrito qué problema resuelve, sin un diseño que alguien haya mirado y
sin una historia en el backlog. Después nadie sabe por qué se hizo así, si se testeó de
verdad o quién lo validó. Y cada persona le pide las cosas a su agente a su manera, así
que la calidad depende de quién escribió el prompt ese día.

## Qué cambia

| | Agente sin sdlc-mcp | Agente con sdlc-mcp |
|---|---|---|
| **El prompt de cada fase** | El que cada persona escribe en el momento | El del catálogo de tu equipo, versionado, por rol y por fase |
| **PRD, RFC, decisiones** | En el chat, si existen | Validados por estructura y publicados en tu Drive o tu repo, con su hash |
| **Quién avanza cada fase** | Cualquiera, en cualquier orden | Cada tool exige el rol del workspace y el estado correcto del flow |
| **Un commit en el repo** | Entra sin preguntar | El gate lo frena si no hay una historia activa detrás (o un bypass registrado) |
| **Por qué se decidió algo, meses después** | Hay que encontrar a quien estuvo | Está el documento, quién lo firmó, cuándo, y se puede verificar que nadie lo editó después |
| **QA y review** | "Lo probé" | Un sobre con el comando, el exit code y la cobertura de los criterios, y un review en tres ejes (estándares, spec y bugs) con hallazgos verificados |

## Las tres piezas

1. **El server MCP** (`apps/server`). Entrega a cada agente el prompt, las skills y el
   template de su rol y su fase; valida lo que el agente produce; mueve el flow; y escribe
   en tus sistemas: historias en GitHub Issues, Linear o Azure DevOps, documentos en Google
   Drive o en el repo, comentarios y etiquetas en el PR. Login con OAuth contra tu
   proveedor de identidad. El prompt y las skills del catálogo complementan las
   instrucciones del repo (`CLAUDE.md`, `AGENTS.md`, `.claude/skills/`): si chocan, manda el repo.
2. **El panel admin** (`apps/admin`, servido en `/admin`). Workspaces, quién tiene qué rol
   en cada uno, con qué sistemas habla cada workspace y el estado de cada flow con su
   historial.
3. **El CLI [`@nigav/sdlc`](packages/cli/README.md) y su gate.** `npx @nigav/sdlc init`
   instala en un repo un hook de Claude Code que hace obligatorio el ciclo: sin una
   historia reclamada en el server, el agente no edita código ni commitea.

## Un ciclo

```
Fase:    PRD ────► RFC ─────► Shaping ───────► Implementación ─► QA ─► Review ──────────► fin
Rol:     PM        TL         PMO              Developer          QA    Reviewer
Status:  draft ──► prd_ready ► rfc_ready ────► backlog_ready ─────────► impl_in_review ─► merged
```

En cada fase el agente pide primero su prompt con `get_role_prompt(role, phase)` y
después llama a las tools de esa fase:

| Quién | Qué hace | Tools |
|---|---|---|
| PM / TL / PMO | Abre la iniciativa con su tipo | `start_flow` |
| Product Manager | Discovery y PRD | `validate_prd` · `submit_prd` |
| Tech Lead | RFC con la arquitectura y el repo de cada componente; ADRs | `generate_rfc_skeleton` · `validate_rfc` · `submit_rfc` · `submit_adr` |
| PMO / TL | Épica, historias con criterios de aceptación y subtareas en el backlog | `propose_breakdown` · `create_epic` · `create_stories` · `sync_backlog` |
| Developer | Reclama una historia, implementa en su branch y abre el PR | `claim_story` · `get_implementation_context` · `report_progress` |
| QA | Plan desde los criterios y resultados con evidencia ejecutable; QA funcional de la historia de usuario (`process.functional_qa`) | `generate_qa_plan` · `submit_qa_results` · `submit_flow_qa_results` |
| Reviewer | Review en tres ejes (estándares, spec y bugs) con hallazgos verificados | `request_code_review` · `submit_review_candidates` · `submit_review_outcome` |

- **Track completo** (`feature`, `refactor`): la tabla entera.
- **Track liviano** (`fix`, `improvement`): `submit_change_note`, una nota de cuatro
  secciones (qué pasa, cómo lo sé, qué cambio, cómo se verifica), reemplaza las filas del
  PRD al backlog. QA y review no se relajan.
- **Track `external-spec`** (flow desde un ticket, `start_flow` con `external_ref`): la
  especificación es un ticket ancla de Jira o una página ancla de Notion, sin PRD ni RFC.
  `start_flow` lee el ancla y sus subtareas (en Notion, sus hijos por la relación padre; en
  Jira también sus links), valida alcance y criterios, resuelve el repo de cada ticket por su
  Component y deja el flow en `spec_ready` con el Backlog publicado y su link de aprobación.
  Lo aprueba un product-manager o, como reemplazo, un tech-lead (en todo workspace, aunque
  no esté en `BACKLOG_APPROVAL_REQUIRED`); registrar historias sin esa aprobación se rechaza
  con un link de aprobación (un reintento reusa el pedido reciente). Con las tareas creadas en Jira
  (`creation: external`), el product-manager registra el borrador con `create_stories` y
  `from_draft`: una sola lectura en lote a Jira, ninguna escritura, y todo o nada (proyecto,
  padre o link, Component, contenido aprobado y clave no tomada; cada rechazo deja el evento
  `ticket.rejected`). Al tomar una historia, `claim_story` relee el ancla y el ticket en una
  sola llamada: rechaza, sin cambiar nada, si la descripción cambió desde la confirmación
  (invalida la aprobación y deja `spec.changed`; se rearma con `sync_ticket_spec`), si el
  ancla tiene puntos `PROPUESTO` o si la historia tiene un "is blocked by" abierto, y también
  si Jira no responde. Devuelve la descripción del ancla y del ticket en lugar del extracto del
  RFC; una historia ya tomada no vuelve a depender de Jira. QA y review no se relajan.

Lo que el server hace cumplir en cualquier track:

- Cada tool exige su rol en el workspace del flow, y el estado del flow tiene que ser el
  de esa fase.
- QA necesita evidencia: URL por caso, comando de test con exit code 0, hash del output y
  cobertura completa de los criterios.
- El PR tiene que ser del repo que la historia declaró.
- Se sube de track, no se baja: un fix que creció puede pasar a PRD; una feature no se
  degrada a nota de cambio.
- Opcional, por workspace: rutas protegidas, test del repro bloqueado y aprobación para publicar
  tags (`process.gate`, ver [INSTALL.md](INSTALL.md#puertas-del-gate)).
- Todo queda en el historial del flow, visible en el panel. `verify_artifact` comprueba que
  un documento publicado no se editó después del submit.

Para verlo andar sin configurar nada: `./examples/01-prd-rfc/run.sh`. El ciclo completo
con integraciones reales, transcripts y fallas documentadas está en
[examples/02-fintech](examples/02-fintech/README.md).

## Memoria de las decisiones

Cada ciclo deja un registro de las decisiones de producto y técnicas, sin trabajo extra:

| Qué queda | Dónde |
|---|---|
| PRDs, RFCs, ADRs y notas de cambio | En tu Google Drive (como `.md` fiel y como Google Doc) o commiteados en el repo, en una carpeta por workspace y por flow |
| Épicas, historias de usuario y tickets | En tu backlog (GitHub Issues, Linear, Azure DevOps): cada historia con su descripción, sus criterios de aceptación como checklist y su estado, colgando de la épica del flow |
| Pull requests | En GitHub o Azure DevOps Repos. El flow guarda qué PR resolvió cada historia; en el PR queda quién revisó y el resultado, y las firmas propias suman etiqueta y comentario en el PR y en el issue |
| Que el documento no cambió después de entregarse | Su sha256 guardado en el flow; `verify_artifact` lo compara contra el publicado |
| Quién hizo qué y cuándo | El historial de eventos de cada flow, visible en el panel |
| Con qué evidencia se aprobó | Los sobres de QA (comando, exit code, cobertura de criterios) y de review (hallazgos por eje) |

Eso lo vuelve la fuente ideal para un **second brain**: sdlc-mcp produce las decisiones con
estructura, autor, fecha y hash; un second brain las indexa junto con el resto de lo que deja
el equipo (tickets, chat, código) y permite preguntar *por qué se hizo así* y verificar la
respuesta contra el documento original. Uno escribe la memoria con disciplina, el otro la
hace consultable. Y para una auditoría, la respuesta a "quién aprobó esto y con qué
evidencia" ya está escrita.

Si no tenés el id de un flow, `find_flows` lo busca por palabras del título, por el slug o por la clave de un ticket.

## Qué es y qué no es

- **No ejecuta agentes ni es un modelo.** Los agentes corren en la máquina de cada persona;
  el server les dice qué hacer en cada fase y registra lo que hicieron.
- **No es un método nuevo.** No es spec-driven development ni reemplaza tu proceso: es el
  SDLC clásico, con agentes en cada fase.
- **No reemplaza a Jira, GitHub o Drive.** Escribe en ellos, salvo con `creation: external`
  (**lee** los tickets que ya existen) o `none`
  ([historias sin tickets](INSTALL.md#historias-sin-tickets), por workspace o por repo); con
  Jira sólo se admiten esas dos. Cada workspace elige desde dónde arranca un flow, dónde
  quedan los documentos y quién crea las tareas.
- **No es sólo para equipos grandes.** Una persona sola puede firmar su propio QA y su
  propio review: queda marcado como firma propia en el issue y en el PR. Un workspace con
  equipo puede desactivarlo y exigir que firme otra persona.
- **Todo lo de tu organización es configuración, no código:** cómo se llaman los
  workspaces y los grupos, el proveedor de identidad, las integraciones de cada workspace
  y el catálogo de prompts.

## Estado

En uso diario en una instancia propia con varios proyectos (incluido este repo, que se
desarrolla por su propio flow). Lo que se usa todos los días: GitHub Issues, GitHub PRs,
Google Drive en Mi unidad, login con Google y el gate del CLI. Jira (Cloud) es de **sólo
lectura**: lee el ticket ancla, sus subtareas o links y los Components, y no crea tickets,
no mueve estados (comentar el QA es opcional). Con `creation: external` en un flow estándar,
`export_backlog` entrega el backlog aprobado para crear los tickets en la otra herramienta.
Azure DevOps Boards tiene un
[runbook de validación](docs/runbook-ado-validation.md) contra una organización real; Azure
DevOps Repos, Linear y la unidad compartida de Drive tienen tests pero no uso diario. El deploy de
producción documentado es AWS (EC2 + compose + Terraform).

## Documentación

| Archivo | Cuándo leerlo |
|---|---|
| [INSTALL.md](INSTALL.md) | Para levantarlo: probar, instancia propia, producción, habilitar un repo |
| [docs/CONNECTING_CLIENTS.md](docs/CONNECTING_CLIENTS.md) | Para conectar Claude Code, Claude Desktop o Cursor |
| [packages/cli/README.md](packages/cli/README.md) | Para el CLI y cómo decide el gate |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Para entender el diseño, los adapters y el modelo de datos |
| [docs/PROMPT_AUTHORING.md](docs/PROMPT_AUTHORING.md) | Para escribir o adaptar el catálogo de prompts |
| [docs/runbook-credenciales.md](docs/runbook-credenciales.md) | Para sacar las credenciales de Google, Drive, GitHub, Jira y Notion |
| [docs/runbook-review.md](docs/runbook-review.md) | Para operar el review: niveles, consultas de salud y métricas, rollback |
| [docs/runbook-gate-baseline.md](docs/runbook-gate-baseline.md) | Para medir los falsos positivos del gate y cortar de observe a enforce |
| [docs/runbook-evals.md](docs/runbook-evals.md) | Para probar las instrucciones del catálogo con un agente real (evals; el server no las hace cumplir) |
| [docs/runbook-organizacion.md](docs/runbook-organizacion.md) | Para repartir una empresa en workspaces, roles y groups (un workspace por backlog, no por repo) |
| [docs/runbook-google-sso.md](docs/runbook-google-sso.md) | Para el login con Google en el deploy con AWS |
| [docs/runbook-deploy-prod.md](docs/runbook-deploy-prod.md) | Para el deploy en AWS |
| [examples/evals/](examples/evals/) | Para correr evals del catálogo en el CI de tu repo (`sdlc eval`) |
| [examples/](examples/) | Flujos de punta a punta ejecutables, con transcripts |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Para contribuir: setup, tests, migraciones, catálogo, PRs |

## Licencia

[MIT](LICENSE)
