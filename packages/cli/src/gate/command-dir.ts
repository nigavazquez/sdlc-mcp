import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';

/**
 * Dónde corre cada `git … commit|push` de un comando de Bash (issue #252): el gate evalúa
 * ese directorio y no el cwd de la sesión.
 *
 * Criterio de diseño: "otro directorio" sólo cuando la resolución es inequívoca; ante
 * cualquier duda vale el cwd de la sesión (deny conservador), nunca dejar pasar de más.
 * Lista blanca (ver `commandDirs`): rutas literales simples, `cd` encadenados con `&&` y un
 * `git [-C RUTA] commit|push` final. Todo lo demás cae al cwd, y además cada `-C RUTA`
 * literal del comando se evalúa por su cuenta, para que un commit extra no pase inadvertido.
 */

/** Cualquier `git … commit|push` cuenta, aunque la palabra sea un argumento. */
export const COMMIT_OR_PUSH = /\bgit\b[^;&|\n]*\b(?:commit|push)\b/;

/** Lo que cambia dónde opera git sin pasar por `-C` o `cd`: no se intenta resolver. */
const OPAQUE =
  /\\\n|--work-tree|--git-dir|core\.worktree|\bGIT_[A-Z_]+|\$\(|`|\b(?:pushd|popd|eval|source)\b/i;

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

/**
 * Lista blanca: el comando se resuelve a otro directorio sólo si TODOS sus tramos, separados
 * únicamente por `&&`, son exactamente `cd RUTA` (ruta literal, sin opciones) y el último es
 * `git [-C RUTA]… commit|push …`. Cualquier otra cosa (`builtin cd`, `command cd`, `exec`,
 * `env`, alias, funciones, un comando intermedio, una asignación antes del git) hace que
 * todo el comando valga el cwd de la sesión. Devuelve `[]` si el comando no es commit/push.
 */
export function commandDirs(command: string, cwd: string): string[] {
  if (!COMMIT_OR_PUSH.test(command)) return [];
  const whitelisted = OPAQUE.test(command) ? undefined : resolveWhitelisted(command, cwd);
  if (whitelisted) return [whitelisted];
  return [cwd, ...literalCDirs(command, cwd)];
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
 * Los `-C RUTA` y `cd RUTA` que el comando nombra, resueltos desde el cwd. Se suman a la evaluación del
 * cwd cuando el comando no entra en la lista blanca: así `git commit && git -C MAIN commit`
 * evalúa también MAIN (y `git commit && cd MAIN && git commit` también), y un deny en cualquiera niega todo.
 */
function literalCDirs(command: string, cwd: string): string[] {
  const dirs: string[] = [];
  for (const m of command.matchAll(/(?:-C\s*|\bcd\s+)['"]?([^\s'";&|()`]+)/g)) {
    const raw = m[1]!;
    if (raw.includes('$')) continue;
    const dir = physical(cwd, raw);
    if (dir !== undefined && dir !== cwd) dirs.push(dir);
  }
  return dirs;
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
  let rest = p;
  if (rest === '~' || rest.startsWith('~/')) rest = join(homedir(), rest.slice(1));
  else if (rest.startsWith('~')) return undefined;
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
