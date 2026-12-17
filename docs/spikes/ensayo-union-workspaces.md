# Ensayo de la unión de workspaces (historia #637)

Ensayo del camino C de [Unir workspaces](../runbook-organizacion.md#unir-workspaces) sobre una
copia de los datos de una instancia real: seis workspaces de origen y uno de destino nuevo, con
Notion como sistema de tareas. Se siguió el runbook tal como está escrito y lo que no andaba o no se
entendía se corrigió en él (ver "Qué se corrigió").

## Entorno

- Copia del último backup (formato custom de `pg_dump`), restaurada en un Postgres 16 propio; server
  de la rama, con imagen, proyecto de compose y puertos distintos de los de la instancia real.
- Sin token de GitHub, sin credenciales de Google ni de Drive, sin login real ni correo. La única
  salida a un servicio externo fue la base de Notion de pruebas. Los accesos del ensayo se firmaron
  con secretos propios.
- Un laptop con Docker Desktop. Los tiempos son de esa máquina: una VM chica va a tardar más, sobre
  todo en el build.

## Pasos y duraciones

| Paso | Duración |
|---|---|
| Backup verificado (volcado, `gunzip -t`, marca de cierre, copias de config y `.env.local`) | 0,3 s |
| `migrate` (aplica la `0024`) | 0,7 s |
| Build de la imagen | 62 s sin caché (unos segundos con caché); la guía estima 6 min en una VM de 2 vCPU |
| Plan (`plan`, sólo lectura) | 0,5 s |
| Unión, con el server frenado (`unir`: parar, unir, levantar y esperar `healthy`) | 6,5 s (la transacción: 0,2 s) |
| Verificación (conteos por `merged_from` y de historias) | 0,2 s |
| Reinicio con el `sdlc.config.yaml` sin los orígenes | 1,3 s |
| Vuelta atrás (`restaurar` y `levantar`) | 6,7 s (restaurar 0,9 s; levantar 5,7 s) |

Con el server frenado, la unión y la vuelta atrás tardaron cada una unos 7 segundos. Los tiempos
dependen poco del volumen (el volcado de la copia pesó 1 MB) y mucho de `docker compose up --wait`.

## Qué coincidió

- **Unión.** Los conteos del plan (flows por origen, historias, eventos, aprobaciones, gate) son los
  mismos que dio la verificación después de unir, y la unión confirmó las huellas por tabla antes y
  después.
- **Historial.** Un flow de cada origen que tenía flows se lee con su id original; modificarlo
  (`abort_flow`, `submit_prd`, `claim_story`, `report_progress`) se rechaza con "es historial de ...: se
  puede leer, no modificar".
- **Destino con Notion.** Un flow nuevo en el destino (track liviano) creó la épica y la historia en Notion,
  la historia pasó a `Hecho` con el QA aprobado y recibió el comentario del QA.
- **Vuelta atrás.** Siguiendo el runbook, las 24 tablas quedaron con el mismo conteo y la misma huella
  (`md5` de las filas ordenadas) que antes de unir.
- **Server sin los orígenes.** Con los seis orígenes en el YAML, el server arranca y avisa que se
  unieron; sin ellos, arranca sin avisos. Después de la vuelta atrás con los orígenes ya sacados del
  YAML, arranca y avisa `drift` sin borrar nada.
- **Gate.** `sdlc init --workspace {destino}` en un repo de prueba (con `HOME` y `XDG_CONFIG_HOME`
  propios) dejó el repo en orden (`Todo en orden`) y un `git commit` real con lease reclamado quedó
  registrado como `ref.allowed` en el server de la copia.

## Qué se corrigió en el runbook

- Faltaba cómo se crea el destino (workspace, token de Notion, integración, `check` y un flow de
  prueba): sección nueva "Crear el destino". Dos cosas que el ensayo mostró que se olvidan: sin
  `qa_comment: true` Notion no recibe el comentario del QA (el default es `false`), y sin `pr_provider`
  un QA o un review propios se rechazan.
- Flows abiertos: `Historia trabada` necesita el `pr_provider` del origen. Cuando no hay forma de
  cerrarlos por ahí, se abandonan con `abort_flow`.
- `mkdir -p -m 700` no cambia los permisos de un directorio que ya existe: ahora `chmod 700`.
- `unir` decía "La unión NO se confirmó" cuando lo que falta es la confirmación: ahora dice que no llegó
  y que no se sabe.
- La vuelta atrás: el `GRANT USAGE ... TO PUBLIC` también repone el permiso a quien lo había quitado a
  propósito, y el `NOTICE: drop cascades` es normal.
- Redacción: "reponé", un párrafo aparte para el CLI y los backups, y "un bloque por vez".

## Ventana recomendada

La ventana de **30 minutos** alcanza. Lo que corre con el server frenado son segundos, y el resto
es lo que hace la persona: backup, verificación, sacar los orígenes del YAML y reiniciar. Los
avisos, el destino, los flows abiertos y las pruebas se hacen antes: si alguno se deja para el día
del corte, esa ventana ya no alcanza.

## Pasos del día del corte

Antes del día (se pueden repetir las veces que haga falta):

1. Actualizar la imagen y migrar (`0024`), con backup. Leer el "Al actualizar" de `apps/server/CHANGELOG.md`.
2. Crear el destino y verificarlo ([Crear el destino](../runbook-organizacion.md#crear-el-destino)),
   con un flow de prueba y archivar las páginas de prueba en Notion.
3. Cerrar los flows abiertos de los orígenes (`merged` o `aborted`).
4. Avisar a cada persona del corte y a qué workspace le toca pasar.
5. Decidir si se usa `--copy-members` y revisar los roles que muestra el plan.
6. Correr el plan hasta que diga "Sin problemas" y anotar los conteos.

El día del corte, con nadie trabajando:

1. Plan una vez más. Si cambió algo (un flow nuevo, una historia), volver a "antes".
2. Backup verificado, con las copias del YAML y del `.env.local`, fuera del repo. Uno nuevo en cada
   intento: `unir` comprueba que el backup esté completo, no que sea reciente, y con uno viejo la
   vuelta atrás perdería lo que se registró después.
3. Unión (`unir`). Si dice que no llegó la confirmación, verificar con el plan.
4. Verificación: conteos de flows e historias contra el plan, y leer un flow de cada origen (desde el
   panel, o con una sesión iniciada después de la unión).
5. Sacar los orígenes del `sdlc.config.yaml` y reiniciar el server.
6. Cada persona: volver a iniciar sesión y correr `sdlc init --workspace {destino}` en cada repo, y
   commitear lo que cambie.
7. Un flow de prueba en el destino, con un commit real, y archivar sus páginas.

Si algo falla, se vuelve atrás con el bloque del runbook y se avisa. Conviene decidirlo antes del
paso 5: hasta ahí no se pierde trabajo, porque nadie volvió a usar el server. Después también se
puede, pero se pierde lo registrado desde el backup, hay que revertir los commits de `sdlc init` y
el server avisa `drift` por los orígenes que ya no están en el YAML.

## Lo que no se probó

- Login real de las personas (OIDC), GitHub y Drive: el ensayo corrió sin esas credenciales. El
  comentario sobre el PR de una firma propia y la lectura del PR en `Historia trabada` quedan para
  el corte (los dos usan el `pr_provider`).
- El camino B (`sdlc server workspaces merge` del CLI).
- Un `git commit` desde una sesión de Claude Code real: el commit pasó por el hook de git y por el
  binario del gate que invocan los hooks, con la misma entrada.
- La instancia actualizada: el backup usado es anterior a lo que pasó después.
