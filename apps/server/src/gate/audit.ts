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

/** Commit cuyo único registro es de una actualización bajo bypass (cuenta como registrado; se informa aparte). */
export interface BypassedCommit {
  sha: string;
  author: string;
  committer: string;
}

/** Commit que la auditoría no miró, con el motivo. */
export interface IgnoredCommit {
  sha: string;
  committer: string;
  reason: string;
}

export interface AuditResult {
  status: 'ok' | 'unrecorded';
  unrecorded: UnrecordedCommit[];
  /** Commits registrados sólo bajo bypass: no cambian el status ni la decisión de enforce. */
  bypassed: BypassedCommit[];
  /** Commits ignorados por `audit_ignore_committers`. */
  ignored: IgnoredCommit[];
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

/** Login que GitHub firma en los commits de su web (botón "Update branch", merge desde la UI y API de contenidos). */
export const WEB_FLOW_LOGIN = 'web-flow';

/**
 * Motivo por el que el commit se ignora, o `undefined` si se audita. Sólo cuenta el login que el
 * provider respalda (`committer_login`): ni el nombre ni el email del committer, que son texto libre.
 * `web-flow` firma también lo que un agente crea por la API de GitHub, así que sólo se ignora su merge
 * de la rama base en la rama del PR.
 */
function ignoreReason(c: PrCommit, ignore: ReadonlySet<string>): string | undefined {
  if (ignore.size === 0 || !c.committer_login || !ignore.has(c.committer_login)) return undefined;
  if (c.committer_login === WEB_FLOW_LOGIN) {
    return c.merges_base ? 'merge de la rama base en la rama del PR (Update branch) de web-flow' : undefined;
  }
  return `committer ${c.committer_login} en audit_ignore_committers`;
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
  const ignored: IgnoredCommit[] = [];
  const candidates = commits.filter((c) => {
    const reason = ignoreReason(c, ignore);
    if (reason) ignored.push({ sha: c.sha.toLowerCase(), committer: c.committer_login, reason });
    return !reason;
  });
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
  const bypassed: BypassedCommit[] = candidates
    .filter((c) => found.bypassed.has(c.sha.toLowerCase()))
    .map((c) => ({ sha: c.sha.toLowerCase(), author: c.author, committer: c.committer }));
  return {
    status: unrecorded.length > 0 ? 'unrecorded' : 'ok',
    unrecorded,
    bypassed,
    ignored,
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

/**
 * Nombre de autor o committer apto para un comentario: sin saltos de línea, ni backticks ni `<...>`,
 * sin emails (en Azure DevOps el nombre puede ser un email) y con el `@` partido por un espacio de
 * ancho cero, para que no mencione a nadie.
 */
export function escapeIdentity(name: string | undefined): string {
  const clean = (name ?? '')
    .replace(/[\r\n`]+/g, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/\S+@\S+\.\S+/g, '[email]')
    .replace(/@/g, '@\u200b')
    .trim();
  // En un code span no se renderizan imágenes, links ni referencias (`owner/repo#N`); sin backticks adentro no se escapa.
  return `\`${clean || 'desconocido'}\``;
}

/** Texto de la lista de commits sin registrar, para el rechazo, el PR y el plan. */
export function formatUnrecorded(unrecorded: readonly UnrecordedCommit[]): string {
  const lines = unrecorded.slice(0, SHOWN).map(
    (c) =>
      `- ${c.sha.slice(0, 12)} (autor: ${escapeIdentity(c.author)}, committer: ${escapeIdentity(c.committer)}` +
      `${c.unattended ? ', registrado como ref.unattended: sesión sin marca de agente' : ''})`,
  );
  if (unrecorded.length > SHOWN) lines.push(`- ... y ${unrecorded.length - SHOWN} más`);
  return lines.join('\n');
}

/** Texto de los commits que la auditoría ignoró, con sha y motivo. */
export function formatIgnored(ignored: readonly IgnoredCommit[]): string {
  const lines = ignored.slice(0, SHOWN).map((c) => `- ${c.sha.slice(0, 12)} (${c.reason})`);
  if (ignored.length > SHOWN) lines.push(`- ... y ${ignored.length - SHOWN} más`);
  return lines.join('\n');
}

/** Texto de los commits registrados sólo bajo bypass. */
export function formatBypassed(bypassed: readonly BypassedCommit[]): string {
  const lines = bypassed
    .slice(0, SHOWN)
    .map((c) => `- ${c.sha.slice(0, 12)} (autor: ${escapeIdentity(c.author)}, committer: ${escapeIdentity(c.committer)})`);
  if (bypassed.length > SHOWN) lines.push(`- ... y ${bypassed.length - SHOWN} más`);
  return lines.join('\n');
}
