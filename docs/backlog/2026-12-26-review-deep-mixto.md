# Review deep: todo Opus contra mixto

Prueba de la meta G5 del flow `agentes-modelos-5-6`: ¿conviene que `conventions` y `rfc` usen Sonnet en el nivel `deep`? La regla era cambiarlo sólo si el mixto encontraba los mismos hallazgos `important` y costaba al menos 30 % menos.

**Decisión: `review_levels.deep` sigue todo en Opus.** El mixto ahorra 21 %, no 30 %, y Sonnet no marcó ningún `important` en `rfc`, donde Opus marcó 1 y 2.

## Cómo se midió

- PR de prueba: #694, elegido por la persona, en el commit 7a3d1e7 contra la base ac262bc (17 archivos, +435/−33). Es el estado anterior a la última corrección del PR: el review del commit final no había encontrado ningún `important`.
- Modelos `claude-opus-5-6` y `claude-sonnet-5-6`, effort `medium` (el del finder del catálogo), Claude Code 2.1.358.
- Cada pasada fue un `claude -p` en un clon sin los commits posteriores ni los comentarios del PR, con los criterios, el RFC, las instrucciones de la base y las skills de review.
- Las cuatro pasadas `correctness` usan Opus en las dos variantes: se corrieron una vez y se comparten. `conventions` y `rfc` se corrieron dos veces por modelo.
- El costo es la estimación a precio de lista de Claude Code; las corridas usaron la suscripción.

## Por pasada

| Pasada | Modelo | Corrida | important | nit | pre_existing | Costo (USD) | Duración (s) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| conventions | opus | 1 | 0 | 9 | 0 | 0.878 | 55 |
| conventions | opus | 2 | 0 | 8 | 0 | 0.775 | 49 |
| conventions | sonnet | 1 | 0 | 4 | 0 | 0.273 | 38 |
| conventions | sonnet | 2 | 0 | 5 | 0 | 0.271 | 35 |
| rfc | opus | 1 | 1 | 4 | 0 | 1.202 | 86 |
| rfc | opus | 2 | 2 | 6 | 0 | 1.075 | 95 |
| rfc | sonnet | 1 | 0 | 4 | 0 | 0.345 | 47 |
| rfc | sonnet | 2 | 0 | 4 | 0 | 0.288 | 40 |
| logic | opus | compartida | 2 | 0 | 0 | 1.043 | 68 |
| errors-security | opus | compartida | 2 | 3 | 0 | 1.055 | 86 |
| contracts-data | opus | compartida | 2 | 2 | 0 | 1.354 | 78 |
| tests-regression | opus | compartida | 1 | 8 | 0 | 1.242 | 90 |

Son candidatos de los finders, antes de sacar duplicados y verificar.

## Nivel completo

| Corrida | Todo Opus | Mixto | Ahorro |
| --- | --- | --- | --- |
| 1 | $6.77 | $5.31 | 22 % |
| 2 | $6.54 | $5.25 | 20 % |

La duración no cambia: las pasadas corren en paralelo y la más lenta es de Opus en las dos variantes (90 a 95 s).

## Qué faltó

- **Costo.** `conventions` y `rfc` son entre 28 % y 31 % del costo del nivel. Aunque Sonnet fuera gratis, el ahorro apenas rozaría el 30 %.
- **Hallazgos.** De los tres `important` de `rfc` con Opus, dos también los encontró una pasada `correctness` (el timeout del cliente, menor que la espera del server, y una evasión del hook por el entorno). El tercero, la evidencia de ramas remotas que se pierde al recibir un push local, salió en una sola de las dos corridas de Opus y el mixto lo pierde.
- **`conventions`** no dio ningún `important` con ningún modelo. Sonnet encontró cerca de la mitad de los nits.

## Límites

- Un PR y dos corridas por modelo: las dos corridas de `rfc` con Opus coinciden en cero `important`, así que hay mucha variación entre corridas.
- Los finders no pasaron por el server ni por la consolidación. De los `important` se verificaron contra el código los tres de `rfc`; el resto queda como candidato.
- Con un RFC más corto o un diff más grande, el peso de cada pasada cambia.
