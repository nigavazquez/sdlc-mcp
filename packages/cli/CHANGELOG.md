# Changelog de @nigav/sdlc

## Sin publicar

### Nuevo

- **`sdlc server workspaces merge`**: une workspaces de una instancia (`--from A,B --into C`, `--copy-members`, `--dry-run`, `--yes`). Muestra el plan, pide escribir el nombre del destino, hace un backup y lo verifica antes de frenar nada, frena el server, corre la unión con la imagen y lo vuelve a levantar siempre; si no queda sano, dice con qué comando levantarlo (sale 3). Al final muestra la ruta del backup y cómo volver atrás: respaldo previo, restauración en una transacción que sólo confirma si el volcado trae su marca de cierre de `pg_dump`, y cómo cerrar el `psql` que queda abierto si se corta con Ctrl+C. El bloque no toca la config, espera el healthcheck del server (no depende del puerto) y comprueba el resultado con `workspaces.merged_into` de los orígenes. Pide server 0.3.0 o mayor (#633).
- `sdlc doctor` marca el repo cuyo workspace se unió a otro y nombra el destino (`workspace unido`). `sdlc init` avisa si el repo apunta a un workspace unido, y frena si se lo piden con `--workspace`. `sdlc server doctor` no chequea los workspaces unidos (#633).

- **Modo e identidad del repo fuera del árbol de trabajo**: `sdlc init --git-hook <modo>` escribe `<git dir común>/sdlc/mode` (`off`, `observe` o `enforce`) y `<git dir común>/sdlc/repo` (`host/owner/repo` del origin). El hook de git y el harness leen el modo de ahí: un checkout, stash o reset de la config versionada ya no lo baja, ni en otros worktrees. `git_hook` de la config queda como pedido de instalación. Con el hook instalado, un archivo faltante o ilegible vale `enforce` para el hook; el harness, en cambio, sólo confía en el hook si el archivo existe y el hook es de esta versión (lleva la marca `modo en sdlc/mode`): un clon que trajo el harness nuevo sin correr `sdlc init` sigue con el chequeo de lease del harness. En una sesión de agente, si el origin no coincide con `sdlc/repo` el hook niega (`repo_mismatch`) en cualquier modo, y en `enforce` el harness niega `git remote set-url|add|rename|remove`, `git config remote.*.url` y `url.*.insteadOf`. Bajar el modo, `init --git-hook off` y `uninstall` piden una terminal (subir no); el harness deja correr al agente sólo una lista de subcomandos del CLI (`doctor`, `gate status|repros|report`, `eval`, `catalog`, `login`, `server doctor`, `--version`) vía `sdlc`, `npx`, `pnpm dlx`, `yarn dlx`, `bunx`, `npm exec` o `node`: `init`, `uninstall`, el bypass, un subcomando dinámico o desconocido y las opciones antes del subcomando se niegan (también para un CLI publicado antes de este cambio); en una sesión de agente `init` no cambia la URL del server ni la identidad de `sdlc/repo`; el propio CLI niega bajar el modo, `--git-hook off` y `uninstall` completo dentro de una sesión de agente (`SDLC_AGENT` o un ancestro agente), también con TTY: se corren desde una terminal fuera de Claude Code; `init` compara el modo ya resuelto, que con un git viejo baja a off, contra el vigente. `gate status` y `doctor` muestran el modo local, el del workspace (no disponible fuera de un commit) y el efectivo, y avisan si el archivo difiere de la config. Un repo ya instalado recibe el archivo en el próximo `sdlc init` (lo toma del `git_hook` de la config); hasta entonces sigue corriendo el bundle viejo.
- `sdlc uninstall` borra también `.git/sdlc/mode` y `.git/sdlc/repo`. El guard del CLI del harness usa listas de permitidos: los subcomandos del CLI que el agente puede correr y, si la línea menciona el CLI, un conjunto conocido de comandos (lecturas seguras, consumidores seguros de un pipe, package scripts, navegación). Con cualquier otro comando cuenta el texto de toda la línea y niega el verbo prohibido o la sintaxis dinámica; lo que recibe un consumidor no seguro se niega sin buscar el verbo. Una línea que menciona el CLI, escribe un archivo (`>`, `tee`, `sort -o`, `sed -i`, `cp`, `mv`…) y corre un package script o el CLI también se niega, porque lo escrito puede ser lo que se ejecuta. Falsos positivos conocidos del guard, por clase:
  - Texto que nombra el CLI: `echo init sdlc`, `echo Init SDLC`, `echo ${X:-sdlc}`, `pnpm --filter ${PKG:-@nigav/sdlc} test`, `pnpm --filter @nigav/sdlc test 2>&1 | tee x.log | grep init` (se evita separando en dos comandos).
  - Palabra dinámica o que no se resuelve en el mismo comando que el CLI o seguida de un verbo exacto: `pnpm --filter @nigav/sdlc test -- $FILE`, `$PM init`, `$NPM init -y`, `${PNPM:-pnpm} run init`, `git checkout $B -- init`, `find $DIR -name init` (con la ruta completa pasa), un glob o un rango grande sin ruta ni extensión después de una variable.
  - Línea con una superficie de evaluación (`eval`, `alias`, `trap`, `emulate`, `${(e)X}`, `prompt_subst`, `print -P`, `PS4=`, una función, `source`, `<(…)`, `-c` de un programa que no es de los inofensivos) y un string que nombra el CLI y el verbo (`git commit -m "<(sdlc init)"`), o un string que guarda `$(…)` con ambos (`X='$(sdlc init)'`).
  - Rasgos exóticos de zsh que el gate no modela y niega: cualquier `${(e)…}` (`(Le)`, `(%e)`), una `(Q)` anidada dentro de otra expansión (fuera de comillas simples y heredocs citados), y un `(` en posición de argumento (grupo de glob: `sdlc (i)nit`, `(#i)INIT`), que el lector toma como parte de la palabra, dinámica y sin resolver. Un string con `$(…)` (o con backticks si la línea tiene `-c`, `alias` o `config`) que nombra el CLI se relee entero como código: `git commit -m "$(date) sdlc init"` se niega. Los `!` de alias de git y `os.system` sin `$(` quedan como residuo. El cuerpo de ese `(…)` se lee siempre como comandos (zsh lo ejecuta en `=(…)` y en `repeat N (…)`), así que `ls (a|b) (c|d)` se niega si la línea nombra el CLI o tiene una palabra dinámica (dentro de `[[ … ]]`, `== (a|b)` y `=~ ^(a|b)`, el `(` no cuenta). Un comando cuya primera palabra no es una variable sola pero puede ser el CLI (`${X}dlc`, `$(which node)`) se trata como el CLI: `$(which node) script.js`, `$(command -v node) x.js` y `x=$(which node); $x script.js` se niegan (no es un uso común). Una palabra con forma de CLI (`${X}dlc`, o una variable con modificador asignada en la línea) después de un envoltorio que el guard no abre (`noglob`, `-`, `builtin exec`, `repeat 1`, `find -exec`…) seguida de una variable sola se niega; una variable con modificador asignada en la línea y usada como comando solo (`${a%q}`) también. Las relecturas (eval, `sh -c`, strings con sustituciones) tienen un presupuesto de bytes (seis veces el largo del comando, con un piso de 32 KB): pasado el tope se niega, no se saltea. Los backticks dentro de `perl -e`, `ruby -e` y `awk` quedan como residuo.
  - Programas de datos (`echo`, `cp`, `mv`, `grep`, `ls`…) no ejecutan sus argumentos: lo dinámico que les sigue no arma el CLI, y `xargs`, `parallel` y `find -exec` con uno de ellos como programa sólo miran el CLI escrito tal cual. Una variable que la línea asigna siempre al mismo literal se lee con su valor (`X=sdlc; V=in; W=it; command ${X} $V$W`), y `env -S` aplica sus escapes (`\_` es un espacio) antes de leer la cadena.
  - Residuo documentado: el gate del harness frena errores de agentes, no a un atacante decidido; el hook de git y el server validan igual. Se niega cuando el CLI y el verbo aparecen escritos, aun con ofuscación simple (comillas, backslash, `$'…'`, llaves literales, wrappers comunes, `sh -c` o `eval` con texto literal, subshells, pipes y listas). Queda fuera lo que arma el nombre o el verbo al ejecutar: variables (también con valor literal en casos raros), sustituciones que generan letras, globs y qualifiers, escapes raros de `env -S`, `prompt_subst`, `${(e)}`, wrappers raros, otros intérpretes y alias.
  - Otros: `xargs sdlc doctor < f` (xargs recibe entrada y no es un consumidor seguro), `sdlc gate` sin subcomando, más de 32 envoltorios apilados, comandos de más de 64 KB (los archivos grandes se escriben con Write, no con heredoc).
- `sdlc eval --effort low|medium|high|xhigh|max` pasa el esfuerzo a `claude -p` y lo muestra en el resumen. Nuevas configs `evals/config.claude-5-5.yaml` y `evals/config.claude-5-6.yaml` con los modelos fijados; el loader de casos ignora `config.*.yaml`.

### Arreglos

- `sdlc server` acepta en `sdlc.config.yaml` los workspaces escritos como mapping en una línea (`- { id: demo, name: Demo }`): antes el chequeo liviano decía que no tenían `id` (#677).

## 0.2.1 — 2026-12-15

### Nuevo

- Con `git_hook: enforce` y el hook de git instalado, el hook del harness deja que el hook de git decida los commits y se concentra en proteger esa capa. Niega que el agente desactive o redirija el hook de git (`core.hooksPath`, `-c`, `GIT_DIR` y similares) y que escriba dentro de `.git/`. El chequeo de push y la puerta de release siguen como antes (#548).

### Arreglos

- `sdlc agent run opencode` ignora binarios de `opencode` plantados dentro del repo, compara rutas por realpath, reenvía SIGTERM/SIGHUP al proceso hijo y no le pasa las variables `npm_*` (#561, #571).

## 0.2.0 — 2026-12-15

### Nuevo

- **Evals** (`sdlc eval`): corre los casos `sdlc.eval/v1` de `evals/` contra un server en memoria, con adaptadores para Claude Code y opencode. Incluye verificador de corridas, `--report` para registrar resultados en el server, `sdlc eval new --from-flow` para armar un caso desde un flow y variables `{{run}}`/`{{story_id}}` en el setup (#422, #423, #424, #425, #426).
- **`sdlc server eval-token create|revoke`**: token de reporte con un único scope, para el CI (#424).
- **Hook de git `reference-transaction`**: `sdlc init --git-hook observe|enforce` y `--agent`, `sdlc gate ref-check` y chequeos del hook en `doctor`. Valida contra el server los cambios de refs que hace un agente aunque salteen los hooks de Claude Code (#546, #547).
- **`sdlc agent run opencode`**: opencode como segundo agente soportado (#550).
- **`sdlc gate status`**: muestra el lease vigente de la sesión y el próximo paso (#467).
- **`sdlc gate repros`**: suite de evasiones conocidas del gate; con `--enforce` mide el gate y el hook de git juntos (#544).
- **Puertas del gate** (`process.gate`): rutas protegidas, bloqueo del test del repro en flows de fix (`lock_repro_tests`) y puerta de release para `git push` de tags y `gh release` (#427, #428, #429, #431).
- **Notion**: `sdlc server credentials notion` y chequeos de Notion en `doctor` (#457, #537).
- El gate registra qué regla y qué segmento disparó cada bloqueo por texto (#543).
- `doctor` avisa `by_repo` sin repo, lo compara con la identidad del server y resume la salud del review del último día (#472).

### Arreglos

- Gate: el hook de git no confía en `GIT_DIR`, `GIT_COMMON_DIR` ni en el toplevel que elige quien corre git (#546).
- Gate: `git push -C` hacia otro repo con lista blanca de opciones; un push sin remote cae al cwd (#466).
- Gate: re-claim de una historia `in_review` sin QA, rama `qa_passed` del claim e id de historia legible en el lease (#467).
- `doctor`: un paso previo que falla ya no oculta los chequeos de ramas protegidas ni de puertas del gate (#450).
- Instalación atómica del hook de git; los wrappers no rompen el commit si el hook destino falta (#547).
- `sdlc eval`: maneja SIGINT/SIGTERM, corta por `max_tokens` en vivo y selecciona casos desde un subdirectorio (#423, #564).
- Notion: mensaje para el 401 y prompter con `--token-stdin` (#537).
