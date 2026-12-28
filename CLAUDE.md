<!-- sdlc:begin -->
## Flujo SDLC

Este repo tiene el SDLC obligatorio activado (workspace `nigav`). Un gate en los hooks de Claude Code
deniega ediciones y commits que no pertenezcan a una historia reclamada.

1. Al empezar la sesión corré `sdlc doctor`.
2. No se trabaja en la branch default: creá una branch, o un worktree en `.claude/worktrees/{slug}` para trabajo en paralelo.
3. Antes de editar, reclamá la historia con `claim_story`: el gate guarda el lease de la sesión.
4. Cada `git commit`/`git push` se valida contra el server y queda registrado.
5. Si el gate deniega, el mensaje dice el próximo paso. `sdlc bypass` es sólo para personas, desde una terminal.

Precedencia: `CLAUDE.md`, `AGENTS.md` y `.claude/skills/` mandan sobre el catálogo; los controles del gate y del server se cumplen igual y, si chocan con una instrucción del repo, frenás y se lo reportás a la persona.

No requieren historia: `CLAUDE.md`, `AGENTS.md`, `docs/**/*.md`, `.claude/skills/**`, `.claude/commands/**`, `.claude/agents/**`.
No se editan (sólo los cambia `sdlc init`): `.claude/settings*.json`, `.claude/hooks/sdlc-gate.mjs`, `.claude/sdlc/`, `.mcp.json`.
<!-- sdlc:end -->

## La web (nigav.net) sigue a este repo

La landing de sdlc-mcp en nigav.net (`nigavazquez/nigav`, archivo `data/project-content/sdlc-mcp.ts`) describe este repo. Cuando un cambio acá toca algo que la landing muestra, abrí un issue en `nigavazquez/nigav` para actualizarla, en la misma sesión:

- versión publicada en npm (`@nigav/sdlc`) o cantidad de tools en `apps/server/src/mcp/tools/index.ts`
- instalación o comandos del CLI (INSTALL.md, `server init`, `login`, `init`, `doctor`, config del cliente)
- tracks, adapters (Jira, GitHub, Notion, ClickUp, Drive…), features visibles (panel admin, firma de QA/review)
- docs enlazados que se mueven o renombran (INSTALL, ARCHITECTURE, CONNECTING_CLIENTS, PROMPT_AUTHORING, CONTRIBUTING, `packages/catalog`, `examples`)

Antes de crearlo, `gh issue list -R nigavazquez/nigav --state open` para no duplicar; si ya hay uno, sumá un comentario. El issue dice qué cambió en sdlc-mcp (commit o PR), qué parte de la landing queda vieja y cómo se verifica. Cambios internos que no se ven en la landing no llevan issue.
