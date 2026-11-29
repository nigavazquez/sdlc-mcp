# Runbook: credenciales externas de una instancia (Google, Drive, GitHub)

Las tres credenciales que una instancia necesita de afuera. `sdlc server init` las guía y cada una se puede saltear y completar después con:

```
npx @nigav/sdlc server credentials google|drive|github --name {instancia}
```

- El comando muestra el cambio del `.env` con los secretos tapados (solo los últimos 4 caracteres) y pide confirmación.
- Después guarda el `.env` (0600), recrea el server y espera a que vuelva healthy.
- Los secretos se piden sin eco y nunca aparecen completos en pantalla ni en la línea de comandos.

Vale igual para una instancia local (`http://localhost:{puerto}`) y para una en la nube (`https://{dominio}`). Lo único que cambia es la URL del redirect del login.

## 1. Login de las personas (Google OIDC)

Sin esto nadie entra al panel ni conecta un repo, así que `doctor` lo marca como falla.

1. Ir a [Google Cloud Console → APIs y servicios → Credenciales](https://console.cloud.google.com/apis/credentials).
2. Si el proyecto no tiene pantalla de consentimiento, configurarla. Para cuentas `@gmail.com` el tipo es *Externo*, en modo de prueba, con tu email como usuario de prueba. Los scopes son `openid` y `email`, que no son sensibles.
3. Ir a **Crear credenciales → ID de cliente de OAuth**, tipo **Aplicación web**.
4. En **URI de redireccionamiento autorizado**, cargar exactamente el que imprime el CLI:
   - local: `http://localhost:3100/oauth/callback`;
   - nube: `https://sdlc.ejemplo.com/oauth/callback`.

   Si no coincide letra por letra (protocolo, puerto, sin barra final), Google responde `redirect_uri_mismatch`.
5. Pegar el client id y el client secret cuando el CLI los pida. Quedan en `GOOGLE_CLIENT_ID` y `GOOGLE_CLIENT_SECRET`.

Quién puede entrar: los `ADMIN_EMAILS` del `.env` y los miembros que se dan de alta en el panel.

## 2. Documentos en Google Drive ("Mi unidad")

Es para que los PRD, RFC y ADR se publiquen como Google Docs.

- **Scope `drive.file`:** el server solo ve los archivos que él mismo crea, nunca el resto de tu Drive. Al no ser un scope sensible, la app no necesita verificación de Google y el refresh token no vence a los 7 días.

1. En la misma consola, crear **otro** ID de cliente de OAuth, esta vez de tipo **App de escritorio**. No hace falta registrar un redirect.
2. Pegar el client id y el client secret cuando el CLI los pida.
   - Estos dos valores no se guardan: se usan solo para el login.
   - Viajan al contenedor por el entorno del proceso (`-e VAR` sin valor), nunca en la línea de comandos.
3. El CLI corre dentro de la imagen el script `node dist/scripts/google-drive-auth.js -`, con el puerto `127.0.0.1:8765` publicado. Abrir la URL que imprime e iniciar sesión con **la cuenta dueña de los documentos**.
4. La credencial `authorized_user` (con su refresh token) queda en `SECRET_GDRIVE_USER`.
5. En el panel, crear la integración de doc store del workspace:
   - tipo `google-drive`;
   - `secret_ref: aws-sm://gdrive-user`;
   - `settings.rootFolderId: root`, o una carpeta que haya creado el server. Con `drive.file` no se puede apuntar a una carpeta creada a mano.

Si el puerto 8765 está ocupado, el paso falla y se saltea. Liberalo y corré `sdlc server credentials drive`.

## 3. GitHub (issues y pull requests)

Es para que el backlog se cree como issues y para firmar QA y reviews en los PR.

1. Ir a [github.com/settings/personal-access-tokens/new](https://github.com/settings/personal-access-tokens/new) y crear un token **fine-grained**.
2. En **Repository access**, elegir *Only select repositories* y marcar solo los repos de los proyectos de esta instancia. En una instancia por cliente, solo los de ese cliente.
3. En **Permissions → Repository**, darle lo mínimo:
   - **Issues:** Read and write;
   - **Pull requests:** Read and write (las firmas propias etiquetan y comentan los PR);
   - **Metadata:** Read (viene solo).
4. Ponerle vencimiento y anotarlo. Cuando vence, se renueva con `sdlc server credentials github`.
5. Pegar el token cuando el CLI lo pida.
   - El CLI lo valida con `GET https://api.github.com/user` y muestra la cuenta.
   - Si GitHub responde 401, no lo guarda.
   - Queda en `SECRET_GITHUB_TOKEN`.
6. En el panel, crear las integraciones del workspace:
   - `task_system` de tipo `github` con `secret_ref: aws-sm://github-token`;
   - `pr_provider` de tipo `github`, con el mismo secret.

## Cómo se resuelven los `secret_ref`

Con `SECRETS_BACKEND=env`, el que usa la instancia, el server lee `aws-sm://{nombre}` de la variable `SECRET_{NOMBRE}` del `.env`: mayúsculas, y cualquier otro carácter se convierte en `_`. Por ejemplo, `aws-sm://gdrive-user` se lee de `SECRET_GDRIVE_USER`. Los valores nunca pasan por la base de datos.

## Rotar o revocar

| Credencial | Rotar | Revocar |
|---|---|---|
| Google (login) | nuevo secret en la consola y después `sdlc server credentials google` | borrar el client en la consola |
| Drive | `sdlc server credentials drive` (genera un refresh token nuevo) | [myaccount.google.com/permissions](https://myaccount.google.com/permissions) → quitar el acceso de la app |
| GitHub | token nuevo y después `sdlc server credentials github` | borrar el token en GitHub |
| `OAUTH_SIGNING_SECRET` / `ADMIN_SESSION_SECRET` | editar el `.env` y recrear el server | — |

Rotar `OAUTH_SIGNING_SECRET` o `ADMIN_SESSION_SECRET` invalida todos los tokens MCP y todas las sesiones: las personas tienen que volver a hacer `sdlc login`.

## Verificar

```
npx @nigav/sdlc server doctor --name {instancia}
```

En el chequeo `configuración`:

- **Sin login:** es una falla.
- **Sin doc store o sin PRs:** son advertencias, porque se configuran en el panel por workspace.
