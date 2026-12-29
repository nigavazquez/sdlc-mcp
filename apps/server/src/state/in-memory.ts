import { createHash, randomUUID } from 'node:crypto';
import type {
  Approval,
  ApprovalArtifact,
  ApprovalRequest,
  ReleaseApproval,
  ReleaseApprovalRequest,
  ApprovalInvalidationReason,
  Flow,
  FlowEvent,
  FlowStatus,
  Story,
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
import { toFlowSummary } from './flow-search.js';

export class InMemoryFlowStore implements FlowStore {
  private readonly flows = new Map<string, Flow>();
  private readonly events: FlowEvent[] = [];
  private readonly stories = new Map<string, Story>();
  private readonly approvals: Approval[] = [];
  private readonly approvalRequests = new Map<string, ApprovalRequest>();
  private readonly releaseRequests = new Map<string, ReleaseApprovalRequest>();
  private readonly releaseApprovals = new Map<string, ReleaseApproval>();

  async createFlow(input: CreateFlowInput): Promise<Flow> {
    const flow_id = `${input.tenant_id}:${input.project}:${input.slug}`;
    if (this.flows.has(flow_id)) {
      throw new Error(`Flow already exists: ${flow_id}`);
    }
    // Misma unicidad que el índice parcial de Postgres: un ancla, un solo flow ticket vivo.
    const anchor = input.origin === 'ticket' ? input.spec?.spec_ref.external_id : undefined;
    if (
      anchor !== undefined &&
      [...this.flows.values()].some(
        (f) =>
          f.tenant_id === input.tenant_id &&
          f.project === input.project &&
          f.origin === 'ticket' &&
          f.status !== 'aborted' &&
          f.spec_ref?.external_id === anchor,
      )
    ) {
      throw new AnchorTakenError(anchor);
    }
    const now = new Date().toISOString();
    const flow: Flow = {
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
      ...(input.initiative_type !== undefined ? { initiative_type: input.initiative_type } : {}),
      ...(input.origin !== undefined ? { origin: input.origin } : {}),
      ...(input.creation !== undefined ? { creation: input.creation } : {}),
      ...(input.doc_stores !== undefined ? { doc_stores: input.doc_stores } : {}),
      adr_count: 0,
      created_at: now,
      updated_at: now,
    };
    this.flows.set(flow_id, flow);
    return flow;
  }

  /** workspace_id → destino al que se unió. Sólo lo llenan los tests. */
  private readonly mergedInto = new Map<string, string>();

  /** Helper de tests: marca el workspace como unido a otro. */
  setWorkspaceMergedInto(workspaceId: string, into: string): void {
    this.mergedInto.set(workspaceId, into);
  }

  /** Helper de tests: deja el flow como historial de `from`, ahora dentro de `into`. */
  archiveFlow(flowId: string, from: string, into: string): void {
    const f = this.flows.get(flowId);
    if (!f) throw new Error(`Unknown flow: ${flowId}`);
    this.flows.set(flowId, { ...f, project: into, merged_from: from });
  }

  async getWorkspaceMergedInto(workspaceId: string): Promise<string | undefined> {
    return this.mergedInto.get(workspaceId);
  }

  async getFlow(flowId: string): Promise<Flow | undefined> {
    return this.flows.get(flowId);
  }

  async updateFlow(flowId: string, patch: UpdateFlowInput): Promise<Flow> {
    rejectStatusInFlowPatch(flowId, patch);
    const existing = this.flows.get(flowId);
    if (!existing) throw new Error(`Unknown flow: ${flowId}`);
    return this.applyFlowPatch(existing, patch);
  }

  /**
   * Escritura condicional de status. El equivalente en memoria del
   * `UPDATE ... WHERE status NOT IN (...)` de Postgres.
   *
   * Todo el cuerpo es sincrónico a propósito: entre el `get`, el chequeo de
   * `blockedFrom` y el `set` no hay ni un `await`, así que no hay ventana donde
   * otro request se meta. Si esto se escribiera como `getFlow()` + chequeo +
   * `updateFlow()` volvería la misma carrera que el método existe para cerrar, y el
   * test de la carrera dejaría de valer para las dos implementaciones.
   */
  async updateFlowStatus(
    flowId: string,
    transition: FlowStatusTransition,
    blockedFrom: readonly FlowStatus[],
  ): Promise<FlowStatusWriteResult> {
    const existing = this.flows.get(flowId);
    if (!existing) return { applied: false, flow: undefined };
    if (blockedFrom.includes(existing.status)) return { applied: false, flow: existing };
    return { applied: true, flow: this.applyFlowPatch(existing, transition) };
  }

  /** Merge sincrónico del patch sobre el flow, sin puntos de suspensión. */
  private applyFlowPatch(existing: Flow, patch: UpdateFlowInput | FlowStatusTransition): Flow {
    const next: Flow = {
      ...existing,
      ...patch,
      ...(patch.adr_refs !== undefined ? { adr_refs: patch.adr_refs } : {}),
      ...(patch.adr_count !== undefined ? { adr_count: patch.adr_count } : {}),
      updated_at: new Date().toISOString(),
    };
    this.flows.set(existing.flow_id, next);
    return next;
  }

  async listFlows(tenantId: string, project?: string): Promise<Flow[]> {
    return [...this.flows.values()].filter(
      (f) => f.tenant_id === tenantId && (project === undefined || f.project === project),
    );
  }

  async listFlowsBySlug(tenantId: string, slug: string, projects?: string[]): Promise<Flow[]> {
    return [...this.flows.values()]
      .filter((f) => f.tenant_id === tenantId && f.slug === slug && (!projects || projects.includes(f.project)))
      .sort((a, b) => (a.flow_id < b.flow_id ? -1 : a.flow_id > b.flow_id ? 1 : 0));
  }

  async listFlowSummaries(tenantId: string, projects?: string[]): Promise<FlowSummary[]> {
    if (projects && projects.length === 0) return [];
    const keysByFlow = new Map<string, Set<string>>();
    for (const st of this.stories.values()) {
      const keys = keysByFlow.get(st.flow_id) ?? new Set<string>();
      keys.add(st.external_id);
      keysByFlow.set(st.flow_id, keys);
    }
    return [...this.flows.values()]
      .filter((f) => f.tenant_id === tenantId && (!projects || projects.includes(f.project)))
      .map((f) =>
        toFlowSummary(
          {
            flow_id: f.flow_id,
            tenant_id: f.tenant_id,
            project: f.project,
            slug: f.slug,
            title: f.title,
            status: f.status,
            current_phase: f.current_phase,
            updated_at: f.updated_at,
            ...(f.merged_from ? { merged_from: f.merged_from } : {}),
            ...(f.prd_ref?.url ? { prd_url: f.prd_ref.url } : {}),
            ...(f.rfc_ref?.url ? { rfc_url: f.rfc_ref.url } : {}),
            ...(f.change_note_ref?.url ? { change_note_url: f.change_note_ref.url } : {}),
          },
          [f.spec_ref?.external_id, f.epic_external_id, ...(keysByFlow.get(f.flow_id) ?? [])],
        ),
      );
  }

  async countActiveFlowsByProject(tenantId: string): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    for (const f of this.flows.values()) {
      if (f.tenant_id !== tenantId || f.status === 'merged' || f.status === 'aborted') continue;
      counts.set(f.project, (counts.get(f.project) ?? 0) + 1);
    }
    return counts;
  }

  async appendEvent(input: AppendEventInput): Promise<FlowEvent> {
    if (!this.flows.has(input.flow_id)) {
      throw new Error(`Cannot append event to unknown flow: ${input.flow_id}`);
    }
    const event: FlowEvent = {
      flow_id: input.flow_id,
      type: input.type,
      actor: input.actor,
      payload: input.payload,
      ts: new Date().toISOString(),
    };
    this.events.push(event);
    return event;
  }

  async listEvents(flowId: string): Promise<FlowEvent[]> {
    return this.events.filter((e) => e.flow_id === flowId);
  }

  async listFlowsWithEvents(
    tenantId: string,
    project: string,
    range: { from: string; to: string },
  ): Promise<FlowWithEvents[]> {
    const from = Date.parse(range.from);
    const to = Date.parse(range.to);
    const byFlow = new Map<string, FlowEvent[]>();
    for (const e of this.events) {
      const arr = byFlow.get(e.flow_id);
      if (arr) arr.push(e);
      else byFlow.set(e.flow_id, [e]);
    }
    const out: FlowWithEvents[] = [];
    for (const flow of this.flows.values()) {
      if (flow.tenant_id !== tenantId || flow.project !== project) continue;
      const events = byFlow.get(flow.flow_id) ?? [];
      const started = events.find((e) => e.type === 'flow.started');
      if (!started) continue;
      const t = Date.parse(started.ts);
      if (t >= from && t < to) out.push({ flow, events: [...events] });
    }
    return out;
  }

  async createStory(input: CreateStoryInput): Promise<Story> {
    if (!this.flows.has(input.flow_id)) {
      throw new Error(`Cannot create story for unknown flow: ${input.flow_id}`);
    }
    const story_id = `${input.flow_id}::${input.external_id}${input.rework ? `~${input.rework}` : ''}`;
    if (this.stories.has(story_id)) {
      throw new Error(`Story already exists: ${story_id}`);
    }
    const now = new Date().toISOString();
    const story: Story = {
      story_id,
      flow_id: input.flow_id,
      external_id: input.external_id,
      external_url: input.external_url,
      title: input.title,
      ...(input.description !== undefined ? { description: input.description } : {}),
      acceptance_criteria: input.acceptance_criteria,
      status: 'created',
      ...(input.target_repo !== undefined ? { target_repo: input.target_repo } : {}),
      ...(input.component !== undefined ? { component: input.component } : {}),
      ...(input.component_kind !== undefined ? { component_kind: input.component_kind } : {}),
      ...(input.criteria_confirmation
        ? {
            criteria_confirmed_by: input.criteria_confirmation.by,
            criteria_confirmed_at: input.criteria_confirmation.at,
            criteria_self_signed: input.criteria_confirmation.self_signed,
          }
        : {}),
      ...(input.blocked_by !== undefined && input.blocked_by.length > 0 ? { blocked_by: input.blocked_by } : {}),
      created_at: now,
      updated_at: now,
    };
    this.stories.set(story_id, story);
    return story;
  }

  async getStory(storyId: string): Promise<Story | undefined> {
    const found = this.stories.get(storyId);
    return found ? { ...found } : undefined;
  }

  async listStoriesByFlow(flowId: string): Promise<Story[]> {
    return [...this.stories.values()]
      .filter((s) => s.flow_id === flowId)
      .map((s) => ({ ...s }));
  }

  async listLiveStoriesByExternalId(tenantId: string, externalId: string, projects?: string[]): Promise<Story[]> {
    const out: Story[] = [];
    for (const st of this.stories.values()) {
      if (st.external_id !== externalId || st.status === 'merged' || st.status === 'discarded') continue;
      const flow = this.flows.get(st.flow_id);
      if (!flow || flow.tenant_id !== tenantId || flow.status === 'aborted') continue;
      if (projects && !projects.includes(flow.project)) continue;
      out.push({ ...st });
    }
    return out;
  }

  async updateStory(storyId: string, patch: UpdateStoryInput): Promise<Story> {
    const existing = this.stories.get(storyId);
    if (!existing) throw new Error(`Unknown story: ${storyId}`);
    const next: Story = {
      ...existing,
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.acceptance_criteria !== undefined ? { acceptance_criteria: patch.acceptance_criteria } : {}),
      ...(patch.blocked_by !== undefined ? { blocked_by: patch.blocked_by.length > 0 ? patch.blocked_by : undefined } : {}),
      ...(patch.criteria_confirmation !== undefined
        ? {
            criteria_confirmed_by: patch.criteria_confirmation?.by,
            criteria_confirmed_at: patch.criteria_confirmation?.at,
            criteria_self_signed: patch.criteria_confirmation?.self_signed,
          }
        : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.assignee !== undefined ? { assignee: patch.assignee } : {}),
      ...(patch.pr_url !== undefined ? { pr_url: patch.pr_url } : {}),
      ...(patch.qa_plan !== undefined ? { qa_plan: patch.qa_plan } : {}),
      ...(patch.qa_verdict !== undefined ? { qa_verdict: patch.qa_verdict } : {}),
      ...(patch.qa_block_reason !== undefined
        ? { qa_block_reason: patch.qa_block_reason ?? undefined }
        : {}),
      ...(patch.qa_results !== undefined ? { qa_results: patch.qa_results ?? undefined } : {}),
      ...(patch.qa_envelope !== undefined ? { qa_envelope: patch.qa_envelope ?? undefined } : {}),
      ...(patch.review_envelope !== undefined
        ? { review_envelope: patch.review_envelope ?? undefined }
        : {}),
      updated_at: new Date().toISOString(),
    };
    this.stories.set(storyId, next);
    return next;
  }

  async recordApproval(input: RecordApprovalInput): Promise<Approval> {
    if (!this.flows.has(input.flow_id)) {
      throw new Error(`Cannot record approval for unknown flow: ${input.flow_id}`);
    }
    const approval: Approval = {
      id: randomUUID(),
      tenant_id: input.tenant_id,
      flow_id: input.flow_id,
      artifact: input.artifact,
      sha256: input.sha256,
      approved_by: input.approved_by,
      approver_roles: [...input.approver_roles],
      self_signed: input.self_signed,
      approved_at: new Date().toISOString(),
    };
    this.approvals.push(approval);
    return { ...approval, approver_roles: [...approval.approver_roles] };
  }

  async listApprovals(flowId: string): Promise<Approval[]> {
    return this.approvals
      .filter((a) => a.flow_id === flowId)
      .map((a) => ({ ...a, approver_roles: [...a.approver_roles] }));
  }

  async invalidateApprovals(
    flowId: string,
    artifacts: readonly ApprovalArtifact[],
    reason: ApprovalInvalidationReason,
  ): Promise<Approval[]> {
    const now = new Date().toISOString();
    const marked: Approval[] = [];
    for (const [i, a] of this.approvals.entries()) {
      if (a.flow_id !== flowId || a.invalidated_at !== undefined) continue;
      if (!artifacts.includes(a.artifact)) continue;
      const next: Approval = { ...a, invalidated_at: now, invalidated_reason: reason };
      this.approvals[i] = next;
      marked.push({ ...next, approver_roles: [...next.approver_roles] });
    }
    return marked;
  }

  async createApprovalRequest(input: ApprovalRequest): Promise<ApprovalRequest> {
    if (!this.flows.has(input.flow_id)) {
      throw new Error(`Cannot create approval request for unknown flow: ${input.flow_id}`);
    }
    if (this.approvalRequests.has(input.token_hash)) throw new Error('approval request already exists');
    this.approvalRequests.set(input.token_hash, { ...input });
    return { ...input };
  }

  async consumeApprovalRequest(tokenHash: string, now: Date): Promise<boolean> {
    // Sincrónico de punta a punta: sin await entre el chequeo y la escritura.
    const found = this.approvalRequests.get(tokenHash);
    if (!found || found.used_at !== undefined || Date.parse(found.expires_at) <= now.getTime()) return false;
    this.approvalRequests.set(tokenHash, { ...found, used_at: now.toISOString() });
    return true;
  }

  async getApprovalRequest(tokenHash: string): Promise<ApprovalRequest | undefined> {
    const found = this.approvalRequests.get(tokenHash);
    return found ? { ...found } : undefined;
  }

  async createReleaseApprovalRequest(input: ReleaseApprovalRequest): Promise<ReleaseApprovalRequest> {
    if (this.releaseRequests.has(input.token_hash)) throw new Error('release approval request already exists');
    this.releaseRequests.set(input.token_hash, { ...input });
    return { ...input };
  }

  async getReleaseApprovalRequest(tokenHash: string): Promise<ReleaseApprovalRequest | undefined> {
    const found = this.releaseRequests.get(tokenHash);
    return found ? { ...found } : undefined;
  }

  async consumeReleaseApprovalRequest(tokenHash: string, now: Date): Promise<boolean> {
    const found = this.releaseRequests.get(tokenHash);
    if (!found || found.used_at !== undefined || Date.parse(found.expires_at) <= now.getTime()) return false;
    const vigente = this.releaseApprovals.get(releaseKey(found.tenant_id, found.workspace_id, found.repo, found.tag));
    const pedidoEn = Date.parse(found.requested_at ?? found.expires_at) - (found.requested_at ? 0 : APPROVAL_LINK_TTL_MS);
    if (vigente && vigente.commit_sha !== found.commit_sha && Date.parse(vigente.approved_at) >= pedidoEn) return false;
    this.releaseRequests.set(tokenHash, { ...found, used_at: now.toISOString() });
    return true;
  }

  async recordReleaseApproval(
    input: Omit<ReleaseApproval, 'id' | 'approved_at'> & { requested_at?: string },
  ): Promise<ReleaseApproval> {
    const { requested_at, ...rest } = input;
    const prev = this.releaseApprovals.get(releaseKey(input.tenant_id, input.workspace_id, input.repo, input.tag));
    if (requested_at && prev && prev.commit_sha !== input.commit_sha && Date.parse(prev.approved_at) >= Date.parse(requested_at))
      throw new ReleaseApprovalConflictError(input.tag);
    const approval: ReleaseApproval = {
      ...rest,
      approver_roles: [...input.approver_roles],
      id: randomUUID(),
      approved_at: new Date().toISOString(),
    };
    this.releaseApprovals.set(releaseKey(input.tenant_id, input.workspace_id, input.repo, input.tag), approval);
    return { ...approval, approver_roles: [...approval.approver_roles] };
  }

  async getReleaseApproval(tenantId: string, workspaceId: string, repo: string, tag: string): Promise<ReleaseApproval | undefined> {
    const found = this.releaseApprovals.get(releaseKey(tenantId, workspaceId, repo, tag));
    return found ? { ...found, approver_roles: [...found.approver_roles] } : undefined;
  }
}

function releaseKey(tenantId: string, workspaceId: string, repo: string, tag: string): string {
  return JSON.stringify([tenantId, workspaceId, repo, tag]);
}

export function slugify(input: string): string {
  const base = input
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  if (base) return base;
  // Fallback if the title was all non-ASCII.
  return createHash('sha1').update(input).digest('hex').slice(0, 12);
}
