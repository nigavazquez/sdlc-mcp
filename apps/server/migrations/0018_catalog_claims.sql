-- 0018: claims del catálogo persistentes (historia #191, épica #130). Aditiva: tabla nueva.
-- Un claim por (tenant, usuario): lo escribe PUT /catalog/claim y se recarga al arrancar el
-- server, así un reinicio no manda contenido completo hasta el próximo SessionStart.
CREATE TABLE IF NOT EXISTS "catalog_claims" (
  "tenant_id" text NOT NULL,
  "user_id" text NOT NULL,
  "digest" text NOT NULL,
  "have" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "expires_at" timestamp with time zone NOT NULL,
  PRIMARY KEY ("tenant_id", "user_id")
);
