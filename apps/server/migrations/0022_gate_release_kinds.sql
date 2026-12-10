-- 0022: eventos del gate de release (historia #431, RFC playbook-metricas-evals-puertas).
-- Suma 'release.allowed' y 'release.blocked' al CHECK de gate_events. Idempotente: la restricción
-- se recrea con la lista completa (la de 0014 se creó sin nombre, Postgres la llamó gate_events_kind_check).
ALTER TABLE "gate_events" DROP CONSTRAINT IF EXISTS "gate_events_kind_check";
ALTER TABLE "gate_events" ADD CONSTRAINT "gate_events_kind_check" CHECK ("kind" IN
  ('commit.allowed', 'commit.blocked', 'edit.blocked', 'bypass.created', 'protected.blocked',
   'release.allowed', 'release.blocked'));

-- Fecha real del pedido de aprobación de un release (antes se deducía de expires_at). Nullable: los
-- pedidos viejos no la tienen y el código cae a expires_at - TTL.
ALTER TABLE "release_approval_requests" ADD COLUMN IF NOT EXISTS "requested_at" timestamptz;
