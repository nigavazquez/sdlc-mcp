<!-- sdlc:begin -->
## Flujo SDLC

Este repo tiene el SDLC obligatorio activado (workspace `sdlc-mcp`). Un gate en los hooks de Claude Code
deniega ediciones y commits que no pertenezcan a una historia reclamada.

1. Al empezar la sesión corré `sdlc doctor`.
2. No se trabaja en la branch default: creá una branch, o un worktree en `.claude/worktrees/{slug}` para trabajo en paralelo.
3. Antes de editar, reclamá la historia con `claim_story`: el gate guarda el lease de la sesión.
4. Cada `git commit`/`git push` se valida contra el server y queda registrado.
5. Si el gate deniega, el mensaje dice el próximo paso. `sdlc bypass` es sólo para personas, desde una terminal.

Precedencia: las instrucciones del repo (este archivo, `AGENTS.md`) mandan sobre las del catálogo; los controles del gate se cumplen igual.

No requieren historia: `CLAUDE.md`, `AGENTS.md`, `docs/**/*.md`, `.claude/skills/**`, `.claude/commands/**`, `.claude/agents/**`.
No se editan (sólo los cambia `sdlc init`): `.claude/settings*.json`, `.claude/hooks/sdlc-gate.mjs`, `.claude/sdlc/`, `.mcp.json`.
<!-- sdlc:end -->
