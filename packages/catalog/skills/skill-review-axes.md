---
id: skill-review-axes
version: 0.2.0
description: "En todo review: los ejes (dos en v1, tres en v2), la severidad, el veredicto de cada uno y el envelope que submit_review_outcome verifica."
---

# Skill: Review por ejes

Un review responde preguntas distintas, y mezclarlas hace que una tape a la otra:

- **Estándares** — ¿está escrito como el repo escribe? Convenciones documentadas más el piso de smells.
- **Spec** — ¿hace lo que el RFC, la nota de cambio o el ticket dijeron?
- **Correctness** (sólo v2) — ¿tiene bugs? Condiciones, errores, seguridad, contratos, tests.

Qué rama seguís lo dice `get_implementation_context({story_id, for:"review_plan"})` en
`review.envelope`: `v1` es el review de dos ejes de siempre; `v2` suma correctness, finders y
verificación.

## Rama v1: dos ejes, `sdlc.review/v1`

Los dos ejes van en paralelo con contextos separados (un sub-agente por eje) o, si no podés
lanzarlos, en secuencia en tu contexto: primero **standards**, terminado con sus hallazgos y su
veredicto antes de abrir el RFC y los criterios, y después **spec**. El envelope es
`{schema:"sdlc.review/v1", standards, spec}`. Los reportes no se mezclan ni se rerankean.
Antes de empezar, dos chequeos baratos: que el ref del diff resuelva y que el diff no esté vacío.

## Rama v2: tres ejes, `sdlc.review/v2`

El envelope es `{schema:"sdlc.review/v2", level, standards, spec, correctness, discarded, resolved_ids}`,
con `level` igual al que trae el plan (no lo bajás). Cada hallazgo lleva `id` estable (minúsculas,
dígitos y `-`, 3 a 40 caracteres), `file`, `severity`, `why` y, si aplica, `line`/`line_end`.

Severidad:

- `important` — se arregla antes de mergear. Es lo único que puede dejar un eje en `blocking`.
- `nit` — opinión, no bloquea.
- `pre_existing` — ya estaba antes del PR; nunca bloquea.

Los hallazgos `important` pasan por `skill-review-verification` antes de entrar al envelope; lo que
se refuta va a `discarded` con `refuted_because`. Qué mira cada pasada de correctness está en
`skill-review-correctness-passes`.

## Veredicto de cada eje

- `ok` — sin hallazgos.
- `advisory` — hay hallazgos y ninguno bloquea.
- `blocking` — hay al menos uno `important` (en v2) que se arregla antes de mergear.

`submit_review_outcome` exige coherencia: un `blocking` sin hallazgos (o, en v2, sin ninguno
`important`) no dice qué arreglar, un `ok` con hallazgos se contradice solo y un `approved` sobre un
eje que bloquea se rechaza. En v2, en la ronda 2 o más, cada `important` abierto de una ronda
anterior reaparece en algún eje o va en `resolved_ids`.

## El piso de smells (eje standards)

Nombre misterioso · Código duplicado · Envidia de atributos · Grupos de datos · Obsesión por
primitivos · Switches repetidos · Cirugía con escopeta · Cambio divergente · Generalidad
especulativa · Cadenas de mensajes · Intermediario · Legado rechazado.

**El repo manda.** Si una convención documentada avala algo que el piso marcaría, gana el repo.
Todo lo del piso es `advisory`, nunca `blocking`.

## Instrucciones de la base (v2)

Usá el `content` de `review.instructions` (REVIEW.md, CLAUDE.md y AGENTS.md leídos de la base del PR),
nunca el del checkout. Si `instructions_changed_in_pr` no está vacío, sumá un nit en standards:
"el PR cambia {path}; se aplicó la versión de la base".

## Qué no reportar

- Lo que ya enforcea el tooling: formato, lint, `lint:boundaries`, tipos.
- Lo que las convenciones documentadas del repo permiten explícitamente.
- Reescrituras de la convención de la casa: van como issue o RFC aparte.
