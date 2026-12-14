import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Issue #349 (parte de #252). Única forma de comando de Bash cuyo directorio se toma del
 * comando y no del cwd de la sesión: `git -C <ruta absoluta> commit|push [args]`, entera y
 * sin nada más. Todo lo demás (cd, env, alias, --git-dir, otras formas) se decide por el
 * cwd de la sesión, como siempre. Acá no se interpreta shell: se acepta una forma exacta o nada.
 */

const ABS = /^\/[A-Za-z0-9._/@+,=-]+$/;
const WORD = /^[A-Za-z0-9._/@+,=:-]+$/;
const COMMAND_HEAD = /^git -C (\S+) (commit|push|tag)((?: [\s\S]*)?)$/;
/** Únicas opciones de `push` que acepta la forma: cualquier otra que empiece con `-` cae al cwd. */
const PUSH_OPTIONS = new Set(['-u', '--set-upstream', '--force-with-lease', '--tags', '--dry-run']);
const HEREDOC_OPEN = `-m "$(cat <<'EOF'\n`;

/** El directorio (real, existente) de `git -C <ABS> commit|push …`, o `undefined` si la forma no es exacta. */
export function gitDashCDir(raw: string): string | undefined {
  const command = raw.trim();
  const m = COMMAND_HEAD.exec(command);
  if (!m) return undefined;
  const abs = m[1] ?? '';
  if (!ABS.test(abs) || !validArgs(m[3] ?? '', m[2] === 'push')) return undefined;
  const parts = abs.split('/').slice(1);
  if (parts.some((c) => c === '' || c === '.' || c === '..' || c.startsWith('.git'))) return undefined;
  try {
    const real = realpathSync.native(abs);
    if (!statSync(real).isDirectory()) return undefined;
    // Un directorio dentro de un `.git` (hooks, refs, worktrees/…, o un symlink hacia ahí) no es un árbol de trabajo.
    if (real.split('/').some((c) => c.startsWith('.git')) || insideGitDir(real)) return undefined;
    return real;
  } catch {
    return undefined;
  }
}

/** `git rev-parse --is-inside-git-dir`; ante cualquier falla, se trata como adentro (cae al cwd). */
function insideGitDir(dir: string): boolean {
  try {
    const out = execFileSync('git', ['rev-parse', '--is-inside-git-dir'], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.trim() !== 'false';
  } catch (err) {
    // Fuera de un repo sale con 128: no es un git dir, y el gate lo trata como otro repo.
    return (err as { status?: number }).status !== 128;
  }
}

function validArgs(rest: string, push: boolean): boolean {
  let s = rest;
  while (s.length > 0) {
    if (s[0] !== ' ') return false;
    s = s.slice(1);
    if (push && /^-m|^--message/.test(s)) return false;
    if (s.startsWith(HEREDOC_OPEN)) return heredocEnd(s.slice(HEREDOC_OPEN.length));
    const m = /^(-m|--message) /.exec(s);
    if (m) {
      const len = quotedLength(s.slice(m[0].length));
      if (len !== undefined) {
        s = s.slice(m[0].length + len);
        continue;
      }
      // Sin comillas válidas, `-m` sigue como una palabra simple más, a propósito (`-m x`).
    }
    const w = /^[^ ]+/.exec(s);
    if (!w || !WORD.test(w[0])) return false;
    if (push && w[0].startsWith('-') && !PUSH_OPTIONS.has(w[0])) return false;
    // push: nada que parezca una ruta, un repo o un refspec (`push /otro/.git HEAD:refs/…`).
    if (push && /^[/.~]|:|\.git/.test(w[0])) return false;
    s = s.slice(w[0].length);
  }
  return true;
}

/** Largo de un string entre comillas simples (sin `'`) o dobles (sin `$`, backtick, `\` ni `"`) al principio de `s`. */
function quotedLength(s: string): number | undefined {
  const q = s[0];
  if (q !== "'" && q !== '"') return undefined;
  const end = s.indexOf(q, 1);
  if (end < 0) return undefined;
  if (q === '"' && /[$`\\]/.test(s.slice(1, end))) return undefined;
  const next = s[end + 1];
  if (next !== undefined && next !== ' ') return undefined;
  return end + 1;
}

/** Cuerpo del heredoc: sin una línea `EOF` antes de la final, y el comando termina en `)"`. */
function heredocEnd(afterOpen: string): boolean {
  const lines = afterOpen.split('\n');
  const first = lines.indexOf('EOF');
  if (first < 0 || first !== lines.length - 2 || lines[first + 1] !== ')"') return false;
  // bash 3.2 cierra el `$(…)` en un `)"` del cuerpo: sin caracteres de shell en ninguna línea.
  return lines.slice(0, first).every((l) => !/[()`$\\"]/.test(l));
}

/**
 * El remote (primer argumento sin `-`) de un `push` apunta a un repo local, o es una ruta que
 * existe: con eso un push desde otro repo escribiría refs de éste. Un nombre que no es remote ni
 * ruta (git falla solo) o un remote con URL de red no cuenta. Ante cualquier falla, es local.
 */
export function pushRemoteIsLocal(command: string, dir: string): boolean {
  const m = COMMAND_HEAD.exec(command.trim());
  if (m?.[2] !== 'push') return false;
  const rest = m[3] ?? '';
  const remote = rest.split(' ').find((w) => w !== '' && !w.startsWith('-'));
  if (remote === undefined) return false; // `git push` sin remote: el del upstream del otro repo (límite conocido)
  try {
    const urls = [remote, ...pushUrls(dir, remote)].map((n) =>
      execFileSync('git', ['ls-remote', '--get-url', n], {
        cwd: dir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim(),
    );
    return urls.some((u) => !NETWORK_URL.test(u) && (u !== remote || existsSync(join(dir, u))));
  } catch {
    return true;
  }
}

const NETWORK_URL = /^(?:[a-z][a-z0-9+.-]*:\/\/(?!file:)|[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:)/;

function pushUrls(dir: string, remote: string): string[] {
  try {
    return execFileSync('git', ['config', '--get-all', `remote.${remote}.pushurl`], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .split('\n')
      .filter(Boolean);
  } catch {
    return []; // sin pushurl sale con 1
  }
}

/**
 * Mismo repo: dev:ino del `.git` común (no depende de mayúsculas ni de symlinks). Si el stat
 * falla no hay veredicto (`undefined`) y el que llama decide por el cwd, nunca allow.
 */
export function sameRepo(a: string, b: string): boolean | undefined {
  try {
    const x = statSync(a, { bigint: true });
    const y = statSync(b, { bigint: true });
    return x.dev === y.dev && x.ino === y.ino;
  } catch {
    return undefined;
  }
}
