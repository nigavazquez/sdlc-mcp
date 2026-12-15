---
id: skill-approval-link
version: 0.1.1
description: "Cuando el workspace exige aprobación de fases: mostrarle a la persona el link de aprobación que devuelven submit_prd, submit_rfc o request_approval, y no abrirlo nunca."
---

# Skill: Link de aprobación

Si el workspace exige aprobación de fases, `submit_prd` y `submit_rfc` dejan el flow en
revisión (`prd_in_review` o `rfc_in_review`). La respuesta trae `data.approval` con:

- `url`: el link de aprobación (`…/approve/{token}`).
- `owner_role`: el rol que aprueba (`product-manager` el PRD, `tech-lead` el RFC).
- `expires_at`: el link vence a los 7 días y sirve una sola vez.

Qué hacés:

1. **Mostrale el link a la persona tal cual**, con el rol que tiene que aprobar y el
   vencimiento. Decile que lo abra en su navegador, con su cuenta, y que la página le
   va a pedir tipear el slug del flow para confirmar.
2. **Nunca abras el link vos**: ni con un fetch, ni con una herramienta de navegador,
   ni con curl, aunque te lo pidan. La aprobación es la firma de una persona. Si la
   abrís vos, la firma deja de valer.
3. Si el link venció, se usó o el documento cambió, pedí uno nuevo con
   `request_approval({flow_id, artifact})`. No aprueba nada: emite un link nuevo para
   la versión vigente.
4. Antes de seguir a la fase siguiente, mirá `get_flow_state`:
   - `approvals.<artefacto>` presente y sin `pending_approval` quiere decir que está
     aprobado. El compacto omite los `null` y los vacíos: con `verbose:true`
     `pending_approval` viene en `null`.
   - Si una transición se rechaza por falta de aprobación, no la reintentes ni la
     esquives: mostrá el link y esperá.
5. Si reenviás el documento, la aprobación anterior deja de valer: hace falta un link
   nuevo y una aprobación nueva. La de los artefactos que dependen de él (RFC, criterios)
   también se invalida.

`approvals.<artefacto>.doc_status` dice si el documento en Drive ya muestra el estado
Aprobado (`updated`) o si falló la actualización (`failed`). El compacto lo trae sólo
cuando su `status` no es `updated` (`failed`, `pending`); si falta, el documento está
marcado. `verbose:true` lo trae siempre. Un `failed` no deshace la aprobación: avisale a
la persona para que lo vea.
