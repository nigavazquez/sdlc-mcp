import { randomBytes } from 'node:crypto';
import type { ReleaseApprovalRequest } from '@sdlc/core';
import type { FlowStore } from '../state/index.js';
import type { ReleaseGate } from '../integrations/types.js';
import { sameRepo } from '../repos/identity.js';
import { APPROVAL_LINK_TTL_MS, hashApprovalToken } from './links.js';
import { workspaceSelfSignoff } from '../admin/self-signoff.js';
import type { AdminStore } from '../admin/store.js';

/** Aprobación de releases (RFC playbook-metricas-evals-puertas, historia 14). */
export const RELEASE_NOTES_MAX = 4000;
export const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;

/**
 * Plegado para comparar nombres de refs como lo haría un FS que no distingue mayúsculas (APFS, NTFS):
 * NFKC (`ſ`→`s`, ancho completo, Kelvin) y mayúsculas/minúsculas (`ß`→`ss`). Es el único plegado del gate.
 * Pliega de más (p. ej. `maın` → `main`): es un falso positivo aceptado, no hay razón legítima para esos nombres.
 */
export function foldRef(s: string): string {
  return s.normalize('NFKC').toLowerCase().toUpperCase().toLowerCase().normalize('NFKC');
}

/** Glob de tags (sin distinguir mayúsculas ni formas Unicode): `*` es cualquier tramo (incluso con `/`) y `?` un carácter; el resto es literal. */
export function tagMatches(pattern: string, tag: string): boolean {
  const re = foldRef(pattern)
    .split('')
    .map((c) => (c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.+^${}()|[\]\\/-]/g, '\\$&')))
    .join('');
  return new RegExp(`^${re}$`).test(foldRef(tag));
}

/** La config de release del repo, o `undefined` si el repo no tiene `release`. */
export function releaseConfigOf(
  gate: { by_repo?: Record<string, { release?: ReleaseGate | undefined }> | undefined } | undefined,
  repo: string,
): ReleaseGate | undefined {
  return Object.entries(gate?.by_repo ?? {}).find(([key]) => sameRepo(key, repo))?.[1]?.release;
}

/** Quién puede firmar: `release.self_signoff` si el repo lo fija; si no, el del workspace. */
export async function releaseSelfSignoff(
  release: ReleaseGate,
  adminStore: AdminStore | undefined,
  workspaceId: string,
): Promise<boolean> {
  return release.self_signoff ?? (await workspaceSelfSignoff(adminStore, workspaceId));
}

export interface ReleaseLink {
  status: 'pending';
  repo: string;
  tag: string;
  commit_sha: string;
  url: string;
  approver_roles: string[];
  expires_at: string;
}

/** Link de un solo uso (sha256 del token guardado, 7 días), igual que el de las fases. */
export async function issueReleaseApprovalLink(opts: {
  store: FlowStore;
  tenantId: string;
  workspaceId: string;
  repo: string;
  tag: string;
  commitSha: string;
  notes?: string | undefined;
  requestedBy: string;
  approverRoles: string[];
  publicUrl: string | undefined;
  now?: Date;
}): Promise<ReleaseLink> {
  const token = randomBytes(32).toString('base64url');
  const now = opts.now ?? new Date();
  const expires_at = new Date(now.getTime() + APPROVAL_LINK_TTL_MS).toISOString();
  const req: ReleaseApprovalRequest = {
    token_hash: hashApprovalToken(token),
    tenant_id: opts.tenantId,
    workspace_id: opts.workspaceId,
    repo: opts.repo,
    tag: opts.tag,
    commit_sha: opts.commitSha,
    ...(opts.notes ? { notes: opts.notes } : {}),
    requested_by: opts.requestedBy,
    requested_at: now.toISOString(),
    expires_at,
  };
  await opts.store.createReleaseApprovalRequest(req);
  const base = (opts.publicUrl ?? '').replace(/\/+$/, '');
  return {
    status: 'pending',
    repo: opts.repo,
    tag: opts.tag,
    commit_sha: opts.commitSha,
    url: `${base}/approve/${token}`,
    approver_roles: opts.approverRoles,
    expires_at,
  };
}
