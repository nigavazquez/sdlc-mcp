# Runbook: review en tres ejes

Para quien opera una instancia con `process.review` prendido: configuración, qué publica el
review, cómo leer lo descartado, las consultas de salud y de métricas, y cómo volver atrás.
La configuración y los permisos del token están en [INSTALL.md](../INSTALL.md#proceso-del-workspace-origen-documentos-y-tareas) y en [runbook-credenciales.md](runbook-credenciales.md#3-github-issues-y-pull-requests).

## Configuración

`process.review` en el workspace (se aplica con `sdlc server integrations apply`):

| Campo | Efecto |
|---|---|
| `enabled` | `false` (default): review en dos ejes, envelope v1. `true`: tres ejes, envelope v2 |
| `inline` | `true` (default): comentarios en las líneas del PR. `false`: todo va al resumen |
| `level` | `quick`, `standard` (default) o `deep`: cuántas pasadas de finders se lanzan |
| `by_repo` | Pisa `level` por repo (clave `owner/repo`, en minúsculas) |

Cada cambio vale desde el próximo `request_code_review`; un review en curso sigue con el nivel
con que se pidió.

## Qué publica en cada provider

- **GitHub:** un review del PR con comentarios en las líneas de los hallazgos `blocker`,
  `important` y `minor`, y un resumen por eje. Los hilos de hallazgos resueltos en la ronda
  siguiente se marcan como resueltos.
- **Azure DevOps Repos:** un hilo por hallazgo en línea y un hilo de resumen; los resueltos
  pasan a `fixed`.
- `nit` y `pre_existing` van sólo al resumen. Si el provider rechaza los comentarios en línea
  (422 o similar), el server reintenta con todo en el resumen; si igual falla, **no firma**:
  registra `review.publish_failed`, devuelve un error y la historia queda como estaba. Se
  reintenta `submit_review_outcome` con el mismo envelope, sin duplicar comentarios. La falla
  al resolver hilos de rondas anteriores (`review.resolve_failed`) sí deja firmar.

## Instrucciones de la base

`request_code_review` lee REVIEW.md, CLAUDE.md y AGENTS.md de la base del PR en paralelo, con 4 s
por archivo. Si un archivo no responde o falla, el review sigue sin él y la respuesta trae un
aviso por archivo; un 403 avisa que falta el permiso de lectura de contenidos (GitHub: Contents:
read), un timeout o un 5xx no. Cada falla deja el log `review.instructions_unavailable` con
`story_id`, `path` y `status` (código HTTP, `timeout` o `unknown`). `get_implementation_context({for:"review"})`
marca en `instructions_changed_in_pr` los archivos que el PR toca, incluso uno nuevo, y deja la respuesta en 40 KB: recorta los
candidatos y, si hace falta, las instrucciones (marcadas `truncated`), y avisa qué recortó.

## Leer lo descartado

El consolidador intenta refutar cada candidato antes de aceptarlo. Lo que descarta queda en
`stories.review_envelope->'discarded'` (eje, hallazgo y motivo) y el resumen de la firma suma
los números por eje (`stats.candidates` y `stats.discarded`). Para revisar a mano los
descartados de una historia:

```sql
SELECT jsonb_pretty(review_envelope->'discarded')
FROM stories WHERE story_id = 'default:mi-workspace:mi-flow::123';
```

## Consultas

Se corren contra la base de la instancia:

```
dc exec -T postgres psql -U sdlc -d sdlc -f - < consulta.sql
```

(`dc` es el atajo de INSTALL.md § C; con una instancia del CLI,
`docker compose -p sdlc-{nombre} exec -T postgres psql -U sdlc -d sdlc`.) Los eventos viven en
`flow_events (flow_id, seq, type, actor, payload, ts)`. Todas las consultas miran los últimos
30 días; cambiá el intervalo si hace falta.

**Tasa de `publish_failed`** sobre firmas (el umbral de salud es 1 %):

```sql
SELECT
  count(*) FILTER (WHERE type = 'review.publish_failed') AS publish_failed,
  count(*) FILTER (WHERE type = 'review.outcome.submitted' AND payload ? 'round') AS firmas_v2,
  round(100.0 * count(*) FILTER (WHERE type = 'review.publish_failed')
    / NULLIF(count(*) FILTER (WHERE type = 'review.outcome.submitted' AND payload ? 'round'), 0), 1) AS pct
FROM flow_events
WHERE ts > now() - interval '30 days';
```

Para ver los fallos: `SELECT ts, payload->>'provider', payload->>'status', payload->>'reason' FROM flow_events WHERE type = 'review.publish_failed' ORDER BY ts DESC;`.

**p95 de duración por nivel** (`duration_ms` va del primer candidato a la firma; el objetivo
de `standard` es p95 ≤ 15 min = 900000 ms):

```sql
SELECT payload->>'level' AS nivel,
       count(*) AS reviews,
       round((percentile_cont(0.95) WITHIN GROUP (ORDER BY (payload->>'duration_ms')::numeric) / 60000)::numeric, 1) AS p95_min
FROM flow_events
WHERE type = 'review.outcome.submitted'
  AND payload ? 'duration_ms'
  AND ts > now() - interval '30 days'
GROUP BY 1 ORDER BY 1;
```

**Descartados sobre candidatos**, por eje (los falsos positivos refutados del PRD, con objetivo
≤ 10 %; más descartados no es mala señal por sí solo: la verificación está trabajando):

```sql
SELECT ax AS eje,
       sum((payload->'stats'->'candidates'->>ax)::int) AS candidatos,
       sum((payload->'stats'->'discarded'->>ax)::int)  AS descartados,
       round(100.0 * sum((payload->'stats'->'discarded'->>ax)::int)
         / NULLIF(sum((payload->'stats'->'candidates'->>ax)::int), 0), 1) AS pct
FROM flow_events, unnest(ARRAY['standards','spec','correctness']) AS ax
WHERE type = 'review.outcome.submitted'
  AND payload ? 'stats'
  AND ts > now() - interval '30 days'
GROUP BY ax ORDER BY ax;
```

**Flows fix atribuidos a historias mergeadas** (bugs escapados). El server no sabe qué
historia introdujo un bug: la consulta propone, para cada flow `fix`, la historia mergeada
más reciente del mismo componente que se mergeó hasta 14 días antes de crearse el fix, y la
atribución final se hace a mano. `flows.components` es un array de objetos `{kind, name, repo}`;
se cruza por `name`:

```sql
SELECT f.flow_id AS flow_fix, f.created_at::date AS fix_creado,
       s.story_id AS historia_candidata, s.updated_at::date AS mergeada, s.pr_url
FROM flows f
CROSS JOIN LATERAL jsonb_array_elements(f.components) c
JOIN LATERAL (
  SELECT story_id, updated_at, pr_url
  FROM stories
  WHERE status = 'merged'
    AND component = c->>'name'
    AND updated_at < f.created_at
    AND updated_at >= f.created_at - interval '14 days'
  ORDER BY updated_at DESC
  LIMIT 1
) s ON true
WHERE f.initiative_type = 'fix'
  AND f.created_at > now() - interval '30 days'
ORDER BY f.created_at DESC;
```

Cada fila es una pista, no un hecho: hacé `git blame` de las líneas que cambia el fix y
compará con el diff del `pr_url`. Si el bug estaba en el diff, cuenta como escapado; si no,
queda fuera. Un fix sin fila no tiene historia mergeada de su componente en la ventana.

**`changes_requested` sin commits posteriores.** Un `changes_requested` es "sin respuesta" si
la historia no volvió a `in_review` después (el desarrollador reporta `in_review` con
`report_progress` al subir los commits que arreglan lo pedido):

```sql
SELECT o.flow_id, o.payload->>'story_id' AS historia, o.ts::date AS pedido
FROM flow_events o
WHERE o.type = 'review.outcome.submitted'
  AND o.payload->>'outcome' = 'changes_requested'
  AND o.ts > now() - interval '30 days'
  AND NOT EXISTS (
    SELECT 1 FROM flow_events p
    WHERE p.flow_id = o.flow_id
      AND p.type = 'progress.reported'
      AND p.payload->>'story_id' = o.payload->>'story_id'
      AND p.payload->>'status' = 'in_review'
      AND p.ts > o.ts)
ORDER BY o.ts DESC;
```

**Vuelta tras `changes_requested`.** Por cada `changes_requested`, cuánto tardó la historia en
volver a `in_review` y cómo terminó el review siguiente:

```sql
SELECT o.payload->>'story_id' AS historia, o.ts::date AS pedido,
       round((extract(epoch FROM (r.ts - o.ts)) / 3600)::numeric, 1) AS horas_hasta_in_review,
       (SELECT n.payload->>'outcome'
          FROM flow_events n
         WHERE n.flow_id = o.flow_id AND n.type = 'review.outcome.submitted'
           AND n.payload->>'story_id' = o.payload->>'story_id' AND n.ts > r.ts
         ORDER BY n.ts LIMIT 1) AS review_siguiente
FROM flow_events o
JOIN LATERAL (
  SELECT p.ts FROM flow_events p
  WHERE p.flow_id = o.flow_id AND p.type = 'progress.reported'
    AND p.payload->>'story_id' = o.payload->>'story_id'
    AND p.payload->>'status' = 'in_review' AND p.ts > o.ts
  ORDER BY p.ts LIMIT 1
) r ON true
WHERE o.type = 'review.outcome.submitted'
  AND o.payload->>'outcome' = 'changes_requested'
  AND o.ts > now() - interval '30 days'
ORDER BY o.ts DESC;
```

**Otras de salud.** `review.redacted` aparece en los logs del server (no es evento): hay que
mirar si fue un secreto real. `sdlc server doctor` resume por workspace los números del último
día (tasa de `review.publish_failed`, p95 de duración por nivel, descartados sobre candidatos)
con las mismas consultas de arriba, y avisa las claves de `process.review.by_repo` que no
coinciden con ningún repo de los flows del workspace.

## El QA queda atado al head del PR

`submit_qa_results` lee el PR de la historia y guarda su `head_sha` en `qa.results.submitted`
(con `pr_url`). Desde ahí:

- `request_code_review` rechaza el pedido si el head actual del PR (abierto o mergeado) no es
  el del último QA `passed`, y no emite `review.requested`. Si no puede leer el PR, también
  rechaza: reintentá en unos minutos.
- `submit_review_outcome` con `approved` exige el mismo head, sobre el PR abierto o el mergeado.
- Para seguir después de un commit nuevo hace falta un QA nuevo. En `qa_passed` el server no
  admite `changes_requested` ni re-claim: llamá `report_progress({status:"in_progress"})`,
  pusheá el cambio, `report_progress({status:"in_review", pr_url})` y repetí `generate_qa_plan`
  y `submit_qa_results` con el provider disponible. El QA nuevo con sha pasa a ser el que ata.

El vínculo se compara por PR (provider, repo y número), no por el texto de la URL, y
`report_progress` guarda el `pr_url` en forma canónica (sin `/files`, query ni fragmento). Un
`pr_url` que no es un PR de GitHub o de Azure DevOps se rechaza sólo si el workspace tiene
`pr_provider`; sin provider se guarda tal cual. Si el último QA `passed` con sha fue sobre otro
PR que el de la historia, `request_code_review` y `approved` también rechazan: hace falta un QA
nuevo sobre el PR actual.

Un QA sin `head_sha` (workspace sin `pr_provider`, PR ilegible al firmar, historias anteriores a
este cambio) no ata un head nuevo ni desata uno anterior: el evento lleva
`head_sha_unavailable: true`. Si hubo un QA `passed` con sha antes, ése sigue valiendo y el head
actual tiene que coincidir (se pide un QA nuevo con el provider arriba). Si ningún QA `passed`
tuvo sha, el review y la aprobación se comportan como antes, incluido el destrabe de la
sección siguiente.

## Historia trabada: el PR se mergeó antes de firmar el review

Si el PR se mergea desde GitHub después de `request_code_review` y antes de firmar, la
historia queda en `qa_passed`. Desde #361 (#242) `submit_review_outcome` acepta
`outcome: "approved"` sobre un PR mergeado: no postea un APPROVE, anota el PR y el evento
lleva `post_merge` y `merge_commit_sha`. Pero exige que el `head_sha` registrado en
`request_code_review` coincida con el head del PR mergeado.

Las historias trabadas antes de ese cambio no tienen `head_sha` registrado, así que el
review se rechaza con "no hay un sha del head registrado". Para destrabarlas:

1. Confirmá que el PR no recibió commits después del QA (comparar el head del PR con el
   commit que probó QA). Si los hubo, no se firma: abrí un flow fix.
2. Sólo si la historia no tiene `head_sha` registrado: volvé a llamar `request_code_review`
   con `story_id` y `reviewer_ids`. No recibe `pr_url`: usa el de la historia. Lo llaman
   sólo `qa` o `tech-lead`. No exige que el PR esté abierto y registra el head actual del
   PR mergeado. Con `self_signoff` activo en el workspace, poné al autor como único
   reviewer: el server no le pide reviewers a GitHub sobre un PR mergeado y el pedido
   queda sólo en el evento. Si la historia ya tiene
   `head_sha` registrado, el server rechaza el pedido sobre un PR mergeado para no pisarlo:
   pasá directo al paso 3.
3. Llamá `submit_review_outcome` con `outcome: "approved"`. Con `changes_requested`, un PR
   cerrado sin merge o un merge sin sha el server rechaza la firma.

El paso 2 pisa el `head_sha` original sólo en historias que no lo tenían, así que el paso 1
es el único control de que lo mergeado es lo que probó QA. Cambiar el `pr_url` de una
historia en `qa_passed` no es una vía: `report_progress` no admite `qa_passed` a `in_review`.

## Auditoría de commits del PR

`request_code_review` compara los commits del PR con los `ref.allowed` que el hook de git del gate dejó en
`gate_events` (RFC gate-valida-desde-git, capa 3). Se activa por workspace con `process.gate.audit`:

| Modo | Qué hace |
|---|---|
| `off` (default) | No llama al provider ni lee `gate_events`. El review sigue como siempre. |
| `warn` | Acepta y deja la lista de commits sin registrar en el evento `review.requested` (campo `audit`), en el plan del review (`get_implementation_context({for:"review_plan"})`, bloque `review.audit`) y en un comentario del PR (idempotente por marcador). |
| `enforce` | Rechaza antes de pedir reviewers, con sha, autor, committer y si el commit quedó como `ref.unattended`, más el próximo paso. No avanza el flow. |

Qué cuenta como registrado: un `ref.allowed` cuyo `new_sha` es el commit, en el mismo tenant y workspace, escrito por
el check del server para el lease de **esa historia** (o para un lease de bypass, que emite una persona). El
`ref.allowed` de otra historia o workspace no sirve. `ref.unattended` nunca cuenta: lo puede mandar cualquier
cliente; sólo se muestra para saber que el commit salió de una sesión sin marca de agente.

Los commits se piden al provider (`GET /pulls/{n}/commits` en GitHub, `.../pullRequests/{id}/commits` en Azure DevOps):
son los del PR que no están en la base, así que los de la rama base que entraron por un merge no cuentan. El merge
commit propio del PR sí.

Decisiones:

- **Tope de 250 commits** (lo máximo que lista GitHub). Con más, en `enforce` se rechaza (no se puede dar el ok sin mirar
  todos: dividí el PR o pasá el workspace a `warn`) y en `warn` se avisa en `warnings` y en `audit.truncated`.
- **Error del provider o gate sin habilitar en el server** (`GATE_API_ENABLED`): `enforce` falla cerrado con el motivo y
  `warn` avisa en `warnings` y sigue. Reintentá `request_code_review` si fue un error pasajero.
- **`audit_ignore_committers`**: el commit se ignora si su login de committer, respaldado por la firma verificada de
  GitHub (sin distinguir mayúsculas), está en la lista. No se compara el nombre ni el email del committer: son texto libre
  en git. `web-flow` es un caso aparte: firma también lo que un agente crea por la API de GitHub, así que con `web-flow`
  en la lista sólo se ignora el merge de la rama base en la rama del PR (botón "Update branch": dos padres y mensaje
  `Merge branch '<base>' into ...`, con committer `web-flow` verificado y el segundo padre (exactamente dos) ya en la base, comprobado con `compare` contra `heads/<base>`; si la llamada falla, no se ignora); el resto de sus commits se audita. El aviso del PR lista los ignorados con su sha y
  el motivo. En Azure DevOps no hay firma que respalde la identidad: no se ignora ningún commit (cambio de comportamiento: antes se comparaba el nombre o el email; falla cerrado).
- **Límite: evil merge.** Un merge legítimo de la base cuyo árbol trae cambios extra pasa como Update branch, porque no se compara el contenido del merge. Queda abierto.
- **Comentario del PR**: los nombres de autor y committer salen escapados (un `@` no menciona y no se publican emails). Si
  una ronda siguiente de `request_code_review` da ok después de una con avisos, el comentario se actualiza a "resuelto"; si esa ronda quedó truncada (más de 250 commits), el comentario dice que la auditoría fue parcial.
- **Rebase, cherry-pick y squash locales**: los commits se crean con HEAD desacoplado y el hook sólo registra la ref de
  la rama, así que los intermedios pueden salir como sin registrar. Corré `warn` un tiempo antes de `enforce`, y para
  rehacerlos usá un commit nuevo desde una sesión con lease.
- **Commits registrados sólo bajo bypass**: cuentan como registrados (no cambian la decisión de `enforce`), pero el aviso
  del PR, el evento `review.requested` (`audit.bypassed`) y el plan del review (`review.audit.bypassed`) los listan aparte,
  para que el reviewer los mire: el server emite el bypass sin comprobar que lo pidió una persona (el TTY lo mira sólo el CLI).
  Un commit que la historia también registró no figura ahí.
- Cada resultado con commits sin registrar queda como evento `audit.unrecorded` en `gate_events` (detalle: `pr_url`,
  `mode`, lista).

### Límite: registro tardío

Un commit hecho sin el hook puede quedar registrado después, y la auditoría lo da por bueno. Dos caminos:

- **Mover la rama con el hook activo** hasta ese commit (un reset, un checkout de la rama sobre él, un fast-forward): el
  hook registra un `ref.allowed` con `new_sha` igual al sha del commit viejo, y desde ahí el sha cuenta como registrado
  aunque el commit no pasó por el check.
- **Llamar directo a `/gate/v1/check`** con el sha de ese commit como `new_sha` (hace falta un lease válido de la historia).

Es un límite de diseño: la auditoría compara shas, no cuándo ni cómo se hizo cada commit. Se relaciona con el rango que el
hook registra por transacción: los intermedios de un push se registran con `tip`, no uno por uno.

Cómo se detecta: el `ref.allowed` de ese sha es posterior al commit (`created_at` mayor que la fecha del commit), tiene
`old_sha` distinto del primer padre del commit o un `detail.op` que no es `commit` (reset, merge, other). Consulta de apoyo:

```sql
select created_at, user_id, branch, detail->>'op' as op, detail->>'old_sha' as old_sha
from gate_events
where kind = 'ref.allowed' and workspace_id = :ws and lower(detail->>'new_sha') = :sha
order by created_at;
```

Mitigación: revisar el diff de esos commits en el review y no tomar como probado un commit sólo porque figura registrado.

Observabilidad: métrica `gate_audit_unrecorded_total{mode}` (cuenta commits) y log `gate.audit` con
`story_id`, `pr_url`, `unrecorded_count`, `mode` y `truncated`. Alerta sugerida: `mode="enforce"` mayor a 0 por día.

Rollout: `warn` en el workspace, mirar `audit.unrecorded` unos días (los falsos positivos más comunes son commits de la
web de GitHub y rebases), cargar `audit_ignore_committers` y recién ahí pasar a `enforce`. Rollback: `process.gate.audit: off`
con `sdlc server integrations apply`; rige desde el siguiente `request_code_review`.

## Rollback

Del más barato al más caro; cada paso se puede hacer solo.

1. **Comentarios en línea rotos** (mal ubicados, 422 en cadena): apagar sólo la publicación en
   línea del workspace, sin reiniciar nada.

   ```
   npx @nigav/sdlc server integrations export mi-workspace --out ws.json --name mi-instancia
   # editar ws.json: "review": { ..., "inline": false }
   npx @nigav/sdlc server integrations apply ws.json --yes --name mi-instancia
   ```

   El review manda todo al resumen y sigue firmando.

2. **Problemas con el envelope v2, los finders o la verificación:** el mismo procedimiento con
   `"enabled": false`. Desde la próxima llamada el server devuelve envelope v1 y el catálogo
   sigue la rama de dos ejes; no hace falta tocar los repos. Un review en curso que ya mandó
   candidatos se rechaza en `submit_review_outcome` con la indicación de firmar en v1.

3. **Server nuevo con problemas:** primero el paso 2 en cada workspace prendido, y después

   ```
   npx @nigav/sdlc server rollback --name mi-instancia
   ```

   que vuelve a la versión anterior en 3 a 6 s (ver [runbook-server-docker.md](runbook-server-docker.md#volver-atrás)).
   Con el server viejo vuelve también el catálogo viejo; en cada repo activo:

   ```
   npx @nigav/sdlc catalog sync --force
   npx @nigav/sdlc init --only agents --force
   ```

   Así un agente con el catálogo nuevo no manda v2 ni `submit_review_candidates` a un server
   que no los conoce. No hay migración de base: las filas v2 de `stories.review_envelope`
   quedan como jsonb que el server viejo sólo pisa al firmar de nuevo.

4. **Un hilo resuelto por error:** se reabre a mano en GitHub o Azure DevOps;
   `review.outcome.submitted` lista los `resolved_ids`.

5. **Configuración inválida de `process.review`:** `integrations apply` del respaldo exportado
   antes del cambio. Sin `process.review`, el default es `enabled: false`.
