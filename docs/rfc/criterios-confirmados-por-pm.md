---
architecture_mode: reuse
codebase_status: existing
existing_repo: https://github.com/nigavazquez/sdlc-mcp
---

# RFC: Criterios de aceptación en borrador que confirma el product-manager

**Autores:** Nicolas Vazquez
**Fecha:** 2026-11-26
**Estado:** Aprobado (2026-11-27)
**PRD origen:** https://docs.google.com/document/d/1KBmmv28g3gyg3zwK95ypqJShQySgJSqjgKI-Xej5yEU/edit?usp=drivesdk

## Context

El PRD `criterios-confirmados-por-pm` (aprobado el 2026-11-26) pide que la propuesta de backlog traiga criterios de aceptación en borrador y que el product manager los confirme en bloque antes de crear las historias. Hoy `proposeBreakdown` (`apps/server/src/shaping/propose.ts`) arma una historia por cada bullet de `## Goals` más una por cada subsección de diseño conocida, siempre con `acceptance_criteria: []`; `create_stories` sólo exige que cada criterio tenga contenido. Nada registra quién definió los criterios.

La aprobación de los criterios la provee el flow `aprobacion-de-fases` (PRD en revisión): este RFC consume esa aprobación como contrato y define todo lo demás (borrador, publicación, confirmación, bloqueo en la creación).

## Architecture context

### Architecture mode

`reuse`. Se extienden las tools de shaping existentes (`propose_breakdown`, `create_epic`, `create_stories`), el doc store (Drive) para publicar el borrador y el catálogo de roles para sumar una fase al `product-manager`. Se agrega una tool (`submit_backlog_draft`), una columna en `flows` y tres en `stories`; no hay componentes nuevos.

### Existing components reused

- `apps/server/src/shaping/propose.ts`: la heurística que se reescribe.
- `apps/server/src/validation/markdown-sections.ts` (`extractSections`): parseo de secciones del RFC.
- `apps/server/src/validation/breakdown.ts` y `acceptance-criteria.ts`: validación del breakdown y de criterios vacíos.
- `apps/server/src/mcp/tools/create-stories.ts` y `backlog-core.ts` (`crearStories`): creación de historias en el sistema de tareas.
- `apps/server/src/mcp/tools/role-guard.ts` (`assertRole`) y la configuración de firma propia del workspace (épica #20).
- Doc store de Google Drive, el mismo que publica PRD y RFC.
- `packages/catalog`: roles, fases y `breakdown-template`.

### Codebase context

- Tipos en `packages/core/src/shaping.ts` (`StoryInput`, `Breakdown`) y `packages/core/src/roles.ts` (`PhaseId`).
- Tools MCP en `apps/server/src/mcp/tools/`, una por archivo, con guarda de rol antes de cualquier efecto y evento en el log del flow.
- Store en `apps/server/src/state/` (in-memory y Postgres con la misma interfaz); migraciones numeradas en `apps/server/migrations/` (esta usa `0017`; la `0016` es de `aprobacion-de-fases`).
- Catálogo en `packages/catalog/roles/{rol}/phases/*.md` con frontmatter `next_actions`, cruzado por `test/catalog-tool-calls.test.ts`.
- Mensajes al usuario en español; tests con vitest contra los seams de las tools.

### Integration points

- **Aprobación de criterios** (de `aprobacion-de-fases`): una aprobación de tipo `acceptance_criteria` sobre el `sha256` del borrador, del rol `product-manager`, con firma propia según el workspace. Este RFC sólo la lee: `flow.approvals.acceptance_criteria` con `{ sha256, approved_by, approved_at, self_signed }`, vigente si el `sha256` coincide.
- **Doc store**: el borrador se publica como un documento `Backlog` en la carpeta del flow, en estado `Draft`. Al aprobarse, pasa a `Aprobado` con el mecanismo de `aprobacion-de-fases`.
- **Sistema de tareas**: el body de cada historia creada suma una línea "Criterios confirmados por X el Y".
- **Catálogo**: fase nueva `acceptance-review` para `product-manager`; el prompt de `pmo/shaping` cambia su secuencia de tools.

## Goals

- 100% de las historias propuestas con al menos un criterio en borrador (PRD), medido en los tests sobre los RFCs reales del repo (`docs/rfc/*.md`).
- `create_stories` rechaza el 100% de los intentos sin un borrador aprobado o con historias distintas del borrador aprobado.
- `propose_breakdown` en < 2 s p95 para un RFC de 400 líneas (hoy es lineal y sin IO: se espera < 50 ms).
- Cada historia creada lleva quién confirmó sus criterios y cuándo, en el store y en el issue.

## Non-goals

- Generar criterios con un modelo de lenguaje en el server.
- Confirmar historia por historia (decisión de Discovery: en bloque).
- Editar criterios de historias ya creadas.
- Implementar el mecanismo de aprobación: es de `aprobacion-de-fases`.

## Design

### Architecture overview

```mermaid
sequenceDiagram
  autonumber
  participant PMO as PMO / agente
  participant S as Server
  participant D as Drive
  participant PM as Product manager
  PMO->>S: propose_breakdown(rfc)
  S-->>PMO: historias desde Design + criterios en borrador
  PMO->>PMO: revisa y edita con el usuario
  PMO->>S: submit_backlog_draft(épica, historias)
  S->>D: publica "Backlog" como Draft
  S-->>PMO: sha256 + link de aprobación
  PM->>D: revisa el Backlog
  PM->>S: aprueba (link de aprobacion-de-fases)
  PMO->>S: create_epic / create_stories
  S->>S: exige aprobación vigente y mismas historias
  S-->>PMO: historias con criterios confirmados por PM
```

Heurística v2 de `proposeBreakdown`:

1. Historias: una por cada subsección `###` de `## Design`, salvo `Architecture overview`, `Security` y `Performance` (que son transversales). Si `## Design` tiene una lista de comandos u operaciones de primer nivel (bullets que empiezan con código), una historia por bullet. Si no hay nada, una sola historia con el título del flow.
2. Criterios en borrador por historia (2 a 5):
   - un criterio por cada bullet de `## Goals` que comparta términos con la historia (intersección de palabras de más de 4 letras, sin stopwords);
   - un criterio por cada fila de `## Risks` cuya mitigación comparta términos con la historia: "Se cumple la mitigación: …";
   - si la historia viene de `API / Contracts` o `Data model`, "El contrato X está cubierto por tests";
   - si quedan menos de 2, "Cubierto por tests del seam de la historia" y "Documentado en el RFC o el runbook correspondiente".
3. Cada criterio sale con `source` (`goal`, `risk`, `contract` o `default`) y la propuesta con `status: 'draft'`.

### Data model

```ts
// packages/core/src/shaping.ts
export const DraftCriterion = z.object({
  text: z.string().min(1),
  source: z.enum(['goal', 'risk', 'contract', 'default', 'edited']),
});

export const BacklogDraft = z.object({
  epic: EpicInput,
  stories: z.array(StoryInput).min(1),     // criterios como string[], ya editados
  sha256: z.string(),                      // de la serialización canónica (claves ordenadas)
  submitted_by: z.string(),
  submitted_at: z.string(),
  doc_ref: DocRef.optional(),              // documento "Backlog" en Drive
});
```

Migración `0017_backlog_draft.sql` (aditiva):

```sql
ALTER TABLE flows   ADD COLUMN backlog_draft jsonb;
ALTER TABLE stories ADD COLUMN criteria_confirmed_by text;
ALTER TABLE stories ADD COLUMN criteria_confirmed_at timestamptz;
ALTER TABLE stories ADD COLUMN criteria_self_signed boolean;
```

Eventos nuevos: `backlog.draft.submitted { sha256, story_count, criteria_count }` y `backlog.criteria.confirmed { sha256, approved_by, self_signed }` (este último lo emite la aprobación).

### API / Contracts

`propose_breakdown` (cambia la salida, compatible):

```ts
{ suggested_breakdown: Breakdown & { status: 'draft' },
  criteria_sources: { [storyIndex: number]: DraftCriterion[] },
  validation, template,
  next_actions: ['submit_backlog_draft'] }
```

`submit_backlog_draft` (nueva; roles `pmo` o `tech-lead`; flow en `rfc_ready`):

```ts
input:  { flow_id: string; epic: EpicInput; stories: StoryInput[] }
output: { ok: true; data: { sha256: string; doc_url: string; status: 'draft' };
          next_actions: ['get_role_prompt({role:"product-manager", phase:"acceptance-review"})'] }
```

Reenviar el borrador lo reemplaza; si el `sha256` cambia, la aprobación anterior deja de estar vigente (REQ-7).

`create_epic` y `create_stories` (nueva guarda, antes de cualquier efecto externo):

- Sin `backlog_draft` → error: "Primero enviá el borrador con submit_backlog_draft."
- Sin aprobación vigente para `backlog_draft.sha256` → error con quién puede aprobar (rol `product-manager`, firma propia según el workspace).
- `create_stories` con historias distintas de las del borrador (comparación canónica) → error: "Estas historias no son las aprobadas; reenviá el borrador."
- Éxito → cada story guarda `criteria_confirmed_by/at/self_signed` y el issue suma la línea de confirmación.

Catálogo: `PhaseId` suma `acceptance-review`; nuevo `roles/product-manager/phases/acceptance-review.md` (leer el documento Backlog, corregir con el PMO, aprobar en bloque); `pmo/phases/shaping.md` pasa a `propose_breakdown` → `submit_backlog_draft` → (aprobación del PM) → `create_epic` → `create_stories`.

### Security

- `submit_backlog_draft` exige `pmo` o `tech-lead`; la aprobación exige `product-manager` (la valida `aprobacion-de-fases`).
- La comparación por `sha256` evita que se creen historias distintas de las aprobadas, aunque el agente cambie el input entre la aprobación y la creación.
- Aislamiento por workspace: el borrador vive en el flow; `resolveFlowForCtx` ya limita el acceso.
- El documento Backlog se publica en la carpeta del flow del cliente, como PRD y RFC.

### Performance

- `proposeBreakdown` sigue siendo puro y lineal sobre el texto del RFC: < 50 ms para 400 líneas.
- `submit_backlog_draft` suma una escritura en el store y una publicación en Drive (la misma latencia que `submit_prd`, unos 1-2 s).
- La guarda de `create_*` es una lectura del flow ya cargado y un hash: sin IO extra.

## Alternatives considered

1. **Confirmar criterios dentro de `create_stories` con un flag `confirmed_by`.** Descartada: lo enviaría el agente, sin una decisión verificable del product manager, que es justo el hueco del PRD.
2. **Guardar el borrador sólo en Drive y aprobar desde el documento.** Descartada: Drive es para revisar; un comentario en el doc no es una decisión autenticada con rol, y `aprobacion-de-fases` deja la aprobación en el flow.
3. **Que la heurística siga partiendo por Goals y sólo agregue criterios.** Descartada: en los dos shapings reales las historias por Goal salieron inutilizables (eran objetivos, no unidades de trabajo); REQ-2 pide partir por el diseño.

## Risks

| Riesgo | Tipo | Probabilidad | Impacto | Mitigación |
|---|---|---|---|---|
| `aprobacion-de-fases` cambia el contrato de la aprobación | integ | M | M | Este RFC consume una interfaz mínima (`sha256`, `approved_by`, `approved_at`, `self_signed`); se acuerda en el RFC de `aprobacion-de-fases` antes de implementar la guarda |
| Flows en `rfc_ready` sin borrador quedan trabados al activar la guarda | data | M | M | La guarda aplica a flows cuyo `rfc_ref` es posterior al deploy; los anteriores muestran un aviso en vez de rechazar |
| La comparación canónica falla por diferencias triviales (espacios, orden) | data | M | L | Normalizar (trim, orden de claves) antes del hash; tests con variaciones |
| La heurística v2 sigue dando criterios pobres | integ | M | M | Se mide la tasa de criterios editados (`source: 'edited'`); tests con los RFCs reales del repo (`docs/rfc/*.md`) |

## Rollout

- **Fase 1 (flows nuevos de sdlc-mcp)**: deploy en la instancia nigav; el próximo shaping de sdlc-mcp usa el borrador y la aprobación. Avanza si el borrador sale con 2 a 5 criterios por historia y `create_stories` rechaza un intento sin aprobación.
- **Fase 2 (todos los workspaces de nigav)**: la guarda activa para flows nuevos de cualquier workspace. Avanza si en 3 shapings no hizo falta reescribir el backlog desde cero (métrica del PRD).
- **Fase 3 (100%)**: la guarda aplica también a flows anteriores en `rfc_ready` que todavía no crearon historias.

## Rollback

1. Desactivar la guarda: `BACKLOG_APPROVAL_REQUIRED=false` en el `.env` de la instancia y `docker compose up -d server`. `create_epic`/`create_stories` vuelven a no exigir el borrador; `submit_backlog_draft` sigue funcionando.
2. Volver la heurística: el commit de `propose.ts` es independiente; `git revert {sha}` y redeploy de la imagen anterior (`sdlc server rollback` o el tag anterior en `compose`).
3. Migración `0017`: aditiva, se deja aplicada. Si hiciera falta: `ALTER TABLE flows DROP COLUMN backlog_draft; ALTER TABLE stories DROP COLUMN criteria_confirmed_by, DROP COLUMN criteria_confirmed_at, DROP COLUMN criteria_self_signed;`.

## Observability

- **Métricas**: `shaping.draft.criteria_per_story` (histograma), `shaping.draft.edited_ratio` (criterios con `source: 'edited'` sobre el total), `shaping.create_stories.rejected` (counter por motivo: `no_draft`, `not_approved`, `mismatch`).
- **Logs**: `{ evt: 'backlog.draft.submitted', flow_id, workspace_id, sha256, story_count, criteria_count }` y `{ evt: 'create_stories.rejected', flow_id, reason }`. Nunca el texto de los criterios.
- **Alertas**: revisión manual en el MVP; un `create_stories` exitoso sin `criteria_confirmed_by` es un bug y se loguea como `error`.

## ADRs

- No hay decisiones one-way: la migración es aditiva y la guarda se apaga por configuración.

## Open Questions

- Cómo aprueba el product manager desde la sesión (comando, link o respuesta verificada): se resuelve en el RFC de `aprobacion-de-fases`. Dueño: Tech Lead. Fecha: 2026-12-05.
- ¿El documento Backlog se publica como Google Doc con una tabla o como Google Sheet? Default: Doc con una tabla por historia. Dueño: Nicolas Vazquez. Fecha: 2026-12-05.
