import { and, eq, gte, isNull, lt } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres, { type Sql } from 'postgres';
import type { EvalSummary, MetricsRange } from '../metrics/workspace.js';
import { eval_report_tokens, eval_runs, workspaces } from '../state/schema.js';
import { summarizeRuns, type EvalReportToken, type EvalRunRow, type EvalStore } from './types.js';

export interface PostgresEvalStoreOptions {
  databaseUrl: string;
  client?: Sql;
}

export class PostgresEvalStore implements EvalStore {
  private readonly db: PostgresJsDatabase;
  private readonly client: Sql;

  constructor(opts: PostgresEvalStoreOptions) {
    this.client = opts.client ?? postgres(opts.databaseUrl, { max: 3 });
    this.db = drizzle(this.client);
  }

  async close(): Promise<void> {
    await this.client.end({ timeout: 5 });
  }

  async workspaceExists(workspaceId: string): Promise<boolean> {
    const rows = await this.db.select({ id: workspaces.workspace_id }).from(workspaces).where(eq(workspaces.workspace_id, workspaceId)).limit(1);
    return rows.length > 0;
  }

  async insertToken(row: EvalReportToken): Promise<void> {
    await this.db.insert(eval_report_tokens).values({
      id: row.id,
      tenant_id: row.tenant_id,
      workspace_id: row.workspace_id,
      token_hash: row.token_hash,
      created_by: row.created_by,
      created_at: new Date(row.created_at),
    });
  }

  async findTokenByHash(hash: string): Promise<EvalReportToken | undefined> {
    const rows = await this.db.select().from(eval_report_tokens).where(eq(eval_report_tokens.token_hash, hash)).limit(1);
    const r = rows[0];
    if (!r) return undefined;
    return {
      id: r.id,
      tenant_id: r.tenant_id,
      workspace_id: r.workspace_id,
      token_hash: r.token_hash,
      created_by: r.created_by,
      created_at: r.created_at.toISOString(),
      revoked_at: r.revoked_at ? r.revoked_at.toISOString() : null,
    };
  }

  async revokeTokens(
    tenantId: string,
    workspaceId: string,
    opts: { id?: string; at?: Date } = {},
  ): Promise<number> {
    const rows = await this.db
      .update(eval_report_tokens)
      .set({ revoked_at: opts.at ?? new Date() })
      .where(
        and(
          eq(eval_report_tokens.tenant_id, tenantId),
          eq(eval_report_tokens.workspace_id, workspaceId),
          isNull(eval_report_tokens.revoked_at),
          ...(opts.id !== undefined ? [eq(eval_report_tokens.id, opts.id)] : []),
        ),
      )
      .returning({ id: eval_report_tokens.id });
    return rows.length;
  }

  async insertRun(row: EvalRunRow): Promise<void> {
    await this.db.insert(eval_runs).values({
      id: row.id,
      tenant_id: row.tenant_id,
      workspace_id: row.workspace_id,
      catalog_version: row.catalog_version,
      catalog_digest: row.catalog_digest,
      git_sha: row.git_sha,
      trigger: row.trigger,
      threshold: String(row.threshold),
      pass_rate: String(row.pass_rate),
      target: row.target,
      agent: row.agent,
      model: row.model,
      cases: row.cases,
      reported_by: row.reported_by,
      created_at: new Date(row.created_at),
    });
  }

  async summarize(tenantId: string, workspaceId: string, range: MetricsRange): Promise<EvalSummary[]> {
    const rows = await this.db
      .select({
        catalog_version: eval_runs.catalog_version,
        target: eval_runs.target,
        pass_rate: eval_runs.pass_rate,
        created_at: eval_runs.created_at,
      })
      .from(eval_runs)
      .where(
        and(
          eq(eval_runs.tenant_id, tenantId),
          eq(eval_runs.workspace_id, workspaceId),
          gte(eval_runs.created_at, new Date(range.from)),
          lt(eval_runs.created_at, new Date(range.to)),
        ),
      );
    return summarizeRuns(
      rows.map((r) => ({
        catalog_version: r.catalog_version,
        target: r.target,
        pass_rate: Number(r.pass_rate),
        created_at: r.created_at.toISOString(),
      })),
    );
  }
}
