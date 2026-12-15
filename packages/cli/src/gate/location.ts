import { join, sep } from 'node:path';
import type { GateConfig } from './config.js';
import type { GitTree } from './git.js';

/**
 * Regla `location`: dónde no se trabaja. `undefined` si la sesión está en un lugar permitido. La
 * comparte el hook de git (`reference-transaction`, historia #546), que la aplica en el CLI.
 */
export function locationDeny(
  tree: GitTree,
  config: GateConfig,
): { reason: string; next: string } | undefined {
  if (tree.top === tree.mainRoot) {
    const isDefault = tree.branch === config.default_branch;
    const isProtected = !isDefault && (config.protected_branches ?? []).includes(tree.branch);
    if (isDefault || isProtected || tree.branch === 'HEAD') {
      const what =
        tree.branch === 'HEAD'
          ? 'un HEAD detached'
          : isProtected
            ? `la branch protegida (${tree.branch})`
            : `la branch default (${config.default_branch})`;
      return {
        reason: `no se trabaja sobre ${what} del checkout principal`,
        next: 'creá una branch (`git switch -c feat/…`) o un worktree en .claude/worktrees/',
      };
    }
    return undefined;
  }

  const worktrees = join(tree.mainRoot, '.claude', 'worktrees') + sep;
  if (tree.top.startsWith(worktrees)) return undefined;
  return {
    reason: `el worktree ${tree.top} está fuera de .claude/worktrees/`,
    next: `creá el worktree en ${worktrees}`,
  };
}
