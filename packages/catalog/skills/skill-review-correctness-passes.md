---
id: skill-review-correctness-passes
version: 0.1.0
description: "Qué mira cada pasada del eje correctness (logic, errors-security, contracts-data, tests-regression)."
---

# Skill: Pasadas de correctness

Cada finder corre una pasada del plan del nivel y manda sus candidatos con
`submit_review_candidates` (hasta 30 por pasada). Mirá sólo lo de tu pasada:

- **logic** — condiciones, off-by-one, null/undefined, casos borde de los datos de entrada.
- **errors-security** — manejo de errores, fallas parciales, concurrencia, carreras, auth,
  validación de input, inyección, secretos.
- **contracts-data** — quién llama a lo que cambió (callers fuera del diff), migraciones,
  compatibilidad de API y de datos persistidos.
- **tests-regression** — si los tests del PR prueban lo que dicen, y qué comportamiento anterior
  se rompe sin que un test lo note.

Las pasadas `conventions` (standards) y `rfc` (spec) siguen `skill-review-axes`. Un candidato lleva
`file`, `line` si aplica, `severity` y `why` con el camino concreto que lo dispara. Sin ese camino,
no lo mandes.
