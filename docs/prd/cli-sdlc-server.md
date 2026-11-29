# PRD: sdlc server: crear y actualizar una instancia en un paso, local o en la nube

| Campo | Valor |
|---|---|
| Autor | Nicolas Vazquez (vazquez.n.g@gmail.com) |
| Vertical | sdlc-mcp (plataforma) |
| Q / Año | Q4 / 2026 |
| Tipo de Iniciativa | New Feature |
| Prioridad | Media: abre sdlc a terceros; hoy sólo nigav tiene instancia |
| Estado | Aprobado (2026-11-26) |
| Fecha | 2026-11-26 |

> Flow: `default:sdlc-mcp:cli-sdlc-server`. Fuente: `docs/backlog/2026-11-25-cli-crear-el-servidor.md` y las respuestas de Discovery del 2026-11-26.

## Resumen Ejecutivo

`npx @nigav/sdlc init` habilita un repo en minutos, pero sólo si ya existe un server sdlc, y levantarlo es manual: base de datos, migraciones, secretos e integraciones con Google y GitHub. Proponemos que el mismo CLI cree, actualice y diagnostique una instancia, en una máquina local o en cualquier host con Docker en la nube, con una imagen publicada y una guía para las credenciales externas.

## Visión y Estrategia

Para que sdlc sirva fuera de nigav, el primer paso no puede ser el más difícil. Un setup reproducible también baja el riesgo de actualizar la instancia de nigav, que hoy se rompió una vez por reconstruirla desde la rama equivocada.

## Problema

- **Problema**: Las personas que quieren usar sdlc (nigav o terceros) no pueden levantar ni actualizar un server sin leer el repo, el compose y los runbooks, porque no hay un camino guiado ni una imagen publicada.
- **Evidencia**:
  - La instancia nigav se armó a mano con `docker compose`, construyendo la imagen desde un worktree y aplicando migraciones con un perfil aparte.
  - Una reconstrucción desde una rama equivocada rompió el login con Google.
  - Tiempo para levantar una instancia desde cero (baseline medido el 2026-11-29, historia C7): **51 s** hasta healthy con `sdlc server init`, sin imágenes en local, con la versión resuelta desde GHCR (0.0.2), en Docker Desktop sobre macOS. No incluye las credenciales externas (Google, Drive, GitHub), que dependen de la persona en cada consola y no se cronometraron. El armado manual anterior de la instancia nigav no se midió.
- **Oportunidad**: Que un tercero tenga su instancia en un paso y que las actualizaciones sean repetibles, con vuelta atrás.

## Usuarios

- **Administrador de nigav**: mantiene la instancia propia — hoy actualiza a mano y sin rollback guiado.
- **Tercero que quiere su propia instancia (equipo o persona)**: quiere probar sdlc en su máquina o en su nube — hoy no tiene por dónde empezar.
- **Persona que habilita un repo con `sdlc init`**: necesita una URL de server que funcione — hoy depende de que alguien la haya levantado a mano.

## Métricas de éxito

| Métrica | Baseline | Target | Plazo |
|---|---|---|---|
| Tiempo para tener una instancia funcionando desde cero, credenciales externas listas | 51 s la parte automática (pull, migraciones, healthy); las credenciales, [TBD: medir con el primer tercero] | < 15 min | 30 días post-launch |
| Actualizaciones de la instancia nigav que rompen algo | 1 conocida | 0 | 90 días post-launch |
| Instancias de terceros creadas con el CLI | 0 | ≥ 1 | 60 días post-launch |
| Actualizaciones con vuelta atrás probada | 0% | 100% | Desde el launch |

- **North Star Metric**: instancias funcionando creadas con `sdlc server` (nigav más terceros). Baseline 0, target ≥ 2 a 60 días.
- **Métricas de Salud**: el diagnóstico de una instancia sana termina sin errores en < 10 s; ninguna actualización deja la instancia caída más de 5 min.

## Propuesta de Valor / Hipótesis

> Creemos que al **crear, actualizar y diagnosticar una instancia desde el mismo CLI, con imagen publicada y guía de credenciales** para **nigav y para terceros**, lograremos **que levantar sdlc deje de ser el paso más difícil**, y lo sabremos cuando **una instancia nueva funcione en < 15 min y al menos un tercero tenga la suya en 60 días**.

## Requisitos Funcionales

- **REQ-1**: El sistema debe permitir crear una instancia con un asistente que pide los datos mínimos (URL pública, administradores) y genera la configuración y los secretos.
- **REQ-2**: El sistema debe permitir crear la instancia en una máquina local o en cualquier host con Docker en la nube, con la misma imagen publicada, sin depender de un proveedor.
- **REQ-3**: El sistema debe guiar la creación de las credenciales externas (login con Google, Google Drive, GitHub) sin mostrar ni guardar secretos en texto plano en el repo.
- **REQ-4**: El sistema debe permitir actualizar una instancia a una versión dada, aplicar las migraciones pendientes y dejar la versión anterior lista para volver.
- **REQ-5**: El sistema debe permitir volver a la versión anterior después de una actualización.
- **REQ-6**: El sistema debe permitir diagnosticar una instancia: que responda, que las migraciones estén al día y que el login, Drive y GitHub estén configurados, con un mensaje claro por cada falla.
- **REQ-7**: Los comandos deben vivir en el mismo CLI `@nigav/sdlc`, junto a `init`.
- **REQ-8**: Debe existir una guía de despliegue en la nube que funcione en cualquier host con Docker.

## Requisitos No Funcionales

- **Performance**: el diagnóstico de una instancia sana termina en < 10 s.
- **Seguridad**:
  - Los secretos se generan localmente, se guardan fuera del repo con permisos restringidos y nunca se imprimen enteros.
  - Aislamiento entre clientes: una instancia por cliente o aislamiento por workspace, sin mezclar credenciales.
  - La imagen publicada se firma o lleva provenance verificable.
- **Disponibilidad**: una actualización no deja la instancia caída más de 5 min; ante falla, vuelta atrás en < 5 min.

## Alcance

- Comandos `sdlc server init`, `upgrade`, `rollback` y `doctor` en `@nigav/sdlc`.
- Imagen del server publicada en un registro público.
- Instancia local con Docker.
- Guía de despliegue en cualquier host con Docker en la nube.
- Guía para credenciales de Google y GitHub.

## Fuera de alcance

- Automatizar un proveedor cloud específico (Google Cloud, AWS, Fly) — Razón: decisión de Discovery; primero imagen y guía agnósticas.
- Instancia administrada por nigav para terceros (SaaS) — Razón: requiere soporte, facturación y aislamiento multi-cliente que no están definidos.
- Gestores de secretos externos (AWS Secrets Manager, Vault) — Razón: se evalúa después de la primera instancia de un tercero.
- Paquete npm aparte para el server — Razón: decisión de Discovery; mismo CLI.

## Riesgos

| Riesgo | Probabilidad (L/M/H) | Impacto (L/M/H) | Mitigación |
|---|---|---|---|
| Las credenciales de Google y GitHub son el paso más largo y la guía no alcanza | H | M | Guía paso a paso con verificación en `doctor` de cada credencial |
| Una actualización con migraciones no reversibles impide la vuelta atrás | M | H | Backup de la base antes de migrar y migraciones aditivas por política |
| Un tercero expone su instancia sin TLS o con secretos débiles | M | H | `init` genera secretos fuertes y `doctor` avisa si la URL pública no es https |

## Dependencias

| Servicio / Equipo | Referente | Resuelto |
|---|---|---|
| Registro de imágenes público (GHCR) | Nicolas Vazquez | No |
| Google Cloud Console (OAuth y Drive) para la guía | Nicolas Vazquez | No |
| CLI `@nigav/sdlc` | Nicolas Vazquez | Sí |

## Preguntas abiertas

- ~~Baseline del tiempo para levantar una instancia desde cero~~: medido el 2026-11-29, 51 s sin credenciales (ver Evidencia). Queda abierto el tiempo de las credenciales externas, a medir con el primer tercero — Dueño: Nicolas Vazquez.
- ¿Una instancia por cliente o una instancia multi-cliente con workspaces aislados como recomendación para terceros? — Dueño: Nicolas Vazquez — Fecha objetivo: RFC.

## Referencias / Mockups

- Idea de origen: `docs/backlog/2026-11-25-cli-crear-el-servidor.md`
- Setup actual: `infra/compose.yml`
