import { realpathSync } from 'node:fs';
import { dirname, isAbsolute, resolve, sep } from 'node:path';

/**
 * Dónde corre cada `git … commit|push` de un comando de Bash (issue #252): el gate evalúa
 * ese directorio y no el cwd de la sesión.
 *
 * Criterio de diseño: "otro directorio" sólo cuando la resolución es inequívoca; ante
 * cualquier duda vale el cwd de la sesión (deny conservador), nunca dejar pasar de más.
 * Lista blanca (ver `commandDirs`): rutas literales simples, `cd` encadenados con `&&` y un
 * `git [-C RUTA] commit|push` final. Todo lo demás va al fallback (ver `fallback`).
 */

/** Cualquier `git … commit|push` cuenta, aunque la palabra sea un argumento. */
export const COMMIT_OR_PUSH = /\bgit\b[^;&|\n]*\b(?:commit|push)\b/;

/** Lo que cambia dónde opera git sin pasar por `-C` o `cd`: no se intenta resolver. */
const OPAQUE =
  /\\\n|--work-tree|--git-dir|core\.worktree|\bGIT_[A-Z_]+|\$\(|`|\b(?:pushd|popd|eval|source)\b/i;

/**
 * Cambia el repo o el árbol sobre el que opera git sin pasar por `-C` o `cd`, o es un `cd`
 * con otro nombre (`chdir` en zsh): no se puede seguir sin ejecutar el shell, el gate niega
 * desde cualquier posición de la sesión.
 */
const REDIRECTS_GIT = /--git-dir|--work-tree|core\.(?:worktree|bare)|\bGIT_[A-Z_]+|\bchdir\b/i;

/** Ruta literal simple: sin comillas, `\\`, `~`, `$`, globs ni espacios. */
const SIMPLE_PATH = /^[A-Za-z0-9._/@+,=-]+$/;

interface Token {
  text: string;
  /** Sin comillas ni `\\` en el texto original: lo que se ve es lo que el shell usa. */
  plain: boolean;
}

interface Parsed {
  segments: Token[][];
  /** Todos los separadores son `&&` y no hay paréntesis: se ejecuta en orden. */
  chained: boolean;
}

/** A dónde apunta un comando de commit/push. */
export interface CommandTargets {
  /** Directorios a evaluar; el gate niega si cualquiera niega. Vacío si no es commit/push. */
  dirs: string[];
  /**
   * Hay un `cd`, `pushd` o `-C` que no se puede resolver con certeza (ruta no literal o
   * inexistente): el gate niega, no cae al cwd, porque desde un worktree con lease el cwd
   * habría dejado pasar un commit hacia otro lado.
   */
  unresolved: boolean;
}

/**
 * Lista blanca: el comando se resuelve a otro directorio sólo si TODOS sus tramos, separados
 * únicamente por `&&`, son exactamente `cd RUTA` (ruta literal, sin opciones) y el último es
 * `git [-C RUTA]… commit|push …`. Cualquier otra cosa (`builtin cd`, `command cd`, `exec`,
 * `env`, alias, funciones, un comando intermedio, una asignación antes del git) cae al
 * fallback: se evalúa el cwd de la sesión más cada `cd`/`-C` literal que el comando nombra
 * (absoluto, simple, existente, sin `..`); si alguno no cumple, `unresolved`.
 */
export function commandDirs(command: string, cwd: string): CommandTargets {
  if (!COMMIT_OR_PUSH.test(command)) return { dirs: [], unresolved: false };
  if (REDIRECTS_GIT.test(command)) return { dirs: [cwd], unresolved: true };
  const whitelisted = OPAQUE.test(command) ? undefined : resolveWhitelisted(command, cwd);
  if (whitelisted) return { dirs: [whitelisted], unresolved: false };
  return fallback(command, cwd);
}

function resolveWhitelisted(command: string, cwd: string): string | undefined {
  const { segments, chained } = parse(command);
  if (!chained || segments.length === 0) return undefined;
  let current = cwd;
  for (const tokens of segments.slice(0, -1)) {
    if (tokens[0]?.text !== 'cd') return undefined;
    const next = cdTarget(tokens, current);
    if (next === undefined) return undefined;
    current = next;
  }
  const last = segments[segments.length - 1]!;
  return last[0]?.text === 'git' ? gitDir(last, current) : undefined;
}

/**
 * Fallback. Se evalúa el cwd y cada destino que el comando nombra, así `git commit && git -C
 * MAIN commit` o `git commit && cd MAIN && git commit` validan también MAIN. Un `cd`/`pushd`
 * sin ruta absoluta simple y existente (sin `..`), o un `-C` que no sea simple y existente,
 * no se pueden seguir sin ejecutar el shell: `unresolved`. Un `-C` relativo sólo vale si el
 * comando no tiene ningún `cd` (después de un `cd` ya no se sabe desde dónde se resuelve).
 */
function fallback(command: string, cwd: string): CommandTargets {
  const dirs = [cwd];
  let unresolved = false;
  const hasCd = /\b(?:cd|pushd)\b/.test(command);
  const add = (raw: string, absolute: boolean) => {
    const ok = SIMPLE_PATH.test(raw) && (!absolute || raw.startsWith('/'));
    const dir = ok && !(absolute && raw.split('/').includes('..')) ? physical(cwd, raw) : undefined;
    if (dir === undefined) unresolved = true;
    else if (dir !== cwd) dirs.push(dir);
  };
  for (const m of command.matchAll(/\b(?:cd|pushd)\b[ \t]*([^\s;&|()]*)/g)) add(m[1]!, true);
  for (const m of command.matchAll(/(?<![\w-])-C[ \t]*([^\s;&|()]*)/g)) add(m[1]!, hasCd);
  return { dirs, unresolved };
}

/** `cd RUTA`: ruta simple, absoluta o `./…`, sin `..` (el `cd` es lógico) y que existe. */
function cdTarget(words: Token[], current: string): string | undefined {
  if (words.length !== 2) return undefined;
  const arg = words[1]!;
  if (!arg.plain || !SIMPLE_PATH.test(arg.text)) return undefined;
  // Un relativo sin `./` pasa por CDPATH; `-…` es una opción.
  if (!arg.text.startsWith('/') && !arg.text.startsWith('./')) return undefined;
  if (arg.text.split('/').includes('..')) return undefined;
  return physical(current, arg.text);
}

/** El directorio de un tramo `git`, según `-C`. `undefined` si algo no se puede resolver. */
function gitDir(words: Token[], current: string): string | undefined {
  let dir = current;
  for (let i = 1; i < words.length; i++) {
    const w = words[i]!;
    if (!w.text.startsWith('-')) {
      // el subcomando: sólo commit y push se resuelven
      return w.text === 'commit' || w.text === 'push' ? dir : undefined;
    }
    if (w.text === '-C') {
      const arg = words[++i];
      if (!arg?.plain || !SIMPLE_PATH.test(arg.text)) return undefined;
      const next = physical(dir, arg.text);
      if (next === undefined) return undefined;
      dir = next;
    } else if (w.text.startsWith('-C') || !w.plain) {
      return undefined; // `-Cdir` pegado u opción con valor dinámico
    } else if (w.text === '-c' || w.text === '--exec-path' || w.text === '--namespace') {
      i++; // opción con valor separado, no cambia el directorio
    }
  }
  return undefined;
}

/**
 * `p` resuelto desde `base` como lo hace el sistema: cada componente con sus symlinks, y un
 * `..` sube desde el destino físico, no desde el texto. `undefined` si no existe.
 */
function physical(base: string, p: string): string | undefined {
  const rest = p;
  try {
    let cur = realpathSync.native(isAbsolute(rest) ? sep : base);
    for (const part of rest.split(sep)) {
      if (part === '' || part === '.') continue;
      cur = part === '..' ? dirname(cur) : realpathSync.native(resolve(cur, part));
    }
    return cur;
  } catch {
    return undefined;
  }
}

/** Parte en tramos respetando comillas, y dice si todos los separadores son `&&`. */
function parse(command: string): Parsed {
  const segments: Token[][] = [];
  let chained = true;
  let tokens: Token[] = [];
  let text = '';
  let plain = true;
  let inToken = false;
  let quote: '"' | "'" | undefined;

  const endToken = () => {
    if (inToken) tokens.push({ text, plain });
    text = '';
    plain = true;
    inToken = false;
  };
  const endSegment = () => {
    endToken();
    if (tokens.length) segments.push(tokens);
    tokens = [];
  };

  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote === "'") {
      if (c === "'") quote = undefined;
      else text += c;
      continue;
    }
    if (c === '\\' && i + 1 < command.length) {
      plain = false;
      text += command[++i]!;
      inToken = true;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = undefined;
      else {
        text += c;
      }
      continue;
    }
    if (c === "'" || c === '"') {
      plain = false;
      quote = c;
      inToken = true;
      continue;
    }
    if (c === '&' && command[i + 1] === '&') {
      endSegment();
      i++;
      continue;
    }
    // `2>&1` y `&>` son redirecciones, no un `&` de background.
    const redirect = c === '&' && (command[i - 1] === '>' || command[i + 1] === '>');
    if (
      !redirect &&
      (c === ';' || c === '&' || c === '|' || c === '\n' || c === '(' || c === ')')
    ) {
      chained = false;
      endSegment();
      continue;
    }
    if (c === ' ' || c === '\t') {
      endToken();
      continue;
    }
    text += c;
    inToken = true;
  }
  endSegment();
  return { segments, chained };
}
