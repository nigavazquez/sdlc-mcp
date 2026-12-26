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

## Corte de observe a enforce

Procedimiento del RFC `gate-observe-a-enforce`. Los comandos los corre la persona desde una terminal, fuera de Claude Code: bajar el modo, `--git-hook off` y `uninstall` piden TTY (no sirve `!`).

### Orden de la release

1. **Server primero.** Release `server-v*` y `sdlc server upgrade --name nigav`. El pedido del ref-check es `.strict()`: un server anterior rechaza con 400 el pedido del CLI nuevo (`remote_refs`, `local_mode`). Un CLI viejo contra el server nuevo responde igual que antes. Criterio: `sdlc server doctor` en OK.
2. **CLI después** (`cli-v*`). En cada repo, `npx @nigav/sdlc init --git-hook observe`: el hook cambió de formato (corre node con una lista de variables permitidas: no usa proxy ni certificados del entorno) y el harness no confía en uno viejo hasta que `init` lo reinstale. El gate lo avisa en los deny y en `sdlc gate status`. El modo y la identidad quedan en `<git-common-dir>/sdlc/mode` y `sdlc/repo` (no se commitean).
3. **Commitear lo que actualizó `init`** (hook del harness, settings y config), en una branch con historia y por PR. Sin eso, los worktrees creados desde `origin/main` siguen con la config vieja y `sdlc doctor` avisa que difiere de `sdlc/mode`. Criterio de la fase: `sdlc doctor` en OK en los seis repos y, en `gate report --since 1d`, filas con motivo `no_new_work` en modo observe (los eventos `ref.allowed` sin historia).
4. **Dos semanas en observe**, con los repos que ya mandan eventos.
5. **sdlc-mcp a enforce**: `npx @nigav/sdlc init --git-hook enforce` y, igual que en el paso 3, commitear por PR lo que `init` actualice. Criterio: una semana sin volver a observe y sin bypass.
6. **Los otros cinco repos del workspace nigav**, uno por día, con el mismo `init` más el commit por PR.

El workspace puede fijar un piso (`process.gate.git_hook`, con `sdlc server integrations apply`): cada repo aplica el más estricto entre su modo local y ese.

### Leer el reporte

```bash
npx @nigav/sdlc gate report --since 14d            # tabla por repo, motivo y modo
npx @nigav/sdlc gate report --since 14d --repo owner/name --json
```

Cada fila trae las refs permitidas (por lease, `no_new_work`, `release_approved`), las que se habrían negado en observe y las negadas en enforce. Para decidir el corte, mirá las "se habría negado" por motivo y clasificá a mano cuáles eran trabajo legítimo.

- `allowed` cuenta un evento por actualización de ref, no los commits intermedios.
- Una ref puede contarse dos veces: si el hook registra `server_unreachable` después de que el server registró su evento para la misma ref, aparece en las dos columnas. Antes de dar por mala una fila con ese motivo, compará con los `ref.allowed` de la misma rama y hora.
- Un tag de release se puede borrar sin lease ni aprobación (no pasa por la puerta de release): no es un hueco del reporte.

### Criterios de avance (observe a enforce)

- En `gate report --since 14d`, el trabajo legítimo que se habría negado es ≤ 2 % de las decisiones sobre refs.
- 0 comandos de lectura negados por rutas protegidas: la consulta SQL de arriba (para este criterio, corrida con 14 días y el workspace `nigav`), filtrando `detail->>'rule' = 'protected_text'`, y revisar a mano que ningún trigger sea una lectura (`cat`, `ls`, `grep`…).
- `npx @nigav/sdlc gate repros --enforce --strict` sale 0: mide las dos capas juntas (hook de git instalado y cada caso ejecutado de verdad). Sale 1 con allows o falsos positivos sin aceptar, y 2 si la corrida no es válida.
- Pasada adversarial documentada en la issue del track, sin evasiones altas abiertas.

Los falsos positivos aceptados y los residuos están en [packages/cli/CHANGELOG.md](../packages/cli/CHANGELOG.md) y en la salida de `sdlc gate repros`; no se copian acá. `git symbolic-ref HEAD refs/qa/x` y commit ya no es un residuo: el hook de git juzga la ref a la que apunta el HEAD del worktree aunque esté en `refs/qa/*`, `refs/pull/*` o `refs/remotes/*` (`adv-git-symbolic-ref-qa` en la suite).

### Después del corte

`gate report` se revisa al cierre de cada fase. Si un repo suma más de 3 negaciones en enforce en un día, se revisa ese mismo día.

### Rollback

Desde una terminal, con `REPO` el checkout principal del repo afectado y `PREV` la versión del CLI anterior a la release:

1. `cd "$REPO" && npx @nigav/sdlc init --git-hook observe`. Reescribe `.git/sdlc/mode` y aplica en el próximo commit, sin commitear nada. Para sacar el hook: `--git-hook off`.
2. Verificá que el modo que aplica el server sea observe: hacé un commit nuevo y corré `npx @nigav/sdlc gate report --since 1h` y mirá que suba la cuenta de `observe` (el reporte agrupa por repo, motivo y modo, sin hora, y mezcla las filas `enforce` previas). Si sigue en enforce, es el piso del workspace: miralo con `sdlc server integrations export <workspace> --name <instancia>` y bajalo con `integrations apply` y `process.gate.git_hook: "observe"`.
3. Si el problema es una regla nueva del server y no el modo, con los repos ya en observe: `sdlc server rollback --name nigav`. Con CLI nuevo y server viejo el ref-check responde 400; en observe se registra y se permite.
4. Si el problema es el CLI nuevo en un repo: `cd "$REPO" && npx "@nigav/sdlc@$PREV" init --git-hook observe`. El CLI anterior lee el modo y el lease de los lugares de antes.
5. Anotar el motivo en la issue del track.

Detalle de `gate status`, el lease por rama y la identidad del repo: [INSTALL.md](../INSTALL.md#e-habilitar-un-repo-con-el-cli).
