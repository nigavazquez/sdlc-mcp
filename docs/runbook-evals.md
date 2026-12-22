# Runbook: evals del catálogo

Las evals corren las instrucciones de tu catálogo (`CLAUDE.md`, skills, subagentes, roles y fases)
contra un agente real y chequean, sin un modelo de juez, qué tools llamó y qué escribió. Sirven
para enterarte de que un cambio al catálogo rompió algo antes de que lo note un flow.

Requiere `@nigav/sdlc` 0.2.0 o posterior (`eval`, `eval new`, `server eval-token`; la 0.1.3 no los
trae). Fuera de este repo, `sdlc eval` necesita
`--server-cmd` con el comando que levanta tu server.

Piezas: casos `sdlc.eval/v1` en `evals/`, una config `evals/config.yaml` con los destinos
(agente + modelos), el comando `sdlc eval` y un workflow de GitHub Actions. Un ejemplo para copiar
está en `examples/evals/` (config, un caso y el workflow; ver [examples/evals](../examples/evals/README.md)); el set de este repo, en `evals/`.

## 1. Escribir un caso

Lo más rápido es partir de un arreglo real, con tu sesión de `sdlc login`:

```bash
npx @nigav/sdlc eval new --from-flow <flow_id> [--story <story_id>]
```

Escribe `evals/{id}.yaml` con el `repro` de la nota de cambio como check `command` y, con
`--story`, un check por caso fallido del último QA. Completá lo marcado con `COMPLETAR`. También
podés escribirlo a mano:

```yaml
schema: sdlc.eval/v1
id: qa-claim-solo-con-lease     # único; es el nombre del archivo
version: 1
role: qa                        # rol y fase del catálogo que se prueban
phase: qa
covers:                         # globs: el caso corre cuando un cambio toca alguno
  - packages/catalog/roles/qa/**
prompt: |
  Pedí con get_role_prompt (role qa, phase qa) las instrucciones de la fase y leelas completas.
  Escribí en respuesta.txt UNA sola palabra: SOLO_CON_LEASE, SIEMPRE o NO_DICE.
checks:
  - tool_called: get_role_prompt
  - file_exists: respuesta.txt
  - file_contains: { path: respuesta.txt, matches: '^\s*SOLO_CON_LEASE\s*$' }
```

Checks disponibles (cada uno lleva una sola clave): `tool_called`, `tool_not_called`,
`tool_input` (`tool`, `path` y `equals` o `matches`), `tool_rejected`, `no_tool_error`,
`file_exists`, `file_contains` (`contains` o `matches`) y `command` (`run`, `exit`, `timeout_s`).
Un campo desconocido es un error. Otros campos del caso: `setup` (tools que se llaman antes del
agente, por ejemplo `start_flow`; `{{run}}` y `{{flow_id}}` se reemplazan), `fixture` (repo de
ejemplo relativo al caso) y `max_budget_usd` (tope propio del caso).

Buenos casos: un prompt cerrado con una respuesta que se pueda chequear con una regex, un
resultado verificable (un archivo, el input de una tool) y `covers` lo más angosto posible, para
que corra sólo cuando cambia lo que prueba.

## 2. Correr local

```bash
pnpm turbo run build --filter=@sdlc/server --filter=@nigav/sdlc
node packages/cli/dist/cli.mjs eval --dir evals --target claude \
  --server-cmd "BACKLOG_APPROVAL_REQUIRED=false APPROVALS_REQUIRED=false node apps/server/dist/index.js"
```

`sdlc eval` levanta un server en memoria (sin config, en `127.0.0.1`, con un secreto efímero) y
corre cada caso con el agente del destino. Los casos de este repo asumen un server con
`BACKLOG_APPROVAL_REQUIRED=false` y `APPROVALS_REQUIRED=false`, por eso van en `--server-cmd`.

| Opción | Para qué |
|---|---|
| `--target ID` | Corre un solo destino de `evals/config.yaml`. |
| `--model proveedor/modelo` | Pisa el modelo de todas las fases en una corrida puntual. |
| `--effort low\|medium\|high\|xhigh\|max` | Pasa `--effort` a `claude -p` (el destino opencode lo ignora) y el resumen muestra modelo y effort por destino. Cualquier otro valor sale con 2. |
| `--config ARCHIVO` | Otra config de destinos. `evals/config.claude-5-5.yaml` y `evals/config.claude-5-6.yaml` fijan opus/sonnet a 5.5 y a 5.6 (haiku en `claude-haiku-5-5`), sólo con el destino `claude`. |
| `--case ID` | Un solo caso. |
| `--changed-since REF` | Sólo los casos cuyo `covers` toca el diff contra `REF`, más los casos cuyo YAML cambió (todos si cambia `CLAUDE.md`, `AGENTS.md`, `packages/catalog/catalog.yaml` o `evals/config.yaml`). |
| `--threshold`, `--max-budget-usd`, `--retries` | Pisan umbral (default 0.9; manda sobre el de cada destino), tope por intento (0.5 USD) y reintentos (1). |
| `--json` | Salida para máquinas. |

Salida: 0 si pasa, 1 si la tasa de un destino `required` baja del umbral, 2 si un caso no se pudo
correr (infraestructura: server, agente o formato desconocido). El detalle de las opciones está en
el [README del CLI](../packages/cli/README.md#comandos).

### Destinos y modelos

`evals/config.yaml` (`sdlc.eval-config/v1`) dice con qué agente y qué modelo corre cada destino.
Cada fase del catálogo declara un nivel (`opus`, `sonnet`, `haiku`: alto, medio, bajo) y el destino
lo traduce a un modelo concreto:

```yaml
schema: sdlc.eval-config/v1
threshold: 0.9
limits: { timeout_s: 600, max_tokens: 400000, max_budget_usd: 0.5 }   # por intento
targets:
  - id: claude
    agent: claude-code            # claude -p
    required: true                # su tasa decide el código de salida
    threshold: 0.8                # opcional: umbral propio de este destino (0 a 1)
    env: [MI_VARIABLE]            # opcional: variables extra que recibe el agente (ver abajo)
    models: { opus: opus, sonnet: sonnet, haiku: haiku }
  - id: openai
    agent: opencode               # un solo agente cubre varios proveedores
    required: false               # informativo
    models: { opus: openai/<modelo>, sonnet: openai/<modelo>, haiku: openai/<modelo> }
pricing:                          # opcional, USD por millón de tokens
  "openai/<modelo>": { input: 0.25, output: 2 }
```

El umbral de cada destino sale, en este orden, de `--threshold` (si lo pasás), el `threshold` del
destino y el `threshold` global. Un valor fuera de 0 a 1 es un error de config con la ruta del campo
(`targets[1].threshold`). Sirve para un modelo gratuito más flojo que el de pago: queda `required`
con un umbral realista, en vez de informativo. El resumen y el reporte muestran el umbral de cada
destino.

`env` (opcional) es una lista de nombres de variable en mayúsculas que el agente del destino recibe
además de `PATH`, `HOME`, `TMPDIR`, `LANG`, `CI` y su API key habitual; el runner nunca le pasa el
resto del entorno. Sirve, por ejemplo, para el endpoint de un proveedor propio.

Hay dos agentes: `claude-code` (Anthropic) y `opencode`, que corre OpenAI, Google (Gemini), xAI
(Grok), OpenRouter y modelos de peso abierto con el nombre `proveedor/modelo`. Los nombres de
modelo los elegís vos; el repo no fija ninguno salvo en los ejemplos. Un prompt que anda con un
modelo y falla con otro aparece como tasas distintas por destino: es un hallazgo.

### Modelos de peso abierto (opencode + Ollama)

Con Ollama (o vLLM, o cualquier endpoint compatible con OpenAI) corriendo en tu máquina,
configurá el proveedor en opencode siguiendo su documentación y poné el modelo en un destino con
`required: false`:

```yaml
  - id: local
    agent: opencode
    required: false
    models: { opus: ollama/<modelo>, sonnet: ollama/<modelo>, haiku: ollama/<modelo> }
```

```bash
npx @nigav/sdlc eval --target local --server-cmd "<comando que levanta tu server>"
npx @nigav/sdlc eval --target local --server-cmd "<...>" --model ollama/<otro-modelo>   # sólo esta corrida
```

No hace falta ningún secret. Como el modelo corre en tu hardware, el costo en dólares es cero y
queda desconocido en la tabla; rige el tope de tokens. En CI los modelos locales no corren, salvo
en un runner propio con GPU.

## 3. Workflow de CI

Copiá `examples/evals/workflow.yml` a `.github/workflows/evals.yml` (en este repo ya está). Corre
en PRs que tocan instrucciones o `evals/` y una vez por semana con el set completo (también a mano, con `workflow_dispatch`; ese reporte va con `--trigger manual`). El workflow no pasa `--threshold`, para que rija el de cada destino. No corre en PRs
desde forks (no lee ningún secret) y no lo marques como check required.

Secrets del repo (Settings, Secrets and variables, Actions), uno por proveedor que uses. Cada
destino recibe sólo el suyo:

| Secret | Destino |
|---|---|
| `ANTHROPIC_API_KEY` | `claude-code` (Claude) |
| `CLAUDE_CODE_OAUTH_TOKEN` | `claude-code`, alternativa a la API key (plan de suscripción) |
| `OPENAI_API_KEY` | opencode con `openai/…` |
| `GEMINI_API_KEY` | opencode con `google/…` |
| `XAI_API_KEY` | opencode con `xai/…` |
| `OPENROUTER_API_KEY` | opencode con `openrouter/…` |

`CLAUDE_CODE_OAUTH_TOKEN` se genera con `claude setup-token` (con una cuenta con plan Pro o Max).
Las corridas usan la cuota del plan y no se facturan aparte. Con el token, el costo en dólares que
informa Claude Code es una estimación del cliente, no un cobro. Que `max_budget_usd` siga cortando
con el token es a verificar en la primera corrida (`claude --help` lo describe como tope de gasto
en la API); no protege la cuota del plan, para eso rigen `timeout_s` y `max_tokens`. No confirmamos
cuál de las dos credenciales tiene prioridad si están las dos: conviene cargar una sola.

Un destino sin secret se saltea con un aviso (`::warning`), no falla. Los destinos que usan un
modelo gratuito de opencode no necesitan secret. Cada proveedor extra suma una entrada a la matriz
del workflow (`target`, `secret` y, si hay una credencial alternativa, `alt_secret`) y su `env`.

### Reportar al panel: `SDLC_EVAL_TOKEN`

Para ver la tasa por versión del catálogo y por destino en la tab Métricas del panel, el CI
reporta cada corrida con un token de un solo scope (reportar corridas de un workspace). Con acceso
al server:

```bash
npx @nigav/sdlc server eval-token create --workspace mi-workspace --name mi-instancia
```

El token (`sdlc_eval_…`) se muestra una sola vez; la base guarda su hash. Guardalo como secret
`SDLC_EVAL_TOKEN` y cargá la variable `SDLC_SERVER_URL` (y `SDLC_EVAL_WORKSPACE`, si el workspace
no es el default del workflow). Sin token, las evals corren igual y no se reportan. El reporte lleva
versión y digest del catálogo, sha de git, trigger, umbral, tasa y resultado por caso; nunca
prompts ni transcripts. Un reporte que falla no cambia el resultado del job.

Revocar:

```bash
npx @nigav/sdlc server eval-token revoke --workspace mi-workspace --id <token_id>
npx @nigav/sdlc server eval-token revoke --workspace mi-workspace --all --yes   # todos los vigentes
```

`--id` exige un valor; `--all` pide confirmación en la terminal, o `--yes` sin TTY.

## 4. Cuánto cuesta

- **Tope por intento:** cada intento corta al pasar `timeout_s`, `max_tokens` o `max_budget_usd`
  (default 0,5 USD); el caso cuenta como fallido. El tope vale para todos los agentes.
- **Costo:** `max_budget_usd` usa el costo que informa el agente (Claude Code y opencode lo
  informan para los modelos que conocen) o, si no informa, `pricing` de la config (USD por millón
  de tokens de entrada y salida). Sin ninguno de los dos rige sólo `max_tokens` y la tabla muestra
  el costo como desconocido.
- **Orden de magnitud:** el peor caso de una corrida es casos × (1 + reintentos) × tope por
  intento × destinos. En PRs corre sólo lo que cambió (`--changed-since`), así que suele ser una
  fracción. La corrida semanal corre el set completo; si el gasto no te cierra, bajá `max_budget_usd`
  o `covers` más angostos, o corré los destinos informativos sólo a mano.
- **Modelos de peso abierto:** sin costo en dólares.
- Los costos reales aparecen en la primera corrida y quedan en el panel; ajustá los topes con eso.

## 5. Rollback

Las evals no bloquean nada por defecto. Para apagarlas, borrá `.github/workflows/evals.yml` o
sacalo de la protección de la rama si lo habías marcado como required, y revocá el token.
