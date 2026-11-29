# PRD: Criterios de aceptación en borrador que confirma el product-manager

| Campo | Valor |
|---|---|
| Autor | Nicolas Vazquez (vazquez.n.g@gmail.com) |
| Vertical | sdlc-mcp (plataforma interna) |
| Q / Año | Q4 / 2026 |
| Tipo de Iniciativa | New Feature |
| Prioridad | Media: depende de la aprobación de criterios de `aprobacion-de-fases` |
| Estado | Aprobado (2026-11-26) |
| Fecha | 2026-11-26 |

> Flow: `default:sdlc-mcp:criterios-confirmados-por-pm`. Fuente: `docs/backlog/2026-11-24-propose-breakdown-pide-criterios-al-pm.md` y las respuestas de Discovery del 2026-11-26.

## Resumen Ejecutivo

Los criterios de aceptación son el contrato de cada historia: QA mide la cobertura contra ellos. Hoy la propuesta de backlog que arma el sistema sale sin criterios y los termina escribiendo el agente, sin que nadie de producto los confirme. Proponemos que la propuesta traiga criterios en borrador por historia y que el product manager los confirme o corrija en bloque, para toda la épica, antes de crear las historias.

## Visión y Estrategia

Junto con `aprobacion-de-fases`, cierra el hueco entre "el flow pasó las validaciones" y "una persona decidió": la definición de "terminado" la firma quien es dueño del producto, no el agente.

## Problema

- **Problema**: Los product managers no confirman los criterios de aceptación de las historias porque la propuesta de backlog sale sin criterios y nada en el flow se los pide; los escribe el agente y QA después verifica contra algo que nadie de producto validó.
- **Evidencia**:
  - En los dos shapings hechos (`sdlc-repo-onboarding` y `self-qa-single-member`) la propuesta salió inutilizable: historias que eran goals del RFC y ninguna con criterios. Su propia validación las marca como error.
  - En ambos casos el agente escribió el backlog a mano, criterios incluidos.
- **Oportunidad**: Que el shaping arranque de un borrador útil y que QA verifique contra criterios con dueño.

## Usuarios

- **Product manager del workspace**: confirma qué cuenta como terminado — hoy no participa del shaping.
- **PMO / Delivery lead (o el agente en ese rol)**: parte el RFC en historias — hoy recibe una propuesta que no sirve y la rehace a mano.
- **QA**: verifica la cobertura de criterios — hoy verifica contra criterios sin validar.

## Métricas de éxito

| Métrica | Baseline | Target | Plazo |
|---|---|---|---|
| Historias propuestas por el sistema con al menos un criterio en borrador | 0% (2 de 2 shapings sin criterios) | 100% | Desde el launch |
| Historias creadas con criterios confirmados por el product manager | 0% | 100% | Desde el launch |
| Shapings en los que el backlog se reescribe a mano desde cero | 2 de 2 | 0 | En los próximos 3 shapings |

- **North Star Metric**: porcentaje de historias creadas cuyos criterios confirmó el product manager. Baseline 0%, target 100%.
- **Métricas de Salud**: porcentaje de criterios del borrador que el product manager corrige [TBD: Definir con Data], como señal de la calidad del borrador; la tasa de errores de las tools de shaping no sube.

## Propuesta de Valor / Hipótesis

> Creemos que al **proponer criterios en borrador y pedirle al product manager que los confirme en bloque** para **los equipos que hacen el shaping de una épica**, lograremos **que cada historia llegue a QA con un contrato validado por producto**, y lo sabremos cuando **el 100% de las historias creadas tenga criterios confirmados por el product manager**.

## Requisitos Funcionales

- **REQ-1**: El sistema debe proponer, para cada historia sugerida, criterios de aceptación en borrador derivados del RFC, marcados como borrador.
- **REQ-2**: El sistema debe proponer historias a partir del diseño del RFC, no de sus objetivos.
- **REQ-3**: El sistema debe pedirle al product manager que confirme o corrija los criterios de todas las historias de la épica en un solo paso.
- **REQ-4**: El sistema no debe crear las historias hasta que el product manager confirme los criterios (con la aprobación de criterios de `aprobacion-de-fases`).
- **REQ-5**: El sistema debe registrar en cada historia quién confirmó sus criterios y cuándo.
- **REQ-6**: El product manager debe poder agregar, quitar o reescribir criterios y historias antes de confirmar.
- **REQ-7**: Si los criterios cambian después de confirmados, el sistema debe pedir una nueva confirmación antes de crear las historias.

## Requisitos No Funcionales

- **Performance**: la propuesta con criterios en borrador se genera en menos de 2 s p95 para un RFC de hasta 400 líneas.
- **Seguridad**: sólo un usuario con rol `product-manager` en el workspace confirma; la firma propia sigue la configuración del workspace.
- **Disponibilidad**: si no se puede registrar la confirmación, no se crean historias (fallar cerrado).

## Alcance

- Criterios en borrador por historia en la propuesta de backlog.
- Historias derivadas del diseño del RFC.
- Confirmación en bloque por el product manager, con edición previa.
- Registro de quién confirmó en cada historia.
- Bloqueo de la creación de historias sin confirmación.

## Fuera de alcance

- Confirmación historia por historia — Razón: decisión de Discovery; se confirma en bloque.
- Que el product manager escriba los criterios desde cero — Razón: decisión de Discovery; parte de un borrador.
- Generar criterios con un modelo de lenguaje en el server — Razón: el borrador lo arma la heurística del server o el agente en el rol PMO; el server no llama a modelos.
- Cambiar criterios de historias ya creadas — Razón: eso sigue siendo una edición del issue y un nuevo QA.

## Riesgos

| Riesgo | Probabilidad (L/M/H) | Impacto (L/M/H) | Mitigación |
|---|---|---|---|
| El product manager confirma el borrador sin leerlo | M | M | El borrador se presenta en una tabla corta por historia y la confirmación queda registrada a su nombre |
| El borrador es tan malo que se reescribe igual | M | M | Métrica de criterios corregidos; se itera la heurística con los próximos shapings |
| Dependencia con `aprobacion-de-fases` demora esta feature | M | L | Esta feature sólo usa la aprobación de criterios; se puede entregar después |

## Dependencias

| Servicio / Equipo | Referente | Resuelto |
|---|---|---|
| Flow `aprobacion-de-fases` (aprobación de criterios) | Nicolas Vazquez | En curso |
| Catálogo de roles: fase de revisión de criterios para `product-manager` | Nicolas Vazquez | No |

## Preguntas abiertas

- Porcentaje esperado de criterios corregidos por el product manager: [TBD: Definir con Data] — Dueño: Nicolas Vazquez — Fecha objetivo: después de 3 shapings.

## Referencias / Mockups

- Idea de origen: `docs/backlog/2026-11-24-propose-breakdown-pide-criterios-al-pm.md`
- Heurística actual: `apps/server/src/shaping/propose.ts`
