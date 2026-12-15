import { execFileSync } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { hostname } from 'node:os';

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
 * Un `push` por `git -C <otro repo>` puede escribir refs de éste si el remote del otro repo
 * apunta acá. Conservador: sólo se acepta un remote configurado como `remote.<r>` en ese repo,
 * con todos sus `url` y `pushurl` de red (no `file:`, ni rutas), y sin ningún `url.*.insteadOf`
 * ni `pushInsteadOf` en la config. Todo lo demás (ruta, URL suelta, `<nombre>.git`, symlink,
 * cualquier falla de git, o un push que no nombra el remote) devuelve `true` y el que llama decide por el cwd.
 */
export function pushRemoteIsLocal(command: string, dir: string): boolean {
  const m = COMMAND_HEAD.exec(command.trim());
  if (m?.[2] !== 'push') return false;
  const remote = (m[3] ?? '').split(' ').find((w) => w !== '' && !w.startsWith('-'));
  // Sin remote, git usa el upstream, `remote.pushDefault` o `branch.*.pushRemote` del otro repo: no se mira, cwd.
  if (remote === undefined) return true;
  const url = configValues(dir, `remote.${remote}.url`);
  const pushurl = configValues(dir, `remote.${remote}.pushurl`);
  if (!url || !pushurl || url.length === 0) return true;
  const urls = [...url, ...pushurl];
  const rewrites = configValues(dir, '^url\\..*\\.(insteadof|pushinsteadof)$', true);
  if (!rewrites || rewrites.length > 0) return true;
  return !urls.every((u) => NETWORK_URL.test(u) && !isLocalHostUrl(u));
}

// El `(?!file:)` va al principio: `file:///x` tiene `://` pero es local.
const NETWORK_URL = /^(?!file:)(?:[a-z][a-z0-9+.-]*:\/\/|[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:)/;
const URL_HOST = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?(\[[^\]]+\]|[^:/]+)|^[A-Za-z0-9._-]+@([A-Za-z0-9._-]+):/;

/** Un remote por red que apunta a esta misma máquina (ssh a `localhost`): el push llega a un repo local. */
function isLocalHostUrl(u: string): boolean {
  const m = URL_HOST.exec(u);
  const host = (m?.[1] ?? m?.[2] ?? '').replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host === '::1' || host === '0.0.0.0' || /^127\./.test(host) || host === hostname().toLowerCase();
}

/** Valores de una clave (o de un regex de claves) de la config efectiva; `[]` si no hay, `undefined` si git falla. */
function configValues(dir: string, key: string, regexp = false): string[] | undefined {
  try {
    return execFileSync('git', ['config', regexp ? '--get-regexp' : '--get-all', key], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .split('\n')
      .filter(Boolean);
  } catch (err) {
    return (err as { status?: number }).status === 1 ? [] : undefined;
  }
}

/**
 * Otro `.git` cuyo directorio `refs` es el de éste (un symlink): un commit o un tag ahí mueve las refs de
 * este repo sin pasar por su hook de git (que vive en la config del otro `.git`). `false` si no hay
 * veredicto: es una verificación de más, no la regla principal.
 */
export function sharesRefs(a: string, b: string): boolean {
  try {
    const x = statSync(`${a}/refs`, { bigint: true });
    const y = statSync(`${b}/refs`, { bigint: true });
    return x.dev === y.dev && x.ino === y.ino;
  } catch {
    return false;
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
