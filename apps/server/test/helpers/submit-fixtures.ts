/** Fixtures compartidos de PRD y RFC válidos para los tests de las tools submit_*. */
export const VALID_PRD = `# PRD: Pago en cuotas

## Problem
Los compradores premium abandonan el checkout cuando el ticket supera USD 200.

## Users
- Comprador premium recurrente: ticket > 200, abandona en checkout.
- Comprador ocasional: ticket bajo, feedback útil.

## Success Metrics
- Conversion premium: 1.8% → 2.5% en 60 días.
- Ticket promedio: 180 → 250 en 60 días.
- Reclamos por cuotas por debajo del 2% en 90 días.

## Scope
- Cuotas 3, 6 y 12 sin interés.
- Validación de tarjeta antes de cobrar la primera cuota.

## Out of Scope
- Cuotas con interés del banco.
- Refinanciación post-compra.

## Risks
- Fraude con cuotas: mitigado con 3DS obligatorio.
- Backoffice no preparado: mitigado con capacitación previa.
- Performance de pagos: mitigado con circuit breaker.
`;

export const VALID_RFC = `---
architecture_mode: reuse
codebase_status: existing
existing_repo: https://github.com/acme/checkout
---

# RFC: Test RFC

## Context
ctx

## Architecture context
### Architecture mode
reuse
### Existing components reused
- checkout
### Codebase context
mono
### Integration points
- evento

## Goals
- Pagos en cuotas.

## Non-goals
- nada

## Design
ddd
ddd
ddd

## Risks
| r | t | p | i | m |
| a | b | M | H | x |
| a | b | M | H | x |
| a | b | M | H | x |

## Rollout
- canary

## Rollback
1. flag off
`;
