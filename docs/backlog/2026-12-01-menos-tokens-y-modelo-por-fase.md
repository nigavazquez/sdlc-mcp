# Plan: menos tokens y el modelo justo en cada fase del flow

| Campo | Valor |
|---|---|
| Estado | Draft |
| Fecha | 2026-12-01 |
| Origen | El flow consume el % de la sesión muy rápido al sumar features, y todas las fases corren con el mismo modelo |
| Tipo | Improvement (forma de trabajo, catálogo, CLI y server) |
| Fuente de la medición | Transcripts de Claude Code de `nigav-sass/proyectos/*` (29 sesiones, 22 con tools `mcp__sdlc__*`), 2026-11-23 a 2026-12-01 |

## Problema

1. **El flow gasta mucho.** La sesión se consume rápido cuando se implementan historias.
2. **Todas las fases usan el mismo modelo.** El de la sesión de cada persona:
   - Se gasta de más en lo mecánico: explorar código, correr tests, resumir logs.
   - Se gasta de menos en lo crítico: RFC, validaciones, review.
3. **Quien escribe es quien valida.** Con firma propia (`self_signoff`), la misma sesión que escribió el PRD, el RFC o el código lo valida, anclada en sus propias decisiones.

La sospecha inicial, que la causa era tener PRD, RFC y backlog duplicados (md local, Google Doc e issues de GitHub), **no se confirmó**.

## Diagnóstico

### Dónde se van los tokens

**Cómo se midió:**
- Se sumó el uso real de cada llamada a la API y el tamaño de cada input y output de las tools.
- Además se estimó el "peso en contexto": tamaño de cada resultado × llamadas que quedan en la sesión, que es lo que se relee turno a turno.
- Ese peso sobreestima, porque no descuenta las compactaciones. Sirve para ordenar las causas, no como cifra absoluta.
- Los tokens se estimaron en 3,5 caracteres por token.

| Causa | Evidencia | Peso |
|---|---|---|
| **Sesiones largas** | Se releyeron 570M tokens, contra 2,1M de output. La sesión que encadenó 12 historias en 6 días (805 llamadas, contexto medio de 283k, máximo de 673k, 9 compactaciones) explica el **39 %** de todo lo releído; las dos más largas, el 63 % | **Principal** |
| **Respuestas verbose del server** | Compacto sólo en `sdlc-mcp`. En verbose, `request_code_review` y `submit_review_outcome` devuelven ~25k caracteres por historia: la historia entera más el flow, con `backlog_draft` (14k) | Alto |
| **Skills completas en cada `claim_story`** | 5 skills, ~12,5k caracteres por historia. Los refs del catálogo local están apagados desde el #129 (auto mode, #114) | Medio |
| **Trabajo de desarrollo en la sesión principal** | `Read` 26 %, `Bash` ~25 %, navegador ~12 % del peso en contexto | Alto |
| **Reenvío del RFC completo** | 24 envíos de `submit_rfc`, de ~5k tokens cada uno: cada corrección manda el documento entero | Bajo a medio |
| **Copia local en md** | ~29k tokens de output en total (~1,4 %), con un peso en contexto del 0,7 % | Bajo |
| **Drive e issues de GitHub** | Los escribe el server. El agente sólo lee Drive (~49k tokens) y manda `create_stories` (~15k) | Bajo |

Todo lo relacionado con documentos, junto, ronda el 10 %. El consumo lo dominan **el largo de la sesión principal** y **lo que entra en ella**.

### Lo que permite Claude Code para elegir el modelo

| Mecanismo | Qué hace | Estado |
|---|---|---|
| Subagente (`.claude/agents/*.md`) | Tiene `model`, `effort`, `tools` y `disallowedTools` propios, con contexto aislado | Funciona |
| `/model` y `opusplan` | Cambian el modelo de la sesión; `opusplan` usa Opus para planificar y Sonnet para ejecutar | Funciona; es elección de la persona |
| Skill con `model` y `context: fork` | Cambia el modelo durante el skill; con `fork` corre aislado | A verificar |
| Pedir "cambiá a Opus" en un prompt | No tiene efecto | — |
| Un subagente que lanza otro | No se puede: la sesión principal orquesta | — |

Los alias `opus`, `sonnet` y `haiku` apuntan a la última versión de cada familia (hoy Opus 5.5, Sonnet 5.5 y Haiku 5.5).

## Modelo de trabajo (decidido 2026-12-01)

**Una sesión por rol, que orquesta. Las historias corren en subagentes.** No se usa una sesión por fase ni por historia.

### Criterio para elegir el modelo

| Modelo | Para qué | Herramientas |
|---|---|---|
| **Haiku** | Mucho volumen, poco razonamiento: buscar, leer y resumir | Sólo lectura |
| **Sonnet** | Ejecutar: código, tests y documentos sobre una plantilla | Todas |
| **Opus** | Decidir y auditar: diseño, validación, review y bugs difíciles | Preferentemente sólo lectura |

Además:
- **Quien valida no es quien escribió:** la validación corre en un subagente con contexto propio.
- **El esfuerzo sigue al riesgo, no al tamaño.**

### Por fase y rol

| Rol | Fase | Sesión principal | Subagentes | Por qué |
|---|---|---|---|---|
| product-manager | `prd-discovery` | Opus, esfuerzo medio | `sdlc-explorer` (Haiku): PRDs anteriores, minutas y docs | Es una conversación con una persona: la conversación no se delega, sólo la búsqueda de antecedentes |
| product-manager | `prd-draft` | Sonnet | — | Escribir sobre la plantilla |
| product-manager | `prd-validate` | — | `sdlc-validator` (Opus, sólo lectura, esfuerzo alto) | Ojos frescos: métricas, alcance y riesgos |
| tech-lead | `rfc-draft` | **Opus, esfuerzo alto** | `sdlc-explorer`: mapear el código y los contratos antes de diseñar | Diseño, alternativas, rollout y rollback; las decisiones one-way van a ADR |
| tech-lead | `rfc-validate` | — | `sdlc-validator` | Concurrencia, migraciones y seguridad, sin el sesgo de quien diseñó |
| pmo | `shaping` | Sonnet | `sdlc-validator`, si el RFC es grande | El riesgo está en los criterios ambiguos |
| developer | `change-note` | Sonnet | — | Reproducir antes de tocar |
| developer | `implement` | **Orquesta** | **`sdlc-story-dev` (Sonnet), uno por historia** | Es la fase con más tokens: cada historia en su propio contexto |
| qa | `qa` | **Orquesta** | **`sdlc-story-qa` (Sonnet), uno por historia** | Plan desde los criterios, prueba y evidencia |
| reviewer | `review` | **Orquesta** | **`sdlc-story-review` (Opus, sólo lectura), uno por historia** | Última barrera antes del merge; independiente del implementador |
| product-manager | `acceptance-review` | Sonnet | — | Comparar lo entregado con los criterios |

### Reglas de orquestación de las historias

**El subagente reclama la historia y trabaja en su worktree.**
- Cada subagente de historia corre en su propio worktree (`isolation: worktree`, dentro de `.claude/worktrees/`) y hace él mismo el `claim_story`.
- Esto es por cómo funciona el gate: el `PostToolUse` de `claim_story` guarda el lease en el árbol del `cwd` del claim (`packages/cli/src/gate/post.ts`).
  - Si reclama la sesión principal, el lease queda en el checkout principal y el subagente no puede editar.
  - Dos subagentes no comparten árbol, porque cada claim borra el lease anterior de ese árbol.

**Cada subagente recibe poco y devuelve poco.**
- **El brief** lleva sólo el `flow_id`, el `story_id` y el repo. El resto lo trae con `claim_story` y `get_implementation_context`.
- **Lo que devuelve** es un resumen, no el log:
  - `sdlc-story-dev`: PR, commit, tests y criterios cubiertos (15 líneas como máximo).
  - `sdlc-story-qa`: veredicto, evidencia y fallas.
  - `sdlc-story-review`: veredicto y hallazgos.
- Las skills del claim (~12k) quedan en el contexto del subagente y se descartan al terminar.

**Contexto limpio y paralelismo.**
- QA y review nunca reutilizan el subagente que implementó: cada uno arranca con contexto limpio, y el review en sólo lectura.
- Las historias sin dependencias entre sí pueden correr en subagentes simultáneos.

**Lo que hace la sesión principal.**
- El merge, cuando el review aprueba.
- Como un subagente no puede lanzar otro, la exploración y los tests de una historia se hacen dentro del mismo subagente.

**El resultado:** la sesión principal crece ~1–2k tokens por historia en vez de ~100k o más.

### Buenas prácticas por rol

**product-manager**
- En el discovery no delegues la conversación, sólo la búsqueda de antecedentes.
- Al validador pasale el PRD y los criterios de la fase, no tu conclusión.

**tech-lead**
- Mapeá el código antes de diseñar: el explorador devuelve rutas y contratos reales (`archivo.ts:42`).
- Opus con esfuerzo alto para el RFC y para su validación.
- Validá también los ADR.

**pmo**
- Sonnet alcanza para el shaping. Sumá el validador si hay más de unas 5 historias o dependencias entre equipos.
- Los criterios los confirma el PM: ningún modelo reemplaza esa aprobación.

**developer**
- La sesión orquesta: elige las historias y lanza los subagentes, sin implementar en la principal.
- Escalá a Opus sólo ante fallos intermitentes, concurrencia, seguridad o un bug que no se reproduce.
- Salida de comandos corta: reporters silenciosos, `gh … --json` con los campos justos, `git log --oneline`, `| tail`.

**qa**
- La salida verbosa (runners, logs, capturas) queda en el subagente: vuelve sólo qué falló y con qué evidencia.
- Con QA manual, la persona prueba; el subagente arma el plan y el envelope `sdlc.qa-result/v1`.

**reviewer**
- El revisor recibe sólo el PR y la historia, con contexto limpio y sin herramientas de escritura.
- Con `self_signoff` prendido, esto es lo que le da valor a la firma propia.

## Acciones

### Hecho

- **Compacto para todos los workspaces** (2026-12-01, instancia nigav).
  - `VERBOSE_RESPONSES` está comentada en `infra/.env.local` y el server loguea `workspaces: []`.
  - Ojo: esto salteó la fase 2 del rollout (#114), que pedía publicar el CLI 0.1.0 y re-ejecutar `init` en `nigav-web` y `kanso`.
  - Si en esos workspaces aparecen llamadas extra por falta de datos, se vuelven a verbose con `VERBOSE_RESPONSES=nigav-web,kanso`.

### Historia 1: spike de subagentes y modelos

**Qué se verifica:**
- `model`, `effort`, `tools` y `disallowedTools` en un subagente; `model` y `context: fork` en un skill.
- Que un subagente vea las tools `mcp__sdlc__*` y que los hooks del gate corran para él.
- Que, con `isolation: worktree`:
  - el worktree se cree dentro de `.claude/worktrees/`;
  - el `cwd` de los hooks sea ese worktree;
  - el `claim_story` del subagente deje el lease ahí.
- Que dos subagentes en paralelo, cada uno en su worktree, no se pisen.

**Criterios de aceptación:**
- Un documento en `docs/spikes/` con lo que funciona, la versión mínima de Claude Code y los límites encontrados.

### Historia 2: los subagentes del flow, en el catálogo e instalados por `sdlc init`

**Archivos:** `packages/catalog/agents/*.md` (nuevos) y el instalador del CLI (`packages/cli/src/init/`).

| Subagente | Modelo | Herramientas | Para qué |
|---|---|---|---|
| `sdlc-story-dev` | Sonnet | Todas | Claim, implementación, tests y PR de una historia |
| `sdlc-story-qa` | Sonnet | Todas | Plan, prueba y `submit_qa_results` de una historia |
| `sdlc-story-review` | Opus, esfuerzo alto | Sólo lectura más las tools sdlc | Review de una historia y `submit_review_outcome` |
| `sdlc-validator` | Opus, esfuerzo alto | Sólo lectura | `prd-validate`, `rfc-validate` y la revisión del shaping |
| `sdlc-explorer` | Haiku | Sólo lectura | Mapear código, docs y antecedentes |

**Criterios de aceptación:**
- `sdlc init` los escribe en `.claude/agents/`, que el gate ya excluye.
- `uninstall` los saca y `doctor` informa cuáles faltan.
- Las descriptions dicen cuándo usarlos.
- Un repo sin estos subagentes sigue funcionando igual.

### Historia 3: los prompts de fase indican cuándo delegar

**Archivos:** `packages/catalog/roles/*/phases/*.md`.

**Criterios de aceptación:**
- `implement`, `qa` y `review` describen la orquestación: un subagente por historia, que reclama él mismo, con el brief y el formato de retorno.
- `prd-validate` y `rfc-validate` piden correr la validación en `sdlc-validator`, con el documento como única entrada.
- `rfc-draft` y `prd-discovery` dicen cuándo usar `sdlc-explorer`.
- El catálogo se vuelve a sellar con una `catalog_version` nueva.

### Historia 4: sacar `backlog_draft` de las respuestas de historia

**Archivos:** `apps/server/src/mcp/tools/` (las respuestas de `request_code_review`, `submit_review_outcome` y las demás que devuelven el flow).

**Criterios de aceptación:**
- Ni en verbose ni en compacto las tools de historia devuelven el `backlog_draft`; sigue disponible en `get_flow_state`.

### Historia 5: skills una vez por flow

**Archivos:** el server (`claim_story`) y, cuando se resuelva el #114, los hooks del catálogo.

**Criterios de aceptación:**
- Con el catálogo local, las skills viajan como refs.
- Sin él, `claim_story` manda completas sólo las skills que el flow todavía no recibió.

### Historia 6: hints de modelo en el catálogo

**Archivos:** `packages/catalog/catalog.yaml` (schema) y `apps/server/src/mcp/tools/get-role-prompt.ts`.

**Criterios de aceptación:**
- Cada fase declara `model_hint`, `effort_hint` y `delegate`, y `get_role_prompt` los devuelve.
- Son recomendaciones: el server no los exige ni falla sin ellos.

### Historia 7: menos reenvíos del RFC

**Criterios de aceptación:**
- La fase `rfc-draft` corre `validate_rfc` antes de `submit_rfc`.
- A futuro, el server acepta correcciones por sección en vez del documento entero.

### Historia 8: una sola fuente de verdad para los documentos

**Criterios de aceptación:**
- El agente deja de escribir la copia local en `docs/prd` y `docs/rfc`.
- Si el repo necesita los documentos, los escribe el server con el doc store `github-repo` (`docs/sdlc/…`).

Esto conviene más por orden que por tokens: hoy pesa ~1–2 %.

### Historia 9: medir

**Criterios de aceptación:**
- Repetir la medición sobre un flow completo con subagentes y compararla con la línea de base:
  - contexto medio por llamada de la sesión principal;
  - tokens releídos por historia;
  - tamaño de las respuestas de `claim_story`, `request_code_review` y `submit_review_outcome`;
  - hallazgos de las validaciones.
- Si un hint de modelo no se sostiene con los datos, se ajusta.

## Orden

| Orden | Historia | Tipo | Tamaño |
|---|---|---|---|
| 1 | Historia 1: spike | Investigación | S |
| 2 | Historia 2: subagentes en el catálogo y en `init` | Catálogo y CLI | M |
| 3 | Historia 3: prompts de fase con delegación | Catálogo | S |
| 4 | Historia 4: sin `backlog_draft` en las respuestas | Server | S |
| 5 | Historia 9: medir, primera vuelta | Análisis | S |
| 6 | Historia 5: skills una vez por flow | Server y CLI | M |
| 7 | Historia 6: hints de modelo | Catálogo y server | S |
| 8 | Historia 7: menos reenvíos del RFC | Catálogo y server | S / M |
| 9 | Historia 8: una sola fuente de verdad | Documentación y configuración | S |

- **Historias 1 a 3:** son el cambio de forma de trabajo. Se pueden probar a mano con subagentes en `~/.claude/agents/` antes de pasarlos al catálogo.
- **Historia 4:** es independiente del resto.

## Fuera de alcance

- **Forzar una sesión por historia con el gate:** se descartó a favor de los subagentes.
- **Que el server cambie el modelo de la sesión:** no hay forma desde MCP.
- **Obligar un modelo por fase:** los hints son recomendaciones, y el costo lo decide cada equipo.

## Cómo repetir la medición

Los scripts de esta medición recorren `~/.claude/projects/*/*.jsonl`. Por cada sesión toman:
- el `usage` de cada mensaje (input, cache read, cache creation y output);
- el tamaño de los inputs y outputs de cada tool;
- la cantidad de llamadas que quedan en la sesión después de cada resultado.

Para comparar, filtrar por fecha y separar la sesión principal de los subagentes, que quedan en `subagents/`.
