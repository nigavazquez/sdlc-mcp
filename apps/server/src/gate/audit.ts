import type { PrCommit, PullRequestAdapter, PullRequestRef, TenantCtx } from '@sdlc/adapters-contracts';
import { lazyCounter } from '../telemetry/meter.js';
import type { AuditDetail, GateEventRow, GateStore } from './types.js';

/**
 * Auditoría de commits de un PR (RFC gate-valida-desde-git, capa 3). Compara los commits del PR con
 * los `ref.allowed` que el check del server escribió para la historia. `ref.unattended` nunca cuenta
 * como registrado: lo puede mandar un cliente, así que sólo sirve para informar.
 */

/** Tope de commits que se auditan. GitHub no lista más de 250 por PR. Con más, la auditoría queda incompleta. */
export const AUDIT_MAX_COMMITS = 250;

export type AuditMode = 'warn' | 'enforce';

export interface UnrecordedCommit {
  sha: string;
  author: string;
  committer: string;
  unattended: boolean;
}

export interface AuditResult {
  status: 'ok' | 'unrecorded';
  unrecorded: UnrecordedCommit[];
  /** El PR tiene más de `AUDIT_MAX_COMMITS` commits: se auditaron sólo los primeros. */
  truncated: boolean;
  /** Cuántos commits se miraron. */
  checked: number;
}

const unrecordedCounter = lazyCounter('gate_audit_unrecorded_total', {
  description: 'Commits de un PR sin ref.allowed al pedir el review, por modo de la auditoría',
});

export interface AuditDeps {
  gateStore: GateStore;
  adapter: Pick<PullRequestAdapter, 'listCommits'>;
}

/** ¿El commit se ignora por `audit_ignore_committers`? Sólo si el provider respalda la identidad del committer. */
function isIgnored(c: PrCommit, ignore: ReadonlySet<string>): boolean {
  if (ignore.size === 0 || !c.committer_verified) return false;
  return [c.committer, ...c.committer_aliases].some((x) => ignore.has(x.toLowerCase()));
}

/**
 * Lista los commits del PR por el provider y devuelve los que no tienen `ref.allowed` de esta historia
 * (ni de un bypass) en el workspace. Los errores del provider se propagan: quien llama decide si falla cerrado.
 */
export async function auditPrCommits(
  deps: AuditDeps,
  ctx: TenantCtx,
  scope: { workspace: string; story_id: string },
  prRef: PullRequestRef,
  ignoreCommitters: readonly string[] = [],
): Promise<AuditResult> {
  const { commits, truncated } = await deps.adapter.listCommits(prRef, ctx, { limit: AUDIT_MAX_COMMITS });
  const ignore = new Set(ignoreCommitters.map((x) => x.toLowerCase()));
  const candidates = commits.filter((c) => !isIgnored(c, ignore));
  const shas = [...new Set(candidates.map((c) => c.sha.toLowerCase()))];
  const found = await deps.gateStore.findRefShas(ctx.tenantId, scope.workspace, scope.story_id, shas);
  const unrecorded: UnrecordedCommit[] = candidates
    .filter((c) => !found.recorded.has(c.sha.toLowerCase()))
    .map((c) => ({
      sha: c.sha.toLowerCase(),
      author: c.author,
      committer: c.committer,
      unattended: found.unattended.has(c.sha.toLowerCase()),
    }));
  return {
    status: unrecorded.length > 0 ? 'unrecorded' : 'ok',
    unrecorded,
    truncated,
    checked: commits.length,
  };
}

/** Registra `audit.unrecorded` y suma la métrica. No hace nada si no hay commits sin registrar. */
export async function recordAuditUnrecorded(
  gateStore: GateStore,
  ctx: TenantCtx,
  input: {
    workspace: string;
    repo: string;
    story_id: string;
    pr_url: string;
    mode: AuditMode;
    unrecorded: UnrecordedCommit[];
  },
  now: Date = new Date(),
): Promise<void> {
  if (input.unrecorded.length === 0) return;
  const detail: AuditDetail & { mode: AuditMode } = {
    pr_url: input.pr_url,
    unrecorded: input.unrecorded,
    mode: input.mode,
  };
  const row: GateEventRow = {
    tenant_id: ctx.tenantId,
    workspace_id: input.workspace,
    user_id: ctx.userId,
    repo: input.repo,
    branch: null,
    kind: 'audit.unrecorded',
    lease_kind: null,
    story_id: input.story_id,
    reason: null,
    detail: { ...detail },
    created_at: now.toISOString(),
  };
  await gateStore.insertEvents([row]);
  unrecordedCounter.add(input.unrecorded.length, { mode: input.mode });
}

const SHOWN = 20;

/** Texto de la lista de commits sin registrar, para el rechazo, el PR y el plan. */
export function formatUnrecorded(unrecorded: readonly UnrecordedCommit[]): string {
  const lines = unrecorded.slice(0, SHOWN).map(
    (c) =>
      `- ${c.sha.slice(0, 12)} (autor: ${c.author || 'desconocido'}, committer: ${c.committer || 'desconocido'}` +
      `${c.unattended ? ', registrado como ref.unattended: sesión sin marca de agente' : ''})`,
  );
  if (unrecorded.length > SHOWN) lines.push(`- ... y ${unrecorded.length - SHOWN} más`);
  return lines.join('\n');
}
