---
repo: https://github.com/nigavazquez/sdlc-mcp
repro: 'pnpm --filter @nigav/sdlc exec vitest run test/gate-command-dir.test.ts'
---

# Fix: el gate evalúa la branch del repo donde corre el comando, no la del checkout de la sesión

## Qué pasa

Con la sesión abierta en un repo A parado en `main`, un `git commit` que apunta a otro
directorio (`git -C DIR commit` o `cd DIR && git commit`) se evalúa
contra A y se deniega con "no se trabaja sobre la branch default (main) del checkout
principal", aunque el directorio de destino sea un worktree de otro repo, en su propia
branch y con su historia reclamada. Esperado: el gate mira el árbol donde corre el comando.

## Cómo lo sé

Issue #252, observado en vivo: sesión en un repo con `main` en el checkout principal; el
commit en un worktree de sdlc-mcp fue rechazado igual con `cd WT && git commit` y con
`git -C WT commit`. Causa en `packages/cli/src/gate/decide.ts` (`decideBash`): resuelve el
árbol con `gitTree(cwd)`, el cwd de la sesión, y nunca mira el directorio que el comando
cambia. El repro es el test de regresión `test/gate-command-dir.test.ts`, que se agrega
con esta nota y falla contra el gate actual (el módulo que resuelve el directorio del
comando no existe y los casos de `-C`/`cd` se deniegan por la branch de la sesión).

## Qué cambio

- Nuevo `packages/cli/src/gate/command-dir.ts`, con lista blanca. El comando se resuelve a
  otro directorio sólo si todos sus tramos, separados únicamente por `&&`, son exactamente
  `cd RUTA` y el último es `git [-C RUTA]… commit|push`. Las rutas tienen que ser literales
  simples (`^[A-Za-z0-9._/@+,=-]+$`: sin comillas, `\`, `~`, `$`, globs ni espacios). El
  `cd` es lógico, así que además exige ruta absoluta o `./…`, sin ningún `..` (un relativo
  sin `./` pasaría por CDPATH) y que exista; el `-C` es físico, y acepta `..`, que se
  resuelve siguiendo los symlinks.
- El comando se tokeniza como el shell: palabras des-escapadas y des-comilladas (así `G\IT_DIR`
  y `'GIT_'DIR` cuentan como `GIT_DIR`), cuerpos de heredoc aparte y `$(…)`/backticks como
  sub-comandos. Las reglas miran sólo palabras en posición de comando u opción de git; nunca
  el valor de `-m`/`-F`, un string entre comillas ni un heredoc. Un `$(cat <<'EOF' …)` dentro
  de un `-m` pasa; un `$(…)` o backtick fuera de un mensaje, o con un commit adentro, es
  unresolved.
- Lo que no entra en la lista blanca va al fallback: se evalúa el cwd de la sesión y además cada
  `cd`/`pushd`/`-C` con una ruta absoluta simple, existente y sin `..`. Es unresolved (el gate
  niega, no cae al cwd: desde un worktree con lease era allow y el commit podía caer en main)
  si hay: `--git-dir`, `--work-tree`, `-c core.worktree|core.bare`, una asignación `GIT_*`
  (inline o con `env`/`export`/`declare`/`typeset`), una opción de un comando prefijo,
  `chdir`/`popd`/`eval`/`source`/`alias`/una función como comando, o un `cd`/`pushd`/`-C` con
  `~`, `$`, comillas, globs, ruta relativa, `..` o inexistente (un `-C` relativo sólo vale sin
  ningún `cd` en el comando). Un comando que no es git y menciona commit/push (`bash -c`,
  `xargs`) también.
- La identidad del repo es dev+ino del `.git` común (`sameRepo` en `gate/git.ts`) y las rutas se
  canonicalizan con `realpathSync.native`: en macOS (FS case-insensitive) otra capitalización de
  la ruta del proyecto es el mismo repo y no se puede usar para escapar del gate. No hay
  detección de funciones definidas en el perfil de la persona.
- `decideBash` evalúa cada destino contra el árbol de su directorio: otro repo sigue siendo
  "no es asunto de este gate" (paso 4); mismo repo valida branch y raíz del lease del
  árbol destino. Con varios destinos, un deny gana sobre un needs_lease y éste sobre allow.
- Fuera de alcance: el falso positivo de archivos protegidos por texto del comando (la otra
  parte de la issue) queda para otra historia.
- Límites conocidos, anteriores a este cambio y no arreglados acá: con la sesión en otro
  repo hay caídas al cwd; commit/push se detecta por texto literal; los alias de git y
  `cherry-pick`/`merge`/`rebase` no se reconocen como commits; con varios worktrees del mismo
  repo como destino sólo se valida el lease del primero (`needs_lease` devuelve uno).
- Límites conocidos más, también previos: los alias de git sin la palabra commit (`git ci`) y
  la ofuscación (`com\\mit`) no se detectan como commits. Una barra invertida al final de
  línea se resuelve como el shell (continuación).
- Descartado: cargar la config del gate del otro repo. Un commit en otro repo lo cubre el
  gate de esa sesión; acá se mantiene el paso 4 existente.

## Cómo se verifica

`pnpm --filter @nigav/sdlc exec vitest run test/gate-command-dir.test.ts` (rojo antes, verde
después), más la suite del CLI (`pnpm --filter @nigav/sdlc test`), `typecheck` y `lint`.
