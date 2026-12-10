import { z } from 'zod';
import { parseApprovalsRequired } from './approvals/policy.js';

const ConfigSchema = z.object({
  port: z.coerce.number().int().positive().default(3000),
  host: z.string().default('0.0.0.0'),
  logLevel: z.enum(['trace', 'debug', 'info', 'warn', 'error']).default('info'),
  catalogRoot: z.string().optional(),
  /**
   * If set, PostgresFlowStore is used. If unset, InMemoryFlowStore is used (dev/tests/demos).
   * Migrations must be applied beforehand via `pnpm db:migrate`.
   */
  databaseUrl: z.string().url().optional(),
  /**
   * Secrets backend to use for resolving secret references.
   * 'env' reads from environment variables (dev/tests). 'aws' uses AWS Secrets Manager.
   */
  secretsBackend: z.enum(['aws', 'env']).default('env'),
  /**
   * OIDC provider configuration (generic). If set, the server uses a generic OIDC broker.
   * Backcompat: GOOGLE_CLIENT_ID/SECRET still work as a Google OIDC preset.
   */
  oidcDiscoveryUrl: z.string().url().optional(),
  oidcClientId: z.string().optional(),
  oidcClientSecret: z.string().optional(),
  /** Backcompat: OAuth client de Google ("Web application"); sin esto /oauth/* responde 503. */
  googleClientId: z.string().optional(),
  googleClientSecret: z.string().optional(),
  /** Firma HS256 de los access tokens propios y del state OAuth. Requerido para el MCP. */
  oauthSigningSecret: z.string().default(''),
  /** URL pública del server: issuer OAuth y base de los redirect URIs. */
  publicUrl: z.string().url().default('http://localhost:3000'),
  /** Tenant fijo del deploy. Los workspaces son el eje real del modelo (ver 0009_workspaces). */
  tenantId: z.string().default('default'),
  /** Emails con acceso al panel admin (CSV). */
  adminEmails: z.string().default(''),
  /** Dominios de email permitidos (CSV). Vacío = sin restricción (cualquier email verificado). */
  allowedEmailDomains: z.string().default(''),
  /** Secreto HMAC de la cookie de sesión. Si falta, se genera uno random por proceso (las sesiones caen al reiniciar). */
  adminSessionSecret: z.string().optional(),
  /** Directorio del build del SPA admin. Default: apps/admin/dist relativo al server. */
  adminUiDir: z.string().optional(),
  /** Ruta al archivo de configuración de estructura (sdlc.config.yaml). Default: ./sdlc.config.yaml */
  sdlcConfigPath: z.string().default('./sdlc.config.yaml'),
  /**
   * SÓLO TESTS Y DESARROLLO LOCAL. Deja pasar un ctx sin el claim `workspaces` por las
   * guardas de workspace (`assertWorkspaceAccess`). Apagado por default y así tiene que
   * quedar en cualquier deploy compartido: prendido, un access token válidamente firmado
   * pero sin el claim —uno emitido antes de que el claim existiera, o un refresh token
   * viejo de 30 días— pasa todas las guardas de workspace.
   * Se activa sólo con SDLC_ALLOW_UNSCOPED_CTX="true" o "1" explícitos.
   */
  allowUnscopedCtx: z.boolean().default(false),
  /**
   * Gate de repos habilitados (RFC sdlc-repo-onboarding). Prendido por default; con
   * GATE_API_ENABLED="false" o "0" `claim_story` deja de emitir `gate_lease`. Es el
   * interruptor del rollback del lado del server.
   */
  gateApiEnabled: z.boolean().default(true),
  /** `ADMIN_METRICS_ENABLED=false` apaga GET /admin/api/workspaces/:id/metrics (404). */
  adminMetricsEnabled: z.boolean().default(true),
  /**
   * Workspaces que exigen la aprobación humana de PRD, RFC y criterios (RFC
   * aprobacion-de-fases). `APPROVALS_REQUIRED` es una lista separada por comas, `*`
   * para todos, o vacía (default) para el comportamiento de antes.
   */
  approvalsRequired: z.array(z.string()).default([]),
  /**
   * Workspaces donde create_epic/create_stories exigen el borrador de backlog con
   * los criterios aprobados por el PM (RFC criterios-confirmados-por-pm). `*` son
   * todos. Ver parseBacklogApprovalRequired.
   */
  backlogApprovalRequired: z.array(z.string()).default(['*']),
  /**
   * Workspaces que reciben el shape completo de las respuestas MCP en vez del compacto
   * (RFC optimizer-tokens). `VERBOSE_RESPONSES` usa la sintaxis de APPROVALS_REQUIRED:
   * lista separada por comas, `*` para todos, vacía (default) para nadie. `*` es el
   * rollback del compacto sin redeploy.
   */
  verboseResponses: z.array(z.string()).default([]),
});

export type Config = z.infer<typeof ConfigSchema>;

/** Booleano de env estricto: sólo "true"/"1" (case-insensitive) prenden el flag. */
function parseBoolEnv(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const v = raw.trim().toLowerCase();
  return v === 'true' || v === '1';
}

/** Contraparte de parseBoolEnv para flags prendidos por default: sólo "false"/"0" apagan. */
function isFalseEnv(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const v = raw.trim().toLowerCase();
  return v === 'false' || v === '0';
}

/**
 * Lectura puntual del escape hatch de workspaces, sin parsear toda la config.
 * Las guardas la llaman en cada chequeo (no se cachea) para que un test pueda
 * prenderla y apagarla sin reiniciar el proceso.
 * Ver `allowUnscopedCtx` en ConfigSchema para el porqué de que esté apagado por default.
 */
export function allowsUnscopedCtx(): boolean {
  return parseBoolEnv(process.env.SDLC_ALLOW_UNSCOPED_CTX);
}

/**
 * Kill switch de la firma propia de QA y review (RFC self-qa-single-member). Sólo
 * "false"/"0" lo activan: cualquier otro valor deja la decisión a cada workspace. Se lee
 * en cada firma, como `allowsUnscopedCtx`, para que cortar no requiera reiniciar.
 */
export function selfSignoffKilled(): boolean {
  const raw = process.env.SELF_SIGNOFF_ENABLED;
  if (raw === undefined) return false;
  const v = raw.trim().toLowerCase();
  return v === 'false' || v === '0';
}

/**
 * `BACKLOG_APPROVAL_REQUIRED`: prendido por default para todos los workspaces.
 *  - sin la variable, `true`, `1` o `*` → todos (`['*']`);
 *  - `false`, `0` o vacío → ninguno;
 *  - `sdlc-mcp,otro` → esos workspaces (la misma sintaxis que APPROVALS_REQUIRED),
 *    que es lo que permite el rollout por fases.
 */
export function parseBacklogApprovalRequired(raw: string | undefined): string[] {
  if (raw === undefined) return ['*'];
  const v = raw.trim().toLowerCase();
  if (v === 'true' || v === '1') return ['*'];
  if (v === '' || v === 'false' || v === '0') return [];
  return parseApprovalsRequired(raw);
}

export function loadConfig(): Config {
  return ConfigSchema.parse({
    port: process.env.PORT,
    host: process.env.HOST,
    logLevel: process.env.LOG_LEVEL,
    catalogRoot: process.env.CATALOG_ROOT,
    databaseUrl: process.env.DATABASE_URL,
    secretsBackend: process.env.SECRETS_BACKEND,
    oidcDiscoveryUrl: process.env.OIDC_DISCOVERY_URL,
    oidcClientId: process.env.OIDC_CLIENT_ID,
    oidcClientSecret: process.env.OIDC_CLIENT_SECRET,
    googleClientId: process.env.GOOGLE_CLIENT_ID,
    googleClientSecret: process.env.GOOGLE_CLIENT_SECRET,
    oauthSigningSecret: process.env.OAUTH_SIGNING_SECRET,
    publicUrl: process.env.PUBLIC_URL,
    tenantId: process.env.TENANT_ID,
    adminEmails: process.env.ADMIN_EMAILS,
    allowedEmailDomains: process.env.ALLOWED_EMAIL_DOMAINS,
    adminSessionSecret: process.env.ADMIN_SESSION_SECRET,
    adminUiDir: process.env.ADMIN_UI_DIR,
    sdlcConfigPath: process.env.SDLC_CONFIG,
    allowUnscopedCtx: allowsUnscopedCtx(),
    gateApiEnabled: !isFalseEnv(process.env.GATE_API_ENABLED),
    adminMetricsEnabled: !isFalseEnv(process.env.ADMIN_METRICS_ENABLED),
    approvalsRequired: parseApprovalsRequired(process.env.APPROVALS_REQUIRED),
    backlogApprovalRequired: parseBacklogApprovalRequired(process.env.BACKLOG_APPROVAL_REQUIRED),
    verboseResponses: parseApprovalsRequired(process.env.VERBOSE_RESPONSES),
  });
}


