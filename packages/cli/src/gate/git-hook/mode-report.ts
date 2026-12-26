import { commonDirOf, readGitHookState } from '../../init/git-hook.js';
import type { GateConfig } from '../config.js';
import { initCommandFor, outdatedHookHint } from '../hook-installed.js';
import { effectiveGitHookMode, modeOrEnforce, readModeFile, readRepoFile, type GitHookMode } from './mode-file.js';
import { rawOriginId } from './tree.js';

export interface ModeReport {
  /** Líneas para `sdlc gate status` y `sdlc doctor`. */
  lines: string[];
  /** El archivo de modo dice otra cosa que el `git_hook` de la config. */
  differs: boolean;
  /** El origin no coincide con la identidad fijada en `sdlc/repo`. */
  identityMismatch: boolean;
  /** Lo que aplica hoy el hook y el harness (`off` si el hook no está instalado). */
  effective: GitHookMode;
}

/**
 * Modo local (archivo fuera del árbol), del workspace y efectivo. El modo del workspace lo informa el server en
 * cada `ref-check` (`mode`); no hay un endpoint que lo dé sin una consulta de refs, así que acá no se consulta.
 */
export function modeReport(root: string, config: GateConfig | undefined): ModeReport {
  let hookActive = false;
  let outdated = false;
  let commonDir: string | undefined;
  try {
    const st = readGitHookState(root);
    hookActive = st.active && st.hookPresent;
    commonDir = commonDirOf(root);
    outdated = hookActive && outdatedHookHint(root, commonDir) !== undefined;
  } catch {
    // Sin git legible: se informa lo que haya.
  }
  const read = commonDir ? readModeFile(commonDir) : ({ kind: 'missing' } as const);
  const requested = config?.git_hook;
  const lines: string[] = [];
  let effective: GitHookMode;
  const legacy = outdated && read.kind === 'missing';

  if (read.kind === 'ok') {
    effective = read.mode;
    lines.push(`  modo local (sdlc/mode, fuera del árbol de trabajo): ${read.mode}`);
  } else if (legacy && commonDir) {
    // Hook de una versión anterior sin archivo de modo: sigue corriendo la copia vieja del bundle, que se guía por la
    // config (la misma regla del aviso del hook). Sólo cambia el reporte; el gate decide igual.
    const mode = effectiveGitHookMode(commonDir, requested) ?? 'off';
    effective = mode;
    lines.push(
      `  modo local: sin archivo sdlc/mode y con un hook de una versión anterior: rige el git_hook de la config (${mode}). Falta correr \`${initCommandFor(requested)}\` para fijarlo`,
    );
  } else if (hookActive) {
    effective = 'enforce';
    lines.push(
      read.kind === 'missing'
        ? '  modo local: sin archivo sdlc/mode con el hook instalado: se aplica enforce. Corré `sdlc init` para fijarlo'
        : '  modo local: el archivo sdlc/mode no se puede leer: se aplica enforce. Corré `sdlc init` para fijarlo',
    );
  } else {
    effective = 'off';
    lines.push('  modo local: sin archivo sdlc/mode (el hook de git no está instalado)');
  }
  lines.push('  modo del workspace: no disponible acá (el server lo informa en cada commit; puede aflojar el modo local)');
  lines.push(`  modo efectivo (local): ${effective}`);

  const want = requested ?? 'off';
  const differs = read.kind === 'ok' ? read.mode !== want : hookActive && !legacy && modeOrEnforce(read) !== want;
  if (differs) {
    lines.push(
      `  Atención: sdlc/mode (${read.kind === 'ok' ? read.mode : 'enforce por falta de archivo'}) difiere del git_hook de la config (${want}): manda el archivo. ` +
        `Para alinearlos corré \`sdlc init --git-hook ${read.kind === 'ok' ? read.mode : 'enforce'}\` (bajar el modo pide una terminal)`,
    );
  }
  // Identidad: la misma lectura cruda que hace el hook.
  const pinned = commonDir ? readRepoFile(commonDir) : undefined;
  let identityMismatch = false;
  if (pinned !== undefined) {
    const origin = commonDir ? rawOriginId(commonDir) : undefined;
    if (origin !== pinned) {
      identityMismatch = true;
      lines.push(
        `  Atención: el origin (${origin ?? 'sin origin'}) no coincide con la identidad fijada por init (${pinned}): el hook niega con repo_mismatch en sesiones de agente. Una persona lo corrige o corre \`sdlc init\``,
      );
    } else lines.push(`  identidad del repo (sdlc/repo): ${pinned}`);
  }
  return { lines, differs, identityMismatch, effective };
}
