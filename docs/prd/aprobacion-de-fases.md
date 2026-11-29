# PRD: Aprobación humana registrada de PRD, RFC y criterios de aceptación

| Campo | Valor |
|---|---|
| Autor | Nicolas Vazquez (vazquez.n.g@gmail.com) |
| Vertical | sdlc-mcp (plataforma interna) |
| Q / Año | Q4 / 2026 |
| Tipo de Iniciativa | New Feature |
| Prioridad | Alta: base de `criterios-confirmados-por-pm`, que reusa la misma aprobación |
| Estado | Aprobado (2026-11-26) |
| Fecha | 2026-11-26 |

> Flow: `default:sdlc-mcp:aprobacion-de-fases`. Fuente: `docs/backlog/2026-11-23-registrar-aprobacion-de-fases.md` y las respuestas de Discovery del 2026-11-26.

## Resumen Ejecutivo

Los roles del flow exigen que una persona escriba **APROBADO** antes de cerrar el PRD, el RFC o los criterios de aceptación, pero el sistema no registra esa aprobación: el flow avanza apenas el documento pasa la validación de formato. Proponemos que cada una de esas tres decisiones quede registrada (quién, cuándo, sobre qué versión exacta), que el flow no avance sin ella y que se invalide sola si el contenido cambia después.

## Visión y Estrategia

La iniciativa `sdlc-repo-onboarding` convirtió las reglas sugeridas en bloqueos reales para el código. Esta feature hace lo mismo con las decisiones de producto y de diseño: lo que hoy depende de que el agente respete un prompt pasa a ser un control del sistema, con auditoría.

## Problema

- **Problema**: Las personas que llevan un flow no pueden demostrar quién aprobó un PRD, un RFC o los criterios de una historia, ni sobre qué versión, porque el sistema avanza de fase con la validación de formato y no registra la aprobación humana.
- **Evidencia**:
  - En los flows `sdlc-repo-onboarding` y `self-qa-single-member`, el historial sólo muestra `prd.submitted` y `prd.published`; la aprobación no figura en ninguno.
  - El documento publicado sigue diciendo `Estado: Draft` aunque se haya aprobado.
  - Reenviar el PRD con el flow en `rfc_ready` lo devolvió a `prd_ready` con el RFC cargado (corrección del REQ-10 de `sdlc-repo-onboarding`); hubo que reenviar el RFC para volver.
  - Este mismo PRD se publicó en Drive para poder revisarlo, y con eso el flow ya quedó en `prd_ready` sin aprobación.
- **Oportunidad**: Que el flow sea una fuente de verdad auditable de las decisiones humanas, no sólo de las validaciones automáticas.

## Usuarios

- **Product manager de un workspace (ej. nigav en sus proyectos)**: aprueba el PRD y los criterios — hoy su aprobación sólo existe en la conversación con el agente.
- **Tech lead de un workspace**: aprueba el RFC — hoy el RFC puede empezar y terminar sin que nadie lo apruebe.
- **Quien audita un flow (cliente, administrador, la misma persona meses después)**: necesita saber quién aprobó qué y sobre qué versión — hoy no hay registro.

## Métricas de éxito

| Métrica | Baseline | Target | Plazo |
|---|---|---|---|
| Flows que pasan de PRD a RFC, o de RFC a shaping, sin aprobación registrada | 100% (todos los flows feature hasta hoy) | 0% | Desde el launch |
| Historias creadas con criterios de aceptación sin aprobación registrada | 100% | 0% | Desde el launch (cuando `criterios-confirmados-por-pm` esté en producción) |
| Aprobaciones vigentes sobre un contenido distinto del aprobado | No medible hoy | 0 | Siempre |
| Reenvíos de PRD que dejan el flow en un estado incoherente | 1 caso conocido | 0 | Desde el launch |

- **North Star Metric**: porcentaje de transiciones PRD → RFC, RFC → shaping y criterios → historias respaldadas por una aprobación registrada del rol dueño sobre la versión exacta. Baseline 0%, target 100%.
- **Métricas de Salud**: la tasa de errores de las tools del flow no sube respecto de hoy; el tiempo de respuesta de las tools de envío no se degrada más de 50 ms p95.

## Propuesta de Valor / Hipótesis

> Creemos que al **registrar la aprobación del rol dueño de cada fase sobre la versión exacta, y exigirla para avanzar** para **los product managers y tech leads de cada workspace**, lograremos **que ninguna fase avance sin una decisión humana auditable**, y lo sabremos cuando **el 100% de las transiciones PRD → RFC, RFC → shaping y criterios → historias tenga una aprobación registrada**.

## Requisitos Funcionales

- **REQ-1**: El sistema debe permitir registrar la aprobación de un PRD, de un RFC y de los criterios de aceptación de una épica, con quién aprobó, cuándo y la versión exacta aprobada.
- **REQ-2**: El sistema debe aceptar la aprobación sólo del rol dueño: `product-manager` para el PRD y los criterios, `tech-lead` para el RFC.
- **REQ-3**: Si el workspace permite la firma propia, quien redactó un documento debe poder aprobarlo; la aprobación queda marcada como propia, igual que el QA y el review propios. Si no la permite, la tiene que aprobar otra persona con el rol dueño.
- **REQ-4**: El flow no debe pasar de PRD a RFC sin el PRD aprobado, ni de RFC a shaping sin el RFC aprobado, ni crear las historias sin los criterios aprobados.
- **REQ-5**: Si el contenido cambia después de aprobado (otra versión), la aprobación debe quedar invalidada y el flow debe pedir una nueva antes de avanzar.
- **REQ-6**: Reenviar un documento de una fase anterior no debe dejar el flow en un estado incoherente: el sistema debe rechazarlo con un mensaje claro o volver el flow a esa fase invalidando lo que dependía de él.
- **REQ-7**: Al enviar un PRD, un RFC o los criterios, el sistema debe publicarlos en el doc store (Drive) en estado `Draft` para que se puedan revisar, sin hacer avanzar el flow.
- **REQ-8**: Al aprobarse, el documento publicado debe cambiar solo a estado `Aprobado`, con quién aprobó y cuándo, sin volver a enviarlo. Si la aprobación se invalida, vuelve a `Draft`.
- **REQ-9**: Cada aprobación e invalidación debe quedar en el historial del flow y no se debe poder borrar desde el flow.
- **REQ-10**: Las respuestas de las tools deben indicar cuándo falta una aprobación y quién la puede dar.

## Requisitos No Funcionales

- **Performance**: registrar o verificar una aprobación no debe sumar más de 50 ms p95 a las tools del flow.
- **Seguridad**:
  - Sólo un usuario autenticado con el rol dueño en ese workspace puede aprobar; el agente no puede aprobar en nombre de nadie sin la sesión de esa persona.
  - Aislamiento entre workspaces y clientes: una aprobación sólo vale para su flow.
- **Disponibilidad**: si no se puede verificar una aprobación, el flow no avanza (fallar cerrado).
- **Otros (opcional)**: auditabilidad completa; los flows ya existentes siguen funcionando y piden aprobación sólo en su próxima transición.

## Alcance

- Aprobación registrada de PRD, RFC y criterios de aceptación.
- Exigencia de la aprobación en las tres transiciones.
- Invalidación automática cuando cambia el contenido aprobado.
- Aprobación propia marcada, según la configuración de firma propia del workspace.
- Publicación en Drive como `Draft` al enviar, sin avanzar de fase.
- Cambio automático del documento a `Aprobado` (o de vuelta a `Draft`) según la aprobación.
- Estado de aprobación en el historial.
- Corrección del reenvío de documentos de fases anteriores.

## Fuera de alcance

- Aprobación del QA y del code review — Razón: ya tienen sus propios gates (`submit_qa_results`, `submit_review_outcome`).
- Aprobaciones múltiples (dos o más personas por fase) — Razón: no hay hoy un workspace con equipo que lo necesite.
- Cambiar quién es dueño de cada fase por workspace — Razón: el catálogo de roles ya define los dueños.
- Proponer criterios de aceptación en borrador — Razón: es la feature `criterios-confirmados-por-pm`; esta sólo registra su aprobación.

## Riesgos

| Riesgo | Probabilidad (L/M/H) | Impacto (L/M/H) | Mitigación |
|---|---|---|---|
| El paso extra frena a quien trabaja solo y lo empuja a saltear el flow | M | M | La aprobación es una sola acción por fase y la puede dar la misma persona si el workspace permite firma propia |
| El agente aprueba sin que la persona lo haya decidido | M | H | La aprobación exige la sesión de la persona con el rol dueño; el agente no tiene una aprobación propia |
| Flows en curso quedan trabados al activar la exigencia | M | M | Se exige sólo en la próxima transición, con un mensaje que explica cómo aprobar |

## Dependencias

| Servicio / Equipo | Referente | Resuelto |
|---|---|---|
| Catálogo de roles (dueños de cada fase) | Nicolas Vazquez | Sí |
| Firma propia por workspace (épica #20) | Nicolas Vazquez | Sí |
| Flow `criterios-confirmados-por-pm` (usa la aprobación de criterios) | Nicolas Vazquez | En curso |

## Preguntas abiertas

- ¿Cómo aprueba la persona sin salir de la sesión con el agente (comando propio, link, respuesta en la conversación verificada)? — Dueño: Tech Lead — Fecha objetivo: RFC.
- Tiempo medio entre envío y aprobación de un PRD, como métrica de salud del paso extra: [TBD: Definir con Data] — Dueño: Nicolas Vazquez — Fecha objetivo: 30 días post-launch.

## Referencias / Mockups

- Idea de origen: `docs/backlog/2026-11-23-registrar-aprobacion-de-fases.md`
- Firma propia: `docs/prd/self-qa-single-member.md`
