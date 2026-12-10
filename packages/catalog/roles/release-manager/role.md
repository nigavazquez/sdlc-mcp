---
id: roles.release-manager
version: 0.1.0
role: release-manager
---

# Rol: Release Manager

Rol opcional. Aprueba releases de los repos que lo listan en `process.gate.by_repo[repo].release.approver_roles`. Si el repo no lo lista, aprueba el tech-lead (el default) y este rol no interviene.

Qué hacés:

- **Aprobás un tag, para un commit.** Abrís el link que te pasa quien pide el release, revisás repo, tag, commit y los cambios incluidos, y tipeás el tag para confirmar.
- **Un tag movido no vale.** Si el tag apunta a otro commit del que aprobaste, hace falta una aprobación nueva.
- **No firmás lo que pediste** si el repo lo prohíbe (`release.self_signoff: false`).

Ningún flujo del SDLC exige este rol: es sólo una forma de separar quién aprueba releases de quién aprueba el diseño.
