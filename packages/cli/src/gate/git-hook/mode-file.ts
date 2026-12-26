import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Modo e identidad del repo fuera del árbol de trabajo (RFC gate-observe-a-enforce, cambios 1 y 7).
 *
 * `sdlc init --git-hook <modo>` escribe dos archivos en `<git dir común>/sdlc/`, que el agente no escribe
 * (el gate niega escribir bajo `.git/`) y que comparten todos los worktrees:
 *
 * - `mode`: una línea, `off`, `observe` o `enforce`.
 * - `repo`: la identidad `host/owner/repo` del remote `origin` al instalar.
 *
 * El `git_hook` de la config versionada queda sólo como pedido de instalación: un checkout, un stash o un
 * reset de esa config no baja el modo.
 */

export type GitHookMode = 'off' | 'observe' | 'enforce';

export const MODE_FILE = 'mode';
export const REPO_FILE = 'repo';

export const MODE_RANK: Record<GitHookMode, number> = { off: 0, observe: 1, enforce: 2 };

export function isGitHookMode(v: unknown): v is GitHookMode {
  return v === 'off' || v === 'observe' || v === 'enforce';
}

export type ModeRead =
  | { kind: 'ok'; mode: GitHookMode }
  | { kind: 'missing' }
  | { kind: 'unreadable' };

/** Lee el modo local. Con el hook instalado, `missing` y `unreadable` valen `enforce` (ver `modeOrEnforce`). */
export function readModeFile(commonDir: string): ModeRead {
  let text: string;
  try {
    text = readFileSync(join(commonDir, 'sdlc', MODE_FILE), 'utf8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'missing' } : { kind: 'unreadable' };
  }
  const v = text.trim();
  return isGitHookMode(v) && text.trimEnd().split('\n').length === 1 ? { kind: 'ok', mode: v } : { kind: 'unreadable' };
}

/** El modo que aplica un hook instalado: el del archivo o, si falta o no se lee, `enforce`. */
export function modeOrEnforce(read: ModeRead): GitHookMode {
  return read.kind === 'ok' ? read.mode : 'enforce';
}

/**
 * Modo vigente del hook de git: el archivo de modo; sin archivo (repo instalado antes de que existiera) el
 * `git_hook` de la config (`configMode`), y con el archivo ilegible `enforce`. Sin archivo NO vale enforce aunque el
 * hook esté instalado: quien manda hasta entonces es la config.
 */
export function effectiveGitHookMode(commonDir: string, configMode: GitHookMode | undefined): GitHookMode | undefined {
  let read;
  try {
    read = readModeFile(commonDir);
  } catch {
    return configMode;
  }
  return read.kind === 'missing' ? configMode : modeOrEnforce(read);
}

/** Identidad fijada por `init`, o `undefined` si no hay archivo (repo sin remote o instalado antes de este cambio). */
export function readRepoFile(commonDir: string): string | undefined {
  try {
    const v = readFileSync(join(commonDir, 'sdlc', REPO_FILE), 'utf8').trim();
    return v === '' ? undefined : v;
  } catch {
    return undefined;
  }
}

function writeAtomic(dir: string, name: string, text: string): void {
  const tmp = join(dir, `${name}.${process.pid}.tmp`);
  writeFileSync(tmp, text, { mode: 0o644 });
  chmodSync(tmp, 0o644);
  renameSync(tmp, join(dir, name));
}

/** Escribe `mode` (0644) y, si hay identidad, `repo`. */
export function writeModeFiles(commonDir: string, mode: GitHookMode, repo: string | undefined): void {
  const dir = join(commonDir, 'sdlc');
  mkdirSync(dir, { recursive: true });
  writeAtomic(dir, MODE_FILE, `${mode}\n`);
  if (repo !== undefined && !repo.startsWith('local:')) writeAtomic(dir, REPO_FILE, `${repo}\n`);
  else rmSync(join(dir, REPO_FILE), { force: true });
}
