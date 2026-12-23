# @nigav/sdlc

CLI de [sdlc-mcp](https://github.com/nigavazquez/sdlc-mcp). Hace obligatorio el ciclo de
desarrollo en un repositorio: instala un hook de Claude Code (el **gate**) que no deja al
agente editar código ni commitear sin una historia reclamada en el server sdlc-mcp.

Requiere Node 20+ y un server sdlc-mcp andando ([cómo instalarlo](https://github.com/nigavazquez/sdlc-mcp/blob/main/INSTALL.md)).

```bash
npx @nigav/sdlc login --server https://sdlc.example.com
npx @nigav/sdlc init
```

## Comandos

| Comando | Qué hace |
|---|---|
| `login [--server URL]` | Inicia sesión en el server (OAuth en el navegador). |
| `init` | Habilita el gate en el repo: pregunta workspace y exclusiones, muestra el diff de lo que va a escribir y pide confirmación. Termina corriendo `doctor`. Sin preguntas: `--server URL --workspace W --exclude a,b --yes`. `--mcp-name NOMBRE` registra el server MCP con otro nombre (default `sdlc`) y un `init` posterior lo conserva. `--git-hook off\|observe\|enforce` instala (o saca) el hook de git `reference-transaction`: lo escribe en `.git/sdlc/hooks`, activa el `core.hooksPath` local, guarda el previo en `sdlc.previousHooksPath` (husky, lefthook y los hooks de `.git/hooks` siguen corriendo, enlazados) y copia `git_hook` a `config.json` (pedido de instalación); el modo vigente y la identidad del repo quedan en `.git/sdlc/mode` y `.git/sdlc/repo`, que el hook y el harness leen; bajar el modo, `off` y `uninstall` piden una terminal y se corren fuera de Claude Code (sin `!`): dentro de una sesión de agente se niegan, subir el modo no; sin `--git-hook`, el modo sale del archivo `.git/sdlc/mode` (de la config sólo si no hay archivo); `off` restaura el previo. `--agent claude\|opencode` (repetible; sin flag, `claude`) marca los agentes: `claude` escribe `env.SDLC_AGENT` en el `settings.json` del proyecto. Ejemplo completo en [INSTALL.md](../../INSTALL.md#e-habilitar-un-repo-con-el-cli). |
| `doctor` | Diagnostica la instalación (archivos, hooks, sesión, workspace) y simula decisiones del gate. Del catálogo local avisa (`!`, sin fallar) si faltan sus hooks, si el digest local no es el vigente (`GET /catalog/current`, timeout de 3 s; sin red sólo lo dice) y si `claude --version` es anterior a 2.1.326, la primera versión en la que se comprobó que `updatedInput` llega a las tools MCP. Con `git_hook` en `observe` o `enforce` verifica el hook de git (error con el comando para arreglarlo): git ≥ 2.28, `core.hooksPath` apuntando al hook del gate, el sha del hook contra el que genera este CLI, rutas absolutas y existentes de `node` y del bundle `gate-hook.mjs` (y que éste sea el de este CLI), hooks de husky o lefthook sin enlazar, `SDLC_AGENT` en la config de cada agente declarado y un dry-run en un repo temporal (commit sin lease con la marca: deny; sin la marca: allow y registra `ref.unattended`). El dry-run de que la capa harness niega desactivar el hook con la config de la línea de comandos queda como seguimiento (lo mide `sdlc gate repros --enforce`). |
| `agent run opencode [-- ARGS...]` | Lanza opencode con `SDLC_AGENT=opencode` exportada, porque su config no admite variables de entorno para los comandos que corre (spike de H8, ver INSTALL.md). Usa la ruta absoluta del binario (`PATH` y `~/.opencode/bin`) y sale con su código (127 si no lo encuentra). Sin la marca, el hook igual lo detecta por el árbol de procesos si `opencode` está en `process.gate.agents`. |
| `gate status` | Muestra el lease vigente de la sesión (historia, rama, vencimiento y estado) y, sin lease o con uno vencido, el próximo paso. Lee el archivo local sin pasar por el agente: no consulta al server, así que un lease revocado allá se nota en el próximo commit. Sale 0 con lease vigente y 1 si no hay uno utilizable. Antes del lease muestra el hook de git: el modo local (`.git/sdlc/mode`), el del workspace (no disponible fuera de un commit) y el efectivo, y avisa si el archivo difiere de `git_hook`; la identidad del repo (`.git/sdlc/repo`) contra el origin; el índice de leases (historia, rama, vencimiento y cuál resuelve para este worktree); modo (`git_hook`), `core.hooksPath` local (y si es el del gate), el hook encadenado (`sdlc.previousHooksPath`) y la marca de agente que el hook detectaría en esta sesión (`SDLC_AGENT` o un proceso ancestro). |
| `gate report [--since 14d] [--repo owner/name] [--json]` | Tabla del workspace por repo, motivo y modo (observe o enforce) con las refs permitidas (por lease, `no_new_work`, `release_approved`), las que se habrían negado en observe (incluye lo que el hook decide local: sin lease, location, server inalcanzable) y las negadas en enforce. `--since` toma `14d` o `12h` (default 14d); `--repo` acota a un repo (`owner/name` o la URL del remote); `allowed` cuenta un evento por actualización de ref, no los commits intermedios; `--json` imprime las mismas filas. Pide login y un server con el reporte. Ejemplo: `acme/app  no_new_work  observe  12  0  0`. |
| `gate ref-check --stdin` | Entry del hook `reference-transaction` de git; lo llama git, no se corre a mano. Decide por cada transacción de refs: la persona pasa y deja `ref.unattended`; el agente se valida contra el server y falla cerrado. Sale 0 (permite) o 3 (niega). El paquete trae también `dist/gate-hook.mjs`, el mismo código en un bundle chico que arranca más rápido. Contrato en [INSTALL.md](../../INSTALL.md#proceso-del-workspace-origen-documentos-y-tareas). Se instala con `init --git-hook`. Sólo permite si el server contesta `allow` (falla cerrado), y las evasiones (entorno que redirige el repo, árbol no registrado, sin árbol) niegan también en `observe`. |
| `gate repros [--gate RUTA] [--strict] [--only REGEX] [--enforce [--gate-hook RUTA]]` | Con `--enforce`, mide las dos capas juntas (con el gate que viene con este CLI, salvo `--gate`; ejecuta con bash y, si está, con zsh): instala el hook de git y `git_hook: enforce` en cada repo temporal y ejecuta cada caso de verdad (una evasión es allow si movió refs de este repo). Sin `--enforce`: corre la suite de repros (una evasión o falso positivo conocido por caso: `cd`, `-C`, `GIT_DIR`, alias, push a rutas y `file://`, merge, rebase, tag, `update-ref`, `core.hooksPath`, escritura en `.git/refs`, texto que menciona `git commit`…) contra el gate instalado en este repo (o contra `--gate`, o el del CLI si no hay). Usa sólo repos temporales. Lista cada caso con `allow` o `deny` y termina con `Total de allows: N` (evasiones que el gate permite hoy). Incluye la pasada adversarial del RFC `gate-observe-a-enforce` (Cambio 9): una evasión por técnica (refs falsas, commit-tree, tags de release, lease sin rama, escrituras bajo `.git` y de protegidos, `gh api`, `NODE_OPTIONS`, `sdlc init|uninstall|bypass`…). Los límites conocidos y los residuos aceptados (lo que se arma en ejecución, un archivo escrito y ejecutado por caminos que el gate no abre, rutas protegidas ofuscadas, `refs/qa/*`, el POST a mano con el lease de otra historia) se listan con su residuo y no cuentan; igual los falsos positivos aceptados por escrito. `--only REGEX` corre sólo los casos cuyo id coincide. Sale 0 aunque haya allows; `--strict` sale 1 si hay allows o falsos positivos sin aceptar, y 2 si la corrida no es válida. Con el hook en enforce (`--enforce --strict`) sale 0. |
| `bypass --reason "…" [--ttl 30m]` | Permiso de emergencia sin historia, por ejemplo con el server caído. Sólo desde una terminal con una persona del otro lado: pide confirmación tipeada y el server lo registra. |
| `uninstall [--yes] [--only catalog]` | Saca el gate del repo (también el hook de git, restaurando el `core.hooksPath` previo, y la marca `SDLC_AGENT` de Claude Code). Con `--only catalog` quita sólo los hooks del catálogo (`SessionStart` y `mcp__sdlc__.*`) de `.claude/settings.json`: el gate queda y el server vuelve a mandar el contenido completo. `sdlc init` los reinstala. |
| `catalog sync [--force] [--server URL]` | Baja el catálogo vigente del server (roles, fases, skills, templates) a `~/.@nigav-sdlc-mcp/catalog/{digest}/`, verifica el sha256 de cada archivo contra el manifest y deja la lista en `.verified`. Con el mismo digest no descarga: sólo reverifica. Un archivo alterado queda fuera de `.verified` y el comando sale con 2; `--force` lo vuelve a bajar. El server sale de `--server`, si no del `config.json` del repo. |
| `server init` | Crea una instancia del server en `~/.sdlc/servers/{nombre}/` (directorio 0700, archivos 0600, secretos generados), baja la imagen de GHCR, aplica las migraciones, la levanta con docker compose y espera a que responda healthy. Muestra el diff con los secretos tapados y pide confirmación. Con `http://localhost:{puerto}` queda en loopback; con `https://{dominio}` suma Caddy (Let's Encrypt, puertos 80 y 443); una URL pública sin https exige `--insecure`. Guía el login con Google (redirect exacto), Drive (scope `drive.file`) y GitHub (PAT fine-grained con Issues y Pull requests de lectura y escritura); cada paso se puede saltear. Pide Docker con compose v2.20 o mayor. Con `--config ./sdlc.config.yaml` (o la pregunta equivalente) valida el YAML, lo copia a la instancia con permisos 0644 (el contenedor lo lee como `node`, uid 1000, y el YAML sólo lleva referencias a secretos; la carpeta 0700 lo protege de otros usuarios del host) y lo monta en el server (`SDLC_CONFIG`): los workspaces, grupos y dominios del archivo se aplican al arrancar. Pregunta si dibujar los diagramas mermaid como imagen: suma la imagen de diagramas (~600 MB, Chromium) y por default no; sin ella van como código. Sin preguntas: `--name N --public-url URL --admin a@x.com --version X.Y.Z [--diagrams] --yes`. |
| `server credentials google\|drive\|github\|jira --name N` | Re-ejecuta el paso guiado de esa credencial sobre una instancia, guarda el `.env` (0600) y recrea el server. `jira` valida el token (`myself`, `project`, `mypermissions`) antes de guardar `SECRET_JIRA_{WORKSPACE}`; sin preguntas acepta `--site`, `--project`, `--email`, `--workspace` y `--token-stdin`. |
| `server upgrade [X.Y.Z] --name N` | Conserva el `sdlc.config.yaml` montado (no regenera el compose, sólo cambia las imágenes del `.env`). Baja la versión nueva (si el pull falla, la instancia queda igual), hace backup de la base en `backups/` (0600, se guardan los últimos 5), aplica las migraciones, recrea el server y espera a que responda healthy con esa versión. Si no llega, ofrece rollback y sale con 3. Sin versión, usa la última de GHCR. |
| `server doctor --name N [--timeout S]` | Chequea la instancia sin tocarla: docker, contenedores, `/health` y su versión contra `state.json`, migraciones pendientes, configuración (login, doc store, PRs), https fuera de localhost, permisos 0700/0600 (0644 para el `sdlc.config.yaml`), la antigüedad del último backup y, si la instancia tiene `sdlc.config.yaml`, cuántos workspaces declara (falla si es inválido, avisa si no está montado). Por cada workspace con configuración nueva (Jira, `process` o varios destinos de documentos; se lee de la base) suma: que el `secret_ref` de Jira tenga su variable en el `.env`, que Jira responda y el token vea el proyecto, un aviso si el token puede escribir de más, `component_map` no vacío si `flow_origins` incluye `ticket` y que cada destino de `doc_store` resuelva (error con el workspace y el campo). Sin configuración nueva la salida es la de siempre. Sale con 0 si está todo bien (las advertencias no cuentan) y con 2 nombrando los chequeos que fallan. En una instancia sana tarda unos segundos; cada chequeo espera hasta 10 s (migraciones, 30 s), y en máquinas muy lentas `--timeout S` sube esa espera. |
| `server integrations validate FILE\|apply FILE\|export [WORKSPACE]\|check WORKSPACE --name N` | Configura las integraciones de los workspaces corriendo `dist/scripts/integrations.js` dentro del contenedor del server (sin clonar el repo; el archivo viaja por stdin). Formato: el de `infra/integrations.example.json`, el mismo que acepta `seed:integrations`. `validate` lista los errores de `validateIntegrationConfig` por ruta y no toca la base. `apply` valida, muestra el diff por workspace contra lo guardado, pide confirmación (`--yes` para scripts), guarda un respaldo de los workspaces que toca en `integrations.{workspace}.{fecha}.json` (0600, en el directorio de la instancia) y escribe; aplicar ese respaldo deja la configuración como estaba (un workspace que el archivo crea no está en el respaldo y queda). `export` escribe el JSON vigente de todos los workspaces o de uno (`--out FILE` en vez de stdout). `check` resuelve los adapters del workspace y los prueba uno por uno: Jira lee el proyecto, cada repo de `component_map` existe y lo ve el token del PR provider, y cada destino de documentos publica y borra un archivo de prueba; sale con 1 si algo falla. `--tenant T` desambigua un workspace que existe en varios tenants. Requiere el server corriendo. |
| `server rollback --name N [--restore-db ARCHIVO\|latest]` | Vuelve a la versión anterior de `state.json` cambiando solo el tag de la imagen, sin build. Con `--restore-db` también restaura un backup de la base; antes pide escribir el nombre de la instancia, porque se pierde lo posterior al backup. |
| `eval [--dir evals] [--changed-since REF] [--case ID] [--target ID] [--model P/M] [--effort low\|medium\|high\|xhigh\|max] [--threshold 0.9] [--max-budget-usd 0.5] [--retries 1] [--server-cmd CMD] [--json]` | Corre los casos `sdlc.eval/v1` de `evals/` contra un server en memoria (sin config, 127.0.0.1, puerto libre, secreto efímero) con el agente de cada destino de `evals/config.yaml` (`sdlc.eval-config/v1`: `targets` con `agent: claude-code\|opencode`, `models` por nivel `opus\|sonnet\|haiku`, `limits`, `pricing`, `required`, `threshold` opcional por destino). El umbral de cada destino es `--threshold`, si no el `threshold` del destino, si no el global; el resumen y `--report` llevan el de cada destino. `--effort` pasa el nivel de esfuerzo a `claude -p` (opencode lo ignora) y el resumen muestra modelo y effort por destino. `--changed-since` corre sólo los casos cuyo `covers` toca el diff más los casos cuyo YAML cambió (todos si cambia `CLAUDE.md`, `AGENTS.md`, `packages/catalog/catalog.yaml` o `evals/config.yaml`). El runner corta cualquier agente al pasar `timeout_s`, `max_tokens` o `max_budget_usd` (el caso cuenta como fallido) y reintenta una vez los casos que fallan. Cada agente recibe sólo su entorno (`PATH`, `HOME`, `TMPDIR`, `LANG`, `CI` y su API key). Sale con 0 si pasa, 1 si la tasa de un destino `required` baja del umbral, 2 si un caso no se pudo correr. Sin `--server-cmd` usa `node apps/server/dist/index.js` si existe. Con `--report [--trigger pr\|schedule\|manual] [--workspace W] [--server URL]` manda una corrida por destino a `POST /evals/v1/runs` (versión y digest del catálogo, sha de git, trigger, umbral, tasa y resultados por caso; nunca prompts ni transcripts) con `SDLC_EVAL_TOKEN` o, si no está, la sesión de `sdlc login`; el server sale de `--server`, `SDLC_SERVER_URL` o la config del repo habilitado. Un reporte que falla se avisa por stderr y no cambia el código de salida. Requiere la versión 0.2.0 o posterior. |
| `server eval-token create\|revoke --workspace W [--id TOKEN_ID \| --all [--yes]] [--tenant T] [--name N]` | Emite o revoca el token de reporte de `sdlc eval --report` corriendo `dist/scripts/eval-token.js` dentro del contenedor del server. El token (`sdlc_eval_…`) tiene un único scope, reportar corridas de ese workspace; se muestra una sola vez y la base guarda sólo su hash. No sirve para ninguna tool MCP ni para `/gate/v1`. `create` falla si el workspace no existe. `revoke` pide `--id TOKEN_ID` (sin valor es un error), o `--all` para revocar todos los vigentes del workspace: confirma en la terminal o exige `--yes` (sin TTY). Se guarda como secret del CI en `SDLC_EVAL_TOKEN`. Requiere la versión 0.2.0 o posterior. |
| `eval new --from-flow FLOW_ID [--story ID] [--out FILE]` | Escribe un esqueleto de caso `sdlc.eval/v1` en `evals/{id}.yaml` desde el flow, con tu sesión de `sdlc login`: el `repro` de la nota de cambio como check `command` (y sus `repro_files`, si los trae, como `file_exists`) y, con `--story`, un check por caso fallido del último QA, con su descripción como comentario. `covers`, el prompt y los checks marcados con `COMPLETAR` los llenás vos. Sale con 1, sin escribir nada, si el flow no tiene nota de cambio con `repro` ni QA fallido, si no hay acceso o si el archivo ya existe. Requiere la versión 0.2.0 o posterior. |
| `--version` | Versión del CLI. |

## Qué escribe `init`

| Archivo | Qué es |
|---|---|
| `.claude/sdlc/config.json` | Server, workspace, branch por defecto y exclusiones. |
| `.claude/hooks/sdlc-gate.mjs` | El gate: un único archivo, sin dependencias ni red para arrancar. |
| `.claude/settings.json` | Los hooks `PreToolUse` y `PostToolUse` que lo llaman (el `PostToolUse` con matcher `mcp__.*__claim_story`, así funciona con cualquier nombre de server) y `SessionStart`, que sincroniza el catálogo local (sin red avisa y la sesión arranca igual). También el `env.SDLC_AGENT` de Claude Code (`claude-code`), la marca con la que el hook de git reconoce al agente. |
| `.git/config` y `.git/sdlc/hooks/` | Sólo con `--git-hook observe\|enforce` (no se versionan): el hook `reference-transaction` con rutas absolutas de `node` y de `gate-hook.mjs`, wrappers de los hooks previos, `core.hooksPath` local y `sdlc.previousHooksPath`. `config.json` suma `git_hook` y `agent_marks`. |
| `.mcp.json` | El server sdlc-mcp como server MCP del repo, con el nombre de `--mcp-name` (default `sdlc`). `doctor` avisa si el `PostToolUse` del gate no cubre el `claim_story` de ese server: el claim no dejaría lease. |
| `CLAUDE.md` | Un bloque (`<!-- sdlc:begin -->` … `<!-- sdlc:end -->`) que le explica al agente cómo trabajar con el gate. |
| `.gitignore` | Lo local de cada sesión: `.claude/sdlc/lease.json`, `.claude/sdlc/cache.json` y `.claude/worktrees/`. |

Esos archivos se commitean: así el gate corre para todo el que abra el repo con Claude Code.
Antes de escribir, `init` deja `.bak` sólo de los archivos que git no respalda.

## Cómo decide el gate

En cada edición o comando de Bash del agente (`PreToolUse`), en este orden:

1. **Archivos protegidos**: `.claude/settings*.json`, el propio gate, `.claude/sdlc/` y
   `.mcp.json` no se tocan nunca desde el agente, ni con edits ni nombrándolos en Bash.
   Tampoco puede correr `sdlc bypass`.
2. **Bash que no es commit ni push**: pasa.
3. **Fuera del repo**: pasa; no es asunto de este gate. "Dónde" es el cwd de la sesión, con una
   única excepción: un comando que es exactamente `git -C <ruta absoluta> commit|push [args]`
   (ruta `[A-Za-z0-9._/@+,=-]`, sin `.` ni `..`, existente; args como palabras simples,
   `-m`/`--message` entre comillas sin `$`, backtick ni `\`, `-F <ruta>` o el heredoc
   `-m "$(cat <<'EOF' … EOF)"` al final, con un cuerpo sin paréntesis, backticks, `$`, `\` ni
   comillas dobles (un `feat(cli):` en heredoc cae al cwd); en `push`, sólo las opciones `-u`, `--set-upstream`, `--force-with-lease`, `--tags` y `--dry-run`, sin refspecs (`:`) ni `.git`, y si el remote del otro repo no está configurado con URLs de red, o hay `insteadOf`, cae al cwd; sin `;`, `&`, `|`, redirecciones, saltos de línea,
   `$` ni `\` fuera del mensaje) se evalúa contra el repo de `-C`: otro repo pasa; el mismo repo
   sigue la regla de siempre en ese árbol. Cualquier otra forma (`cd X && git commit`,
   variables, `GIT_DIR`, `--git-dir`, rutas relativas o entre comillas) se decide por el cwd
   de la sesión. Límites conocidos: un ssh a `localhost`, `127.*`, `::1` o al hostname de la máquina se trata como local (cae al cwd); otro nombre de la misma máquina (un alias de `~/.ssh/config`, un nombre de LAN) sigue siendo URL de red; el remote se lee al evaluar y un symlink o una config cambiados entre el hook y la ejecución no se detectan (carrera). Previos: desde un worktree con lease, `cd`/`--git-dir`/
   `GIT_DIR`/un alias pueden commitear en otro árbol del mismo repo, y un archivo protegido
   nombrado en el texto del comando se niega aunque no se toque. Recomendado: que el agente
   trabaje con el cwd en su worktree.
4. **Exclusiones**: `CLAUDE.md`, `AGENTS.md`, `docs/**/*.md`, `.claude/skills/**`, `.claude/commands/**`,
   `.claude/agents/**` y las que agregues en `init` pasan sin historia.
5. **Dónde trabaja la sesión**: en el checkout principal, nunca sobre la branch por defecto
   ni con HEAD detached; los worktrees, sólo dentro de `.claude/worktrees/`.
6. **Lease**: hace falta el que abre `claim_story` en esa sesión.
   - Un edit con el lease validado hace menos de 60 s no consulta la red.
   - Un commit o push se valida siempre en el server, y queda registrado como permitido
     o bloqueado.
   - Si el server no responde, se rechaza y se sugiere `sdlc bypass`.

**Con el hook de git (`git_hook: enforce`).** Si `.claude/sdlc/config.json` dice `git_hook: enforce` y el
`core.hooksPath` de la config LOCAL del repo (`git config --local`: no cuenta la global ni la del sistema)
apunta a `<git dir común>/sdlc/hooks`, que tiene un `reference-transaction` ejecutable con la marca del SDLC, el
gate deja de leer `commit` en el texto del comando: la actualización de refs la ve el hook de git. Un `echo`, un `grep` o un heredoc que nombran
`git commit` pasan; un `git commit` real no pide lease acá (lo pide el hook). El comando se lee con un
tokenizador (palabras, asignaciones, redirecciones, `sh -c`, `eval`, `$(…)`), no con una regex, y lo ambiguo se
niega. Lo que sigue en manos del gate:

- **Desactivar o redirigir el hook**: `-c core.hooksPath`, `--config-env`, `GIT_CONFIG_*` (también
  `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM`, `GIT_CONFIG_NOSYSTEM`), `git config` de `core.hooksPath`,
  `include.path` o `includeIf` (también `--unset`, `--edit`, `--remove-section`), `HOME` o `XDG_CONFIG_HOME`
  junto a un `git`. Leer la config (`git config --get …`) pasa.
- **Redirigir el repo**: `GIT_DIR`, `GIT_COMMON_DIR`, `GIT_NAMESPACE`, `GIT_WORK_TREE`, `--git-dir`,
  `--work-tree`, `--namespace`, `--bare`, `git init --separate-git-dir`. Con otro common dir git ni corre el hook.
- **Escrituras o borrados recursivos o por búsqueda sobre un árbol que contiene `.git`**: se niega cuando el
  destino (o la raíz de la búsqueda) es el toplevel del repo o de la sesión, un ancestro de él o cualquier ruta
  con `.git`, y la operación es `find -delete` o `find -exec/-execdir/-ok` de un comando que escribe (`rm`, `chmod`,
  `mv`, `cp`, `tee`, `sed`, `sh -c`…), `cp -r/-R/-a`, `rsync -a/-r`, `scp -r`, `tar -x`, `unzip`, `ditto`, `cpio -i`,
  `pax -r`, `rm -r/-R`, `chmod/chown/chgrp -R`. Siguen los `cd` del comando. Pasan `cp -R src/ dist/`,
  `rsync -a build/ out/`, `tar -xf x.tgz -C vendor/`, `rm -rf node_modules` y un `find . -name '*.log' -delete`
  dentro de un subdirectorio; un `find . -delete` o un `tar -xf` parado en el toplevel se niegan. Una ruta armada
  con variables, sin `.git` a la vista (`d=.gi; e=t`, `read d <<< .git`, un symlink a `.git`), no se ve: queda
  como límite conocido de la suite.
- **Cinturón de palabras clave** (antes de leer el comando; sobre el texto crudo, con `$'…'` decodificado y sin
  comillas ni barras; sin distinguir mayúsculas): se niega si aparece `hookspath`, `GIT_CONFIG_`, `--config-env`,
  `GIT_DIR`, `GIT_COMMON_DIR`, `GIT_NAMESPACE`, `GIT_WORK_TREE`, `GIT_EXEC_PATH`, `GIT_EDITOR`,
  `GIT_SEQUENCE_EDITOR`, `GIT_SSH` (y `GIT_SSH_COMMAND`), `GIT_ASKPASS`, `GIT_PAGER`, `GIT_EXTERNAL_DIFF`,
  `git-config`, `--upload-pack`, `--receive-pack`, `--exec=`, `--extcmd`, `--open-files-in-pager`, `git grep -O`,
  `git difftool -x`, o un `git … config` seguido de `set`, `unset`, `edit`, `--add`, `--replace-all`, `--unset`,
  `--unset-all`, `--rename-section` o `--remove-section`. Es una red para lo que el lector no alcance, no una lectura
  del shell: cuesta falsos positivos (un mensaje de commit que nombra `hookspath` o un `GIT_EDITOR=true git rebase
  --continue` se niegan; usá `-F <archivo>`). Pasa leer la clave: `git config --get core.hooksPath`. La red de
  fondo de todo lo demás es la auditoría (H7).
- **Límites del lector, con tope**: un comando de más de 20.000 caracteres, o con más de ~48 niveles de
  `"$(…)`, se niega; lo que el lector no puede abrir (`${x:-$(…)}`, `$(( $(…) ))` y backticks anidados sí se abren;
  una comilla o paréntesis sin cerrar, no) se niega. Las variables que define `read`, `printf -v`, `for NOMBRE in`,
  `export NOMBRE` o `declare -x` se miran por nombre (las de arriba y `HOME`). Una variable asignada a `.git` (`d=.git`)
  se niega; un destino de escritura armado con una variable cualquiera, no (la auditoría lo ve).
- **Sólo pasa lo que se resuelve a un literal estático.** El lector decodifica lo determinista (comillas, barras,
  `$'\x67it'`) y niega lo que sigue dinámico: un nombre de comando con `$(…)`, backticks, variables, globs
  (`/usr/bin/gi?`), llaves (`{git,}`), `=git` de zsh o `~user`; una clave de `-c` o de `git config` armada así;
  un destino de escritura (redirección, `cp`, `tee`, `rm`, `mv`…) con variable o sustitución, o con un glob o
  llaves que pueden llegar a `.git` (`.g*/config`, `.{git,x}/`). También un comando que no se puede leer
  (comillas o paréntesis sin cerrar, heredoc sin cerrar dentro de `$(…)`) y nombra git.
- **Un shell que lee código que el gate no puede leer**: `| sh`, `sh <<< …`, `bash -s`, `sh < <(…)`,
  `source <(…)`, `. <(…)`, un shell sin script. Con `-c '…'` (también `sh -c -- '…'`), un heredoc o un archivo pasa
  (el contenido del archivo no se lee). Se leen `env -S`/`--split-string`, `eval`, `find -exec`, `xargs`, y los
  prefijos `command`, `exec`, `sudo`, `doas`, `nice`, `nohup`, `time`, `timeout`, `stdbuf`, `script`, `noglob`,
  `nocorrect`. Un `alias` con `=` y un `git config alias.x '!…'` se niegan; los comandos que git ejecuta por
  config (`-c core.pager=…`, `core.fsmonitor`, `core.editor`, `rebase --exec`, `submodule foreach`, `bisect run`,
  `filter-branch`) se leen como un comando más.
- **`push` conserva lease y rama, como hoy**: un push a un remote que no es local no pasa por el hook de git
  de este repo (el hook corre del lado que recibe), así que sin este chequeo quedaría sin control previo.
- **Rutas protegidas, bypass y `gh release create`/tags de release**: como hoy. Un commit sigue mirando
  `protected_paths` y `lock_repro_tests`, que el hook de git no ve.

Con `git_hook` en `off` u `observe`, sin la clave, o en `enforce` pero sin el hook instalado, rige la detección
por texto de arriba (rollback). **Escribir bajo `.git/` se niega en cualquier modo**: redirecciones
(`> .git/…`), `cp`, `mv`, `tee`, `ln`, `install`, `rsync`, `dd`, `sed -i`, `touch`, `rm`, intérpretes
(`python -c`, `node -e`, `perl`, `awk`), `cd .git`, y las tools Edit, Write, MultiEdit y NotebookEdit; incluye
`.git/sdlc-agent.json`, `.git/config`, `.git/worktrees/`, `.git/sdlc/hooks`, refs y `packed-refs`. Leer (`cat`,
`ls`, `grep`, `git log`) pasa. Comprobalo con `sdlc gate repros --enforce`: ejecuta cada caso de la suite en un repo
temporal con el hook de git instalado y el gate en `enforce`, y lista cada allow.

Límites de esta capa, que quedan para la auditoría del review (H7) o para otra protección:

- `xargs`, `pnpm exec`, `npx` y `repeat` (zsh) que invocan git o un shell con argumentos armados por otro
  comando o por stdin: se lee el texto del comando, no lo que llega por el pipe, salvo que el cinturón de
  palabras clave lo corte. Un `sed -i` sobre una ruta calculada por `$(git rev-parse --git-path …)` se niega;
  sobre una ruta que arma cualquier otra cosa (una variable), no.
- Un `git push` a un remote que no es local (https, ssh a otra máquina) no pasa por el hook de git de este repo:
  por eso el gate conserva el chequeo de push. Un push que el gate no puede atribuir a este repo (un script, un alias de git,
  `make push`) no se ve.
- Scripts, archivos y otros intérpretes que llaman a git por dentro (`./deploy.sh`, `sh script.sh`, `source x.sh`,
  `npm run x`, `make`, `python -c`, `awk`, `perl -e`) no se leen: el hook de
  git ve las refs que mueven, pero un script que desactiva el hook con `GIT_CONFIG_*` por dentro no se ve.
- Un comando que apunta a `.git` por un symlink, una variable que arma la ruta en dos pasos o una sustitución
  que el lector no sigue (`cp x "$d/config"` con `d` calculado antes) no se ve. Se leen `.git/…`,
  `$GIT_DIR` y `$(git rev-parse --git-dir)`.
- Con el comando en un `sh -c "$VAR"`, el contenido de la variable no se lee: se niega sólo cuando el nombre del
  comando es una variable.
- Con `bash` 3.2 de macOS un `)` de un cuerpo de heredoc cierra el `$(…)`: el lector sigue esa lectura (ve de más, nunca de menos).

**Rutas protegidas** (`process.gate.protected_paths`, opcional). Valen en edits y en commits, con
o sin lease; sólo un bypass las levanta. Los globs aceptan `*`, `**`, `?` y clases `[0-9]`,
`[abc]`, `[!x]`. Un commit se evalúa contra el índice, `-a`, los pathspec del commit y los
`git add` del mismo comando; ante una forma que no se puede leer (subshell, `sh -c`, `eval`,
`cd`, `-C` relativo, `--pathspec-from-file`, globs) cuenta todo lo modificado. En macOS y
Windows la comparación ignora mayúsculas. Huecos conocidos, que el gate no ve porque pasan
dentro del mismo comando antes del commit o fuera de él:

- Lo que el mismo comando modifica antes del commit: `sed -i … && git commit -am`.
- Comandos que cambian el índice sin `add`: `git mv`, `git checkout -- <ruta>`,
  `git apply --cached`.
- Alias de git (`git ci`) y scripts que llaman a git por dentro.

**Puerta de release** (`process.gate.by_repo.<repo>.release`, opcional). El gate lee `git tag`,
`git push` y `gh release create` y pide `POST /gate/v1/release-check` con el commit que se publica:
el de `<src>` en un refspec (`HEAD:refs/tags/x`), el del tag remoto o, si `gh` va a crear el tag,
`--target` o la punta real de la branch default en el remoto (`git ls-remote origin refs/heads/<default>`,
no el `origin/<default>` local); si no se puede determinar, deniega. Lee las formas
anidadas (`sh -c`, `bash -c`, `eval`, `xargs`, subshells, `command git`, rutas absolutas a git),
`--mirror`, `--tags`, `--follow-tags` (con upstream mira los tags de `@{u}..HEAD` y los anotados que el upstream no tiene; sin upstream, todos los anotados alcanzables desde `HEAD`), refspecs con glob, `push.followTags` y
`remote.*.push` (config o `git -c`). Un comando que además commitea o pushea una branch pasa
también por rutas protegidas, lock del repro y lease. Un intérprete anidado que nombra git y no se
puede leer se deniega. Huecos conocidos, que el gate no ve:

- Alias de git (`git rel`) y scripts o variables que arman el comando (`sh -c "$CMD"`, `source x.sh`).
- `gh api` (crear releases o refs por la API) y `gh release edit --tag`.
- Borrar tags (`git tag -d`, `git push --delete <tag>`, `git push origin :refs/tags/<tag>`) y mover un tag ya aprobado sin pushearlo.
- `cd` o `--git-dir` hacia otro árbol del mismo repo.

Un comando que sólo nombra `git … push` o `gh … release` y no se puede leer también se deniega
(falla cerrado): ver [el falso positivo aceptado](../../INSTALL.md#puertas-del-gate).

Para cerrar los huecos, usá además la protección de tags del proveedor (ver
[INSTALL.md](../../INSTALL.md#puertas-del-gate)).

Cuando `claim_story` responde `ok` (`PostToolUse`), el gate guarda el lease de esa sesión.
Cada worktree tiene el suyo, así que se puede trabajar en varias historias a la vez.

**Ids y correcciones.** `claim_story` espera `flow_id::external_id`; los ids de las historias de un flow
salen de `get_flow_state` (campo `stories`). Una clave sola (`KAN-5`, `380`) se acepta si es única en tus
workspaces; si es ambigua, el error lista los ids completos. Una historia en `in_review` se puede corregir
antes del QA: el mismo assignee la vuelve a reclamar, queda en `in_progress` con lease nuevo (el PR sigue) y
vuelve a `in_review` con `report_progress`. Con el QA `passed` el claim se rechaza (la historia queda en `qa_passed`): si el review pide cambios se re-reclama
entonces. Con el QA `blocked` la historia vuelve a quien la implementó y su assignee la re-reclama.
`sdlc gate status` muestra el lease de la sesión.

## Desarrollo

```bash
pnpm --filter @nigav/sdlc build   # dist/cli.mjs y dist/gate.mjs, sin dependencias
pnpm --filter @nigav/sdlc test
node packages/cli/dist/cli.mjs --version
```

La suite de repros vive en `src/repros/` (`cases.ts` lista los casos: comando, sesión, resultado
esperado y qué refs cambia). Cada caso es una operación más un resultado, sin depender de cómo decide
el gate, así que el hook de git del RFC gate-valida-desde-git puede correr la misma lista con otro
runner. `test/repros-suite.test.ts` ejecuta cada comando en un repo descartable para comprobar que
de verdad hace lo que dice el caso. En CI, `.github/workflows/gate-repros.yml` la corre en modo
informativo sin hook y con `--enforce --strict` (falla si una evasión pasa) en cada cambio de
`packages/cli/src/gate/**` y publica la lista en el resumen del job. Los casos de la pasada adversarial viven en
`src/repros/adversarial.ts`.

Se publica desde CI con trusted publishing al pushear un tag `cli-v<versión>`
(`.github/workflows/release-cli.yml`).
Antes de pushear el tag, escribí la entrada de la versión en `CHANGELOG.md` (`test/changelog.test.ts`
falla si falta) y copiala al GitHub Release.

### Contrato de hooks de Claude Code

Verificado con Claude Code 2.1.308 en un repo real:

- **`tool_response` de una tool MCP** en `PostToolUse` es el array `content` del
  resultado, no un objeto. sdlc-mcp serializa su respuesta (`{ ok, data }`) en un
  bloque `text`. El evento real está en `test/fixtures/post-tool-use-claim-story.json`.
- **PostToolUse no se dispara** cuando la tool devuelve `isError: true`, que es lo que
  el server marca en cualquier `{ ok: false }`. Igual el gate revisa `ok`: un rechazo
  nunca abre el gate.
- **Bloqueo**: en `PreToolUse`, sólo `exit 2` bloquea. El deny normal sale por stdout
  (`permissionDecision: "deny"`) con exit 0. Si el script tira una excepción sin
  capturar o falta `node`, el `|| exit 2` del comando del hook bloquea igual (ver
  `src/hooks.ts`).

### Catálogo local

```
~/.@nigav-sdlc-mcp/              0700
  catalog/                       0700
    current                      digest del último sync exitoso
    {hex del digest}/            0700
      manifest.json              el del server + synced_at
      .verified                  {schema: sdlc.catalog-verified/v1, digest, verified_at, files: [{path, sha256}]}
      roles/… skills/… templates/…
```

Una descarga se verifica completa antes de escribir, se arma en una carpeta temporal y se
mueve con un rename; `current` y `.verified` también se escriben con archivo temporal +
rename. Un `current`, `manifest.json` o `.verified` que no tiene la forma esperada es
"no hay catálogo": no se declara nada y el server manda el contenido completo.
`localCatalogClaim()` (`src/catalog/store.ts`) devuelve lo que se declara: el digest y los
sha256 de `.verified` cuyos archivos no cambiaron después de verificarse.

El hook `SessionStart` (`sdlc-gate.mjs session-start`) sincroniza y, después de verificar,
declara el catálogo de la sesión con `PUT /catalog/claim` `{digest, have}` (como mucho 500
sha; historia #131). El server lo guarda en memoria por usuario durante 24 h y lo usa en las
llamadas MCP que no traen `catalog`. Si el claim falla (sin red, server viejo, timeout de
5 s) avisa por `systemMessage` y la sesión sigue: el server manda el contenido completo.

Hasta la #131 la declaración la hacía un `PreToolUse` `mcp__sdlc__.*` (`pre-sdlc`) que
reescribía el input de cada tool con `updatedInput`. Auto mode de Claude Code rechaza una
llamada cuyo input cambió un hook después de revisarla, así que se retiró: `init` ya no lo
instala y lo quita de un settings viejo, `doctor` avisa si sigue instalado,
`uninstall --only catalog` también lo quita, y el bundle trata el modo `pre-sdlc` como un
no-op (sale con 0 sin imprimir nada).

### Sesión

`login` usa OAuth 2.1 + PKCE contra el authorization server de sdlc-mcp, con redirect a un
servidor loopback efímero en `127.0.0.1` (se registra un cliente por login, porque el
AS exige `redirect_uri` exacto). La credencial queda en
`~/.config/sdlc/credentials.json` (o `$XDG_CONFIG_HOME/sdlc/`), 0600 en un directorio
0700, fuera de cualquier repo y separada por server.

`getAccessToken()` es lo que usan el CLI y el gate: renueva el access token vencido con
el refresh token bajo un lock de archivo, porque el server rota el refresh token en
cada uso y dos hooks concurrentes lo quemarían. Si no hay sesión o la renovación falla,
tira `LoginRequiredError` con el mensaje que pide correr `sdlc login`.
