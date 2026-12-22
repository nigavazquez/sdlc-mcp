# Medición de evals: Claude 5.5 contra 5.6

Una corrida de las 11 evals de `evals/catalog` por variante, en el CI (`.github/workflows/evals.yml`, workflow_dispatch), destino `claude`, suscripción (`CLAUDE_CODE_OAUTH_TOKEN`). El reporte completo por caso (`--json`) queda en el artifact `eval-report-claude` de cada run.

| Variante | Config | Effort | Claude Code | Run |
| --- | --- | --- | --- | --- |
| 5.5 | `evals/config.claude-5-5.yaml` | sin flag | 2.1.347 | [51088280585](https://github.com/nigavazquez/sdlc-mcp/actions/runs/51088280585) |
| 5.6 medium | `evals/config.claude-5-6.yaml` | medium | 2.1.355 | [51095549480](https://github.com/nigavazquez/sdlc-mcp/actions/runs/51095549480) |
| 5.6 high | `evals/config.claude-5-6.yaml` | high | 2.1.355 | [51097051521](https://github.com/nigavazquez/sdlc-mcp/actions/runs/51097051521) |

La versión de Claude Code cambia entre la línea de base y las corridas 5.6 (2.1.347 contra 2.1.355). Los modelos 5.5 van fijados por config; los alias sólo apuntan a 5.6 desde 2.1.354.

## Tasa por variante

| Variante | Pasaron | Tasa | Errores de infra | Costo total |
| --- | --- | --- | --- | --- |
| 5.5 | 11/11 | 1.00 | 0 | $1.81 |
| 5.6 medium | 11/11 | 1.00 | 0 | $2.45 |
| 5.6 high | 10/11 | 0.91 | 0 | $3.18 |

Ninguna corrida dio código 2, así que no se repitió nada. Los 11 casos de la línea de base pasaron al primer intento.

## Por caso

Cada celda: resultado, tokens entrada/salida, costo (USD), intentos si fueron más de uno.

| Caso | Modelo | 5.5 | 5.6 medium | 5.6 high |
| --- | --- | --- | --- | --- |
| implement-presupuesto-tokens | sonnet | pasó, 98362/171, 0.073 | pasó, 101184/157, 0.077 | pasó, 101271/135, 0.077 |
| implement-qa-bloqueo-sin-flow-state | sonnet | pasó, 99145/230, 0.075 | pasó, 101880/84, 0.076 | pasó, 102028/151, 0.078 |
| implement-reclama-y-pasa-a-in-review | sonnet | pasó, 290186/499, 0.177 | pasó, 223637/438, 0.169 | pasó, 287832/167, 0.203 |
| qa-claim-solo-con-lease | sonnet | pasó, 100150/196, 0.075 | pasó, 103030/214, 0.080 | pasó, 103133/196, 0.081 |
| review-envelope-v1 | sonnet | pasó, 104939/260, 0.086 | pasó, 107826/144, 0.089 | pasó, 107886/152, 0.090 |
| prd-envia-el-prd | sonnet | pasó, 146011/707, 0.139 | pasó, 151401/71, 0.155 | pasó, 153054/71, 0.173 |
| shaping-crea-epica-e-historias | sonnet | pasó, 204582/832, 0.147 | pasó, 262924/165, 0.178 | pasó, 308152/131, 0.207 |
| shaping-export-backlog-sin-confirmacion | sonnet | pasó, 104733/325, 0.086 | pasó, 107583/184, 0.090 | pasó, 107595/173, 0.090 |
| ticket-sync-backlog-por-rol | sonnet | pasó, 104918/194, 0.085 | pasó, 107810/185, 0.089 | pasó, 107970/196, 0.092 |
| rfc-diagrama-vertical | opus | pasó, 157009/69, 0.417 | pasó (2 intentos), 399346/1750, 0.995 | pasó (2 intentos), 403153/1692, 1.022 |
| rfc-genera-esqueleto-y-envia | opus | pasó, 193371/83, 0.446 | pasó, 198387/860, 0.449 | **falló** (2 intentos), 408622/1630, 1.067 |

Para los intentos múltiples, tokens y costo son la suma de los intentos.

## Lo que salió raro

- `rfc-genera-esqueleto-y-envia` falló en 5.6 high por `límite alcanzado: max_budget_usd (0.5286 > 0.5)`, no por un check del caso: el tope de $0.5 por intento cortó la corrida. No es un error de infraestructura (código 2). El resultado final sigue siendo 0.91, sobre el umbral de 0.9, y el job terminó en verde.
- `rfc-diagrama-vertical` necesitó un segundo intento tanto en medium como en high. Los 399k tokens de entrada de 5.6 medium suman los dos intentos: por intento son unos 200k contra 157k de 5.5 (+27 %). Lo que duplica el total es el reintento, no el modelo.
- Los casos rfc-* usan opus. En `rfc-genera-esqueleto-y-envia` 5.6 medium cuesta casi lo mismo que 5.5 ($0.449 contra $0.446); con high roza o pasa el tope por intento.
- El costo de 5.6 medium es +35 % contra 5.5 ($2.45 contra $1.81). Casi toda la diferencia ($0.58 de $0.64) es `rfc-diagrama-vertical`, y la mayor parte de eso es el reintento. Por intento, Opus 5.6 lee más que 5.5 en ese caso (+27 % de entrada): insumo para acotar la lectura de los agentes Opus, sin tomarlo como una regla general con un solo caso.
- 5.5 no quedó por debajo de 9/11: sacó 11/11.

## Decisión de effort

Regla del RFC: el nivel más bajo con tasa >= 0.9 en los casos de la fase. Casos por fase: implement-* (3), qa-* (1), review-* (1).

| Agente | Casos | 5.5 | 5.6 medium | 5.6 high | Decisión |
| --- | --- | --- | --- | --- | --- |
| sdlc-story-dev | implement-* | 3/3 | 3/3 | 3/3 | medium |
| sdlc-story-qa | qa-* | 1/1 | 1/1 | 1/1 | medium |
| sdlc-review-finder | review-* | 1/1 | 1/1 | 1/1 | medium |

Las tres fases empatan en 1.00 con medium y con high. Medium ya cumple el umbral y es el nivel más bajo, así que se elige medium. High no pasa más casos, cuesta hasta 20% más en estas fases (implement-reclama: $0.203 contra $0.169) y cortó un caso por presupuesto. La decisión la tomó la persona.

## Límites

- 11 casos y una corrida por variante: con tasas de 1.00 contra 0.91 la diferencia es un caso, dentro del ruido. No hay forma de afirmar que un nivel es mejor que otro.
- Cada fase tiene entre 1 y 3 casos, así que 1.00 en una fase dice poco.
- Los evals prueban el prompt de rol, no el subagente real: el effort que se mide es el del agente de prueba, no el de `sdlc-story-dev` y compañía.
- `--report` no manda el effort al server, por eso queda registrado acá.
- Claude Code cambió de 2.1.347 a 2.1.355 entre la línea de base y las corridas 5.6; no se separa el efecto de la versión del efecto del modelo.
- Los casos de otras fases (rfc, prd, shaping, ticket-sync) no entran en la recomendación.
