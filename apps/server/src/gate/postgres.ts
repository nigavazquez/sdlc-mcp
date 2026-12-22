import { and, asc, eq, gte, inArray, isNotNull, isNull, lt, ne, notLike, or, sql } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres, { type Sql } from 'postgres';
import { gate_events, gate_leases } from '../state/schema.js';
import type {
  GateAggregates,
  GateEventCounts,
  GateEventRow,
  GateLease,
  GateLeaseKind,
  GateStore,
  RefReportRow,
  IssueBypassLeaseInput,
  IssueStoryLeaseInput,
} from './types.js';

export interface PostgresGateStoreOptions {
  databaseUrl: string;
  client?: Sql;
}

export class PostgresGateStore implements GateStore {
  private readonly db: PostgresJsDatabase;
  private readonly client: Sql;

  constructor(opts: PostgresGateStoreOptions) {
    this.client = opts.client ?? postgres(opts.databaseUrl, { max: 5 });
    this.db = drizzle(this.client);
  }

  async close(): Promise<void> {
    await this.client.end({ timeout: 5 });
  }

  async issueStoryLease(input: IssueStoryLeaseInput): Promise<GateLease> {
    // Revocar y emitir en la misma transacción: dos claims concurrentes de la misma
    // story no pueden dejar dos leases vigentes.
    const row = await this.db.transaction(async (tx) => {
      await tx
        .update(gate_leases)
        .set({ revoked_at: new Date(input.created_at) })
        .where(
          and(
            eq(gate_leases.story_id, input.story_id),
            eq(gate_leases.kind, 'story'),
            isNull(gate_leases.revoked_at),
          ),
        );
      const inserted = await tx
        .insert(gate_leases)
        .values({
          lease_hash: input.lease_hash,
          tenant_id: input.tenant_id,
          workspace_id: input.workspace_id,
          kind: 'story',
          story_id: input.story_id,
          flow_id: input.flow_id,
          user_id: input.user_id,
          ...(input.branch ? { branch: input.branch } : {}),
          created_at: new Date(input.created_at),
          expires_at: new Date(input.expires_at),
        })
        .returning();
      return inserted[0]!;
    });
    return toLease(row);
  }

  async getLease(leaseHash: string): Promise<GateLease | undefined> {
    const rows = await this.db
      .select()
      .from(gate_leases)
      .where(eq(gate_leases.lease_hash, leaseHash))
      .limit(1);
    return rows[0] ? toLease(rows[0]) : undefined;
  }

  async bindAndRenew(
    leaseHash: string,
    binding: { repo: string; branch: string; expires_at: string },
  ): Promise<GateLease | undefined> {
    // Un solo UPDATE condicional: dos checks concurrentes desde branches distintas no
    // pueden atar el mismo lease a las dos.
    const rows = await this.db
      .update(gate_leases)
      .set({ repo: binding.repo, branch: binding.branch, expires_at: new Date(binding.expires_at) })
      .where(
        and(
          eq(gate_leases.lease_hash, leaseHash),
          isNull(gate_leases.revoked_at),
          or(isNull(gate_leases.repo), eq(gate_leases.repo, binding.repo)),
          or(isNull(gate_leases.branch), eq(gate_leases.branch, binding.branch)),
        ),
      )
      .returning();
    return rows[0] ? toLease(rows[0]) : undefined;
  }

  async insertEvents(rows: GateEventRow[]): Promise<void> {
    if (rows.length === 0) return;
    await this.db.insert(gate_events).values(rows.map(toEventValues));
  }

  async findRefShas(
    tenantId: string,
    workspaceId: string,
    storyId: string,
    shas: string[],
  ): Promise<{ recorded: Set<string>; unattended: Set<string>; bypassed: Set<string> }> {
    const recorded = new Set<string>();
    const unattended = new Set<string>();
    const bypassed = new Set<string>();
    if (shas.length === 0) return { recorded, unattended, bypassed };
    // Dos consultas, no un OR entre kinds: con el OR el planner no usa el índice parcial de `ref.allowed`.
    const allowed = await this.refEventRows(tenantId, workspaceId, 'ref.allowed', shas);
    const ownStory = new Set<string>();
    const viaBypass = new Set<string>();
    for (const r of allowed) {
      if (r.lease_kind === 'bypass') {
        recorded.add(r.sha);
        viaBypass.add(r.sha);
      } else if (r.story_id === storyId) {
        recorded.add(r.sha);
        ownStory.add(r.sha);
      }
    }
    for (const s of viaBypass) if (!ownStory.has(s)) bypassed.add(s);
    // `ref.unattended` no tiene índice: se busca sólo por los shas sin registro.
    const pending = shas.filter((s) => !recorded.has(s.toLowerCase()));
    if (pending.length > 0) {
      for (const r of await this.refEventRows(tenantId, workspaceId, 'ref.unattended', pending)) unattended.add(r.sha);
    }
    return { recorded, unattended, bypassed };
  }

  async findKnownRefShas(tenantId: string, workspaceId: string, shas: string[]): Promise<Set<string>> {
    if (shas.length === 0) return new Set();
    return new Set((await this.knownRefShasQuery(tenantId, workspaceId, shas)).map((r) => r.sha));
  }

  /**
   * Shas de `ref.allowed` con lease de historia o bypass, sin repetir (un sha tiene una fila por evento).
   * Mismo filtro que `refEventsQuery`, más `lease_kind`: el índice parcial sigue sirviendo la búsqueda.
   */
  knownRefShasQuery(tenantId: string, workspaceId: string, shas: string[]) {
    const sha = sql<string>`lower(${gate_events.detail}->>'new_sha')`;
    return this.db
      .selectDistinct({ sha })
      .from(gate_events)
      .where(
        and(
          eq(gate_events.tenant_id, tenantId),
          eq(gate_events.workspace_id, workspaceId),
          eq(gate_events.kind, 'ref.allowed'),
          inArray(gate_events.lease_kind, ['story', 'bypass']),
          sql`${gate_events.detail}->>'new_sha' in (${sql.join(
            shas.flatMap((s) => [sql`${s}`, sql`${s.toUpperCase()}`]),
            sql`, `,
          )})`,
        ),
      );
  }

  private refEventRows(tenantId: string, workspaceId: string, kind: 'ref.allowed' | 'ref.unattended', shas: string[]) {
    return this.refEventsQuery(tenantId, workspaceId, kind, shas);
  }

  /**
   * Consulta de eventos de un kind de ref por `new_sha`; el filtro es el del índice parcial
   * `gate_events_ref_allowed_sha_idx`. Pública para que el test de integración le haga EXPLAIN.
   */
  refEventsQuery(tenantId: string, workspaceId: string, kind: 'ref.allowed' | 'ref.unattended', shas: string[]) {
    const sha = sql<string>`lower(${gate_events.detail}->>'new_sha')`;
    return this.db
      .select({ sha, story_id: gate_events.story_id, lease_kind: gate_events.lease_kind })
      .from(gate_events)
      .where(
        and(
          eq(gate_events.tenant_id, tenantId),
          eq(gate_events.workspace_id, workspaceId),
          eq(gate_events.kind, kind),
          sql`${gate_events.detail}->>'new_sha' in (${sql.join(
            shas.flatMap((s) => [sql`${s}`, sql`${s.toUpperCase()}`]),
            sql`, `,
          )})`,
        ),
      );
  }

  async issueBypassLease(input: IssueBypassLeaseInput, event: GateEventRow): Promise<GateLease> {
    // Lease y evento juntos: un bypass sin registro sería justo lo que el gate no permite.
    const row = await this.db.transaction(async (tx) => {
      const inserted = await tx
        .insert(gate_leases)
        .values({
          lease_hash: input.lease_hash,
          tenant_id: input.tenant_id,
          workspace_id: input.workspace_id,
          kind: 'bypass',
          user_id: input.user_id,
          repo: input.repo,
          branch: input.branch,
          reason: input.reason,
          created_at: new Date(input.created_at),
          expires_at: new Date(input.expires_at),
        })
        .returning();
      await tx.insert(gate_events).values(toEventValues(event));
      return inserted[0]!;
    });
    return toLease(row);
  }

  async aggregateEvents(
    tenantId: string,
    workspaceId: string,
    range: { from: string; to: string },
  ): Promise<GateAggregates> {
    const inRange = and(
      eq(gate_events.tenant_id, tenantId),
      eq(gate_events.workspace_id, workspaceId),
      gte(gate_events.created_at, new Date(range.from)),
      lt(gate_events.created_at, new Date(range.to)),
    );
    const n = (kind: string) =>
      sql<number>`count(*) filter (where ${gate_events.kind} = ${kind})::int`;
    const [repoRows, reasonRows, bypassRows] = await Promise.all([
      this.db
        .select({
          repo: gate_events.repo,
          commit_allowed: n('commit.allowed'),
          commit_blocked: n('commit.blocked'),
          edit_blocked: n('edit.blocked'),
          protected_blocked: n('protected.blocked'),
          release_allowed: n('release.allowed'),
          release_blocked: n('release.blocked'),
          ref_allowed: n('ref.allowed'),
          ref_blocked: n('ref.blocked'),
          ref_unattended: n('ref.unattended'),
          audit_unrecorded: n('audit.unrecorded'),
        })
        .from(gate_events)
        .where(inRange)
        .groupBy(gate_events.repo)
        .orderBy(gate_events.repo),
      this.db
        .select({ reason: gate_events.reason, n: sql<number>`count(*)::int` })
        .from(gate_events)
        .where(and(
            inRange,
            isNotNull(gate_events.reason),
            ne(gate_events.reason, ''),
            ne(gate_events.kind, 'bypass.created'),
            // Sólo motivos de bloqueo: los `ref.allowed` llevan reason (no_new_work, release_approved).
            notLike(gate_events.kind, '%.allowed'),
          ))
        .groupBy(gate_events.reason)
        .orderBy(sql`count(*) desc`, gate_events.reason),
      this.db
        .select({
          user: gate_events.user_id,
          reason: gate_events.reason,
          created_at: gate_events.created_at,
        })
        .from(gate_events)
        .where(and(inRange, eq(gate_events.kind, 'bypass.created')))
        .orderBy(asc(gate_events.created_at)),
    ]);
    return {
      by_repo: repoRows,
      by_reason: reasonRows.map((r) => ({ reason: r.reason as string, n: r.n })),
      bypasses: bypassRows.map((r) => ({
        user: r.user,
        reason: r.reason ?? '',
        created_at: r.created_at.toISOString(),
      })),
    };
  }

  async refReport(
    tenantId: string,
    workspaceId: string,
    q: { since: string; repo?: string },
  ): Promise<RefReportRow[]> {
    const mode = sql<string>`coalesce(${gate_events.detail}->>'mode', ${sql.raw("'unknown'")})`;
    const reason = sql<string>`coalesce(${gate_events.reason}, ${sql.raw("''")})`;
    const tip = sql`${gate_events.detail}->>'tip' is null`;
    // would_deny: lo que el server niega en observe (ref.blocked) y lo que el hook decide local en
    // observe (ref.unattended con detail.observed). Los commits intermedios (detail.tip) no cuentan.
    const observedLocal = sql`${gate_events.kind} = 'ref.unattended' and ${gate_events.detail}->>'observed' = 'true'`;
    const count = (cond: ReturnType<typeof sql>) => sql<number>`count(*) filter (where ${cond})::int`;
    return this.db
      .select({
        repo: gate_events.repo,
        reason,
        mode,
        allowed: count(sql`${gate_events.kind} = 'ref.allowed'`),
        would_deny: count(
          sql`(${gate_events.kind} = 'ref.blocked' and ${mode} = 'observe') or (${observedLocal})`,
        ),
        denied: count(sql`${gate_events.kind} = 'ref.blocked' and ${mode} = 'enforce'`),
      })
      .from(gate_events)
      .where(
        and(
          eq(gate_events.tenant_id, tenantId),
          eq(gate_events.workspace_id, workspaceId),
          gte(gate_events.created_at, new Date(q.since)),
          sql`((${gate_events.kind} = 'ref.allowed' and ${tip}) or ${gate_events.kind} = 'ref.blocked' or (${observedLocal}))`,
          ...(q.repo ? [eq(gate_events.repo, q.repo)] : []),
        ),
      )
      .groupBy(gate_events.repo, reason, mode)
      .orderBy(gate_events.repo, reason, mode);
  }

  async countEvents(
    tenantId: string,
    workspaceId: string,
    since: string,
  ): Promise<GateEventCounts> {
    const n = (cond: ReturnType<typeof sql>) => sql<number>`count(*) filter (where ${cond})::int`;
    const rows = await this.db
      .select({
        commits_allowed_story: n(
          sql`${gate_events.kind} = 'commit.allowed' and ${gate_events.lease_kind} = 'story'`,
        ),
        commits_allowed_bypass: n(
          sql`${gate_events.kind} = 'commit.allowed' and ${gate_events.lease_kind} = 'bypass'`,
        ),
        commits_blocked: n(sql`${gate_events.kind} = 'commit.blocked'`),
        edits_blocked: n(sql`${gate_events.kind} = 'edit.blocked'`),
        bypasses: n(sql`${gate_events.kind} = 'bypass.created'`),
      })
      .from(gate_events)
      .where(
        and(
          eq(gate_events.tenant_id, tenantId),
          eq(gate_events.workspace_id, workspaceId),
          gte(gate_events.created_at, new Date(since)),
        ),
      );
    return rows[0]!;
  }
}

function toLease(r: typeof gate_leases.$inferSelect): GateLease {
  return {
    lease_hash: r.lease_hash,
    tenant_id: r.tenant_id,
    workspace_id: r.workspace_id,
    kind: r.kind as GateLeaseKind,
    story_id: r.story_id,
    flow_id: r.flow_id,
    user_id: r.user_id,
    repo: r.repo,
    branch: r.branch,
    reason: r.reason,
    created_at: r.created_at.toISOString(),
    expires_at: r.expires_at.toISOString(),
    revoked_at: r.revoked_at ? r.revoked_at.toISOString() : null,
  };
}

function toEventValues(r: GateEventRow): typeof gate_events.$inferInsert {
  return {
    tenant_id: r.tenant_id,
    workspace_id: r.workspace_id,
    user_id: r.user_id,
    repo: r.repo,
    branch: r.branch,
    kind: r.kind,
    lease_kind: r.lease_kind,
    story_id: r.story_id,
    reason: r.reason,
    detail: r.detail,
    created_at: new Date(r.created_at),
  };
}
