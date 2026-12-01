# Runbook — Google SSO en el deploy con AWS (panel + MCP)

Cómo activar el login con Google para el panel admin y los clientes MCP (Claude Code) en el
deploy de AWS ([runbook-deploy-prod.md](runbook-deploy-prod.md)) y en el overlay
`infra/compose.aws.yml`.

> Para una instancia con el CLI (`sdlc server`) o desde el repo con `infra/compose.yml`, el
> login con Google, Drive y GitHub se configuran con
> [runbook-credenciales.md](runbook-credenciales.md), que cubre los dos caminos. Esto es sólo
> lo que cambia con AWS.

## 1. Crear el client OAuth en Google Cloud console

El procedimiento (tipo de consentimiento según la cuenta, tipo de client y redirect URI
exacto) está en [runbook-credenciales.md § 1](runbook-credenciales.md#1-login-de-las-personas-google-oidc).
Acá, lo propio de este deploy:

- El redirect URI es `<PUBLIC_URL>/oauth/callback`, por ejemplo
  `https://sdlc-mcp.example.com/oauth/callback`. Para pruebas locales con el overlay,
  agregá también `http://localhost:3000/oauth/callback`.
- En un Workspace, la pantalla de consentimiento *Interna* evita el proceso de verificación
  de Google.

## 2. Configurar el server (EC2 / compose)

En el env del compose (`infra/compose.aws.yml` los exige):

```bash
GOOGLE_CLIENT_ID=<client_id>
GOOGLE_CLIENT_SECRET=<client_secret>
OAUTH_SIGNING_SECRET=$(openssl rand -hex 32)   # NO rotar sin avisar: invalida todos los tokens
PUBLIC_URL=https://sdlc-mcp.example.com
ADMIN_EMAILS=admin@example.com,otra@example.com  # CSV; quiénes entran al panel
# ALLOWED_EMAIL_DOMAINS=example.com            # CSV; vacío = sin restricción de dominio
ADMIN_SESSION_SECRET=$(openssl rand -hex 32)
```

Aplicar las migraciones (`pnpm --filter @sdlc/server db:migrate`) y rebuildear la imagen
(incluye el SPA). La estructura de workspaces y groups se reconcilia al boot desde
`sdlc.config.yaml`. `TENANT_ID` es opcional (default `default`).

## 3. Alta de personas por workspace

1. Entrá a `<PUBLIC_URL>/admin` → "Sign in with Google" (tu email tiene que estar en
   `ADMIN_EMAILS`).
2. Por cada **workspace**: entrá al workspace → solapa **Miembros** → alta de cada persona con
   su email (de un dominio permitido) y sus roles (developer, qa, tech-lead, pmo,
   product-manager, reviewer). Una persona puede estar en **varios workspaces con roles
   distintos**: el alta es por `(workspace, email)` y no muda las otras membresías. **Sin
   membresía en al menos un workspace, esa persona no puede loguearse al MCP** (ve una página
   "Cuenta sin alta" que le pide el alta en su workspace).

## 4. Conectar los clientes MCP

Cada persona agrega el server a su `mcp.json`, sin ningún header `Authorization`:

```json
{ "mcpServers": { "sdlc": { "type": "http", "url": "https://sdlc-mcp.example.com/mcp" } } }
```

Al primer request el server responde 401 con `WWW-Authenticate` apuntando al resource
metadata OAuth; Claude Code abre el browser, la persona elige su cuenta (de un dominio permitido)
y listo. El access token dura 1 h y se renueva solo con el refresh token (30 días).

## 5. Troubleshooting

| Síntoma | Causa probable |
|---|---|
| `/oauth/*` responde 503 | Falta `GOOGLE_CLIENT_ID/SECRET` en el env |
| Google: `redirect_uri_mismatch` | El redirect URI del client no coincide con `PUBLIC_URL/oauth/callback` |
| Página "Cuenta no permitida" | El dominio del email no está en `ALLOWED_EMAIL_DOMAINS` |
| Página "Cuenta sin alta" | Falta la membresía en algún workspace para ese email |
| "Sin acceso al panel" | El email no está en `ADMIN_EMAILS` |
| Todos los tokens inválidos tras un deploy | Cambió `OAUTH_SIGNING_SECRET` (o no está seteado y se regenera por proceso) |
