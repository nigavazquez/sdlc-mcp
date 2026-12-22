/**
 * Tipos del gate de repos habilitados (RFC sdlc-repo-onboarding, épica #5).
 *
 * Un lease es el permiso que el gate instalado en un repo valida contra el server
 * antes de dejar editar o commitear. Lo emite `claim_story` (kind `story`) o un
 * bypass humano (kind `bypass`). El secreto (`lease_id`) sólo viaja en la respuesta;
 * acá se guarda su sha256.
 */
export type GateLeaseKind = 'story' | 'bypass';

export interface GateLease {
  lease_hash: string;
  tenant_id: string;
  workspace_id: string;
  kind: GateLeaseKind;
  story_id: string | null;
  flow_id: string | null;
  user_id: string;
  /** Remote normalizado y branch: se fijan en el primer check (TOFU), no al emitir. */
  repo: string | null;
  branch: string | null;
  reason: string | null;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
}

export interface IssueStoryLeaseInput {
  lease_hash: string;
  tenant_id: string;
  workspace_id: string;
  story_id: string;
  flow_id: string;
  user_id: string;
  /** Rama de trabajo fijada al emitir (claim_story con `branch`); sin ella se ata en el primer check (TOFU). */
  branch?: string | null;
  created_at: string;
  expires_at: string;
}

export interface IssueBypassLeaseInput {
  lease_hash: string;
  tenant_id: string;
  workspace_id: string;
  user_id: string;
  /** Un bypass nace atado a repo y branch: no hay TOFU. */
  repo: string;
  branch: string;
  reason: string;
  created_at: string;
  expires_at: string;
}

/** Conteos de `gate_events` de un workspace, desde una fecha. */
export interface GateEventCounts {
  commits_allowed_story: number;
  commits_allowed_bypass: number;
  commits_blocked: number;
  edits_blocked: number;
  bypasses: number;
}

/**
 * Fila del reporte de refs (`ref_report` del summary): eventos `ref.allowed` y `ref.blocked` por
 * repo, motivo y modo efectivo. `reason` es el del allow (`no_new_work`, `release_approved`; vacío
 * si pasó por lease) o el del bloqueo. En observe un `ref.blocked` es lo que se habría negado.
 */
export interface RefReportRow {
  repo: string;
  reason: string;
  /** Modo efectivo del evento (`observe` o `enforce`); `unknown` si el evento no lo guardó. */
  mode: string;
  allowed: number;
  would_deny: number;
  denied: number;
}

/** Agregados de `gate_events` de un workspace en [from, to), para el panel de métricas. */
export interface GateAggregates {
  by_repo: Array<{
    repo: string;
    commit_allowed: number;
    commit_blocked: number;
    edit_blocked: number;
    protected_blocked: number;
    release_allowed: number;
    release_blocked: number;
    /** Hook de git (RFC gate-valida-desde-git): refs permitidas a un agente, frenadas (en observe, las que se habrían frenado), sin marca de agente, y commits de PR sin registrar. */
    ref_allowed: number;
    ref_blocked: number;
    ref_unattended: number;
    audit_unrecorded: number;
  }>;
  by_reason: Array<{ reason: string; n: number }>;
  bypasses: Array<{ user: string; reason: string; created_at: string }>;
}

export const GATE_EVENT_KINDS = [
  'commit.allowed',
  'commit.blocked',
  'edit.blocked',
  'bypass.created',
  'protected.blocked',
  'release.allowed',
  'release.blocked',
  'ref.allowed',
  'ref.blocked',
  'ref.unattended',
  'audit.unrecorded',
] as const;
export type GateEventKind = (typeof GATE_EVENT_KINDS)[number];

/** Detalle de `ref.allowed`, `ref.blocked` y `ref.unattended` (RFC gate-valida-desde-git). */
export interface RefEventDetail {
  op: 'commit' | 'tag' | 'branch' | 'reset' | 'merge' | 'rebase' | 'receive' | 'other';
  /** `refs/heads/feat/x`. */
  ref: string;
  /** 40 hex; ceros si la ref es nueva. */
  old_sha: string;
  new_sha: string;
  /**
   * Sólo en los `ref.allowed` de commits intermedios (`commits` del pedido): el sha que la rama tiene
   * después de la actualización. El evento del tip lleva `new_sha` = tip y no trae `tip`.
   */
  tip?: string;
  /** Toplevel real del worktree. */
  worktree: string;
  /** Valor de SDLC_AGENT o binario ancestro. */
  agent?: string;
  agent_source?: 'env' | 'ancestry';
  /** Modo que mandó el CLI (`local_mode`); el efectivo va en `mode` del evento. */
  local_mode?: 'off' | 'observe' | 'enforce';
  /** Motivo del allow (`no_new_work`, `release_approved`); ausente si pasó por lease. */
  allow_reason?: string;
}

/** Detalle de `audit.unrecorded`: commits de un PR sin `ref.allowed`. */
export interface AuditDetail {
  pr_url: string;
  unrecorded: Array<{ sha: string; author: string; committer: string; unattended: boolean }>;
}

export interface GateEventRow {
  tenant_id: string;
  workspace_id: string;
  user_id: string;
  repo: string;
  branch: string | null;
  kind: GateEventKind;
  lease_kind: GateLeaseKind | null;
  story_id: string | null;
  reason: string | null;
  detail: Record<string, unknown>;
  created_at: string;
}

export interface GateStore {
  /**
   * Guarda un lease de story y revoca, en la misma operación, los leases activos de
   * esa story: hay un único lease vigente por story, así un re-claim invalida lo que
   * haya quedado en otra sesión o worktree.
   */
  issueStoryLease(input: IssueStoryLeaseInput): Promise<GateLease>;
  getLease(leaseHash: string): Promise<GateLease | undefined>;
  /**
   * Ata el lease a repo y branch en el primer uso (TOFU) y renueva `expires_at`, en una
   * sola operación. Sólo toca un lease no revocado cuyo repo/branch estén vacíos o
   * coincidan; si no, no cambia nada y devuelve `undefined` (branch_mismatch).
   */
  bindAndRenew(
    leaseHash: string,
    binding: { repo: string; branch: string; expires_at: string },
  ): Promise<GateLease | undefined>;
  insertEvents(rows: GateEventRow[]): Promise<void>;
  /**
   * Para la auditoría de un PR: de `shas`, cuáles tienen un `ref.allowed` escrito por el check del
   * server (`recorded`) y cuáles un `ref.unattended` (`unattended`, sólo informativo: lo puede mandar
   * un cliente). Un `ref.allowed` vale si es de esta story o de un lease de bypass (lo emite una
   * persona; esos shas, si no tienen otro registro de la story, van además en `bypassed`); el de otra story, workspace o tenant no cuenta. Los shas van en minúsculas.
   */
  findRefShas(
    tenantId: string,
    workspaceId: string,
    storyId: string,
    shas: string[],
  ): Promise<{ recorded: Set<string>; unattended: Set<string>; bypassed: Set<string> }>;
  /**
   * Procedencia para `no_new_work` (RFC gate-observe-a-enforce): de `shas`, los que ya tienen un
   * `ref.allowed` del workspace con `lease_kind` story o bypass, de cualquier historia. Los allow
   * `no_new_work` no llevan lease_kind, así que no se encadenan. Los shas van en minúsculas.
   */
  findKnownRefShas(tenantId: string, workspaceId: string, shas: string[]): Promise<Set<string>>;
  /** Guarda el lease de bypass y su evento `bypass.created` en la misma operación. */
  issueBypassLease(input: IssueBypassLeaseInput, event: GateEventRow): Promise<GateLease>;
  countEvents(tenantId: string, workspaceId: string, since: string): Promise<GateEventCounts>;
  /** Reporte de refs desde `since`, por repo × motivo × modo; `repo` lo acota a un repo. */
  refReport(
    tenantId: string,
    workspaceId: string,
    q: { since: string; repo?: string },
  ): Promise<RefReportRow[]>;
  /** Agregados del workspace en [from, to): por repo, por motivo y bypasses. Una pasada. */
  aggregateEvents(
    tenantId: string,
    workspaceId: string,
    range: { from: string; to: string },
  ): Promise<GateAggregates>;
}
