#!/usr/bin/env tsx
/**
 * Upserts tenant_integrations rows from a JSON config file. Es `sdlc server integrations apply
 * --yes` (el mismo script y el mismo archivo), así el camino desde el repo y el del CLI dejan
 * la misma configuración.
 * Usage: DATABASE_URL=... tsx scripts/seed-integrations.ts <path-to-config.json>
 */
import { main } from '../src/scripts/integrations.js';

const fileArg = process.argv[2];
if (!fileArg) {
  console.error('Usage: pnpm --filter @sdlc/server seed:integrations <path-to-config.json>');
  process.exit(1);
}

process.exit(await main(['apply', fileArg, '--yes']));
