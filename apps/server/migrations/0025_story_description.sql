-- 0025: descripción de las historias sin ticket (RFC historias-sin-tickets).
-- Aditiva e idempotente: sólo suma una columna nula. Sólo se completa en historias `local-`.
ALTER TABLE "stories" ADD COLUMN IF NOT EXISTS "description" text;
