-- 0021: corridas de evals y token de reporte (historia #424, RFC playbook-metricas-evals-puertas,
-- ADR 0001: target/agent/model). Aditiva e idempotente: dos tablas nuevas, sin tocar las existentes.
-- El token de reporte NO reusa tenant_api_keys: esa tabla no tiene workspace ni scope y un token
-- de reporte tiene que quedar atado a un único workspace.
CREATE TABLE IF NOT EXISTS "eval_runs" (
  "id"              text PRIMARY KEY,
  "tenant_id"       text NOT NULL,
  "workspace_id"    text NOT NULL,
  "catalog_version" text NOT NULL,
  "catalog_digest"  text NOT NULL,
  "git_sha"         text,
  "trigger"         text NOT NULL CHECK ("trigger" IN ('pr', 'schedule', 'manual')),
  "threshold"       numeric(4,3) NOT NULL,
  "pass_rate"       numeric(4,3) NOT NULL,
  "target"          text NOT NULL,
  "agent"           text NOT NULL,
  "model"           text,
  "cases"           jsonb NOT NULL,
  "reported_by"     text NOT NULL,
  "created_at"      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "eval_runs_ws_time" ON "eval_runs" ("tenant_id", "workspace_id", "created_at");

CREATE TABLE IF NOT EXISTS "eval_report_tokens" (
  "id"           text PRIMARY KEY,
  "tenant_id"    text NOT NULL,
  "workspace_id" text NOT NULL,
  "token_hash"   text NOT NULL UNIQUE,
  "created_by"   text NOT NULL,
  "created_at"   timestamptz NOT NULL DEFAULT now(),
  "revoked_at"   timestamptz
);
CREATE INDEX IF NOT EXISTS "eval_report_tokens_ws" ON "eval_report_tokens" ("tenant_id", "workspace_id");
