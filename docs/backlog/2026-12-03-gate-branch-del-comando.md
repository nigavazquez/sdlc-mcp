---
repo: https://github.com/nigavazquez/sdlc-mcp
repro: 'pnpm --filter @nigav/sdlc exec vitest run test/gate-command-dir.test.ts'
---

# Fix: el gate evalúa el árbol de `git -C <ruta absoluta> commit|push`, no el cwd de la sesión

## Qué pasa

Con la sesión abierta en un repo A parado en `main`, un `git -C DIR commit` hacia un
worktree de otro repo (o de un worktree propio con su historia reclamada) se evalúa contra A
y se deniega con "no se trabaja sobre la branch default (main) del checkout principal".
Esperado: el gate mira el árbol donde corre el comando.

## Cómo lo sé

Issue #252, observado en vivo (sesión en `main`, commit en un worktree rechazado igual con
`git -C WT commit`). Causa en `packages/cli/src/gate/decide.ts` (`decideBash`): resuelve el
árbol con `gitTree(cwd)`, el cwd de la sesión. El repro es `test/gate-command-dir.test.ts`,
que falla contra el gate actual (los casos de `-C` se deniegan por la branch de la sesión).

## Qué cambio (alcance mínimo)

Ocho vueltas de QA intentando que el gate entienda comandos de shell arbitrarios (`cd`
encadenados, tokenizador, etc.) siempre encontraron otra evasión. Se recortó a una sola
forma, aceptada exacta o no aceptada:

```
git -C <ABS> commit|push [args…]
```

- `git` literal como primera palabra, sin asignaciones, `env` ni `\`.
- Enseguida `-C` y una ruta absoluta `^/[A-Za-z0-9._/@+,=-]+$`, sin componentes `.`, `..` ni
  vacíos, existente y directorio; se resuelve con `fs.realpathSync.native`. Ninguna otra
  opción de git antes del subcomando.
- Subcomando literal `commit` o `push`.
- Args: palabras `^[A-Za-z0-9._/@+,=:-]+$`; el valor de `-m`/`--message` entre comillas
  simples (sin `'`) o dobles (sin `$`, backtick, `\` ni `"`); `-F <ruta con ese charset>`; o la
  forma heredoc exacta `-m "$(cat <<'EOF'` + cuerpo + línea `EOF` + `)"` como final del
  comando. El cuerpo no puede tener una línea `EOF` antes de la final ni ningún `(`, `)`,
  backtick, `$`, `\` o `"` (bash 3.2 de macOS cierra el `$(…)` en un `)"` del cuerpo y
  ejecuta lo que sigue). Un mensaje como `feat(cli): …` en heredoc deja de usar la excepción
  y se decide por el cwd; con `-m "…"` sin esos caracteres sigue valiendo.
- El destino de `-C` no puede tener ningún componente que empiece con `.git` (ni antes ni
  después de resolver symlinks) ni estar dentro de un git dir (`git rev-parse
  --is-inside-git-dir`): `<repo>/.git`, `.git/worktrees/x`, `.git/hooks` y `.git/refs` caen al
  cwd. Un worktree en `.claude/worktrees/<x>` sigue valiendo.
- Para `push`, los args no pueden empezar con `/`, `.` ni `~`, ni contener `:` ni `.git`, ni
  llevar `-m`, y las únicas opciones son `-u`, `--set-upstream`, `--force-with-lease`, `--tags`
  y `--dry-run` (otra que empiece con `-`, como `--repo=`, `--receive-pack=` o `--exec=`, cae al
  cwd). Hacia otro repo, el remote (primer arg sin `-`) tiene que estar configurado como `remote.<r>` en
  ese repo, con todos sus `url` y `pushurl` de red (no `file:`, rutas ni nombres), y el repo no
  puede tener ningún `url.*.insteadOf` ni `pushInsteadOf`; si no (ruta, URL suelta, `<nombre>.git`,
  symlink, remote sin configurar, push que no nombra el remote, falla de git), cae al cwd. Si falla el stat con el que `sameRepo` compara los repos,
  se decide por el cwd en vez de allow.
- Sin `;`, `&`, `|`, `<`, `>`, `(`, `)`, `{`, `}`, `#`, saltos de línea, `$`, backticks ni `\`
  fuera del valor del mensaje.

Con esa forma, el árbol se resuelve en el destino de `-C`. La identidad del repo es dev:ino del
`.git` común (`sameRepo`, `statSync` con `bigint`): otro repo es "no es asunto de este gate"
(allow); el mismo repo aplica la regla de siempre a ese árbol (checkout principal en la branch
default: deny; worktree: `needs_lease` con su raíz y su branch).

**Todo lo demás se decide por el cwd de la sesión**, igual que en `origin/main`: `cd X &&
git commit`, encadenados, variables, `GIT_DIR`, `--git-dir`, `-c`, rutas relativas o con `~`,
comillas en la ruta, etc. Nunca allow por no entender el comando. `packages/cli/src/gate/**`
queda igual que en main salvo el módulo nuevo `command-dir.ts` y su uso en `decideBash`.

## Límites conocidos

Las evasiones y los falsos positivos de esta nota, de #252, #365 y #466 son casos de la suite
`sdlc gate repros` (`packages/cli/src/repros/cases.ts`), que lista cuáles permite hoy el gate.

- Un remote por ssh a la misma máquina con otro nombre que `localhost`, `127.*`, `::1` o el hostname (un alias de
  `~/.ssh/config`, un nombre de LAN) cuenta como URL de red y pasa. Los cuatro primeros se tratan como locales
  desde la historia #548.
- El remote del otro repo se lee al evaluar el comando: un remote o un symlink cambiado entre
  el hook y la ejecución (carrera) no se detecta.

### Actualización (historia #548, épica #542): con `git_hook: enforce` el gate ya no lee `commit` por texto

Con `git_hook: enforce` en `.claude/sdlc/config.json` y el hook de git instalado, todo lo de esta nota que
depende de leer `commit` en el texto (la excepción `git -C`, `cd`, `GIT_DIR`, alias, variables, `g\it`, el
heredoc de bash 3.2) deja de ser un hueco del gate: el árbol y la rama los ve el hook de git sobre la
actualización de refs, y el comando se lee con un tokenizador (`shell-scan.ts`, `git-guard.ts`), no con una
regex. El gate niega desactivar o redirigir el hook (`-c core.hooksPath`, `--config-env`, `GIT_CONFIG_*`,
`GIT_DIR`, `GIT_COMMON_DIR`, `GIT_NAMESPACE`, `GIT_WORK_TREE`, `--git-dir`, `--work-tree`) y escribir bajo
`.git/`. **El `push` conserva esta nota entera** (la forma exacta de `git -C <ruta> push`, lease y rama): un push a
un remote que no es local no pasa por el hook de este repo. Con `off`, `observe`, sin la clave o sin el hook
instalado, rige lo que sigue (rollback). Un falso positivo que queda: un comando que nombra `.mcp.json` o
`.claude/sdlc` en su texto se niega aunque no las toque (las rutas protegidas se leen como hoy).

### Previos a este cambio, no arreglados acá

- Desde un worktree con lease, `cd`, `--git-dir`, `GIT_DIR` o un alias de git pueden commitear
  en otro árbol del mismo repo: el gate sólo mira el cwd.
- Falso positivo de rutas protegidas: un comando que nombra `.mcp.json` o `.claude/sdlc` en su
  texto (por ejemplo en un mensaje) se deniega aunque no las toque.
- Commit/push se detecta por texto (`git … commit|push`): `c=git; $c commit`, `g\it` o alias
  sin la palabra no se reconocen.
- Recomendación para agentes: trabajar con el cwd en su propio worktree; así todas las formas
  se evalúan correctamente sin depender de `-C`.

## Cómo se verifica

`pnpm --filter @nigav/sdlc exec vitest run test/gate-command-dir.test.ts` (positivos y
negativos), más la suite del CLI, `typecheck` y `lint`.
