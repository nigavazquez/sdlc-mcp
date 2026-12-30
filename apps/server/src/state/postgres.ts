import { and, asc, desc, eq, gt, gte, inArray, lt, isNull, ne, notInArray, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres, { type Sql } from 'postgres';
import { toFlowSummary } from './flow-search.js';
import type {
  Approval,
  ApprovalArtifact,
  ApprovalRequest,
  ReleaseApproval,
  ReleaseApprovalRequest,
  ApprovalInvalidationReason,
  ArchitectureMode,
  BacklogDraft,
  ArtifactRef,
  CodebaseStatus,
  ComponentKind,
  CurrentPhase,
  Flow,
  FlowComponent,
  FlowCreation,
  FlowEvent,
  FlowEventType,
  FlowOrigin,
  FlowStatus,
  InitiativeType,
  QaVerdict,
  Story,
  StoryQaEnvelope,
  StoryReviewEnvelopeAny,
  StoryQaPlan,
  StoryQaResult,
  StoryStatus,
} from '@sdlc/core';
import type {
  AppendEventInput,
  CreateFlowInput,
  CreateStoryInput,
  FlowStatusTransition,
  FlowStatusWriteResult,
  FlowStore,
  FlowSummary,
  FlowWithEvents,
  RecordApprovalInput,
  UpdateFlowInput,
  UpdateStoryInput,
} from './store.js';
import { AnchorTakenError, ReleaseApprovalConflictError, rejectStatusInFlowPatch } from './store.js';
import { APPROVAL_LINK_TTL_MS } from './approval-ttl.js';
import {
  approval_requests,
  flow_approvals,
  flow_events,
  flows,
  release_approval_requests,
  release_approvals,
  stories,
  workspaces,
} from './schema.js';

export interface PostgresFlowStoreOptions {
  databaseUrl: string;
  /** Optional pre-built postgres client, used by tests to share a single connection. */
  client?: Sql;
}

export class PostgresFlowStore implements FlowStore {
  readonly db: PostgresJsDatabase;
  private readonly client: Sql;

  constructor(opts: PostgresFlowStoreOptions) {
    this.client = opts.client ?? postgres(opts.databaseUrl, { max: 5 });
    this.db = drizzle(this.client);
  }

  /** Closes the underlying client. Tests should call this between cases. */
  async close(): Promise<void> {
    await this.client.end({ timeout: 5 });
  }

  async createFlow(input: CreateFlowInput): Promise<Flow> {
    const flow_id = `${input.tenant_id}:${input.project}:${input.slug}`;
    const rows = await this.db
      .insert(flows)
      .values({
        flow_id,
        tenant_id: input.tenant_id,
        project: input.project,
        slug: input.slug,
        title: input.title,
        status: input.spec ? 'spec_ready' : 'draft',
        current_phase: input.spec ? 'shaping' : 'prd',
        ...(input.spec
          ? {
              spec_ref: input.spec.spec_ref,
              spec_context: input.spec.spec_context,
              components: input.spec.components,
              epic_external_id: input.spec.epic_external_id,
            }
          : {}),
        initiative_type: input.initiative_type ?? null,
        origin: input.origin ?? null,
        creation: input.creation ?? null,
        doc_stores: input.doc_stores ?? null,
        // adr_refs and adr_count use column defaults
      })
      .returning()
      .catch((err: unknown) => {
        const e = err as { code?: string; constraint_name?: string; cause?: { code?: string; constraint_name?: string } };
        const code = e.code ?? e.cause?.code;
        const constraint = e.constraint_name ?? e.cause?.constraint_name;
        if (code === '23505' && constraint === 'flows_live_spec_anchor_uq' && input.spec) {
          throw new AnchorTakenError(input.spec.spec_ref.external_id);
        }
        throw err;
      });
    const row = rows[0];
    if (!row) throw new Error(`Insert returned no rows for ${flow_id}`);
    return rowToFlow(row);
  }

  async getWorkspaceMergedInto(workspaceId: string): Promise<string | undefined> {
    const rows = await this.db
      .select({ merged_into: workspaces.merged_into })
      .from(workspaces)
      .where(eq(workspaces.workspace_id, workspaceId))
      .limit(1);
    return rows[0]?.merged_into ?? undefined;
  }

  async getFlow(flowId: string): Promise<Flow | undefined> {
    const rows = await this.db.select().from(flows).where(eq(flows.flow_id, flowId)).limit(1);
    const row = rows[0];
    return row ? rowToFlow(row) : undefined;
  }

  async updateFlow(flowId: string, patch: UpdateFlowInput): Promise<Flow> {
    rejectStatusInFlowPatch(flowId, patch);
    const rows = await this.db
      .update(flows)
      .set(flowUpdateSet(patch))
      .where(eq(flows.flow_id, flowId))
      .returning();
    const row = rows[0];
    if (!row) throw new Error(`Unknown flow: ${flowId}`);
    return rowToFlow(row);
  }

  /**
   * Escritura condicional de status: un solo `UPDATE ... WHERE status NOT IN (...)`.
   *
   * La precondición se evalúa dentro del mismo statement que escribe, que es lo único
   * que cierra la carrera: con `SELECT` + chequeo en JS + `UPDATE` gana el último que
   * escribe, y dos requests MCP concurrentes alcanzan para resucitar un flow abortado
   * o para abortar uno ya `merged`. Cero filas devueltas = no escribí.
   */
  async updateFlowStatus(
    flowId: string,
    transition: FlowStatusTransition,
    blockedFrom: readonly FlowStatus[],
  ): Promise<FlowStatusWriteResult> {
    const set = { ...flowUpdateSet(transition), status: transition.status };
    const where =
      blockedFrom.length === 0
        ? eq(flows.flow_id, flowId)
        : and(eq(flows.flow_id, flowId), notInArray(flows.status, [...blockedFrom]));
    const rows = await this.db.update(flows).set(set).where(where).returning();
    const row = rows[0];
    if (row) return { applied: true, flow: rowToFlow(row) };
    // No escribimos. Leemos para poder decir *por qué* (status bloqueado vs. flow
    // inexistente); esta lectura no es parte de la decisión, así que no reabre la
    // carrera — la decisión ya la tomó el UPDATE.
    return { applied: false, flow: await this.getFlow(flowId) };
  }

  async listFlows(tenantId: string, project?: string): Promise<Flow[]> {
    const where =
      project !== undefined
        ? and(eq(flows.tenant_id, tenantId), eq(flows.project, project))
        : eq(flows.tenant_id, tenantId);
    const rows = await this.db.select().from(flows).where(where).orderBy(desc(flows.created_at));
    return rows.map(rowToFlow);
  }

  async listFlowsBySlug(tenantId: string, slug: string, projects?: string[]): Promise<Flow[]> {
    if (projects && projects.length === 0) return [];
    const rows = await this.db
      .select()
      .from(flows)
      .where(
        and(
          eq(flows.tenant_id, tenantId),
          eq(flows.slug, slug),
          ...(projects ? [inArray(flows.project, projects)] : []),
        ),
      )
      .orderBy(asc(flows.flow_id));
    return rows.map(rowToFlow);
  }

  async listFlowSummaries(tenantId: string, projects?: string[]): Promise<FlowSummary[]> {
    if (projects && projects.length === 0) return [];
    const scope = and(eq(flows.tenant_id, tenantId), ...(projects ? [inArray(flows.project, projects)] : []));
    // Dos consultas y sin los campos pesados: de las referencias sólo sale el link.
    const rows = await this.db
      .select({
        flow_id: flows.flow_id,
        tenant_id: flows.tenant_id,
        project: flows.project,
        slug: flows.slug,
        title: flows.title,
        status: flows.status,
        current_phase: flows.current_phase,
        updated_at: flows.updated_at,
        merged_from: flows.merged_from,
        epic_external_id: flows.epic_external_id,
        anchor: sql<string | null>`${flows.spec_ref}->>'external_id'`,
        prd_url: sql<string | null>`${flows.prd_ref}->>'url'`,
        rfc_url: sql<string | null>`${flows.rfc_ref}->>'url'`,
        change_note_url: sql<string | null>`${flows.change_note_ref}->>'url'`,
      })
      .from(flows)
      .where(scope);
    const storyRows = await this.db
      .select({ flow_id: stories.flow_id, external_id: stories.external_id })
      .from(stories)
      .innerJoin(flows, eq(stories.flow_id, flows.flow_id))
      .where(scope);
    const keysByFlow = new Map<string, string[]>();
    for (const r of storyRows) {
      const keys = keysByFlow.get(r.flow_id);
      if (keys) keys.push(r.external_id);
      else keysByFlow.set(r.flow_id, [r.external_id]);
    }
    return rows.map((r) =>
      toFlowSummary(
        {
          flow_id: r.flow_id,
          tenant_id: r.tenant_id,
          project: r.project,
          slug: r.slug,
          title: r.title,
          status: r.status,
          current_phase: r.current_phase,
          updated_at: r.updated_at.toISOString(),
          ...(r.merged_from ? { merged_from: r.merged_from } : {}),
          ...(r.prd_url ? { prd_url: r.prd_url } : {}),
          ...(r.rfc_url ? { rfc_url: r.rfc_url } : {}),
          ...(r.change_note_url ? { change_note_url: r.change_note_url } : {}),
        },
        [r.anchor, r.epic_external_id, ...(keysByFlow.get(r.flow_id) ?? [])],
      ),
    );
  }

  async countActiveFlowsByProject(tenantId: string): Promise<Map<string, number>> {
    const rows = await this.db
      .select({ project: flows.project, n: sql<number>`count(*)::int` })
      .from(flows)
      .where(and(eq(flows.tenant_id, tenantId), notInArray(flows.status, ['merged', 'aborted'])))
      .groupBy(flows.project);
    return new Map(rows.map((r) => [r.project, r.n]));
  }

  async appendEvent(input: AppendEventInput): Promise<FlowEvent> {
    return await this.db.transaction(async (tx) => {
      const exists = await tx
        .select({ id: flows.flow_id })
        .from(flows)
        .where(eq(flows.flow_id, input.flow_id))
        .limit(1);
      if (exists.length === 0) {
        throw new Error(`Cannot append event to unknown flow: ${input.flow_id}`);
      }
      const seqRows = await tx
        .select({ next: sql<number>`coalesce(max(${flow_events.seq}), 0) + 1` })
        .from(flow_events)
        .where(eq(flow_events.flow_id, input.flow_id));
      const nextSeq = Number(seqRows[0]?.next ?? 1);
      const inserted = await tx
        .insert(flow_events)
        .values({
          flow_id: input.flow_id,
          seq: nextSeq,
          type: input.type,
          actor: input.actor,
          payload: input.payload,
        })
        .returning();
      const row = inserted[0];
      if (!row) throw new Error('Failed to insert event');
      return {
        flow_id: row.flow_id,
        type: row.type as FlowEventType,
        actor: row.actor,
        payload: row.payload as Record<string, unknown>,
        ts: row.ts.toISOString(),
      } satisfies FlowEvent;
    });
  }

  async listEvents(flowId: string): Promise<FlowEvent[]> {
    const rows = await this.db
      .select()
      .from(flow_events)
      .where(eq(flow_events.flow_id, flowId))
      .orderBy(asc(flow_events.seq));
    return rows.map((row) => ({
      flow_id: row.flow_id,
      type: row.type as FlowEventType,
      actor: row.actor,
      payload: row.payload as Record<string, unknown>,
      ts: row.ts.toISOString(),
    }));
  }

  async listFlowsWithEvents(
    tenantId: string,
    project: string,
    range: { from: string; to: string },
  ): Promise<FlowWithEvents[]> {
    // Flows del workspace cuyo flow.started cae en el rango (idx_flows_tenant_project + PK de eventos).
    const startedIn = this.db
      .select({ id: flow_events.flow_id })
      .from(flow_events)
      .innerJoin(flows, eq(flows.flow_id, flow_events.flow_id))
      .where(
        and(
          eq(flows.tenant_id, tenantId),
          eq(flows.project, project),
          eq(flow_events.type, 'flow.started'),
          gte(flow_events.ts, new Date(range.from)),
          lt(flow_events.ts, new Date(range.to)),
        ),
      );
    const [flowRows, eventRows] = await Promise.all([
      this.db.select().from(flows).where(inArray(flows.flow_id, startedIn)),
      this.db
        .select()
        .from(flow_events)
        .where(inArray(flow_events.flow_id, startedIn))
        .orderBy(asc(flow_events.flow_id), asc(flow_events.seq)),
    ]);
    const byFlow = new Map<string, FlowEvent[]>();
    for (const row of eventRows) {
      const ev: FlowEvent = {
        flow_id: row.flow_id,
        type: row.type as FlowEventType,
        actor: row.actor,
        payload: row.payload as Record<string, unknown>,
        ts: row.ts.toISOString(),
      };
      const arr = byFlow.get(row.flow_id);
      if (arr) arr.push(ev);
      else byFlow.set(row.flow_id, [ev]);
    }
    return flowRows.map((r) => ({ flow: rowToFlow(r), events: byFlow.get(r.flow_id) ?? [] }));
  }

  async createStory(input: CreateStoryInput): Promise<Story> {
    const existing = await this.db
      .select({ id: flows.flow_id })
      .from(flows)
      .where(eq(flows.flow_id, input.flow_id))
      .limit(1);
    if (existing.length === 0) {
      throw new Error(`Cannot create story for unknown flow: ${input.flow_id}`);
    }
    const story_id = `${input.flow_id}::${input.external_id}${input.rework ? `~${input.rework}` : ''}`;
    const rows = await this.db
      .insert(stories)
      .values({
        story_id,
        flow_id: input.flow_id,
        external_id: input.external_id,
        external_url: input.external_url,
        rework: input.rework ?? 0,
        title: input.title,
        description: input.description ?? null,
        acceptance_criteria: input.acceptance_criteria,
        status: 'created',
        target_repo: input.target_repo ?? null,
        component: input.component ?? null,
        component_kind: input.component_kind ?? null,
        criteria_confirmed_by: input.criteria_confirmation?.by ?? null,
        criteria_confirmed_at: input.criteria_confirmation ? new Date(input.criteria_confirmation.at) : null,
        criteria_self_signed: input.criteria_confirmation?.self_signed ?? null,
        blocked_by: input.blocked_by ?? [],
      })
      .returning();
    const row = rows[0];
    if (!row) throw new Error(`Insert returned no rows for ${story_id}`);
    return rowToStory(row);
  }

  async getStory(storyId: string): Promise<Story | undefined> {
    const rows = await this.db
      .select()
      .from(stories)
      .where(eq(stories.story_id, storyId))
      .limit(1);
    const row = rows[0];
    return row ? rowToStory(row) : undefined;
  }

  async listStoriesByFlow(flowId: string): Promise<Story[]> {
    const rows = await this.db
      .select()
      .from(stories)
      .where(eq(stories.flow_id, flowId))
      .orderBy(asc(stories.created_at));
    return rows.map(rowToStory);
  }

  async listLiveStoriesByExternalId(tenantId: string, externalId: string, projects?: string[]): Promise<Story[]> {
    if (projects && projects.length === 0) return [];
    const rows = await this.db
      .select({ s: stories })
      .from(stories)
      .innerJoin(flows, eq(flows.flow_id, stories.flow_id))
      .where(
        and(
          eq(flows.tenant_id, tenantId),
          ne(flows.status, 'aborted'),
          eq(stories.external_id, externalId),
          notInArray(stories.status, ['merged', 'discarded']),
          ...(projects ? [inArray(flows.project, projects)] : []),
        ),
      );
    return rows.map((r) => rowToStory(r.s));
  }

  async updateStory(storyId: string, patch: UpdateStoryInput): Promise<Story> {
    const update: Record<string, unknown> = { updated_at: new Date() };
    if (patch.title !== undefined) update.title = patch.title;
    if (patch.acceptance_criteria !== undefined) update.acceptance_criteria = patch.acceptance_criteria;
    if (patch.blocked_by !== undefined) update.blocked_by = patch.blocked_by;
    if (patch.criteria_confirmation !== undefined) {
      update.criteria_confirmed_by = patch.criteria_confirmation?.by ?? null;
      update.criteria_confirmed_at = patch.criteria_confirmation ? new Date(patch.criteria_confirmation.at) : null;
      update.criteria_self_signed = patch.criteria_confirmation?.self_signed ?? null;
    }
    if (patch.status !== undefined) update.status = patch.status;
    if (patch.assignee !== undefined) update.assignee = patch.assignee;
    if (patch.pr_url !== undefined) update.pr_url = patch.pr_url;
    if (patch.qa_plan !== undefined) update.qa_plan = patch.qa_plan;
    if (patch.qa_verdict !== undefined) update.qa_verdict = patch.qa_verdict;
    if (patch.qa_block_reason !== undefined) update.qa_block_reason = patch.qa_block_reason; // null clears
    if (patch.qa_results !== undefined) update.qa_results = patch.qa_results; // null clears
    if (patch.qa_envelope !== undefined) update.qa_envelope = patch.qa_envelope; // null clears
    if (patch.review_envelope !== undefined) update.review_envelope = patch.review_envelope; // null clears

    const rows = await this.db
      .update(stories)
      .set(update)
      .where(eq(stories.story_id, storyId))
      .returning();
    const row = rows[0];
    if (!row) throw new Error(`Unknown story: ${storyId}`);
    return rowToStory(row);
  }

  async recordApproval(input: RecordApprovalInput): Promise<Approval> {
    const existing = await this.db
      .select({ id: flows.flow_id })
      .from(flows)
      .where(eq(flows.flow_id, input.flow_id))
      .limit(1);
    if (existing.length === 0) {
      throw new Error(`Cannot record approval for unknown flow: ${input.flow_id}`);
    }
    const rows = await this.db
      .insert(flow_approvals)
      .values({
        id: randomUUID(),
        tenant_id: input.tenant_id,
        flow_id: input.flow_id,
        artifact: input.artifact,
        sha256: input.sha256,
        approved_by: input.approved_by,
        approver_roles: input.approver_roles,
        self_signed: input.self_signed,
      })
      .returning();
    const row = rows[0];
    if (!row) throw new Error(`Insert returned no rows for approval of ${input.flow_id}`);
    return rowToApproval(row);
  }

  async listApprovals(flowId: string): Promise<Approval[]> {
    const rows = await this.db
      .select()
      .from(flow_approvals)
      .where(eq(flow_approvals.flow_id, flowId))
      .orderBy(asc(flow_approvals.approved_at));
    return rows.map(rowToApproval);
  }

  async invalidateApprovals(
    flowId: string,
    artifacts: readonly ApprovalArtifact[],
    reason: ApprovalInvalidationReason,
  ): Promise<Approval[]> {
    if (artifacts.length === 0) return [];
    const rows = await this.db
      .update(flow_approvals)
      .set({ invalidated_at: new Date(), invalidated_reason: reason })
      .where(
        and(
          eq(flow_approvals.flow_id, flowId),
          inArray(flow_approvals.artifact, [...artifacts]),
          isNull(flow_approvals.invalidated_at),
        ),
      )
      .returning();
    return rows.map(rowToApproval);
  }

  async createApprovalRequest(input: ApprovalRequest): Promise<ApprovalRequest> {
    const rows = await this.db
      .insert(approval_requests)
      .values({
        token_hash: input.token_hash,
        tenant_id: input.tenant_id,
        flow_id: input.flow_id,
        artifact: input.artifact,
        sha256: input.sha256,
        requested_by: input.requested_by,
        expires_at: new Date(input.expires_at),
        used_at: input.used_at ? new Date(input.used_at) : null,
      })
      .returning();
    const row = rows[0];
    if (!row) throw new Error(`Insert returned no rows for approval request of ${input.flow_id}`);
    return rowToApprovalRequest(row);
  }

  async consumeApprovalRequest(tokenHash: string, now: Date): Promise<boolean> {
    const rows = await this.db
      .update(approval_requests)
      .set({ used_at: now })
      .where(
        and(
          eq(approval_requests.token_hash, tokenHash),
          isNull(approval_requests.used_at),
          gt(approval_requests.expires_at, now),
        ),
      )
      .returning({ token_hash: approval_requests.token_hash });
    return rows.length === 1;
  }

  async getApprovalRequest(tokenHash: string): Promise<ApprovalRequest | undefined> {
    const rows = await this.db
      .select()
      .from(approval_requests)
      .where(eq(approval_requests.token_hash, tokenHash))
      .limit(1);
    const row = rows[0];
    return row ? rowToApprovalRequest(row) : undefined;
  }

  async createReleaseApprovalRequest(input: ReleaseApprovalRequest): Promise<ReleaseApprovalRequest> {
    const rows = await this.db
      .insert(release_approval_requests)
      .values({
        token_hash: input.token_hash,
        tenant_id: input.tenant_id,
        workspace_id: input.workspace_id,
        repo: input.repo,
        tag: input.tag,
        commit_sha: input.commit_sha,
        notes: input.notes ?? null,
        requested_by: input.requested_by,
        requested_at: input.requested_at ? new Date(input.requested_at) : null,
        expires_at: new Date(input.expires_at),
        used_at: input.used_at ? new Date(input.used_at) : null,
      })
      .returning();
    const row = rows[0];
    if (!row) throw new Error(`Insert returned no rows for release approval request of ${input.tag}`);
    return rowToReleaseRequest(row);
  }

  async getReleaseApprovalRequest(tokenHash: string): Promise<ReleaseApprovalRequest | undefined> {
    const rows = await this.db
      .select()
      .from(release_approval_requests)
      .where(eq(release_approval_requests.token_hash, tokenHash))
      .limit(1);
    const row = rows[0];
    return row ? rowToReleaseRequest(row) : undefined;
  }

  async consumeReleaseApprovalRequest(tokenHash: string, now: Date): Promise<boolean> {
    const rows = await this.db
      .update(release_approval_requests)
      .set({ used_at: now })
      .where(
        and(
          eq(release_approval_requests.token_hash, tokenHash),
          isNull(release_approval_requests.used_at),
          gt(release_approval_requests.expires_at, now),
          // Chequeo y consumo en un solo UPDATE: no hay una aprobación más nueva del mismo tag.
          sql`NOT EXISTS (
            SELECT 1 FROM ${release_approvals}
            WHERE ${release_approvals.tenant_id} = ${release_approval_requests.tenant_id}
              AND ${release_approvals.workspace_id} = ${release_approval_requests.workspace_id}
              AND ${release_approvals.repo} = ${release_approval_requests.repo}
              AND ${release_approvals.tag} = ${release_approval_requests.tag}
              AND ${release_approvals.commit_sha} <> ${release_approval_requests.commit_sha}
              AND ${release_approvals.approved_at} >= coalesce(
                ${release_approval_requests.requested_at},
                ${release_approval_requests.expires_at} - make_interval(secs => ${sql.raw(String(APPROVAL_LINK_TTL_MS / 1000))})
              )
          )`,
        ),
      )
      .returning({ token_hash: release_approval_requests.token_hash });
    return rows.length === 1;
  }

  async recordReleaseApproval(
    input: Omit<ReleaseApproval, 'id' | 'approved_at'> & { requested_at?: string },
  ): Promise<ReleaseApproval> {
    const values = {
      tenant_id: input.tenant_id,
      workspace_id: input.workspace_id,
      repo: input.repo,
      tag: input.tag,
      commit_sha: input.commit_sha,
      approved_by: input.approved_by,
      approver_roles: input.approver_roles,
      self_signed: input.self_signed,
    };
    const rows = await this.db
      .insert(release_approvals)
      .values({ id: randomUUID(), ...values })
      .onConflictDoUpdate({
        target: [release_approvals.tenant_id, release_approvals.workspace_id, release_approvals.repo, release_approvals.tag],
        set: { ...values, id: randomUUID(), approved_at: new Date() },
        // No pisa la aprobación de otro commit hecha después del pedido (el consumo del link ya lo
        // chequea, pero entre el consumo y este upsert puede entrar otra).
        ...(input.requested_at
          ? {
              setWhere: sql`${release_approvals.commit_sha} = ${input.commit_sha} OR ${release_approvals.approved_at} < ${new Date(input.requested_at).toISOString()}::timestamptz`,
            }
          : {}),
      })
      .returning();
    const row = rows[0];
    if (!row) {
      if (input.requested_at) throw new ReleaseApprovalConflictError(input.tag);
      throw new Error(`Insert returned no rows for release approval of ${input.tag}`);
    }
    return rowToReleaseApproval(row);
  }

  async getReleaseApproval(tenantId: string, workspaceId: string, repo: string, tag: string): Promise<ReleaseApproval | undefined> {
    const rows = await this.db
      .select()
      .from(release_approvals)
      .where(
        and(
          eq(release_approvals.tenant_id, tenantId),
          eq(release_approvals.workspace_id, workspaceId),
          eq(release_approvals.repo, repo),
          eq(release_approvals.tag, tag),
        ),
      )
      .limit(1);
    const row = rows[0];
    return row ? rowToReleaseApproval(row) : undefined;
  }
}

function rowToReleaseRequest(row: typeof release_approval_requests.$inferSelect): ReleaseApprovalRequest {
  return {
    token_hash: row.token_hash,
    tenant_id: row.tenant_id,
    workspace_id: row.workspace_id,
    repo: row.repo,
    tag: row.tag,
    commit_sha: row.commit_sha,
    ...(row.notes !== null ? { notes: row.notes } : {}),
    requested_by: row.requested_by,
    ...(row.requested_at ? { requested_at: row.requested_at.toISOString() } : {}),
    expires_at: row.expires_at.toISOString(),
    ...(row.used_at ? { used_at: row.used_at.toISOString() } : {}),
  };
}

function rowToReleaseApproval(row: typeof release_approvals.$inferSelect): ReleaseApproval {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    workspace_id: row.workspace_id,
    repo: row.repo,
    tag: row.tag,
    commit_sha: row.commit_sha,
    approved_by: row.approved_by,
    approver_roles: row.approver_roles,
    self_signed: row.self_signed,
    approved_at: row.approved_at.toISOString(),
  };
}

function rowToApprovalRequest(row: typeof approval_requests.$inferSelect): ApprovalRequest {
  return {
    token_hash: row.token_hash,
    tenant_id: row.tenant_id,
    flow_id: row.flow_id,
    artifact: row.artifact as ApprovalArtifact,
    sha256: row.sha256,
    requested_by: row.requested_by,
    expires_at: row.expires_at.toISOString(),
    ...(row.used_at ? { used_at: row.used_at.toISOString() } : {}),
  };
}

function rowToApproval(row: typeof flow_approvals.$inferSelect): Approval {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    flow_id: row.flow_id,
    artifact: row.artifact as ApprovalArtifact,
    sha256: row.sha256,
    approved_by: row.approved_by,
    approver_roles: row.approver_roles,
    self_signed: row.self_signed,
    approved_at: row.approved_at.toISOString(),
    ...(row.invalidated_at ? { invalidated_at: row.invalidated_at.toISOString() } : {}),
    ...(row.invalidated_reason
      ? { invalidated_reason: row.invalidated_reason as ApprovalInvalidationReason }
      : {}),
  };
}

/**
 * Columnas a escribir de un patch de flow. **No incluye `status`**: lo agrega sólo
 * `updateFlowStatus`, que es el único camino con precondición.
 */
function flowUpdateSet(patch: UpdateFlowInput): Record<string, unknown> {
  const update: Record<string, unknown> = { updated_at: new Date() };
  if (patch.current_phase !== undefined) update.current_phase = patch.current_phase;
  if (patch.prd_ref !== undefined) update.prd_ref = patch.prd_ref;
  if (patch.change_note_ref !== undefined) update.change_note_ref = patch.change_note_ref;
  if (patch.rfc_ref !== undefined) update.rfc_ref = patch.rfc_ref;
  if (patch.epic_external_id !== undefined) update.epic_external_id = patch.epic_external_id;
  if (patch.architecture_mode !== undefined) update.architecture_mode = patch.architecture_mode;
  if (patch.codebase_status !== undefined) update.codebase_status = patch.codebase_status;
  if (patch.existing_repo !== undefined) update.existing_repo = patch.existing_repo;
  if (patch.components !== undefined) update.components = patch.components;
  if (patch.adr_refs !== undefined) update.adr_refs = patch.adr_refs;
  if (patch.adr_count !== undefined) update.adr_count = patch.adr_count;
  if (patch.initiative_type !== undefined) update.initiative_type = patch.initiative_type;
  if (patch.doc_folder_path !== undefined) update.doc_folder_path = patch.doc_folder_path;
  if (patch.backlog_draft !== undefined) update.backlog_draft = patch.backlog_draft;
  if (patch.spec_ref !== undefined) update.spec_ref = patch.spec_ref;
  if (patch.spec_context !== undefined) update.spec_context = patch.spec_context;
  if (patch.functional_qa !== undefined) update.functional_qa = patch.functional_qa;
  return update;
}

function rowToFlow(row: typeof flows.$inferSelect): Flow {
  return {
    flow_id: row.flow_id,
    tenant_id: row.tenant_id,
    project: row.project,
    slug: row.slug,
    title: row.title,
    status: row.status as FlowStatus,
    current_phase: row.current_phase as CurrentPhase,
    prd_ref: (row.prd_ref as ArtifactRef | null) ?? undefined,
    change_note_ref: (row.change_note_ref as ArtifactRef | null) ?? undefined,
    rfc_ref: (row.rfc_ref as ArtifactRef | null) ?? undefined,
    epic_external_id: row.epic_external_id ?? undefined,
    architecture_mode: (row.architecture_mode as ArchitectureMode | null) ?? undefined,
    codebase_status: (row.codebase_status as CodebaseStatus | null) ?? undefined,
    existing_repo: row.existing_repo ?? undefined,
    components: (row.components as FlowComponent[] | null) ?? undefined,
    doc_folder_path: row.doc_folder_path ?? undefined,
    initiative_type: (row.initiative_type as InitiativeType | null) ?? undefined,
    adr_refs: (row.adr_refs as ArtifactRef[] | null) ?? undefined,
    adr_count: row.adr_count ?? undefined,
    backlog_draft: (row.backlog_draft as BacklogDraft | null) ?? undefined,
    origin: (row.origin as FlowOrigin | null) ?? undefined,
    creation: (row.creation as FlowCreation | null) ?? undefined,
    doc_stores: row.doc_stores ?? undefined,
    spec_ref: (row.spec_ref as Flow['spec_ref'] | null) ?? undefined,
    spec_context: (row.spec_context as Flow['spec_context'] | null) ?? undefined,
    functional_qa: (row.functional_qa as Flow['functional_qa'] | null) ?? undefined,
    merged_from: row.merged_from ?? undefined,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

function rowToStory(row: typeof stories.$inferSelect): Story {
  return {
    story_id: row.story_id,
    flow_id: row.flow_id,
    external_id: row.external_id,
    external_url: row.external_url,
    title: row.title,
    ...(row.description !== null && row.description !== undefined ? { description: row.description } : {}),
    acceptance_criteria: row.acceptance_criteria as string[],
    status: row.status as StoryStatus,
    assignee: row.assignee ?? undefined,
    target_repo: row.target_repo ?? undefined,
    component: row.component ?? undefined,
    component_kind: (row.component_kind as ComponentKind | null) ?? undefined,
    pr_url: row.pr_url ?? undefined,
    qa_plan: (row.qa_plan as StoryQaPlan | null) ?? undefined,
    qa_verdict: (row.qa_verdict as QaVerdict | null) ?? undefined,
    qa_block_reason: row.qa_block_reason ?? undefined,
    qa_results: (row.qa_results as StoryQaResult[] | null) ?? undefined,
    qa_envelope: (row.qa_envelope as StoryQaEnvelope | null) ?? undefined,
    review_envelope: (row.review_envelope as StoryReviewEnvelopeAny | null) ?? undefined,
    ...(row.criteria_confirmed_by ? { criteria_confirmed_by: row.criteria_confirmed_by } : {}),
    ...(row.criteria_confirmed_at ? { criteria_confirmed_at: row.criteria_confirmed_at.toISOString() } : {}),
    ...(row.criteria_self_signed !== null && row.criteria_self_signed !== undefined ? { criteria_self_signed: row.criteria_self_signed } : {}),
    ...(Array.isArray(row.blocked_by) && row.blocked_by.length > 0 ? { blocked_by: row.blocked_by as string[] } : {}),
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}
