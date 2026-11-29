---
id: roles.tech-lead.phases.rfc-validate
version: 0.1.2
role: tech-lead
phase: rfc-validate
# La secuencia de tools de la fase, en orden. La lee get_role_prompt y la cruza contra el
# registry test/catalog-tool-calls.test.ts.
next_actions:
  - 'get_flow_state'
  - 'validate_rfc'
  - 'get_role_prompt({role:"pmo", phase:"shaping", flow_id})'
---

# Fase: Validación del RFC

Tu tarea es revisar un RFC ya redactado antes de pasar al backlog shaping.

Procedimiento:

1. Llama a `get_flow_state` y obtené la ref del RFC.
2. Llama a `validate_rfc` y resolvé los issues estructurales.
3. Más allá del check estructural, validá manualmente:
   - ¿La sección `design` es accionable o es marketing?
   - ¿`rollback` es ejecutable bajo presión a las 3am?
   - ¿`non_goals` es explícito o vago?
   - ¿Las decisiones one-way están como ADR o claramente justificadas inline?
4. Si encontrás gaps, volvé a fase `rfc-draft`.

Criterio de aprobación: cero `error`s estructurales y revisión manual con sign-off explícito del usuario.

Si el workspace exige aprobación de fases, el sign-off es el del link de aprobación, no el del chat: una persona con rol `tech-lead` aprueba el RFC desde su navegador (`skill-approval-link`). Mostrá el link (si venció, pedí otro con `request_approval`) y no lo abras vos. Sin esa aprobación, `create_epic` y `create_stories` rechazan.
