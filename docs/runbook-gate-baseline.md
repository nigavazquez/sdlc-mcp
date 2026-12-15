# Baseline de falsos positivos del gate

El gate bloquea por texto del comando con tres reglas. Cada bloqueo se registra en `gate_events` con `detail.rule` y `detail.trigger`, para clasificar a mano cuáles no escribían historial.

| `detail.rule`    | Qué la dispara                                                        | `kind`              |
| ---------------- | --------------------------------------------------------------------- | ------------------- |
| `commit_regex`   | El comando matchea `git ... commit\|push` y no hay lease válido       | `commit.blocked`    |
| `protected_text` | El comando nombra un archivo protegido del SDLC o el subcomando de excepción | `protected.blocked` |
| `release_scan`   | Un tag de release que el gate no puede leer en el comando              | `release.blocked`   |

`detail.trigger` es el segmento del comando que disparó la regla (cortado en `;`, `&`, `|` y saltos de línea). El server lo pasa por `redactSecrets` y recién después lo trunca a 200 caracteres, así que no debería guardar tokens ni contraseñas conocidos. La redacción es por patrones y de mejor esfuerzo: cubre tokens de GitHub/AWS/Slack/JWT, asignaciones `NOMBRE=valor` con TOKEN, PASSWORD, SECRET, KEY o CREDENTIAL en el nombre, `usuario:clave@` en URLs y headers `Authorization`/`bearer`/`basic`. Un secreto sin forma reconocible (por ejemplo un valor pelado en un argumento posicional) no se detecta: tratá la tabla como dato interno y no la compartas.

## Consulta

Bloqueos por regla y trigger de los últimos 7 días, de más a menos frecuentes (cambiá `demo` por el workspace):

```sql
SELECT detail->>'rule'    AS rule,
       detail->>'trigger' AS trigger,
       count(*)           AS n,
       min(created_at)    AS first_seen,
       max(created_at)    AS last_seen
FROM gate_events
WHERE tenant_id = 'default'
  AND workspace_id = 'demo'
  AND kind IN ('commit.blocked', 'edit.blocked', 'protected.blocked', 'release.blocked')
  AND detail->>'rule' IN ('commit_regex', 'protected_text', 'release_scan')
  AND created_at >= now() - interval '7 days'
GROUP BY 1, 2
ORDER BY n DESC, rule;
```

Para clasificar: recorré las filas y marcá las que no escribían historial (un `git commit` dentro de un `echo`, un `git push` como argumento de otro comando, etc.). Esa proporción, por regla, es el baseline de falsos positivos.

## Métrica

`gate_text_blocks_total{rule}` (OTel, mismo MeterProvider que el resto): suma uno por cada bloqueo por texto registrado. Sirve para ver la tendencia sin consultar la base.

Los eventos viejos (anteriores a este cambio) no tienen `detail.rule`: la consulta los ignora.
