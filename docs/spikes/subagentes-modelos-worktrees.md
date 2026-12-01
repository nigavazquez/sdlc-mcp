# Spike #153: subagentes, modelos y worktrees en Claude Code

Historia #153 del flow `menos-tokens-modelo-por-fase`. Resuelve qué campos de frontmatter
de subagentes y skills de Claude Code funcionan, y cómo se comporta el lease del gate
(`claim_story`) cuando el developer corre en un subagente con `isolation: worktree`.

## Entorno probado

- Claude Code **2.1.326** (`claude -p`, headless), macOS (Darwin 25.6.0), 2026-12-01.
- Repo de prueba en el scratchpad (`git init` + `.claude/agents/` + `.claude/skills/`), sin
  tocar los `settings*.json`, los hooks, el directorio `sdlc` de `.claude/` ni `.mcp.json` del repo.
- **Versión mínima: no se hizo bisect.** Todo se verificó en 2.1.326; esa es la única versión
  confirmada. Hay que tomarla como mínima hasta que alguien pruebe una anterior.

## 1. Frontmatter de subagentes y skills (AC1)

| Campo                              | Dónde     | Resultado en 2.1.326                                                                                                                                                                                              |
| ---------------------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model: haiku`                     | subagente | **Funciona.** El subagente se identificó como `claude-haiku-5-5` mientras la sesión padre corría en `claude-opus-5-5`.                                                                                            |
| `tools: Read, Glob`                | subagente | **Funciona.** El subagente listó sólo `Read` y `Glob`.                                                                                                                                                            |
| `disallowedTools: Bash`            | subagente | **Funciona** (sin `Bash` en su lista). Se probó junto con `tools`, así que no queda aislado qué aporta por sí solo; para recortar usá `tools` (lista cerrada) y `disallowedTools` para restar de lo heredado.     |
| `effort: low`                      | subagente | **Aceptado** (el frontmatter no da error y el agente corre). **No se pudo observar** que cambie el razonamiento: el modelo no puede inspeccionarlo y no se midieron tokens. Queda sin verificar el efecto.         |
| `isolation: worktree`              | subagente | **Funciona.** `pwd` y `git rev-parse --show-toplevel` dieron `<repo>/.claude/worktrees/agent-<id>`, branch `worktree-agent-<id>`; el repo principal quedó en `main`.                                               |
| `model: haiku`                     | skill     | **Funciona.** Con la skill inline, el modelo de la sesión pasó a `claude-haiku-5-5` mientras se aplicaba la skill.                                                                                                 |
| `context: fork` (+ `model: haiku`) | skill     | **Funciona.** La skill corrió en un contexto aparte con `claude-haiku-5-5`; no vio un mensaje del padre (`BANANA-77`) ni historial previo. Sólo devuelve el resultado.                                              |

Nota de método: el modo auto rechazó un primer intento con `--permission-mode bypassPermissions`;
no se forzó. Las pruebas se rehicieron con `--allowedTools`.

## 2. Lease de `claim_story` en un subagente con `isolation: worktree` (AC2)

Evidencia propia: el developer de esta historia **es** un subagente con `isolation: worktree`
(cwd `.claude/worktrees/agent-af81ce515ba4dbd86`, branch inicial `worktree-agent-...`, luego
`spike/subagentes-modelos-153`).

1. Verificado `pwd` y `git rev-parse --show-toplevel`: ambos apuntan a ese worktree, no al checkout principal.
2. `claim_story` con `developer_id` = `user_id` autenticado (`whoami`) devolvió `gate_lease`
   (con `lease_id`, vence a los 7 días). Con `developer_id: "claude"` el server rechaza:
   `developer_id must match the authenticated userId`. Hay que pasar el `user_id` de `whoami`.
3. **El lease quedó en el árbol del worktree del subagente** (el hook mira el cwd de la sesión).
   Prueba indirecta: después del claim, un `Write` de un archivo de código en
   `packages/` dentro del worktree **no fue denegado** (se borró enseguida; `git status` limpio).
   El subagente **puede editar**. No se leyó el archivo del lease: un `Bash` que mencionaba
   el directorio `sdlc` de `.claude/` fue denegado por el gate ("toca archivos protegidos del SDLC"),
   y no se forzó.
4. No hizo falta el plan B (`EnterWorktree`), porque el lease quedó donde hace falta.

Sin probar: que el lease **no** se vea desde otro árbol (por ejemplo el checkout principal),
porque no se podía leer el lease ni reclamar otra historia real sin dejar basura.

Observación lateral: el gate no vigila redirecciones de `Bash` (`echo >> archivo` creó un archivo
sin denial en la misma sesión, ya con lease); la protección real recae en `Edit`/`Write` y en
`git commit`. Además, el gate deniega cualquier `Bash` cuyo texto nombre los paths protegidos,
aunque sea dentro de un heredoc de documentación.

## 3. Dos subagentes en paralelo (AC3)

**Probado de forma observacional.** No hubo una prueba armada ex profeso (eso exigía flows de
prueba), pero el flow corrió tres historias en paralelo y se observó:

- 4 worktrees `agent-*` simultáneos (`git worktree list`), cada uno con su branch
  (`spike/subagentes-modelos-153`, `feat/token-usage-154`, `feat/sin-backlog-draft-155`,
  `feat/skills-have-160`), sin colisión de branches.
- Commits validados por el gate en las historias 153, 154 y 155.
- 3 `story.claimed` del flow en ~1 s (21:02:49-50), con claims a ~0,5 s entre sí, sin denials ni
  pisada de leases **reportados por los subagentes**. Nadie verificó de primera mano que los
  leases no se pisaron: es el relato de los subagentes, no una inspección de los leases.
- Conflictos observados: `gh pr checkout` falla si la branch ya está checkouteada en otro
  worktree (le pasó a los dos QA, que resolvieron con detached HEAD). No se observaron otros.
- Riesgos a vigilar: el stash y `.git` son compartidos entre worktrees (no usar `git stash`
  pelado) y los claims deben usar el `user_id` de `whoami`.

Pendiente: no se probó el lease cruzado entre árboles (que el lease de un worktree no valga en
otro), no se inspeccionaron los leases de los otros subagentes, y la 160 no tenía commits al
momento de la observación. Un test dirigido (dos claims simultáneos en un flow descartable,
intentando editar desde el árbol equivocado) sigue sin hacerse.

## 4. Open question de QA: ¿worktree nuevo sobre la branch del PR o el mismo del dev? (AC4)

**Recomendación: worktree nuevo sobre la branch del PR** (fetch y checkout de la branch o del
SHA del PR en un `isolation: worktree`), no reusar el del dev.

- **Independencia:** QA valida lo que está pusheado, no el estado local del dev (archivos sin
  commitear, `node_modules` o build residuales). Es lo que va a ver el merge.
- **Lease propio:** QA no es el dev; con un árbol propio trabaja con su sesión sin pisar el
  lease del dev (el lease es por árbol).
- **Paralelismo:** si el dev sigue en su worktree corrigiendo, QA no lo bloquea.
- **Costo:** instalar dependencias de nuevo. Se mitiga con el store de pnpm (hardlinks).
- **Limitación:** una branch no puede estar en dos worktrees a la vez. Por eso QA usa
  detached HEAD sobre el SHA del PR (les pasó a los dos QA); alternativa: que el dev libere la branch.

## Qué queda sin probar

- Versión mínima de Claude Code (sólo 2.1.326).
- Efecto observable de `effort`.
- Lease cruzado entre árboles y verificación directa de que los leases no se pisan (el paralelo
  sólo se observó y se reportó por los subagentes, no se provocó ni se inspeccionó).
- Plan B con `EnterWorktree` (no hizo falta).
