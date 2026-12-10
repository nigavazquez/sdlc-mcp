import { execFileSync } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';

/**
 * Issue #349 (parte de #252). Única forma de comando de Bash cuyo directorio se toma del
 * comando y no del cwd de la sesión: `git -C <ruta absoluta> commit|push [args]`, entera y
 * sin nada más. Todo lo demás (cd, env, alias, --git-dir, otras formas) se decide por el
 * cwd de la sesión, como siempre. Acá no se interpreta shell: se acepta una forma exacta o nada.
 */

const ABS = /^\/[A-Za-z0-9._/@+,=-]+$/;
const WORD = /^[A-Za-z0-9._/@+,=:-]+$/;
const HEAD = /^git -C (\S+) (commit|push|tag)((?: [\s\S]*)?)$/;
const HEREDOC_OPEN = `-m "$(cat <<'EOF'\n`;

/** El directorio (real, existente) de `git -C <ABS> commit|push …`, o `undefined` si la forma no es exacta. */
export function gitDashCDir(raw: string): string | undefined {
  const command = raw.trim();
  const m = HEAD.exec(command);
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
    }
    const w = /^[^ ]+/.exec(s);
    if (!w || !WORD.test(w[0])) return false;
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

/** Mismo repo: dev:ino del `.git` común (no depende de mayúsculas ni de symlinks). */
export function sameRepo(a: string, b: string): boolean {
  try {
    const x = statSync(a, { bigint: true });
    const y = statSync(b, { bigint: true });
    return x.dev === y.dev && x.ino === y.ino;
  } catch {
    return false;
  }
}
