---
id: skill-release-approval
version: 0.1.0
description: "Antes de crear un tag de release en un repo con release configurado: pedir la aprobación con request_release_approval, mostrarle el link a la persona y no abrirlo nunca."
---

# Skill: Aprobación de release

Si el repo tiene `process.gate.by_repo[repo].release`, los tags que coinciden con `release.tag_patterns` (por ejemplo `cli-v*`) necesitan la aprobación de una persona con alguno de los `approver_roles` del repo (por defecto `tech-lead`; opcionalmente `release-manager`).

Qué hacés:

1. Averiguá el commit del release: `git rev-parse HEAD` (o `git rev-parse <tag>^{commit}` si el tag ya existe). Tiene que ser el sha completo, de 40 caracteres.
2. Llamá a `request_release_approval({ workspace, repo, tag, commit_sha, notes })`. En `notes` mandá el `git log` desde el release anterior (hasta 4000 caracteres) para que quien aprueba vea qué sale.
3. Mostrale a la persona el link de `data.approval.url`, el rol que tiene que aprobar y el vencimiento. El link vence a los 7 días y sirve una sola vez.
4. **No abras el link.** Aprobar es una sesión web de la persona: la página le pide tipear el tag.

Si la tool rechaza el pedido, leé el motivo: el tag no coincide con ningún patrón del repo, el repo no tiene `release` configurado, o el commit no tiene 40 caracteres hexadecimales.

Si el tag se mueve a otro commit después de aprobado, la aprobación deja de valer: pedí una nueva.
