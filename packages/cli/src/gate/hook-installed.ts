import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { readConfig, type GateConfig } from './config.js';
import {
  CLEAN_NODE_ENV,
  HOOK_MODE_MARK,
  PLAIN_SHEBANG,
  PRIVILEGED_SHEBANG,
  shAcceptsPrivileged,
} from './git-hook/hook-script.js';
import { effectiveGitHookMode, readModeFile } from './git-hook/mode-file.js';

/** La marca que `referenceTransactionHook` (hook-script.ts) escribe en la segunda línea del hook. */
export const HOOK_MARK = '# sdlc gate: hook reference-transaction';

type HookFile = { script: string; head: string[] };

/** El `reference-transaction` del sdlc instalado en `<git dir común>/sdlc/hooks` y activo en la config local, o `undefined`. */
function installedHook(projectTop: string, commonDir: string): HookFile | undefined {
  try {
    const hooksPath = execFileSync('git', ['config', '--local', '--no-includes', '--get', 'core.hooksPath'], {
      cwd: projectTop,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!hooksPath) return undefined;
    const expected = realpathSync(join(commonDir, 'sdlc', 'hooks'));
    const dir = realpathSync(hooksPath.startsWith('/') ? hooksPath : join(projectTop, hooksPath));
    if (dir !== expected) return undefined;
    const file = join(dir, 'reference-transaction');
    if ((statSync(file).mode & 0o111) === 0) return undefined;
    const script = readFileSync(file, 'utf8');
    const head = script.split('\n').slice(0, 5);
    if (!head.some((l) => l.startsWith(HOOK_MARK))) return undefined;
    return { script, head };
  } catch {
    return undefined;
  }
}

/** El hook corre `env -i <HOOK_ENV> '<node>' '<entry>' --stdin`; devuelve el `entry` o `undefined` si el formato es otro (anterior). */
function currentEntry(h: HookFile): string | undefined {
  if (!h.head.some((l) => l.startsWith(HOOK_MODE_MARK))) return undefined;
  // El shebang simple sólo vale donde `/bin/sh` no acepta `-p`: se prueba acá, no se le cree al archivo.
  const shebang = h.head[0];
  if (shebang !== PRIVILEGED_SHEBANG && !(shebang === PLAIN_SHEBANG && !shAcceptsPrivileged())) return undefined;
  const m = new RegExp(
    `^${CLEAN_NODE_ENV.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} '(?:[^']|'\\\\'')*' '((?:[^']|'\\\\'')*)' --stdin(?: <|$)`,
    'm',
  ).exec(h.script);
  return m ? m[1]!.replace(/'\\''/g, "'") : undefined;
}

/** El comando de `init` que conserva `mode` (sin modo o `off`: `init` solo). */
export function initCommandFor(mode: GateConfig['git_hook']): string {
  return mode === undefined || mode === 'off' ? 'sdlc init' : `sdlc init --git-hook ${mode}`;
}

/**
 * Hook del sdlc instalado pero de una versión anterior (sin la marca de modo, el shebang o la lista `HOOK_ENV` de hoy): el harness
 * no confía en él y vuelve a su chequeo de lease. Devuelve la línea que lo explica, o `undefined` si el hook está al
 * día o no hay hook del sdlc (sin ruido).
 */
export function outdatedHookHint(projectTop: string, commonDir: string): string | undefined {
  const h = installedHook(projectTop, commonDir);
  if (!h || currentEntry(h) !== undefined) return undefined;
  // El modo que ya tiene el repo (el de `init`: archivo de modo, o el `git_hook` de la config); sin config, `init` solo.
  let configMode: GateConfig['git_hook'];
  try {
    configMode = readConfig(projectTop).git_hook;
  } catch {
    configMode = undefined;
  }
  const cmd = initCommandFor(effectiveGitHookMode(commonDir, configMode));
  return `el hook de git de este repo es de una versión anterior: corré \`${cmd}\` desde una terminal`;
}

/**
 * El harness deja de leer `commit` sólo si el hook de git está de verdad:
 *
 * - el modo local (`<git dir común>/sdlc/mode`, fuera del árbol de trabajo) es `enforce`; un archivo faltante o
 *   ilegible, o un hook sin la marca de versión (`HOOK_MODE_MARK`), hacen que el harness NO confíe y aplique su
 *   propio chequeo de lease (migración a medias). El `git_hook` de la config versionada ya no cuenta;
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
    const h = installedHook(projectTop, commonDir);
    if (!h) return false;
    // Un hook de una versión anterior (lee el modo de la config versionada, o corre node con otro entorno que `HOOK_ENV`) no es de fiar.
    const entry = currentEntry(h);
    if (entry === undefined) return false;
    // El hook corre la copia del bundle que `init --git-hook` deja en `<git dir común>/sdlc/gate-hook.mjs` (el sha
    // lo verifica `doctor`): un hook que corre otro archivo (uno que el agente pueda escribir) no es el nuestro.
    if (realpathSync(entry) !== realpathSync(join(commonDir, 'sdlc', 'gate-hook.mjs'))) return false;
    // Sin archivo de modo (repo migrado a medias: el harness nuevo llegó por pull y `init` no corrió) o ilegible, el
    // harness no confía en el hook y aplica su propio chequeo de lease. Con el archivo, sólo `enforce` confía.
    const mode = readModeFile(commonDir);
    return mode.kind === 'ok' && mode.mode === 'enforce';
  } catch {
    return false;
  }
}
