import type { DenyEvent, PreDecision } from './decide.js';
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

/** Como `LeaseOutcome`, con el evento que `run.ts` registra cuando se deniega (igual que `deny.event`). */
export type ReleaseOutcome = LeaseOutcome | { allow: false; reason: string; next: string; event?: DenyEvent };

export async function resolveRelease(d: NeedsRelease, deps: LeaseDeps): Promise<ReleaseOutcome> {
  const now = (deps.now ?? (() => new Date()))();
  const checked: Array<{ tag: string; sha: string; approved_by?: string }> = [];

  for (const op of d.ops) {
    if (op.repo && !sameRepoName(op.repo, deps.repo)) {
      return deny(
        `\`gh release create -R ${op.repo}\` apunta a un repo distinto del del gate (${deps.repo})`,
        'la puerta de release sólo verifica el repo de este proyecto: corré el release desde ese repo, sin `-R`, o con `-R` igual al del config',
      );
    }
    const sha = releaseSha(d.dir, op, deps.config.default_branch);
    if (!sha) {
      return deny(
        `no puedo determinar el commit del release ${op.tag}`,
        op.via === 'gh'
          ? 'pasá `--target <sha>` a `gh release create` o creá y pusheá el tag antes (el gate necesita saber en qué commit se crea)'
          : `creá el tag antes de pushearlo (git tag ${op.tag}) y reintentá`,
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
      return {
        ...deny(`el release ${op.tag} no está aprobado (${res.reason})`, res.next_step),
        event: {
          kind: 'release.blocked',
          branch: d.branch,
          reason: res.reason,
          detail: { tag: op.tag, commit_sha: sha, via: op.via },
        },
      };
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

function deny(reason: string, next: string): { allow: false; reason: string; next: string } {
  return { allow: false, reason, next };
}

/** `owner/repo`, `host/owner/repo` o URL, contra el `host/owner/repo` normalizado del gate. */
function sameRepoName(given: string, repoId: string): boolean {
  const norm = (r: string) =>
    r
      .trim()
      .replace(/^[a-z+]+:\/\//i, '')
      .replace(/^[^@/]+@/, '')
      .replace(/^([^/:]+):(?!\/)/, '$1/')
      .replace(/\.git$/, '')
      .replace(/\/+$/, '')
      .toLowerCase();
  const full = (r: string) => (r.split('/').length === 2 ? `github.com/${r}` : r);
  return full(norm(given)) === full(norm(repoId));
}
