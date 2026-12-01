# Medición de tokens con subagentes del catálogo (2026-12-01)

Historia: #162. Compara contra `2026-12-01-linea-de-base-tokens.md` (#154). Plan: `2026-12-01-menos-tokens-y-modelo-por-fase.md`. Sólo cifras, sin contenido de transcripts.

## Cómo se midió

```
node scripts/token-usage.mjs --from 2026-12-01 --to 2026-12-01 --project nigav-sass --sessions
node scripts/token-usage.mjs --from 2026-11-23 --to 2026-11-30 --project nigav-sass --sessions   # base sin solaparse con hoy
```

Para separar por tipo de subagente usé un script descartable (no se commitea) que importa `collect` y `merge` de `scripts/token-usage.mjs` y lee el `agentType` y la `description` de cada `agent-*.meta.json`. El modelo real de cada subagente salió de `message.model` en su transcript.

**Cómo elegí el corte.** La línea de base cubre 2026-11-23 a 2026-12-01, así que se superpone con hoy. Para comparar justo:

- **Antes**: 2026-11-23 a 2026-11-30 (15 sesiones principales, 8 de subagentes), todo con `general-purpose` y sin agentes del catálogo.
- **Después, subagentes**: los 16 subagentes `sdlc-story-dev`, `sdlc-story-qa` y `sdlc-story-review` de hoy (historias #213, #214, #215, #216 y #221; QA de #216 con segunda vuelta). Es el criterio exacto: `agentType` del catálogo, no la hora. Excluí el de esta historia (#162, sigue en curso).
- **Después, sesión principal**: las dos sesiones de hoy que orquestaron esos subagentes (`53404e27`: #213 a #216; `06448fb6`: #221). Las otras 22 sesiones de hoy (por ejemplo `0b38f316`, 457k de contexto medio) son anteriores o ajenas al flujo con catálogo y se dejan afuera del "después", aunque sí aparecen en la fila "hoy, todo".
- Comparador intermedio: los 82 subagentes `general-purpose` de hoy (mismo día, sin catálogo).

El `agentType` y las historias salen del meta, no de la fecha, así que el corte no depende de la hora de instalación de `.claude/agents/` (commit `1213b4f`, 19:37 -0300).

## Resultados

### Sesión principal (contexto medio por llamada)

| Grupo | Sesiones | Llamadas | Contexto medio | Cache read |
|---|---|---|---|---|
| Antes (11-23 a 11-30) | 15 | 1.607 | 237.891 | 374,4 M |
| Antes, sólo sesiones de 100 a 250 llamadas | 2 | 306 | 239.168 | 72,1 M |
| Hoy, todo | 24 | 1.474 | 251.463 | 366,1 M |
| Hoy, orquestadoras con catálogo | 2 | 333 | **203.143** | 67,1 M |
| Hoy, sesiones de 100 a 250 llamadas | 7 | 1.085 | 218.701 | 234,8 M |

- Las dos orquestadoras bajan el contexto medio un 15 % contra el "antes" total (237.891 a 203.143) y un 15 % contra el "antes" de largo comparable (239.168). Contra las 7 sesiones de largo comparable de hoy, un 7 %.
- El contexto crece con el largo de la sesión, y las sesiones del "antes" de 100 a 250 llamadas son sólo 2. La mejora **está en la dirección esperada pero la muestra es chica y no la confirma**.
- El total de hoy (251.463) es peor que el del "antes" porque lo dominan sesiones largas ajenas al flujo con catálogo (`0b38f316`: 272 llamadas, 456.767 de contexto medio, máximo 682.587).
- En las orquestadoras, el peso en contexto se reparte: `Agent` 30,3 %, `Bash` 29,8 %, `submit_change_note` 9,0 %, `get_flow_state` 6,8 %, `SendMessage` 4,9 %. En el "antes", `Bash` era 36,4 % y las respuestas de `claim_story`, `submit_review_outcome`, `submit_qa_results` y `request_code_review` sumaban 18,3 %. Hoy, en las dos orquestadoras, `claim_story` pasa una vez (1.070 caracteres) y `request_code_review` y `submit_review_outcome` no pasan: las llaman los subagentes.

### Subagentes

| Grupo | Sesiones | Llamadas | Contexto medio | Cache read | Cache read por sesión | Output |
|---|---|---|---|---|---|---|
| Antes, `general-purpose` | 8 | 338 | 113.380 | 37,2 M | 4,65 M | 0,29 M |
| Hoy, `general-purpose` | 82 | 1.483 | 82.429 | 116,8 M | 1,42 M | 0,85 M |
| Hoy, catálogo (todos) | 16 | 250 | **56.154** | 13,2 M | **0,83 M** | 0,11 M |
| `sdlc-story-dev` (Sonnet) | 5 | 124 | 62.367 | 7,4 M | 1,49 M | 50k |
| `sdlc-story-qa` (Sonnet) | 6 | 72 | 46.749 | 3,1 M | 0,52 M | 26k |
| `sdlc-story-review` (Opus) | 5 | 54 | 54.427 | 2,7 M | 0,53 M | 31k |

- El contexto medio del subagente del catálogo (56k) es la mitad que el `general-purpose` del "antes" (113k) y un 32 % menos que el de hoy (82k). Los roles no son del mismo tipo que los del "antes" (allí eran todos "implementar una historia"), así que la comparación fina es dev contra dev: 62k (catálogo) contra 113k (antes).
- Releído por historia en subagentes del catálogo: 13,2 M para 5 historias, es decir **unos 2,65 M por historia** entre dev, QA y review (dev 1,49 M, QA 0,52 M, review 0,53 M por sesión). Incluye la segunda vuelta de QA de #216.

### Releído por historia, sesión principal

La métrica del script (`cache read` entre un `claim_story` y el siguiente) **ya no sirve para las historias del catálogo**: el `claim_story` lo hace el subagente, no la sesión principal. En `53404e27` sólo se ve un claim (#162) y en `06448fb6` ninguno, así que ahí el reparto da 16,6 M para esa historia y todo lo demás cae en "(sin historia)". Las cifras del día (17 historias, media 15,3 M, mediana 12,3 M, máximo 56,2 M, contra media 8,4 M y mediana 7,4 M del "antes") no son comparables: las infla una sola sesión larga. Lo que sí se puede decir con los totales de sesión: `06448fb6` releyó 22,8 M en todo #221 (dev, QA y review incluidos en el flujo) y `53404e27` 44,3 M para #213 a #216 más trabajo propio. Para medir esto bien hace falta atribuir historia por el `story_id` del input de `Agent` o de `SendMessage`; queda como seguimiento.

### Tamaño de las respuestas del server (caracteres por llamada: llamadas / medio / máx)

| Tool | Antes, subagentes | Hoy, subagentes `general-purpose` | Hoy, catálogo |
|---|---|---|---|
| `claim_story` | 6 / 7.755 / 8.058 | 53 / 3.884 / 12.776 | 6 / **1.069** / 1.085 |
| `request_code_review` | 5 / 24.608 / 25.496 | 30 / 1.935 / 25.283 | 8 / **664** / 1.315 |
| `submit_review_outcome` | 7 / 19.187 / 27.213 | 36 / 1.715 / 26.855 | 5 / **238** / 268 |

Para la sesión principal, el "antes" era `claim_story` 35 / 7.351 / 10.314, `request_code_review` 34 / 6.755 / 8.880 y `submit_review_outcome` 33 / 7.907 / 10.273. Hoy el total del día mezcla antes y después de #214 (respuestas compactas), por eso los máximos de 24k se mantienen.

- Las respuestas compactas (#214) se ven nítidas: en el catálogo `claim_story` baja de 7.755 a 1.069 caracteres (-86 %), `request_code_review` de 24.608 a 664 (-97 %) y `submit_review_outcome` de 19.187 a 238 (-99 %). Los máximos casi no se mueven en `general-purpose` de hoy (25k a 27k) porque ahí todavía hay llamadas anteriores al server compacto.
- Ojo con el sesgo de muestra: `request_code_review` y `submit_review_outcome` del catálogo son 8 y 5 llamadas.

### Hints de modelo

Verificado en los transcripts: los 6 `sdlc-story-dev` y los 6 `sdlc-story-qa` corrieron en `claude-sonnet-5-5` y los 5 `sdlc-story-review` en `claude-opus-5-5`, tal como piden los hints de `.claude/agents/*.md`. (El campo `pickedEffortModel` del meta dice `claude-opus-5-5` en todos: no es el modelo que respondió.)

- Sonnet en dev y QA: hubo 5 sesiones de review (una por historia) y una segunda vuelta de QA (#216), una de 6 sesiones de QA; no medí el resultado de cada review. Sin línea de base de tasa de rebote del "antes", no se puede decir si es mejor o peor. **El hint no se contradice con los datos, pero tampoco hay evidencia suficiente para confirmarlo.**
- Opus en review: 5 de 5 sesiones, 0,53 M de lectura media. No hay un comparador con otro modelo, así que no hay evidencia a favor ni en contra del hint.
- Hallazgos de validaciones (`sdlc-validator`): **no corrió ninguno hoy**, así que no hay datos para el hint `opus` ni para `sdlc-explorer` (`haiku`) en esta medición.

## Notas y límites

- Muestra chica: 16 subagentes del catálogo, 5 historias y 2 sesiones principales. Las diferencias en la sesión principal (-15 %, -7 %) están dentro de lo que explica el largo de la sesión.
- "Antes" y "hoy" no son la misma carga: hoy se trabajó sobre historias de la propia herramienta de medición, con contexto de repo ya conocido.
- La línea de base de subagentes del "antes" tiene sólo 8 sesiones; su contexto medio (113k) tiene mucha varianza.
- El peso en contexto sigue sobreestimando (no descuenta compactaciones).
- Tokens estimados como caracteres / 3,5, igual que la línea de base.
- Seguimientos propuestos: atribuir historia por `story_id` del `Agent`/`SendMessage` en el script, y repetir la medición cuando haya más historias y algún `sdlc-validator`.
