# Medición de tokens con subagentes del catálogo (2026-12-01)

Historia: #162. Compara contra `2026-12-01-linea-de-base-tokens.md` (#154). Plan: `2026-12-01-menos-tokens-y-modelo-por-fase.md`. Sólo cifras, sin contenido de transcripts.

## Cómo se midió

```
node scripts/token-usage.mjs --from 2026-12-01 --to 2026-12-01 --project nigav-sass --sessions
node scripts/token-usage.mjs --from 2026-11-23 --to 2026-11-30 --project nigav-sass --sessions   # base sin solaparse con hoy
```

Atribución por historia en la sesión principal (#236): el script suma por historia las llamadas `Agent` y `SendMessage` que nombran un `story_id` (o `#N`), con tokens directos (input más `tool_result`, caracteres / 3,5) y el delta de contexto contra la llamada siguiente; una llamada compartida por un lote paralelo se cuenta una sola vez en el total. Para reproducir la tabla de G1 sobre las dos orquestadoras:

```
node scripts/token-usage.mjs --from 2026-12-01 --to 2026-12-01 --project nigav-sass --only 53404e27,06448fb6
```

Mirar la sección "Agent/SendMessage por historia". La columna "llamadas a la API únicas" cuenta llamadas a la API, no cada `Agent`/`SendMessage`: varios en una misma llamada cuentan una vez, así que la suma por historia puede superar el total.

**Un mensaje que nombra varias historias se atribuye a una sola.** `storyOfLaunch` toma la primera que encuentra: el primer `story_id` (`::N`) en el JSON del input, en el orden de sus campos; si no hay, el primer `#N` de `summary`, `description`, `prompt`, `message` o `content`, en ese orden. Un `SendMessage` con `summary: "QA de #10"` y `message: "pasá #11 y #12"` cuenta sólo para #10; #11 y #12 no suman nada por ese mensaje. Con un lote que lanza varias historias en paralelo, cada `Agent` nombra la suya y el delta de la llamada compartida se cuenta en cada una y una sola vez en el total. Con transcripts vivos las cifras de #213 a #216 coinciden con la tabla y las de #221 quedan dentro de ~10 % (directo 2,5k contra 2,7k, delta 5,2k contra 4,9k). La salida sólo tiene cifras e ids de historia.

Para separar por tipo de subagente usé un script descartable (no se commitea) que importa `collect` y `merge` de `scripts/token-usage.mjs` y lee el `agentType` y la `description` de cada `agent-*.meta.json`. El modelo real de cada subagente salió de `message.model` en su transcript.

**Cómo elegí el corte.** La línea de base cubre 2026-11-23 a 2026-12-01, así que se superpone con hoy. Para comparar justo:

- **Antes**: 2026-11-23 a 2026-11-30 (15 sesiones principales, 8 de subagentes), todo con `general-purpose` y sin agentes del catálogo.
- **Después, subagentes**: los 16 subagentes `sdlc-story-dev`, `sdlc-story-qa` y `sdlc-story-review` de hoy (historias #213, #214, #215, #216 y #221; QA de #216 con segunda vuelta). Es el criterio exacto: `agentType` del catálogo, no la hora. Excluí el de esta historia (#162, sigue en curso).
- **Después, sesión principal**: las dos sesiones de hoy que orquestaron esos subagentes (`53404e27`: #213 a #216; `06448fb6`: #221). Las otras 22 sesiones de hoy (por ejemplo `0b38f316`, 457k de contexto medio) son anteriores o ajenas al flujo con catálogo y se dejan afuera del "después", aunque sí aparecen en la fila "hoy, todo".
- Comparador intermedio: los 82 subagentes `general-purpose` de hoy (mismo día, sin catálogo).

El `agentType` y las historias salen del meta, no de la fecha, así que el corte no depende de la hora de instalación de `.claude/agents/` (commit `1213b4f`, 19:37 -0300).

## Resultados

En el período medido no corrió ninguna validación (`sdlc-validator`), así que no hay hallazgos de validación que comparar.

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

Verificado en los transcripts: los 5 `sdlc-story-dev` y los 6 `sdlc-story-qa` corrieron en `claude-sonnet-5-5` y los 5 `sdlc-story-review` en `claude-opus-5-5`, tal como piden los hints de `.claude/agents/*.md`. (El campo `pickedEffortModel` del meta dice `claude-opus-5-5` en todos: no es el modelo que respondió.)

- **Sonnet en dev y QA (`sonnet`): se mantiene.** El hint se cumple en los 11 subagentes y no hay señal de que falle: hubo una sola segunda vuelta de QA (#216, de 6 sesiones de QA); no medí el resultado de cada dev. Sin línea de base de rebote del "antes" no se puede afirmar que sea mejor, pero tampoco hay motivo para subirlo, y es el modelo más barato que alcanza.
- **Opus en review (`opus`): se mantiene.** 5 de 5 sesiones, 0,53 M de lectura media por sesión, igual que QA. Es la última barrera antes del merge, así que no se baja sin evidencia. **Pendiente:** comparar el costo de Opus con esfuerzo alto en review contra el ahorro de contexto que da el review en subagente; esta medición no lo cubre porque no hay una corrida de review con otro modelo.
- **`sdlc-validator` (`opus`) y `sdlc-explorer` (`haiku`): se mantienen sin datos.** No corrió ninguno hoy, así que no hay evidencia ni a favor ni en contra; se revisa cuando haya validaciones medidas.

### G1 del RFC: la sesión principal crece 2k tokens o menos por historia

**Veredicto: G1 no se cumple.** Con subagentes del catálogo la sesión principal crece unos 3,8k a 4,9k tokens por historia, de 1,9 a 2,5 veces la meta de 2k (contra ~100k o más sin subagentes, según el RFC). En lo directo, lo que entra por lanzar y encadenar al subagente (1,2k a 2,7k), cumplen 3 de las 5 historias (#213, #214 y #215); #216 (2,1k) y #221 (2,7k) quedan por encima.

Método (`53404e27`: #213 a #216; `06448fb6`: #221). Para cada `Agent` o `SendMessage` cuyo `description`, prompt o destinatario corresponde a una historia, se miden dos cosas:

1. **Directo.** Caracteres del input más el `tool_result` del lanzamiento, divididos 3,5.
2. **Delta de contexto.** Contexto de la llamada siguiente menos el de la llamada que lanzó (`input + cache_read + cache_creation`). Incluye la salida del modelo, el resultado y cualquier mensaje que entró entre llamadas, como el aviso de fin del subagente. En un lote paralelo de varias historias, el delta de la llamada compartida se cuenta una sola vez.

| Historia | Llamadas `Agent`/`SendMessage` | Directo | Delta de contexto |
|---|---|---|---|
| #213 | 3 | 1,2k | 4,8k |
| #214 | 3 | 1,2k | 5,3k |
| #215 | 3 | 1,2k | 5,3k |
| #216 (con 2da vuelta de QA) | 5 | 2,1k | 8,1k |
| #221 | 4 | 2,7k | 4,9k |

- Los deltas de #213 a #216 comparten la llamada que lanzó los 4 dev a la vez (2,7k). Sin contarla 4 veces el total es 15,3k para 4 historias, **3,8k por historia**; #221 es 4,9k.
- Cada lanzamiento devuelve un acuse fijo de 1.085 caracteres (`Agent`) o 163 a 363 (`SendMessage`), unos 0,3k tokens; el resto del delta es la salida del modelo y los resultados de otras tools entre llamadas.
- Como cota superior, el contexto de la sesión creció 32,9k para #213 a #216 (8,2k por historia) y 15,3k para #221 entre el primer y el último lanzamiento; esa ventana incluye merges, `Bash` y otros trabajos que no son de la historia.
- Límites: el delta no distingue compactaciones ni mensajes ajenos intercalados, y son 5 historias. El resultado depende además de cuánto prompt se escribe al lanzar: #213 a #216 usaron prompts de ~300 caracteres y #221 uno de 2.372.
- Seguimiento: para cumplir 2k, el prompt de lanzamiento debería ser breve (pasar `flow_id`, `story_id` y repo) y el aviso de fin del subagente debería ser corto.

### Denials del gate en los subagentes del catálogo

Contados en los transcripts de los 16 subagentes por `tool_result` de hook con denegación (sólo cifra y tipo): **1 denial en total**, en un `sdlc-story-review` (#213). No fue del gate SDLC sino del hook `block-dangerous-git` sobre un comando `Bash` de git que borra ramas sin verificar. **Denials del gate SDLC: 0** en los 16.

## Notas y límites

- Muestra chica: 16 subagentes del catálogo, 5 historias y 2 sesiones principales. Las diferencias en la sesión principal (-15 %, -7 %) están dentro de lo que explica el largo de la sesión.
- "Antes" y "hoy" no son la misma carga: hoy se trabajó sobre historias de la propia herramienta de medición, con contexto de repo ya conocido.
- La línea de base de subagentes del "antes" tiene sólo 8 sesiones; su contexto medio (113k) tiene mucha varianza.
- El peso en contexto sigue sobreestimando (no descuenta compactaciones).
- Tokens estimados como caracteres / 3,5, igual que la línea de base.
- Seguimientos propuestos: repetir la medición cuando haya más historias y algún `sdlc-validator`.
