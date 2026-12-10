import type { PreDecision } from './decide.js';
import type { LeaseDeps, LeaseOutcome } from './lease.js';
import { resolveLease } from './lease.js';
import { releaseSha } from './release-cmd.js';
import { LoginRequiredError, ServerUnavailableError, type GateEvent } from './server.js';

/**
 * Puerta de release (historia #431): cada tag que coincide con `release.tag_patterns` se valida
 * con `POST /gate/v1/release-check`. Falla cerrado: sin server, sin sesión o sin sha, deny.
 * Un push que mezcla branch y tag exige además el lease (`resolveLease`).
 */
type NeedsRelease = Extract<PreDecision, { decision: 'needs_release' }>;

export async function resolveRelease(d: NeedsRelease, deps: LeaseDeps): Promise<LeaseOutcome> {
  const now = (deps.now ?? (() => new Date()))();
  const checked: Array<{ tag: string; sha: string; approved_by?: string }> = [];

  for (const op of d.ops) {
    const sha = releaseSha(d.dir, op);
    if (!sha) {
      return deny(
        `no encuentro el commit del tag ${op.tag}`,
        `creá el tag antes de pushearlo (git tag ${op.tag}) y reintentá`,
      );
    }
    let res;
    try {
      res = await deps.server.releaseCheck({
        workspace: deps.config.workspace,
        repo: deps.repo,
        tag: op.tag,
        commit_sha: sha,
      });
    } catch (err) {
      if (err instanceof LoginRequiredError)
        return deny('no hay sesión con el server sdlc', err.message);
      if (err instanceof ServerUnavailableError) {
        return deny(
          `server sdlc no disponible (${err.message}): no se puede verificar la aprobación del release ${op.tag}`,
          'si es urgente, usá `sdlc bypass` desde una terminal',
        );
      }
      throw err;
    }
    if (!res.valid) {
      await record(deps, d, now, {
        kind: 'release.blocked',
        reason: res.reason,
        detail: { tag: op.tag, commit_sha: sha, via: op.via },
      });
      return deny(`el release ${op.tag} no está aprobado (${res.reason})`, res.next_step);
    }
    checked.push({ tag: op.tag, sha, ...(res.approved_by ? { approved_by: res.approved_by } : {}) });
  }

  if (d.lease) {
    const lease = await resolveLease(d.lease, deps);
    if (!lease.allow) return lease;
  }

  // Si no se puede registrar el release.allowed, se deniega: la métrica no puede perder releases.
  try {
    await deps.server.events({
      workspace: deps.config.workspace,
      repo: deps.repo,
      events: checked.map((c) =>
        event(d, now, {
          kind: 'release.allowed',
          detail: { tag: c.tag, commit_sha: c.sha, ...(c.approved_by ? { approved_by: c.approved_by } : {}) },
        }),
      ),
    });
  } catch (err) {
    return deny(
      `no se pudo registrar el release en el server (${(err as Error).message})`,
      'si es urgente, usá `sdlc bypass` desde una terminal',
    );
  }
  return { allow: true };
}

function event(
  d: NeedsRelease,
  now: Date,
  e: { kind: GateEvent['kind']; reason?: string; detail: Record<string, unknown> },
): GateEvent {
  return {
    kind: e.kind,
    branch: d.branch,
    ...(e.reason ? { reason: e.reason } : {}),
    detail: e.detail,
    at: now.toISOString(),
  };
}

async function record(
  deps: LeaseDeps,
  d: NeedsRelease,
  now: Date,
  e: { kind: GateEvent['kind']; reason: string; detail: Record<string, unknown> },
): Promise<void> {
  try {
    await deps.server.events({
      workspace: deps.config.workspace,
      repo: deps.repo,
      events: [event(d, now, e)],
    });
  } catch {
    // Sin server no hay dónde registrar; el deny es lo que importa.
  }
}

function deny(reason: string, next: string): LeaseOutcome {
  return { allow: false, reason, next };
}
