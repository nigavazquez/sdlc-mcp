-- 0017: criterios de aceptación confirmados por el PM (RFC criterios-confirmados-por-pm,
-- épica #64). Aditiva: columnas nuevas y nulas, sin tocar datos existentes.
--
-- flows.backlog_draft: el borrador de épica + historias que submit_backlog_draft
-- guarda con su sha256 canónico. La aprobación de acceptance_criteria se ata a ese
-- sha256, y create_epic/create_stories sólo crean lo que coincide con él.
--
-- stories.criteria_confirmed_*: quién confirmó los criterios de cada historia, cuándo
-- y si fue firma propia (los escribe create_stories con la aprobación vigente).
ALTER TABLE "flows" ADD COLUMN IF NOT EXISTS "backlog_draft" jsonb;
ALTER TABLE "stories" ADD COLUMN IF NOT EXISTS "criteria_confirmed_by" text;
ALTER TABLE "stories" ADD COLUMN IF NOT EXISTS "criteria_confirmed_at" timestamp with time zone;
ALTER TABLE "stories" ADD COLUMN IF NOT EXISTS "criteria_self_signed" boolean;
