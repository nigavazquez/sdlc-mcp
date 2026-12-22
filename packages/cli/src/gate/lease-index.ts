import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GitTree } from './git.js';
import { readLease, type LeaseFile } from './session-files.js';

/**
 * Índice de leases por repo: un archivo por lease en `<git-common-dir>/sdlc/leases/`. El common dir
 * es el mismo para el checkout principal y todos sus worktrees, así que un claim hecho desde la
 * sesión principal lo ve el commit de un subagente en su worktree. Va fuera del árbol de trabajo
 * (git no lo versiona) y lo escribe sólo el PostToolUse de `claim_story`.
 *
 * Resolución (`resolveSessionLease`): 1) entrada vigente con `branch` == rama actual (la más reciente
 * por `claimed_at`); 2) entrada vigente con `tree` == árbol actual y `branch` no nulo; 3) las entradas
 * con `branch: null` nunca sirven para commitear. Un `lease.json` de la versión anterior se sigue
 * leyendo como último recurso (un lease de bypass, que vale sólo para su árbol, tiene prioridad).
 */
export interface IndexEntry extends LeaseFile {
  /** Rama de trabajo de la historia; `null` si el claim no la dio y la sesión estaba en la default o una protegida. */
  branch: string | null;
  claimed_at: string;
}

/** Lo que hace falta del árbol: `GitTree` alcanza. */
export type LeaseTree = Pick<GitTree, 'top' | 'commonDir' | 'branch'>;

export const leaseIndexDir = (commonDir: string) => join(commonDir, 'sdlc', 'leases');

export function indexFileName(leaseId: string): string {
  return `${createHash('sha256').update(leaseId).digest('hex').slice(0, 16)}.json`;
}

export function writeIndexEntry(commonDir: string, entry: IndexEntry): void {
  const dir = leaseIndexDir(commonDir);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, indexFileName(entry.lease_id));
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(entry, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, path);
}

export function removeIndexEntry(commonDir: string, leaseId: string): void {
  rmSync(join(leaseIndexDir(commonDir), indexFileName(leaseId)), { force: true });
}

/** Entradas legibles; un archivo roto o con otra forma se ignora (nunca sirve de lease). */
export function readIndex(commonDir: string): IndexEntry[] {
  const dir = leaseIndexDir(commonDir);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: IndexEntry[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const e = JSON.parse(readFileSync(join(dir, name), 'utf8')) as Partial<IndexEntry>;
      if (
        typeof e.lease_id === 'string' &&
        e.lease_id &&
        e.kind === 'story' &&
        typeof e.expires_at === 'string' &&
        (e.branch === null || typeof e.branch === 'string')
      ) {
        out.push({ ...(e as IndexEntry), claimed_at: typeof e.claimed_at === 'string' ? e.claimed_at : '' });
      }
    } catch {
      // Archivo a medio escribir o ajeno: no cuenta.
    }
  }
  return out;
}

/** Borra las entradas vencidas (las limpia el claim). */
export function pruneExpired(commonDir: string, now: Date): void {
  for (const e of readIndex(commonDir)) {
    if (Date.parse(e.expires_at) <= now.getTime()) removeIndexEntry(commonDir, e.lease_id);
  }
}

const newest = (a: IndexEntry, b: IndexEntry) => (a.claimed_at < b.claimed_at ? 1 : a.claimed_at > b.claimed_at ? -1 : 0);

/** Pasos 1 y 2 de la resolución sobre las entradas del índice. */
export function pickFromIndex(entries: IndexEntry[], tree: LeaseTree, now: Date): IndexEntry | undefined {
  const live = entries.filter((e) => e.branch !== null && Date.parse(e.expires_at) > now.getTime());
  const byBranch = live.filter((e) => e.branch === tree.branch).sort(newest)[0];
  return byBranch ?? live.filter((e) => e.tree === tree.top).sort(newest)[0];
}

/**
 * El lease con el que commitea este árbol, o `undefined`. Tira si el `lease.json` legado está roto
 * (→ deny, como antes).
 */
export function resolveSessionLease(tree: LeaseTree, now: Date = new Date()): LeaseFile | undefined {
  const legacy = readLease(tree.top);
  if (legacy?.kind === 'bypass') return legacy;
  return pickFromIndex(readIndex(tree.commonDir), tree, now) ?? legacy;
}

/** Rama que se guarda en la entrada: la del server; si no vino, la del árbol, salvo default, protegida o detached. */
export function entryBranch(
  fromServer: string | null | undefined,
  treeBranch: string,
  cfg: { default_branch?: string; protected_branches?: string[] } | undefined,
): string | null {
  const blocked = new Set([cfg?.default_branch, ...(cfg?.protected_branches ?? [])].filter(Boolean));
  const candidate = typeof fromServer === 'string' && fromServer ? fromServer : treeBranch;
  if (!candidate || candidate === 'HEAD' || blocked.has(candidate)) return null;
  return candidate;
}
