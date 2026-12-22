import type {
  GateAggregates,
  GateEventCounts,
  GateEventRow,
  GateLease,
  RefReportRow,
  GateStore,
  IssueBypassLeaseInput,
  IssueStoryLeaseInput,
} from './types.js';

/** GateStore para dev y tests. Sin `await` entre revocar e insertar: es atómico. */
export class InMemoryGateStore implements GateStore {
  private readonly leases = new Map<string, GateLease>();
  private readonly events: GateEventRow[] = [];

  async issueStoryLease(input: IssueStoryLeaseInput): Promise<GateLease> {
    for (const [hash, lease] of this.leases) {
      if (
        lease.kind === 'story' &&
        lease.story_id === input.story_id &&
        lease.revoked_at === null
      ) {
        this.leases.set(hash, { ...lease, revoked_at: input.created_at });
      }
    }
    const lease: GateLease = {
      ...input,
      kind: 'story',
      repo: null,
      branch: input.branch ?? null,
      reason: null,
      revoked_at: null,
    };
    this.leases.set(input.lease_hash, lease);
    return { ...lease };
  }

  async getLease(leaseHash: string): Promise<GateLease | undefined> {
    const lease = this.leases.get(leaseHash);
    return lease ? { ...lease } : undefined;
  }

  async bindAndRenew(
    leaseHash: string,
    binding: { repo: string; branch: string; expires_at: string },
  ): Promise<GateLease | undefined> {
    const lease = this.leases.get(leaseHash);
    if (!lease || lease.revoked_at !== null) return undefined;
    if (lease.repo !== null && lease.repo !== binding.repo) return undefined;
    if (lease.branch !== null && lease.branch !== binding.branch) return undefined;
    const updated = {
      ...lease,
      repo: binding.repo,
      branch: binding.branch,
      expires_at: binding.expires_at,
    };
    this.leases.set(leaseHash, updated);
    return { ...updated };
  }

  async insertEvents(rows: GateEventRow[]): Promise<void> {
    this.events.push(...rows.map((r) => ({ ...r, detail: { ...r.detail } })));
  }

  async findRefShas(
    tenantId: string,
    workspaceId: string,
    storyId: string,
    shas: string[],
  ): Promise<{ recorded: Set<string>; unattended: Set<string>; bypassed: Set<string> }> {
    const wanted = new Set(shas);
    const recorded = new Set<string>();
    const unattended = new Set<string>();
    const ownStory = new Set<string>();
    const viaBypass = new Set<string>();
    for (const e of this.events) {
      if (e.tenant_id !== tenantId || e.workspace_id !== workspaceId) continue;
      const sha = typeof e.detail['new_sha'] === 'string' ? e.detail['new_sha'].toLowerCase() : '';
      if (!wanted.has(sha)) continue;
      if (e.kind === 'ref.allowed' && e.story_id === storyId && e.lease_kind !== 'bypass') {
        recorded.add(sha);
        ownStory.add(sha);
      } else if (e.kind === 'ref.allowed' && e.lease_kind === 'bypass') {
        recorded.add(sha);
        viaBypass.add(sha);
      } else if (e.kind === 'ref.unattended') unattended.add(sha);
    }
    const bypassed = new Set([...viaBypass].filter((s) => !ownStory.has(s)));
    return { recorded, unattended, bypassed };
  }

  async findKnownRefShas(tenantId: string, workspaceId: string, shas: string[]): Promise<Set<string>> {
    const wanted = new Set(shas.map((s) => s.toLowerCase()));
    const known = new Set<string>();
    for (const e of this.events) {
      if (e.tenant_id !== tenantId || e.workspace_id !== workspaceId || e.kind !== 'ref.allowed') continue;
      if (e.lease_kind !== 'story' && e.lease_kind !== 'bypass') continue;
      const sha = typeof e.detail['new_sha'] === 'string' ? e.detail['new_sha'].toLowerCase() : '';
      if (wanted.has(sha)) known.add(sha);
    }
    return known;
  }

  async issueBypassLease(input: IssueBypassLeaseInput, event: GateEventRow): Promise<GateLease> {
    const lease: GateLease = {
      ...input,
      kind: 'bypass',
      story_id: null,
      flow_id: null,
      revoked_at: null,
    };
    this.leases.set(input.lease_hash, lease);
    this.events.push({ ...event, detail: { ...event.detail } });
    return { ...lease };
  }

  async aggregateEvents(
    tenantId: string,
    workspaceId: string,
    range: { from: string; to: string },
  ): Promise<GateAggregates> {
    const from = Date.parse(range.from);
    const to = Date.parse(range.to);
    const rows = this.events.filter((e) => {
      const t = Date.parse(e.created_at);
      return e.tenant_id === tenantId && e.workspace_id === workspaceId && t >= from && t < to;
    });
    const repos = new Map<string, GateAggregates['by_repo'][number]>();
    const reasons = new Map<string, number>();
    const bypasses: GateAggregates['bypasses'] = [];
    for (const e of rows) {
      let r = repos.get(e.repo);
      if (!r) {
        r = {
          repo: e.repo,
          commit_allowed: 0,
          commit_blocked: 0,
          edit_blocked: 0,
          protected_blocked: 0,
          release_allowed: 0,
          release_blocked: 0,
          ref_allowed: 0,
          ref_blocked: 0,
          ref_unattended: 0,
          audit_unrecorded: 0,
        };
        repos.set(e.repo, r);
      }
      const k = e.kind as string;
      if (k === 'commit.allowed') r.commit_allowed += 1;
      else if (k === 'commit.blocked') r.commit_blocked += 1;
      else if (k === 'edit.blocked') r.edit_blocked += 1;
      else if (k === 'protected.blocked') r.protected_blocked += 1;
      else if (k === 'release.allowed') r.release_allowed += 1;
      else if (k === 'release.blocked') r.release_blocked += 1;
      else if (k === 'ref.allowed') r.ref_allowed += 1;
      else if (k === 'ref.blocked') r.ref_blocked += 1;
      else if (k === 'ref.unattended') r.ref_unattended += 1;
      else if (k === 'audit.unrecorded') r.audit_unrecorded += 1;
      if (k === 'bypass.created') {
        bypasses.push({ user: e.user_id, reason: e.reason ?? '', created_at: e.created_at });
      } else if (e.reason && !k.endsWith('.allowed')) {
        // Motivo vacío o nulo no entra en by_reason (igual que postgres.ts).
        reasons.set(e.reason, (reasons.get(e.reason) ?? 0) + 1);
      }
    }
    return {
      by_repo: [...repos.values()].sort((a, b) => a.repo.localeCompare(b.repo)),
      by_reason: [...reasons.entries()]
        .map(([reason, n]) => ({ reason, n }))
        .sort((a, b) => b.n - a.n || a.reason.localeCompare(b.reason)),
      bypasses: bypasses.sort((a, b) => a.created_at.localeCompare(b.created_at)),
    };
  }

  async refReport(
    tenantId: string,
    workspaceId: string,
    q: { since: string; repo?: string },
  ): Promise<RefReportRow[]> {
    const from = Date.parse(q.since);
    const rows = new Map<string, RefReportRow>();
    for (const e of this.events) {
      if (e.tenant_id !== tenantId || e.workspace_id !== workspaceId) continue;
      if (Date.parse(e.created_at) < from) continue;
      const observedLocal = e.kind === 'ref.unattended' && e.detail['observed'] === true;
      // Los commits intermedios (detail.tip) no cuentan como permitidas.
      if (e.kind === 'ref.allowed' && e.detail['tip'] !== undefined) continue;
      if (e.kind !== 'ref.allowed' && e.kind !== 'ref.blocked' && !observedLocal) continue;
      if (q.repo && e.repo !== q.repo) continue;
      const reason = e.reason ?? '';
      const mode = typeof e.detail['mode'] === 'string' ? (e.detail['mode'] as string) : 'unknown';
      const key = JSON.stringify([e.repo, reason, mode]);
      let r = rows.get(key);
      if (!r) {
        r = { repo: e.repo, reason, mode, allowed: 0, would_deny: 0, denied: 0 };
        rows.set(key, r);
      }
      if (e.kind === 'ref.allowed') r.allowed += 1;
      else if (observedLocal || mode === 'observe') r.would_deny += 1;
      else if (mode === 'enforce') r.denied += 1;
    }
    const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    return [...rows.values()].sort(
      (a, b) => cmp(a.repo, b.repo) || cmp(a.reason, b.reason) || cmp(a.mode, b.mode),
    );
  }

  async countEvents(
    tenantId: string,
    workspaceId: string,
    since: string,
  ): Promise<GateEventCounts> {
    const from = Date.parse(since);
    const rows = this.events.filter(
      (e) =>
        e.tenant_id === tenantId &&
        e.workspace_id === workspaceId &&
        Date.parse(e.created_at) >= from,
    );
    const count = (pred: (e: GateEventRow) => boolean) => rows.filter(pred).length;
    return {
      commits_allowed_story: count((e) => e.kind === 'commit.allowed' && e.lease_kind === 'story'),
      commits_allowed_bypass: count(
        (e) => e.kind === 'commit.allowed' && e.lease_kind === 'bypass',
      ),
      commits_blocked: count((e) => e.kind === 'commit.blocked'),
      edits_blocked: count((e) => e.kind === 'edit.blocked'),
      bypasses: count((e) => e.kind === 'bypass.created'),
    };
  }

  /** Helper de tests: pisa la fecha de los eventos (para probar `since`). */
  backdateEvents(createdAt: string): void {
    for (const e of this.events) e.created_at = createdAt;
  }

  /** Helper de tests: los eventos guardados. */
  dumpEvents(): GateEventRow[] {
    return this.events.map((e) => ({ ...e }));
  }

  /** Helper de tests: pisa campos de un lease (vencerlo, revocarlo). */
  patch(leaseHash: string, fields: Partial<GateLease>): void {
    const lease = this.leases.get(leaseHash);
    if (lease) this.leases.set(leaseHash, { ...lease, ...fields });
  }

  /** Helper de tests: todas las filas, como quedarían en la tabla. */
  dump(): GateLease[] {
    return [...this.leases.values()].map((l) => ({ ...l }));
  }
}
