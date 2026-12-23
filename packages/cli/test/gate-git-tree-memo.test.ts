import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitTree, memoizeGitTree } from '../src/gate/git.js';

// Advisory de la revisión: `gitTree` se recalculaba 2-4 veces por chequeo del hook del harness. Con el memo
// activo (lo prende `run.ts` en `pre`), cada directorio se calcula una vez; sin memo, siempre se relee.
describe('gitTree por corrida del hook', () => {
  it('sin memo ve la rama nueva; con memo devuelve el mismo árbol', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-memo-')));
    try {
      const git = (...a: string[]) =>
        execFileSync('git', a, { cwd: dir, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } });
      git('init', '-q', '-b', 'main');
      expect(gitTree(dir)?.branch).toBe('main');
      git('symbolic-ref', 'HEAD', 'refs/heads/otra');
      expect(gitTree(dir)?.branch).toBe('otra');
      memoizeGitTree();
      const first = gitTree(dir);
      git('symbolic-ref', 'HEAD', 'refs/heads/tercera');
      expect(gitTree(dir)).toBe(first);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
