-- 0024: unión de workspaces (historia #630, RFC unificar-workspaces).
-- Aditiva e idempotente: sólo suma columnas nulas. No cambia ninguna fila.
--   workspaces.merged_into: el workspace al que se unió este (marca; la fila queda).
--   workspaces.merged_at:   cuándo se unió.
--   flows.merged_from:      workspace del que vino el flow; con valor, el flow es historial de sólo lectura.
ALTER TABLE "workspaces" ADD COLUMN IF NOT EXISTS "merged_into" text;
ALTER TABLE "workspaces" ADD COLUMN IF NOT EXISTS "merged_at" timestamptz;
ALTER TABLE "flows" ADD COLUMN IF NOT EXISTS "merged_from" text;
