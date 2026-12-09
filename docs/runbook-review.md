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
  (422 o similar), el server reintenta con todo en el resumen; si igual falla, firma igual y
  registra `review.publish_failed`.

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
       round(percentile_cont(0.95) WITHIN GROUP (ORDER BY (payload->>'duration_ms')::numeric) / 60000, 1) AS p95_min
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
historia introdujo un bug: la consulta junta, por componente, cada flow `fix` con las
historias mergeadas en los 30 días anteriores a su creación, y la atribución final se hace a
mano:

```sql
SELECT f.flow_id AS flow_fix, f.title, f.created_at AS fix_creado,
       s.story_id AS historia_candidata, s.pr_url, s.updated_at AS mergeada
FROM flows f
JOIN stories s
  ON s.status = 'merged'
 AND s.component = ANY (SELECT jsonb_array_elements_text(f.components))
 AND s.updated_at BETWEEN f.created_at - interval '30 days' AND f.created_at
WHERE f.initiative_type = 'fix'
  AND f.created_at > now() - interval '30 days'
ORDER BY f.created_at DESC, s.updated_at DESC;
```

Para cada fila: `git blame` de las líneas que cambia el fix y comparar con el diff del
`pr_url`. Si el bug estaba en el diff, cuenta como escapado; si no, queda fuera. Anotá el
resultado en el flow del fix. Si `f.components` guarda objetos en vez de textos en tu
instancia, ajustá el `ANY` (`SELECT f.components` muestra el formato).

**Otras de salud.** `review.redacted` aparece en los logs del server (no es evento): hay que
mirar si fue un secreto real. `sdlc server doctor` resume los números del último día.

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
