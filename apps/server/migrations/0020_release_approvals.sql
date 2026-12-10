-- 0020: aprobación de releases (historia #430, RFC playbook-metricas-evals-puertas). Aditiva e
-- idempotente: dos tablas nuevas, sin tocar las existentes. Un release no pertenece a un flow, así que
-- no reusa flow_approvals (flow_id es obligatorio). La migración del CHECK de gate_events es de #431.
CREATE TABLE IF NOT EXISTS "release_approval_requests" (
  "token_hash"   text PRIMARY KEY,
  "tenant_id"    text NOT NULL,
  "workspace_id" text NOT NULL,
  "repo"         text NOT NULL,
  "tag"          text NOT NULL,
  "commit_sha"   text NOT NULL,
  "notes"        text,
  "requested_by" text NOT NULL,
  "expires_at"   timestamptz NOT NULL,
  "used_at"      timestamptz
);
CREATE TABLE IF NOT EXISTS "release_approvals" (
  "id"             text PRIMARY KEY,
  "tenant_id"      text NOT NULL,
  "workspace_id"   text NOT NULL,
  "repo"           text NOT NULL,
  "tag"            text NOT NULL,
  "commit_sha"     text NOT NULL,
  "approved_by"    text NOT NULL,
  "approver_roles" text[] NOT NULL,
  "self_signed"    boolean NOT NULL,
  "approved_at"    timestamptz NOT NULL DEFAULT now(),
  UNIQUE ("tenant_id", "workspace_id", "repo", "tag")
);
