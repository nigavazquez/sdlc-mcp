---
id: skill-review-verification
version: 0.1.0
description: "Cómo refutar cada candidato del review antes de aceptarlo: los cuatro pasos, qué va a discarded y qué pasa a pre_existing."
---

# Skill: Verificación de hallazgos

Un candidato de un finder es una sospecha. Antes de que llegue al veredicto, intentá refutarlo:

1. **¿Qué línea concreta lo dispara y con qué entrada?** Sin un camino concreto, se descarta.
2. **¿Hay una guarda antes, un tipo que lo impide o un caller que nunca lo produce?** Leé el código de alrededor, no sólo el diff.
3. **¿Un test existente lo cubre?** Podés correrlo: sigue siendo sólo lectura sobre el código.
4. **¿El bug ya estaba antes del PR?** Pasa a `pre_existing`, que nunca bloquea.

Lo que no se sostiene va a `discarded` con `axis`, `file`, `line?`, `why` y `refuted_because`
(una frase con la guarda, el tipo o el test que lo refuta). Lo que se sostiene conserva o recibe un
`id` estable.

Cuánto verificás lo dice el nivel del plan: `quick` sólo los `important`; `standard` todos los
`important` y una muestra de los `nit`; `deep` todos. Dentro de cada eje sacá los duplicados (el
mismo problema visto por dos pasadas): `discarded` vacío con menos hallazgos que candidatos es una
señal que el server te devuelve como aviso.
