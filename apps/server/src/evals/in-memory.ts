import type { MetricsRange } from '../metrics/workspace.js';
import type { EvalSummary } from '../metrics/workspace.js';
import { summarizeRuns, type EvalReportToken, type EvalRunRow, type EvalStore } from './types.js';

/** EvalStore para dev y tests. */
export class InMemoryEvalStore implements EvalStore {
  readonly tokens = new Map<string, EvalReportToken>();
  readonly runs: EvalRunRow[] = [];
  /** Workspaces que "existen" para `workspaceExists`. */
  readonly workspaces = new Set<string>();

  async workspaceExists(workspaceId: string): Promise<boolean> {
    return this.workspaces.has(workspaceId);
  }

  async insertToken(row: EvalReportToken): Promise<void> {
    this.tokens.set(row.token_hash, { ...row });
  }

  async findTokenByHash(hash: string): Promise<EvalReportToken | undefined> {
    const t = this.tokens.get(hash);
    return t ? { ...t } : undefined;
  }

  async revokeTokens(
    tenantId: string,
    workspaceId: string,
    opts: { id?: string; at?: Date } = {},
  ): Promise<number> {
    let n = 0;
    for (const [hash, t] of this.tokens) {
      if (t.tenant_id !== tenantId || t.workspace_id !== workspaceId || t.revoked_at !== null) continue;
      if (opts.id !== undefined && t.id !== opts.id) continue;
      this.tokens.set(hash, { ...t, revoked_at: (opts.at ?? new Date()).toISOString() });
      n++;
    }
    return n;
  }

  async insertRun(row: EvalRunRow): Promise<void> {
    this.runs.push({ ...row });
  }

  async summarize(tenantId: string, workspaceId: string, range: MetricsRange): Promise<EvalSummary[]> {
    return summarizeRuns(
      this.runs.filter(
        (r) =>
          r.tenant_id === tenantId &&
          r.workspace_id === workspaceId &&
          r.created_at >= range.from &&
          r.created_at < range.to,
      ),
    );
  }
}
