import { rmSync } from 'node:fs';
import { gitTree } from '../../src/gate/git.js';
import { leaseIndexDir, readIndex, type IndexEntry } from '../../src/gate/lease-index.js';

/** La entrada más reciente del índice de leases que guardó el claim hecho en el árbol `dir`. */
export function indexedLease(dir: string): IndexEntry | undefined {
  const t = gitTree(dir)!;
  return readIndex(t.commonDir)
    .filter((e) => e.tree === t.top)
    .sort((a, b) => (a.claimed_at < b.claimed_at ? 1 : -1))[0];
}

/** Vacía el índice de leases del repo de `dir`. */
export function clearIndex(dir: string): void {
  rmSync(leaseIndexDir(gitTree(dir)!.commonDir), { recursive: true, force: true });
}
