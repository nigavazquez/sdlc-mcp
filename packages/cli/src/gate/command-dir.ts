import { homedir } from 'node:os';
import { basename, dirname, resolve } from 'node:path';

/**
 * Dónde corre cada `git … commit|push` de un comando de Bash (issue #252): el gate evalúa
 * ese directorio y no el cwd de la sesión. Entiende `cd X`, `git -C X`, `--work-tree` y
 * `--git-dir` (de un `.git`), con comillas y subshells `( … )`.
 *
 * Es estático y conservador: lo que no se puede resolver sin ejecutar el shell (`$VAR`,
 * `$(…)`, backticks, `~usuario`, `cd -`) cae al `cwd` de la sesión, que es evaluar el repo
 * del proyecto, nunca dejar pasar de más.
 */

/** Mismo criterio que el gate: cualquier `git … commit|push` cuenta, aunque sea un argumento. */
export const COMMIT_OR_PUSH = /\bgit\b[^;&|\n]*\b(?:commit|push)\b/;

interface Token {
  text: string;
  /** Tiene `$` o backtick fuera de comillas simples: el valor depende del shell. */
  dynamic: boolean;
}

/** Un directorio por cada tramo del comando que es un `git … commit|push`. Vacío si no hay. */
export function commandDirs(command: string, cwd: string): string[] {
  const dirs: string[] = [];
  let current = cwd;
  const scopes: string[] = [];
  for (const segment of splitSegments(command)) {
    let tokens = segment;
    // Subshell: `(cd x && …)` no cambia el directorio de lo que sigue.
    while (tokens[0]?.text.startsWith('(')) {
      scopes.push(current);
      tokens = strip(tokens, 0, '(');
    }
    const last = tokens[tokens.length - 1];
    const closes = last && !last.dynamic ? countTrailing(last.text, ')') : 0;
    if (closes) tokens = strip(tokens, tokens.length - 1, ')', closes);
    tokens = tokens.filter((t) => t.text !== '');

    const words = withoutAssignments(tokens);
    if (words[0]?.text === 'cd') {
      current = cdTarget(words[1], current, cwd);
    } else if (COMMIT_OR_PUSH.test(tokens.map((t) => t.text).join(' '))) {
      dirs.push(gitDir(words, current, cwd));
    }
    for (let i = 0; i < closes; i++) current = scopes.pop() ?? current;
  }
  return dirs;
}

function cdTarget(arg: Token | undefined, current: string, fallback: string): string {
  if (!arg || arg.dynamic || arg.text === '-') return fallback;
  const target = expandHome(arg.text);
  if (target === undefined) return fallback;
  return resolve(current, target);
}

/** El directorio de un tramo `git`, según sus opciones globales. */
function gitDir(words: Token[], current: string, fallback: string): string {
  const at = words.findIndex((w) => w.text === 'git');
  if (at < 0) return fallback;
  let dir = current;
  let workTree = false;
  for (let i = at + 1; i < words.length; i++) {
    const w = words[i]!;
    if (!w.text.startsWith('-')) break; // el subcomando
    if (w.text === '-C' || w.text === '--work-tree' || w.text === '--git-dir') {
      const arg = words[++i];
      if (!arg) return fallback;
      const next = apply(w.text, arg, dir, workTree);
      if (next === undefined) return fallback;
      dir = next.dir;
      workTree ||= next.workTree;
    } else if (w.text.startsWith('--work-tree=') || w.text.startsWith('--git-dir=')) {
      const eq = w.text.indexOf('=');
      const next = apply(
        w.text.slice(0, eq),
        { text: w.text.slice(eq + 1), dynamic: w.dynamic },
        dir,
        workTree,
      );
      if (next === undefined) return fallback;
      dir = next.dir;
      workTree ||= next.workTree;
    } else if (w.text === '-c' || w.text === '--exec-path' || w.text === '--namespace') {
      i++; // opción con valor separado, no cambia el directorio
    }
  }
  return dir;
}

function apply(
  opt: string,
  arg: Token,
  dir: string,
  workTree: boolean,
): { dir: string; workTree: boolean } | undefined {
  if (arg.dynamic) return undefined;
  const path = expandHome(arg.text);
  if (path === undefined) return undefined;
  const abs = resolve(dir, path);
  if (opt === '-C') return { dir: abs, workTree };
  if (opt === '--work-tree') return { dir: abs, workTree: true };
  // --git-dir: sólo si es un `.git` conocido y no hay un --work-tree que ya fije el árbol.
  if (workTree) return { dir, workTree };
  return basename(abs) === '.git' ? { dir: dirname(abs), workTree } : undefined;
}

function expandHome(p: string): string | undefined {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return resolve(homedir(), p.slice(2));
  if (p.startsWith('~')) return undefined;
  return p;
}

function withoutAssignments(tokens: Token[]): Token[] {
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!.text)) i++;
  return tokens.slice(i);
}

function strip(tokens: Token[], at: number, ch: string, count = 1): Token[] {
  const t = tokens[at]!;
  const text = ch === '(' ? t.text.slice(count) : t.text.slice(0, t.text.length - count);
  return tokens.map((x, i) => (i === at ? { ...x, text } : x));
}

function countTrailing(text: string, ch: string): number {
  let n = 0;
  while (n < text.length && text[text.length - 1 - n] === ch) n++;
  return n;
}

/** Parte en tramos por `&&`, `||`, `;`, `|`, `&` y saltos de línea, respetando comillas. */
function splitSegments(command: string): Token[][] {
  const segments: Token[][] = [];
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
    if (c === ';' || c === '&' || c === '|' || c === '\n') {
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
  return segments;
}
