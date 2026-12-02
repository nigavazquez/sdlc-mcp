---
repo: https://github.com/nigavazquez/sdlc-mcp
repro: 'grep -q "nigav.net/en/projects/sdlc-mcp" README.md'
---

# README: enlazar la landing de sdlc-mcp en nigav.net

## Qué pasa

El README no enlaza a la landing del proyecto en nigav.net. Quien llega al repo no encuentra la página que explica el producto con capturas y el "Get started".

## Cómo lo sé

`grep -q "nigav.net/en/projects/sdlc-mcp" README.md` sale con código 1: no hay ningún link a nigav.net en el repo.

## Qué cambio

- `README.md`: una línea **Sitio** en la lista de licencia e instalación, con el link a https://nigav.net/en/projects/sdlc-mcp.
- El Website del repo en GitHub ya apunta a la misma URL (cambiado fuera del código).

## Cómo se verifica

- El repro pasa (`grep` sale con 0).
- El link responde 200 y muestra la landing de sdlc-mcp.
