import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { GateConfig } from './config.js';

/**
 * El harness deja de leer `commit` sólo si el hook de git está de verdad: la config local dice
 * `git_hook: enforce` y el `core.hooksPath` del repo tiene un `reference-transaction`. Sin el hook
 * (todavía no se instaló, o se borró) rige la detección por texto de siempre: el rollback 4 del RFC.
 */
export function harnessTrustsGitHook(config: GateConfig, projectTop: string): boolean {
  if (config.git_hook !== 'enforce') return false;
  try {
    const hooksPath = execFileSync('git', ['config', '--get', 'core.hooksPath'], {
      cwd: projectTop,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!hooksPath) return false;
    const dir = isAbsolute(hooksPath) ? hooksPath : join(projectTop, hooksPath);
    return existsSync(join(dir, 'reference-transaction'));
  } catch {
    return false;
  }
}
