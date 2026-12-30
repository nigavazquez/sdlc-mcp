-- 0026: reabrir una historia en Postgres (#713).
--   stories.rework: vuelta de la historia; 0 la original, 2 en adelante las reaperturas (el `~N` del story_id).
-- La unicidad pasa de (flow_id, external_id) a (flow_id, external_id, rework). Idempotente. Las filas
-- existentes quedan en 0: con la restricción anterior ninguna reapertura pudo guardarse.
ALTER TABLE "stories" ADD COLUMN IF NOT EXISTS "rework" integer NOT NULL DEFAULT 0;
ALTER TABLE "stories" DROP CONSTRAINT IF EXISTS "stories_flow_external_unique";
CREATE UNIQUE INDEX IF NOT EXISTS "stories_flow_external_rework_unique" ON "stories" ("flow_id", "external_id", "rework");
