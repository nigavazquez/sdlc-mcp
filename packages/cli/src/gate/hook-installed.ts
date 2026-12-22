import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { GateConfig } from './config.js';
import { modeOrEnforce, readModeFile } from './git-hook/mode-file.js';

/** La marca que `referenceTransactionHook` (hook-script.ts) escribe en la segunda línea del hook. */
export const HOOK_MARK = '# sdlc gate: hook reference-transaction';

/**
 * El harness deja de leer `commit` sólo si el hook de git está de verdad:
 *
 * - el modo local (`<git dir común>/sdlc/mode`, fuera del árbol de trabajo) es `enforce`; un archivo faltante o
 *   ilegible con el hook instalado vale `enforce`. El `git_hook` de la config versionada ya no cuenta;
 * - el `core.hooksPath` de la config LOCAL del repo (`git config --local`: ni la global, ni la del
 *   sistema, ni includes que el agente pueda armar) apunta al `sdlc/hooks` del git dir común, que el
 *   agente no escribe (el gate niega escribir bajo `.git/`);
 * - ahí hay un `reference-transaction` ejecutable con la marca del hook del SDLC.
 *
 * Sin eso (todavía no se instaló, se borró, o el `core.hooksPath` es otro) rige la detección por texto
 * de siempre: el rollback 4 del RFC.
 */
export function harnessTrustsGitHook(_config: GateConfig, projectTop: string, commonDir: string): boolean {
  try {
    const hooksPath = execFileSync('git', ['config', '--local', '--no-includes', '--get', 'core.hooksPath'], {
      cwd: projectTop,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!hooksPath) return false;
    const expected = realpathSync(join(commonDir, 'sdlc', 'hooks'));
    const dir = realpathSync(hooksPath.startsWith('/') ? hooksPath : join(projectTop, hooksPath));
    if (dir !== expected) return false;
    const file = join(dir, 'reference-transaction');
    if ((statSync(file).mode & 0o111) === 0) return false;
    const script = readFileSync(file, 'utf8');
    if (!script.split('\n').slice(0, 4).some((l) => l.startsWith(HOOK_MARK))) return false;
    // El hook corre la copia del bundle que `init --git-hook` deja en `<git dir común>/sdlc/gate-hook.mjs` (el sha
    // lo verifica `doctor`): un hook que corre otro archivo (uno que el agente pueda escribir) no es el nuestro.
    const m = /^'(?:[^']|'\\'')*' '((?:[^']|'\\'')*)' --stdin(?: <|$)/m.exec(script);
    if (!m) return false;
    if (realpathSync(m[1]!.replace(/'\\''/g, "'")) !== realpathSync(join(commonDir, 'sdlc', 'gate-hook.mjs'))) return false;
    return modeOrEnforce(readModeFile(commonDir)) === 'enforce';
  } catch {
    return false;
  }
}
