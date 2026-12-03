import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';

/**
 * Dónde corre cada `git … commit|push` de un comando de Bash (issue #252): el gate evalúa
 * ese directorio y no el cwd de la sesión.
 *
 * Criterio de diseño: "otro directorio" sólo cuando la resolución es inequívoca. Ante
 * cualquier duda el resultado es el cwd de la sesión, que es evaluar el repo del proyecto
 * (deny conservador), nunca dejar pasar de más. Se resuelven `git -C X` y los `cd X`
 * encadenados con `&&`, con las rutas resueltas en forma física (symlinks antes de `..`).
 * Todo lo demás cae al cwd:
 *  - `--work-tree`, `--git-dir`, `core.worktree`, `GIT_*` (inline o exportadas);
 *  - `$(` o backticks en cualquier lugar, incluso entre comillas;
 *  - `;`, `|`, `||`, `&`, saltos de línea y paréntesis entre tramos: el `cd` deja de valer
 *    (la semántica de shell ya no es "se ejecuta en orden");
 *  - `cd` con opciones, sin argumento, a `-`, a un directorio inexistente o con `$VAR`;
 *    `pushd`/`popd`; un `git` que no es la primera palabra (`env git`, `sudo git`, `bash -c`).
 */

/** Cualquier `git … commit|push` cuenta, aunque la palabra sea un argumento. */
export const COMMIT_OR_PUSH = /\bgit\b[^;&|\n]*\b(?:commit|push)\b/;

/** Lo que cambia dónde opera git sin pasar por `-C` o `cd`: no se intenta resolver. */
const OPAQUE =
  /--work-tree|--git-dir|core\.worktree|\bGIT_[A-Z_]+|\$\(|`|\b(?:pushd|popd|eval|source)\b/i;

interface Token {
  text: string;
  /** Tiene `$` o backtick fuera de comillas simples: el valor depende del shell. */
  dynamic: boolean;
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
  if (OPAQUE.test(command)) return [cwd];

  const { segments, chained } = parse(command);
  if (!chained || segments.length === 0) return [cwd];
  let current = cwd;
  for (const tokens of segments.slice(0, -1)) {
    if (tokens[0]?.text !== 'cd') return [cwd];
    const next = cdTarget(tokens, current);
    if (next === undefined) return [cwd];
    current = next;
  }
  const last = segments[segments.length - 1]!;
  if (last[0]?.text !== 'git') return [cwd];
  return [gitDir(last, current) ?? cwd];
}

/** `cd X` sin opciones, a un directorio que existe. */
function cdTarget(words: Token[], current: string): string | undefined {
  if (words.length !== 2) return undefined;
  const arg = words[1]!;
  if (arg.dynamic || arg.text.startsWith('-')) return undefined;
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
      if (!arg || arg.dynamic) return undefined;
      const next = physical(dir, arg.text);
      if (next === undefined) return undefined;
      dir = next;
    } else if (w.text.startsWith('-C') || w.dynamic) {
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
    let cur = realpathSync(isAbsolute(rest) ? sep : base);
    for (const part of rest.split(sep)) {
      if (part === '' || part === '.') continue;
      cur = part === '..' ? dirname(cur) : realpathSync(resolve(cur, part));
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
  let dynamic = false;
  let inToken = false;
  let quote: '"' | "'" | undefined;

  const endToken = () => {
    if (inToken) tokens.push({ text, dynamic });
    text = '';
    dynamic = false;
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
      text += command[++i]!;
      inToken = true;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = undefined;
      else {
        if (c === '$' || c === '`') dynamic = true;
        text += c;
      }
      continue;
    }
    if (c === "'" || c === '"') {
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
    if (c === '$' || c === '`') dynamic = true;
    text += c;
    inToken = true;
  }
  endSegment();
  return { segments, chained };
}
