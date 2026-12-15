-- 0023: eventos de refs y auditoría del gate (historia #545, RFC gate-valida-desde-git).
-- Suma 'ref.allowed', 'ref.blocked', 'ref.unattended' y 'audit.unrecorded' al CHECK de gate_events.
-- Idempotente: la restricción se recrea con la lista completa (la de 0022 la dejó con ese nombre).
ALTER TABLE "gate_events" DROP CONSTRAINT IF EXISTS "gate_events_kind_check";
ALTER TABLE "gate_events" ADD CONSTRAINT "gate_events_kind_check" CHECK ("kind" IN
  ('commit.allowed', 'commit.blocked', 'edit.blocked', 'bypass.created', 'protected.blocked',
   'release.allowed', 'release.blocked',
   'ref.allowed', 'ref.blocked', 'ref.unattended', 'audit.unrecorded'));

-- Índice parcial para la auditoría: buscar el sha de un ref.allowed de una story.
CREATE INDEX IF NOT EXISTS "gate_events_ref_allowed_sha_idx"
  ON "gate_events" (("detail"->>'new_sha'), "tenant_id", "workspace_id")
  WHERE "kind" = 'ref.allowed';
