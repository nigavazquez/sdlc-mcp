-- 0019: origen, documentos y tareas configurables (historia #262, épica #259). Aditiva e idempotente:
-- sólo columnas e índices nuevos, todos nulos o con default, así que una base con datos de 0018
-- queda igual y todo workspace que no configure nada sigue comportándose como hoy.
ALTER TABLE "flows" ADD COLUMN IF NOT EXISTS "origin" text;
ALTER TABLE "flows" ADD COLUMN IF NOT EXISTS "creation" text;
ALTER TABLE "flows" ADD COLUMN IF NOT EXISTS "doc_stores" text[];
ALTER TABLE "flows" ADD COLUMN IF NOT EXISTS "spec_ref" jsonb;
ALTER TABLE "flows" ADD COLUMN IF NOT EXISTS "spec_context" jsonb;
ALTER TABLE "flows" ADD COLUMN IF NOT EXISTS "functional_qa" jsonb;
ALTER TABLE "stories" ADD COLUMN IF NOT EXISTS "blocked_by" jsonb NOT NULL DEFAULT '[]';
ALTER TABLE "tenant_integrations" ADD COLUMN IF NOT EXISTS "process" jsonb;
-- Un ticket ancla sólo puede serlo de un flow vivo por workspace.
CREATE UNIQUE INDEX IF NOT EXISTS "flows_live_spec_anchor_uq"
  ON "flows" ("tenant_id", "project", ("spec_ref"->>'external_id'))
  WHERE "origin" = 'ticket' AND "status" <> 'aborted';
CREATE INDEX IF NOT EXISTS "stories_external_id_idx" ON "stories" ("external_id");
