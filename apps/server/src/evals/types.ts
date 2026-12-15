import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { EvalSummary, MetricsRange } from '../metrics/workspace.js';

/** Prefijo del token de reporte: lo distingue de un JWT del AS en `Authorization: Bearer`. */
export const EVAL_TOKEN_PREFIX = 'sdlc_eval_';

export interface EvalReportToken {
  id: string;
  tenant_id: string;
  workspace_id: string;
  token_hash: string;
  created_by: string;
  created_at: string;
  revoked_at: string | null;
}

export const hashEvalToken = (token: string): string => createHash('sha256').update(token).digest('hex');

/** Crea el token en claro (se muestra una vez) y su fila (sólo el hash). */
export function newEvalToken(input: {
  tenant_id: string;
  workspace_id: string;
  created_by: string;
  now?: Date;
}): { token: string; row: EvalReportToken } {
  const token = `${EVAL_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
  return {
    token,
    row: {
      id: `evt_${randomBytes(8).toString('hex')}`,
      tenant_id: input.tenant_id,
      workspace_id: input.workspace_id,
      token_hash: hashEvalToken(token),
      created_by: input.created_by,
      created_at: (input.now ?? new Date()).toISOString(),
      revoked_at: null,
    },
  };
}

// Sólo identificadores y números: ningún campo acepta texto libre (prompts, transcripts, código).
const Ident = z.string().min(1).max(200).regex(/^[A-Za-z0-9._:/@+-]+$/);
/** Versión del catálogo: `X.Y.Z` con pre-release/build opcionales (semver). */
const SemVer = z
  .string()
  .max(64)
  .regex(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/);
const Num = z.number().finite().min(0);

export const EvalCaseResult = z
  .object({
    id: Ident,
    version: z.number().int().min(0),
    verdict: z.enum(['passed', 'failed', 'infra_error']),
    attempts: z.number().int().min(0).max(100),
    duration_ms: Num,
    cost_usd: Num.nullable(),
    input_tokens: Num,
    output_tokens: Num,
    model: Ident.optional(),
  })
  .strict();

/** Body de `POST /evals/v1/runs`: las columnas de `eval_runs` salvo id, reported_by y created_at. */
export const EvalRunBody = z
  .object({
    workspace: Ident,
    catalog_version: SemVer,
    catalog_digest: Ident,
    git_sha: z.string().regex(/^[0-9a-f]{7,64}$/i).nullable().optional(),
    trigger: z.enum(['pr', 'schedule', 'manual']),
    threshold: z.number().min(0).max(1),
    pass_rate: z.number().min(0).max(1),
    target: Ident,
    agent: Ident,
    model: Ident.nullable().optional(),
    cases: z.array(EvalCaseResult).max(500),
  })
  .strict();
export type EvalRunBody = z.infer<typeof EvalRunBody>;

export interface EvalRunRow {
  id: string;
  tenant_id: string;
  workspace_id: string;
  catalog_version: string;
  catalog_digest: string;
  git_sha: string | null;
  trigger: 'pr' | 'schedule' | 'manual';
  threshold: number;
  pass_rate: number;
  target: string;
  agent: string;
  model: string | null;
  cases: z.infer<typeof EvalCaseResult>[];
  reported_by: string;
  created_at: string;
}

export interface EvalStore {
  insertToken(row: EvalReportToken): Promise<void>;
  findTokenByHash(hash: string): Promise<EvalReportToken | undefined>;
  /** Revoca los tokens vigentes del workspace (o sólo `id`). Devuelve cuántos revocó. */
  revokeTokens(tenantId: string, workspaceId: string, opts?: { id?: string; at?: Date }): Promise<number>;
  /** El workspace existe en la tabla `workspaces`. */
  workspaceExists(workspaceId: string): Promise<boolean>;
  insertRun(row: EvalRunRow): Promise<void>;
  /** Corridas del rango [from, to) agrupadas por versión del catálogo y destino. */
  summarize(tenantId: string, workspaceId: string, range: MetricsRange): Promise<EvalSummary[]>;
}

/** Agrupa filas (ya acotadas al rango) por versión del catálogo y destino; la última por `created_at`. */
export function summarizeRuns(
  rows: Array<Pick<EvalRunRow, 'catalog_version' | 'target' | 'pass_rate' | 'created_at'>>,
): EvalSummary[] {
  const groups = new Map<string, EvalSummary>();
  for (const r of rows) {
    const key = `${r.catalog_version}\u0000${r.target}`;
    const g = groups.get(key);
    if (!g) {
      groups.set(key, {
        catalog_version: r.catalog_version,
        target: r.target,
        runs: 1,
        last_pass_rate: r.pass_rate,
        last_run_at: r.created_at,
      });
    } else {
      g.runs += 1;
      if (r.created_at >= g.last_run_at) {
        g.last_run_at = r.created_at;
        g.last_pass_rate = r.pass_rate;
      }
    }
  }
  return [...groups.values()].sort(
    (a, b) => b.last_run_at.localeCompare(a.last_run_at) || a.target.localeCompare(b.target),
  );
}
