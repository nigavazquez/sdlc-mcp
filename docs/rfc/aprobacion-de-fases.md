---
architecture_mode: reuse
codebase_status: existing
existing_repo: https://github.com/nigavazquez/sdlc-mcp
---

# RFC: Aprobación humana registrada de PRD, RFC y criterios de aceptación

**Autores:** Nicolas Vazquez
**Fecha:** 2026-11-26
**Estado:** Aprobado (2026-11-27)
**PRD origen:** https://docs.google.com/document/d/1nxxwrV8_yWt16vA3A6IN9KS-ysWTrfBwwA2scCpDypI/edit?usp=drivesdk

## Context

El PRD `aprobacion-de-fases` (aprobado el 2026-11-26) pide que el PRD, el RFC y los criterios de aceptación se publiquen en Drive como `Draft` sin hacer avanzar el flow, que la aprobación del rol dueño quede registrada sobre la versión exacta, que el documento pase solo a `Aprobado` y que el flow no avance sin ella. Hoy `submit_prd` (`apps/server/src/mcp/tools/submit-prd.ts`) valida, publica y deja el flow en `prd_ready` en la misma llamada, y `submit_rfc` hace lo mismo con `rfc_ready`. Los tres flows de hoy quedaron en `prd_ready` o `rfc_ready` sin aprobación por eso.

La pregunta abierta del PRD es cómo aprueba la persona sin que el agente pueda aprobar por ella. El agente usa el mismo token OAuth que la persona, así que una tool MCP `approve` no distingue a una de la otra. Este RFC resuelve con un link de aprobación que se abre con la sesión web de la persona, la misma idea que `sdlc bypass` (sólo una persona en una terminal).

## Architecture context

### Architecture mode

`reuse`. Se extienden las tools de envío (`submit_prd`, `submit_rfc`), la máquina de estados del flow, el doc store (que ya hace upsert del documento) y el login OIDC que ya usa el panel. Se agregan dos tablas, una tool (`request_approval`) y una página server-side (`/approve/{token}`).

### Existing components reused

- `apps/server/src/mcp/tools/submit-prd.ts` y `submit-rfc.ts`: validación previa sin efectos y publicación, que se mantienen; cambia el estado destino.
- `apps/server/src/mcp/tools/flow-access.ts` (`resolveFlowForCtx`), `role-guard.ts` (`assertRole`), `abort-flow.ts` (`updateFlowUnlessAborted`).
- `apps/server/src/admin/self-signoff.ts`: configuración de firma propia por workspace (épica #20).
- `apps/server/src/admin/auth.ts`: sesión firmada en cookie con HMAC y el login con el proveedor OIDC.
- `apps/server/src/adapters/google-drive-docstore.ts`: `publish` (upsert del documento) y `fetch`.
- Membresías por workspace (email → roles) del admin store.

### Codebase context

- Estados en `packages/core/src/flow.ts` (`FlowStatus`, `CurrentPhase`); tipos nuevos en `packages/core/src/approval.ts`.
- Tools MCP en `apps/server/src/mcp/tools/`, una por archivo, guarda de rol y de aborto antes de cualquier efecto, evento en el log.
- Rutas HTTP en Fastify, registradas en `apps/server/src/index.ts` junto a las del panel y del gate.
- Migraciones en `apps/server/migrations/`: esta usa `0016_approvals.sql` (y `criterios-confirmados-por-pm` pasa a `0017`).
- Mensajes al usuario en español; tests con vitest contra las tools y las rutas.

### Integration points

- **`criterios-confirmados-por-pm`**: consume una aprobación de tipo `acceptance_criteria` sobre el `sha256` del borrador de backlog, leída como `flow.approvals.acceptance_criteria` con `{ sha256, approved_by, approved_at, self_signed }`. Este RFC define ese contrato.
- **Doc store**: al aprobar o invalidar, el server baja el documento (`fetch`), reemplaza la fila `| Estado | … |` (PRD) o la línea `**Estado:** …` (RFC, Backlog) y lo vuelve a publicar (`publish`, upsert del mismo id).
- **Login OIDC**: la página de aprobación usa el mismo proveedor que el panel, pero autoriza por membresía con rol en el workspace, no por `ADMIN_EMAILS`.
- **Tools del flow**: `get_flow_state` suma `approvals`; las respuestas de `submit_*` suman `approval_url` y `next_actions` con quién puede aprobar.

## Goals

- 0% de transiciones PRD → RFC, RFC → shaping y criterios → historias sin una aprobación vigente del rol dueño (North Star del PRD), verificado por tests de cada transición.
- Registrar o verificar una aprobación suma < 50 ms p95 a las tools del flow.
- El agente no puede completar una aprobación con su token MCP: ninguna tool MCP aprueba.
- El documento en Drive muestra `Aprobado por X el Y` en < 1 min después de aprobar, con reintentos si Drive falla.

## Non-goals

- Aprobaciones de QA y code review (ya tienen sus gates).
- Aprobaciones múltiples o quórum.
- Aprobar desde comentarios de Drive.
- Un panel completo para miembros: la página de aprobación es una sola vista.

## Design

### Architecture overview

```mermaid
sequenceDiagram
  autonumber
  participant A as Agente (token MCP)
  participant S as Server
  participant D as Drive
  participant P as Persona (navegador)
  A->>S: submit_prd(markdown)
  S->>D: publica el PRD como Draft
  S->>S: flow → prd_in_review, crea link (un uso, 7 días)
  S-->>A: approval_url + doc_url
  A-->>P: muestra el link
  P->>S: GET /approve/token (login OIDC)
  S-->>P: documento, versión, sha256 y rol requerido
  P->>S: POST /approve/token (slug tipeado + CSRF)
  S->>S: verifica rol dueño y firma propia, registra la aprobación
  S->>S: flow → prd_ready
  S->>D: Estado → Aprobado por P
  A->>S: submit_rfc (exige la aprobación vigente del PRD)
```

Máquina de estados:

| Acción | Antes | Después |
|---|---|---|
| `submit_prd` | → `prd_ready` | → `prd_in_review` |
| aprobar PRD | (no existía) | `prd_in_review` → `prd_ready` |
| `submit_rfc` | exige `prd_ready` → `rfc_ready` | exige `prd_ready` y aprobación vigente del PRD → `rfc_in_review` |
| aprobar RFC | (no existía) | `rfc_in_review` → `rfc_ready` |
| `create_epic`/`create_stories` | exige `rfc_ready` | exige además aprobación vigente del RFC (y de criterios, cuando exista el borrador) |
| reenviar PRD en `rfc_in_review`/`rfc_ready` | pisaba el estado | vuelve a `prd_in_review`, invalida PRD y RFC; rechaza si ya hay épica |
| reenviar RFC en `rfc_ready` | aceptado | vuelve a `rfc_in_review`, invalida RFC y criterios; rechaza si ya hay épica |

Flows existentes: los que están en `prd_ready`/`rfc_ready` sin aprobación siguen ahí; la próxima transición exige la aprobación del paso anterior y la respuesta trae el `approval_url` (REQ-4 y la regla de migración del PRD).

### Data model

```sql
-- 0016_approvals.sql (aditiva)
CREATE TABLE flow_approvals (
  id              text PRIMARY KEY,
  tenant_id       text NOT NULL,
  flow_id         text NOT NULL,
  artifact        text NOT NULL CHECK (artifact IN ('prd','rfc','acceptance_criteria')),
  sha256          text NOT NULL,
  approved_by     text NOT NULL,          -- identidad de la sesión web
  approver_roles  text[] NOT NULL,
  self_signed     boolean NOT NULL,
  approved_at     timestamptz NOT NULL DEFAULT now(),
  invalidated_at  timestamptz,
  invalidated_reason text                 -- 'content_changed' | 'upstream_resubmitted'
);
CREATE INDEX flow_approvals_flow ON flow_approvals (tenant_id, flow_id, artifact);

CREATE TABLE approval_requests (
  token_hash   text PRIMARY KEY,          -- sha256 del token; el token sólo viaja en el link
  tenant_id    text NOT NULL,
  flow_id      text NOT NULL,
  artifact     text NOT NULL,
  sha256       text NOT NULL,
  requested_by text NOT NULL,
  expires_at   timestamptz NOT NULL,
  used_at      timestamptz
);
```

`flows.status` es `text`: los dos estados nuevos no cambian el schema; los suma el enum de zod.

```ts
// packages/core/src/approval.ts
export const ApprovalArtifact = z.enum(['prd', 'rfc', 'acceptance_criteria']);
export const Approval = z.object({
  artifact: ApprovalArtifact,
  sha256: z.string(),
  approved_by: z.string(),
  approved_at: z.string(),
  self_signed: z.boolean(),
});
// FlowStatus suma 'prd_in_review' y 'rfc_in_review'.
// Flow suma approvals: { prd?: Approval; rfc?: Approval; acceptance_criteria?: Approval } (sólo vigentes).
export const OWNER_ROLE = { prd: 'product-manager', rfc: 'tech-lead', acceptance_criteria: 'product-manager' } as const;
```

Una aprobación está vigente si no tiene `invalidated_at` y su `sha256` es igual al de la referencia actual (`prd_ref.sha256`, `rfc_ref.sha256` o `backlog_draft.sha256`).

Eventos: `approval.requested { artifact, sha256 }`, `approval.granted { artifact, sha256, approved_by, self_signed }`, `approval.invalidated { artifact, sha256, reason }`, `doc.status.updated { artifact, status }`.

### API / Contracts

`submit_prd` / `submit_rfc` (respuesta, aditiva):

```ts
data: { flow, validation, published, approval: { status: 'pending'; url: string; owner_role: RoleId; expires_at: string } }
next_actions: ['Pedile a una persona con rol product-manager que apruebe en {url}']
```

`request_approval` (nueva tool MCP; cualquier miembro del workspace): `{ flow_id, artifact }` → nuevo link para el `sha256` vigente. Sirve si el link venció. No aprueba nada.

`get_flow_state`: suma `approvals` (vigentes) y `pending_approval: { artifact, owner_role } | null`.

HTTP:

- `GET /approve/{token}`: sin sesión, redirige al login OIDC y vuelve. Con sesión, muestra flow, artefacto, link a Drive, `sha256` corto, quién lo envió y el rol requerido. Si la persona no tiene el rol dueño en el workspace, o es quien lo envió y el workspace no permite firma propia, muestra el motivo y no ofrece aprobar.
- `POST /approve/{token}` (cookie de sesión + token CSRF del formulario + slug del flow tipeado): registra la aprobación si el token no venció ni se usó y el `sha256` sigue siendo el vigente; avanza el flow; encola la actualización del documento. Respuestas: 200 aprobado; 409 `sha256` desactualizado ("hay una versión nueva, pedí un link nuevo"); 403 sin rol; 410 token vencido o usado.

Actualización del documento: tarea en el proceso con 5 reintentos con backoff (1 s a 1 min); si se agotan, `doc.status.updated` con `failed` y `get_flow_state` lo muestra. El flow no depende de Drive: la aprobación ya quedó registrada.

### Security

- Ninguna tool MCP aprueba. La aprobación sólo entra por `POST /approve/{token}` con una sesión web OIDC (cookie `HttpOnly`, `SameSite=Lax`, firmada con `ADMIN_SESSION_SECRET`) y CSRF. El token MCP del agente no sirve ahí.
- Riesgo residual: un agente con control del navegador de la persona (por ejemplo, una extensión) podría abrir el link con su sesión. Mitigación: la página exige tipear el slug del flow para confirmar, registra el user-agent, y el prompt de los roles prohíbe al agente abrir links de aprobación. Queda documentado.
- Token de aprobación: 32 bytes aleatorios, sólo su hash en la base, un uso, vence a los 7 días, atado a un `sha256`.
- Autorización por membresía: rol dueño en el workspace del flow; firma propia según `self_signoff` del workspace (si es propia, `self_signed: true` y la marca en el evento).
- Aislamiento: el token resuelve un único flow de un único tenant; la sesión web no da acceso a otros flows.

### Performance

- Verificar una aprobación en una transición es una lectura indexada por `(tenant_id, flow_id, artifact)`: < 5 ms.
- La actualización de Drive va fuera del request (no suma latencia al POST).
- Volumen: una aprobación por fase por flow, decenas por semana.

## Alternatives considered

1. **Tool MCP `approve_phase` con la confirmación tipeada en la conversación.** Descartada: el agente usa el token de la persona y puede llamar la tool con cualquier texto. Es exactamente el control que hoy no existe.
2. **`sdlc approve` en el CLI con TTY, como `sdlc bypass`.** Descartada como mecanismo principal: los comandos que se corren desde la sesión del agente (`!`) no siempre tienen TTY, y obliga a tener el CLI instalado para aprobar un documento. Queda como posible segundo camino.
3. **Aprobar con un comentario o sugerencia en Drive.** Descartada por el PRD: Drive es para revisar, y un comentario no es una decisión autenticada con rol.
4. **Que la aprobación la registre el panel admin.** Descartada: el panel es sólo para `ADMIN_EMAILS`, y quien aprueba es un miembro con rol, que en general no es admin.

## Risks

| Riesgo | Tipo | Probabilidad | Impacto | Mitigación |
|---|---|---|---|---|
| Un agente con control del navegador aprueba con la sesión de la persona | sec | L | H | Confirmación tipeada del slug, user-agent registrado, prompt de roles que lo prohíbe; riesgo residual documentado |
| Flows en curso quedan trabados al desplegar | data | M | M | Sin migración de estados: piden la aprobación en la próxima transición con el link en la respuesta |
| La edición de la fila `Estado` rompe el documento si el formato cambió | integ | M | L | Reemplazo por regex sobre la fila o línea exacta; si no la encuentra, agrega una línea al inicio; tests con los PRD y RFC reales |
| Drive falla al actualizar el estado | integ | M | L | La aprobación no depende de Drive; reintentos y estado visible en `get_flow_state` |
| El link se reenvía a alguien sin rol | sec | L | L | La página autoriza por la sesión de quien la abre, no por el link |

## Rollout

- **Fase 1 (workspace sdlc-mcp)**: `APPROVALS_REQUIRED=sdlc-mcp` en la instancia nigav. Los tres flows abiertos (`aprobacion-de-fases`, `criterios-confirmados-por-pm`, `cli-sdlc-server`) son los primeros casos: su próxima transición pide aprobación. Avanza si una aprobación propia queda registrada, el documento pasa a `Aprobado` y un intento de avanzar sin aprobación se rechaza.
- **Fase 2 (todos los workspaces de nigav)**: `APPROVALS_REQUIRED=*`. Avanza si en una semana no hay transiciones sin aprobación (métrica del PRD) ni documentos aprobados que sigan en `Draft`.
- **Fase 3 (100%)**: se saca la variable y la exigencia queda fija.

## Rollback

1. Desactivar la exigencia: `APPROVALS_REQUIRED=` (vacío) en el `.env` de la instancia y `docker compose up -d server`. `submit_prd`/`submit_rfc` vuelven a dejar `prd_ready`/`rfc_ready` y las transiciones no miran aprobaciones; las aprobaciones registradas quedan.
2. Flows que quedaron en `prd_in_review`/`rfc_in_review` con la exigencia apagada: `UPDATE flows SET status = 'prd_ready' WHERE status = 'prd_in_review'; UPDATE flows SET status = 'rfc_ready' WHERE status = 'rfc_in_review';` (con el `tenant_id` del deploy), o reenviar el documento.
3. Migración `0016`: aditiva, se deja aplicada. Si hiciera falta: `DROP TABLE approval_requests; DROP TABLE flow_approvals;`.
4. Volver a la imagen anterior: `sdlc server rollback` o el tag anterior en el compose.

## Observability

- **Métricas**: `approvals.granted` (counter por artifact y `self_signed`), `approvals.time_to_approve_seconds` (histograma desde `approval.requested`; es la métrica de salud TBD del PRD), `transitions.rejected_missing_approval` (counter), `doc.status.update_failed` (counter).
- **Logs**: `{ evt: 'approval.granted', tenant_id, flow_id, artifact, sha256, approved_by, self_signed, user_agent }`. Nunca el token.
- **Alertas**: revisión manual en el MVP; cualquier transición exitosa sin aprobación vigente con la exigencia prendida se loguea como `error`.

## ADRs

- ADR-0004: La aprobación humana de fases se registra sólo por una sesión web OIDC (link de un solo uso atado al `sha256`), nunca por una tool MCP.

## Open Questions

- ¿Hace falta el segundo camino `sdlc approve` por CLI (con TTY) además del link? Default: no en el MVP. Dueño: Nicolas Vazquez. Fecha: 2026-12-05.
- Vencimiento del link: 7 días por default. Dueño: Nicolas Vazquez. Fecha: 2026-12-05.
