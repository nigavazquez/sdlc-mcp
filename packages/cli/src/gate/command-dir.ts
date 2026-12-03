import { realpathSync } from 'node:fs';
import { dirname, isAbsolute, resolve, sep } from 'node:path';

/**
 * Dónde corre cada `git … commit|push` de un comando de Bash (issue #252): el gate evalúa
 * ese directorio y no el cwd de la sesión.
 *
 * El comando se tokeniza como lo hace el shell: palabras ya des-escapadas y des-comilladas,
 * cuerpos de heredoc aparte, `$(…)` y backticks como sub-comandos. Todas las reglas miran
 * sólo palabras en posición de comando u opción de git; nunca el valor de `-m`/`-F`, ni un
 * string entre comillas, ni un cuerpo de heredoc. Lo que no se puede tokenizar con certeza
 * es `unresolved` (el gate niega).
 *
 * Criterio de diseño: "otro directorio" sólo cuando la resolución es inequívoca (lista
 * blanca de `commandDirs`); ante la duda vale el cwd de la sesión y, si hay un destino que
 * no se puede seguir, el gate niega.
 */

/** Cualquier `git … commit|push` cuenta, aunque la palabra sea un argumento. */
export const COMMIT_OR_PUSH = /\bgit\b[^;&|\n]*\b(?:commit|push)\b/;

/** Ruta literal simple: sin comillas, `\`, `~`, `$`, globs ni espacios. */
const SIMPLE_PATH = /^[A-Za-z0-9._/@+,=-]+$/;

/** Comandos que anteponen opciones o variables a otro comando. */
const PREFIX = new Set([
  'env',
  'export',
  'declare',
  'typeset',
  'readonly',
  'local',
  'command',
  'builtin',
  'exec',
  'nohup',
  'time',
  'sudo',
  'nice',
]);

/** Comandos que cambian el directorio o el entorno de forma que no se sigue: se niega. */
const OPAQUE_COMMANDS = new Set([
  'chdir',
  'popd',
  'eval',
  'source',
  '.',
  'alias',
  'function',
  'trap',
]);

/** A dónde apunta un comando de commit/push. */
export interface CommandTargets {
  /** Directorios a evaluar; el gate niega si cualquiera niega. Vacío si no es commit/push. */
  dirs: string[];
  /**
   * El comando redirige git (`--git-dir`, `GIT_*`, `chdir`, un `$(…)` fuera de un mensaje…)
   * o tiene un `cd`/`-C` que no se puede resolver con certeza: el gate niega, no cae al cwd,
   * porque desde un worktree con lease el cwd habría dejado pasar un commit hacia otro lado.
   */
  unresolved: boolean;
}

export function commandDirs(command: string, cwd: string): CommandTargets {
  if (!COMMIT_OR_PUSH.test(command)) return { dirs: [], unresolved: false };
  const parsed = lex(command.trim(), 0, '').parsed;
  const analysis = analyze(parsed, cwd);
  if (analysis.danger) return { dirs: [cwd], unresolved: true };
  const whitelisted = resolveWhitelisted(parsed, cwd);
  if (whitelisted) return { dirs: [whitelisted], unresolved: false };
  if (analysis.paths) return { dirs: [cwd], unresolved: true };
  return { dirs: [cwd, ...analysis.dirs], unresolved: false };
}

// ---------------------------------------------------------------------------------------
// Tokenizador

interface Word {
  /** Texto ya des-escapado y des-comillado, como lo ve el programa. */
  text: string;
  /** Sin comillas ni `\` en el original. */
  plain: boolean;
  /** `$(…)` y backticks que contiene. */
  subs: Parsed[];
}

interface Parsed {
  /** Tramos; `stmts.length === seps.length + 1`. */
  stmts: Word[][];
  /** Operadores entre tramos: `&&`, `||`, `;`, `|`, `&`, `\n`, `(`, `)`. */
  seps: string[];
  /** No se pudo tokenizar con certeza (comilla sin cerrar, `<(`, `f() {`…). */
  failed: boolean;
  /** Un heredoc sin comillas con `$(…)` o backticks que menciona commit/push. */
  heredocDanger: boolean;
}

interface Heredoc {
  delim: string;
  quoted: boolean;
  strip: boolean;
}

/**
 * Tokeniza `src` desde `start` hasta `closer` (`)` o backtick, para un sub-comando) o el
 * final. `end` es el índice del cierre.
 */
function lex(src: string, start: number, closer: '' | ')' | '`'): { parsed: Parsed; end: number } {
  const p: Parsed = { stmts: [], seps: [], failed: false, heredocDanger: false };
  let words: Word[] = [];
  let cur: Word | undefined;
  let skipNext = false;
  let hereNext: { strip: boolean } | undefined;
  const pending: Heredoc[] = [];
  let depth = 0;

  const word = (): Word => (cur ??= { text: '', plain: true, subs: [] });
  const endWord = () => {
    if (!cur) return;
    const w = cur;
    cur = undefined;
    if (hereNext) {
      pending.push({ delim: w.text, quoted: !w.plain, strip: hereNext.strip });
      hereNext = undefined;
    } else if (skipNext) skipNext = false;
    else words.push(w);
  };
  const endStmt = (sep: string) => {
    endWord();
    p.stmts.push(words);
    words = [];
    p.seps.push(sep);
  };
  /** Un número pegado a `>`/`<` es el descriptor (`2>&1`), no una palabra. */
  const dropFd = () => {
    if (cur?.plain && /^\d+$/.test(cur.text)) cur = undefined;
    else endWord();
  };
  const sub = (end: ')' | '`', from: number): number => {
    const r = lex(src, from, end);
    word().subs.push(r.parsed);
    if (r.parsed.failed) p.failed = true;
    return r.end;
  };

  let i = start;
  for (; i < src.length; i++) {
    const c = src[i]!;
    if (c === '\\') {
      if (src[i + 1] === '\n') {
        i++;
        word().plain = false; // continuación de línea: el shell la quita
      } else if (i + 1 >= src.length) p.failed = true;
      else {
        const w = word();
        w.plain = false;
        w.text += src[++i];
      }
      continue;
    }
    if (c === "'") {
      const w = word();
      w.plain = false;
      const j = src.indexOf("'", i + 1);
      if (j < 0) {
        p.failed = true;
        i = src.length;
        break;
      }
      w.text += src.slice(i + 1, j);
      i = j;
      continue;
    }
    if (c === '"') {
      const w = word();
      w.plain = false;
      i = lexDouble(src, i + 1, w, p);
      if (i < 0) {
        p.failed = true;
        i = src.length;
        break;
      }
      continue;
    }
    if (c === '$' && src[i + 1] === '(') {
      i = sub(')', i + 2);
      continue;
    }
    if (c === '`') {
      if (closer === '`') break;
      i = sub('`', i + 1);
      continue;
    }
    if (c === ')' && closer === ')' && depth === 0) break;
    if (c === '#' && !cur) {
      while (i + 1 < src.length && src[i + 1] !== '\n') i++;
      continue;
    }
    if (c === '\n') {
      endStmt('\n');
      i = readHeredocs(src, i, pending, p);
      continue;
    }
    if (c === ' ' || c === '\t') {
      endWord();
      continue;
    }
    if (c === '<' || c === '>' || (c === '&' && src[i + 1] === '>')) {
      if (c === '<' && src[i + 1] === '(') p.failed = true;
      if (c === '<' && src[i + 1] === '<' && src[i + 2] !== '<') {
        dropFd();
        i++;
        const strip = src[i + 1] === '-';
        if (strip) i++;
        hereNext = { strip };
        continue;
      }
      dropFd();
      while (/[<>&|]/.test(src[i + 1] ?? '')) i++;
      skipNext = true;
      continue;
    }
    if (c === '&' && src[i + 1] === '&') {
      endStmt('&&');
      i++;
      continue;
    }
    if (c === '|' && src[i + 1] === '|') {
      endStmt('||');
      i++;
      continue;
    }
    if (c === '&' || c === '|' || c === ';') {
      endStmt(c);
      continue;
    }
    if (c === '(') {
      if (cur) p.failed = true; // `cd() {`: una función, no se sigue
      depth++;
      endStmt('(');
      continue;
    }
    if (c === ')') {
      if (depth === 0) p.failed = true;
      else depth--;
      endStmt(')');
      continue;
    }
    word().text += c;
  }
  if (closer && i >= src.length) p.failed = true;
  endWord();
  p.stmts.push(words);
  if (hereNext || pending.length) p.failed = true; // heredoc sin cuerpo
  return { parsed: p, end: i };
}

/** Dentro de comillas dobles; devuelve el índice de la comilla de cierre o -1. */
function lexDouble(src: string, from: number, w: Word, p: Parsed): number {
  for (let i = from; i < src.length; i++) {
    const c = src[i]!;
    if (c === '"') return i;
    if (c === '\\') {
      const n = src[i + 1];
      if (n === '\n') i++;
      else if (n !== undefined && '$`"\\'.includes(n)) w.text += src[++i];
      else w.text += c;
      continue;
    }
    if ((c === '$' && src[i + 1] === '(') || c === '`') {
      const r = lex(src, c === '`' ? i + 1 : i + 2, c === '`' ? '`' : ')');
      w.subs.push(r.parsed);
      if (r.parsed.failed) p.failed = true;
      i = r.end;
      continue;
    }
    w.text += c;
  }
  return -1;
}

/** Consume los cuerpos de heredoc pendientes tras un salto de línea; devuelve el nuevo índice. */
function readHeredocs(src: string, nl: number, pending: Heredoc[], p: Parsed): number {
  let pos = nl + 1;
  for (const h of pending.splice(0)) {
    let body = '';
    let found = false;
    while (pos <= src.length && !found) {
      const e = src.indexOf('\n', pos);
      const line = src.slice(pos, e < 0 ? src.length : e);
      pos = e < 0 ? src.length + 1 : e + 1;
      if ((h.strip ? line.replace(/^\t+/, '') : line) === h.delim) found = true;
      else body += `${line}\n`;
    }
    if (!found) p.failed = true;
    // Sin comillas en el delimitador el cuerpo se expande: un `$(git commit)` se ejecuta.
    if (!h.quoted && /\$\(|`/.test(body) && COMMIT_OR_PUSH.test(body)) p.heredocDanger = true;
  }
  return pos - 1;
}

// ---------------------------------------------------------------------------------------
// Análisis

interface Analysis {
  /** Destinos literales válidos (`cd`, `git -C`) además del cwd. */
  dirs: string[];
  /** Redirige git, sub-comandos fuera de un mensaje, parseo dudoso: unresolved. */
  danger: boolean;
  /** Algún `cd`/`-C` no es una ruta simple existente: unresolved. */
  paths: boolean;
}

function analyze(p: Parsed, cwd: string): Analysis {
  const a: Analysis = { dirs: [], danger: p.failed || p.heredocDanger, paths: false };
  const infos = p.stmts.map(classify);
  const hasCd = infos.some(
    (x) => x.cmd !== undefined && ['cd', 'pushd', 'chdir', 'popd'].includes(x.cmd),
  );

  p.stmts.forEach((stmt, n) => {
    const info = infos[n]!;
    if (info.danger) a.danger = true;
    const cmd = info.cmd;
    const args = stmt.slice(info.k + 1);
    if (cmd === undefined) {
      if (stmt.some((w) => w.subs.length)) a.danger = true;
      return;
    }
    if (cmd.split('/').pop() === 'git') {
      git(args, cwd, hasCd, a);
      return;
    }
    if (stmt.some((w) => w.subs.length)) a.danger = true;
    if (OPAQUE_COMMANDS.has(cmd)) a.danger = true;
    else if (cmd === 'cd' || cmd === 'pushd') {
      const arg = args[0];
      const ok =
        args.length === 1 &&
        arg!.plain &&
        SIMPLE_PATH.test(arg!.text) &&
        arg!.text.startsWith('/') &&
        !arg!.text.split('/').includes('..');
      const dir = ok ? physical(cwd, arg!.text) : undefined;
      if (dir === undefined) a.paths = true;
      else a.dirs.push(dir);
    } else if (
      COMMIT_OR_PUSH.test(
        stmt
          .slice(info.k)
          .map((w) => w.text)
          .join(' '),
      )
    ) {
      a.danger = true; // `bash -c "git commit"`, `xargs git commit`…
    }
  });
  return a;
}

/** Salta asignaciones y comandos prefijo; devuelve el índice del comando efectivo. */
function classify(stmt: Word[]): { k: number; cmd: string | undefined; danger: boolean } {
  let k = 0;
  let danger = false;
  let prefixed = false;
  for (; k < stmt.length; k++) {
    const t = stmt[k]!.text;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
      if (/^GIT_/i.test(t)) danger = true;
    } else if (PREFIX.has(t)) prefixed = true;
    else if (prefixed && t.startsWith('-'))
      danger = true; // opción del prefijo: `env -C`, `declare -x`
    else break;
  }
  return { k, cmd: stmt[k]?.text, danger };
}

/** Un tramo `git`: opciones globales, subcomando y argumentos. */
function git(args: Word[], cwd: string, hasCd: boolean, a: Analysis): void {
  let dir = cwd;
  let pathsBad = false;
  let m = 0;
  for (; m < args.length; m++) {
    const w = args[m]!;
    const t = w.text;
    if (!t.startsWith('-')) break;
    if (w.subs.length) a.danger = true;
    if (/--git-dir|--work-tree|--config-env|core\.(?:worktree|bare)/i.test(t)) a.danger = true;
    if (t === '-C') {
      const v = args[++m];
      if (v?.subs.length) a.danger = true;
      const ok = v?.plain && SIMPLE_PATH.test(v.text) && (v.text.startsWith('/') || !hasCd);
      const next = ok ? physical(dir, v.text) : undefined;
      if (next === undefined) pathsBad = true;
      else dir = next;
    } else if (t.startsWith('-C')) pathsBad = true;
    else if (t === '-c') {
      const v = args[++m];
      if (v && /core\.(?:worktree|bare)/i.test(v.text)) a.danger = true;
    } else if (t === '--namespace' || t === '--exec-path') m++;
  }
  const sub = args[m]?.text;
  if (sub === undefined) return;
  if (sub === 'commit' || sub === 'push') {
    if (pathsBad) a.paths = true;
    else a.dirs.push(dir);
  }
  for (let j = m + 1; j < args.length; j++) {
    const w = args[j]!;
    if (!w.subs.length) continue;
    if (!isMessageValue(args, j) || w.subs.some(containsCommit)) a.danger = true;
  }
}

/** El valor de `-m`/`-F`/`--message`…: ahí un `$(cat <<EOF …)` es lo normal. */
function isMessageValue(args: Word[], j: number): boolean {
  const own = args[j]!.text;
  const prev = args[j - 1]?.text ?? '';
  const short = /^-[A-Za-z]*[mFtC]$/;
  const long = /^--(?:message|file|template|author|date|fixup|squash|reuse-message)$/;
  return (
    short.test(prev) ||
    long.test(prev) ||
    /^(?:-[A-Za-z]*[mFtC]|--(?:message|file|template|author|date|fixup|squash)=)/.test(own)
  );
}

/** ¿Un sub-comando ejecuta un commit/push? (excluye los cuerpos de heredoc, que son datos) */
function containsCommit(p: Parsed): boolean {
  if (p.heredocDanger || p.failed) return true;
  return p.stmts.some(
    (s) =>
      COMMIT_OR_PUSH.test(s.map((w) => w.text).join(' ')) ||
      s.some((w) => w.subs.some(containsCommit)),
  );
}

// ---------------------------------------------------------------------------------------
// Lista blanca

/**
 * El comando se resuelve a otro directorio sólo si TODOS sus tramos, separados únicamente
 * por `&&`, son exactamente `cd RUTA` (ruta simple absoluta o `./…`, sin `..`, que existe)
 * y el último es `git [-C RUTA]… commit|push …`, con `git` literal.
 */
function resolveWhitelisted(p: Parsed, cwd: string): string | undefined {
  if (p.failed || p.stmts.some((s) => s.length === 0) || p.seps.some((s) => s !== '&&')) {
    return undefined;
  }
  let current = cwd;
  for (const stmt of p.stmts.slice(0, -1)) {
    if (stmt.length !== 2 || stmt[0]!.text !== 'cd' || !stmt[0]!.plain) return undefined;
    const arg = stmt[1]!;
    if (!arg.plain || !SIMPLE_PATH.test(arg.text)) return undefined;
    // Un relativo sin `./` pasa por CDPATH; `-…` es una opción.
    if (!arg.text.startsWith('/') && !arg.text.startsWith('./')) return undefined;
    if (arg.text.split('/').includes('..')) return undefined;
    const next = physical(current, arg.text);
    if (next === undefined) return undefined;
    current = next;
  }
  const last = p.stmts[p.stmts.length - 1]!;
  return last[0]!.plain && last[0]!.text === 'git' ? gitDir(last, current) : undefined;
}

/** El directorio de un tramo `git`, según `-C`. `undefined` si algo no se puede resolver. */
function gitDir(words: Word[], current: string): string | undefined {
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
      return undefined; // `-Cdir` pegado u opción con comillas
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
  try {
    let cur = realpathSync.native(isAbsolute(p) ? sep : base);
    for (const part of p.split(sep)) {
      if (part === '' || part === '.') continue;
      cur = part === '..' ? dirname(cur) : realpathSync.native(resolve(cur, part));
    }
    return cur;
  } catch {
    return undefined;
  }
}
