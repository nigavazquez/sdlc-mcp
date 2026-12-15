/**
 * Lector de comandos de shell para el gate (historia #548). No ejecuta ni expande nada: parte el
 * texto en comandos simples (palabras, asignaciones, redirecciones, cuerpos de heredoc) y entra a
 * las sustituciones `$(…)`, backticks y `<(…)`. Lo que no puede resolver (variables, globs, llaves)
 * queda marcado como `dynamic`, y quien decide niega lo ambiguo en vez de adivinar.
 *
 * A propósito sigue la lectura de bash 3.2 (el de macOS) para cerrar un `$(…)`: ve el paréntesis de
 * un cuerpo de heredoc como cierre, así que los comandos que bash 3.2 ejecutaría después aparecen
 * en la lista (bash 5 los tomaría como texto: de más a menos, nunca al revés).
 */

export interface Word {
  /** Texto sin comillas ni barras; las expansiones quedan escritas tal cual (`$x`, `$(…)`). */
  text: string;
  /** Tiene variables, sustituciones, globs o llaves: su valor real no se conoce. */
  dynamic: boolean;
  /** La palabra entera es una variable (`$c`, `${c}`, `"$c"`). */
  bareVariable: boolean;
}

export interface Redirect {
  op: string;
  fd?: string;
  target?: Word;
  /** Escribe en un archivo (no es `>&2`, `<`, heredoc ni herestring). */
  writes: boolean;
}

export interface Heredoc {
  body: string;
  /** Delimitador entre comillas: el cuerpo no se expande. */
  quoted: boolean;
}

export interface Simple {
  assigns: Array<{ name: string; value: Word }>;
  words: Word[];
  redirects: Redirect[];
  heredocs: Heredoc[];
}

export interface Scan {
  /** Todos los comandos simples, también los de sustituciones y subshells. */
  commands: Simple[];
  /** Algo que el lector no pudo cerrar (comilla o paréntesis sin cerrar, demasiado anidado). */
  errors: string[];
}

const MAX_DEPTH = 8;
const OPERATOR_CHARS = new Set([';', '&', '|', '(', ')', '<', '>', '\n']);
const SPACE = new Set([' ', '\t', '\r']);
const ASSIGN = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/;
/** Palabras reservadas que abren un comando sin ser el comando. */
const OPENERS = new Set(['if', 'then', 'else', 'elif', 'while', 'until', 'do', '!', '{', 'time', 'coproc']);
/** Palabras reservadas que no ejecutan nada. */
const NON_COMMANDS = new Set(['fi', 'done', 'esac', '}', 'in', 'for', 'select', 'case', ';;']);

export function scanShell(src: string, depth = 0): Scan {
  const scan: Scan = { commands: [], errors: [] };
  if (depth > MAX_DEPTH) {
    scan.errors.push('demasiado anidado');
    return scan;
  }
  new Scanner(src, depth, scan).script();
  return scan;
}

interface Pending {
  delim: string;
  strip: boolean;
  quoted: boolean;
  owner: Simple;
}

class Scanner {
  private i = 0;
  private cur: Simple = emptySimple();
  private pending: Pending[] = [];

  constructor(
    private readonly s: string,
    private readonly depth: number,
    private readonly out: Scan,
  ) {}

  script(): void {
    const s = this.s;
    while (this.i < s.length) {
      const c = s[this.i]!;
      if (SPACE.has(c)) {
        this.i++;
      } else if (c === '\\' && s[this.i + 1] === '\n') {
        this.i += 2;
      } else if (c === '\n') {
        this.i++;
        this.flush();
        this.readHeredocs();
      } else if (c === '#') {
        while (this.i < s.length && s[this.i] !== '\n') this.i++;
      } else if (c === ';' || c === '|' || c === '(' || c === ')') {
        this.i++;
        if ((c === ';' || c === '|') && (s[this.i] === c || s[this.i] === '&')) this.i++;
        this.flush();
      } else if (c === '&') {
        if (s[this.i + 1] === '>') this.redirect();
        else {
          this.i++;
          if (s[this.i] === '&') this.i++;
          this.flush();
        }
      } else if (c === '<' || c === '>') {
        if (s[this.i + 1] === '(') this.addWord(this.word());
        else this.redirect();
      } else {
        const w = this.word();
        // `2>archivo`: el número pegado al `>` es el fd, no una palabra.
        if (/^\d+$/.test(w.text) && (s[this.i] === '>' || s[this.i] === '<') && s[this.i + 1] !== '(') {
          this.redirect(w.text);
        } else {
          this.addWord(w);
        }
      }
    }
    this.flush();
    this.readHeredocs();
  }

  private flush(): void {
    const c = this.cur;
    this.cur = emptySimple();
    if (c.words.length === 0 && c.assigns.length === 0 && c.redirects.length === 0) return;
    this.out.commands.push(c);
  }

  private addWord(w: Word): void {
    // Una llave suelta abre un grupo o el cuerpo de una función: lo que sigue es otro comando.
    if (!w.dynamic && w.text === '{' && (this.cur.words.length > 0 || this.cur.assigns.length > 0)) this.flush();
    const cur = this.cur;
    if (cur.words.length === 0) {
      // Reservadas al principio del comando: se saltean (`if git …`, `then git …`, `{ git …`).
      if (!w.dynamic && OPENERS.has(w.text)) return;
      if (!w.dynamic && NON_COMMANDS.has(w.text)) {
        this.flushSkippingLine();
        return;
      }
      const m = ASSIGN.exec(w.text);
      if (m && !w.bareVariable) {
        cur.assigns.push({ name: m[1]!, value: { ...w, text: w.text.slice(m[0].length) } });
        return;
      }
    }
    cur.words.push(w);
  }

  /** `for x in a b` / `case x in`: el resto de la línea son datos, no un comando. */
  private flushSkippingLine(): void {
    const s = this.s;
    while (this.i < s.length && s[this.i] !== '\n' && s[this.i] !== ';') {
      if (s[this.i] === '$' && s[this.i + 1] === '(') this.addWord(this.word());
      else this.i++;
    }
  }

  private redirect(fd?: string): void {
    const s = this.s;
    let op = '';
    if (s[this.i] === '&') {
      op = '&>';
      this.i += 2;
      if (s[this.i] === '>') {
        op = '&>>';
        this.i++;
      }
    } else {
      const ch = s[this.i]!;
      op = ch;
      this.i++;
      const next = s[this.i];
      if (ch === '>' && (next === '>' || next === '|' || next === '&')) {
        op += next;
        this.i++;
      } else if (ch === '<' && next === '<') {
        op = '<<';
        this.i++;
        if (s[this.i] === '<') {
          op = '<<<';
          this.i++;
        } else if (s[this.i] === '-') {
          op = '<<-';
          this.i++;
        }
      } else if (ch === '<' && (next === '>' || next === '&')) {
        op += next;
        this.i++;
      }
    }
    while (this.i < s.length && SPACE.has(s[this.i]!)) this.i++;
    const target = this.i < s.length && !OPERATOR_CHARS.has(s[this.i]!) ? this.word(op.startsWith('<<') && op !== '<<<') : undefined;
    const fdTarget = op.endsWith('&') && target !== undefined && /^(\d+|-)$/.test(target.text);
    const writes = !fdTarget && target !== undefined && ['>', '>>', '>|', '&>', '&>>', '<>', '>&'].includes(op);
    const r: Redirect = { op, writes, ...(fd !== undefined ? { fd } : {}), ...(target ? { target } : {}) };
    this.cur.redirects.push(r);
    if ((op === '<<' || op === '<<-') && target) {
      this.pending.push({ delim: target.text, strip: op === '<<-', quoted: this.lastWordQuoted, owner: this.cur });
    }
  }

  private lastWordQuoted = false;

  private readHeredocs(): void {
    const s = this.s;
    for (const p of this.pending) {
      const lines: string[] = [];
      let found = false;
      while (this.i < s.length) {
        let end = s.indexOf('\n', this.i);
        if (end < 0) end = s.length;
        let line = s.slice(this.i, end);
        this.i = Math.min(end + 1, s.length);
        if (p.strip) line = line.replace(/^\t+/, '');
        if (line === p.delim) {
          found = true;
          break;
        }
        lines.push(line);
      }
      // Dentro de un `$(…)`, un `)` del cuerpo lo cierra en bash 3.2 y no en bash 5: el heredoc queda sin cerrar.
      if (!found) this.out.errors.push(`heredoc sin cerrar (falta la línea ${p.delim})`);
      const body = lines.join('\n');
      p.owner.heredocs.push({ body, quoted: p.quoted });
      // Un cuerpo sin comillas en el delimitador también ejecuta sus `$(…)`.
      if (!p.quoted) this.expansionsIn(body);
    }
    this.pending = [];
  }

  /** `$(…)` y backticks dentro de un texto que el shell expande (cuerpo de heredoc, comillas dobles). */
  private expansionsIn(text: string): void {
    for (let k = 0; k < text.length; k++) {
      const c = text[k]!;
      if (c === '\\') k++;
      else if (c === '$' && text[k + 1] === '(' && text[k + 2] !== '(') {
        const end = matchParen(text, k + 1);
        if (end < 0) {
          this.out.errors.push('sustitución sin cerrar');
          return;
        }
        this.nested(text.slice(k + 2, end));
        k = end;
      } else if (c === '`') {
        const end = findBacktick(text, k + 1);
        if (end < 0) {
          this.out.errors.push('backtick sin cerrar');
          return;
        }
        this.nested(text.slice(k + 1, end));
        k = end;
      }
    }
  }

  private nested(src: string): void {
    const inner = scanShell(src, this.depth + 1);
    this.out.commands.push(...inner.commands);
    this.out.errors.push(...inner.errors);
  }

  /** Una palabra: hasta un espacio u operador sin comillas. */
  private word(heredocDelim = false): Word {
    const s = this.s;
    let text = '';
    let dynamic = false;
    let quotedAny = false;
    let sawLiteral = false;
    let variableParts = 0;
    while (this.i < s.length) {
      const c = s[this.i]!;
      // `<(` y `>(` son sustituciones de proceso, no redirecciones.
      if (SPACE.has(c) || (OPERATOR_CHARS.has(c) && !((c === '<' || c === '>') && s[this.i + 1] === '('))) break;
      if (c === '\\') {
        const n = s[this.i + 1];
        if (n === undefined) {
          this.i++;
        } else if (n === '\n') {
          this.i += 2;
        } else {
          text += n;
          sawLiteral = true;
          quotedAny = true;
          this.i += 2;
        }
      } else if (c === "'") {
        const end = s.indexOf("'", this.i + 1);
        if (end < 0) {
          this.out.errors.push("comilla simple sin cerrar");
          this.i = s.length;
          break;
        }
        text += s.slice(this.i + 1, end);
        sawLiteral = true;
        quotedAny = true;
        this.i = end + 1;
      } else if (c === '"') {
        quotedAny = true;
        const r = this.doubleQuoted();
        text += r.text;
        if (r.dynamic) dynamic = true;
        if (r.onlyVariable) variableParts++;
        else sawLiteral = true;
      } else if (c === '$' && s[this.i + 1] === "'") {
        const end = findAnsiEnd(s, this.i + 2);
        const body = end < 0 ? s.slice(this.i + 2) : s.slice(this.i + 2, end);
        if (end < 0) this.out.errors.push('comilla $\'…\' sin cerrar');
        text += body;
        if (body.includes('\\')) dynamic = true;
        sawLiteral = true;
        quotedAny = true;
        this.i = end < 0 ? s.length : end + 1;
      } else if (c === '$' && s[this.i + 1] === '"') {
        this.i++;
      } else if (c === '$' || c === '`' || c === '<' || c === '>') {
        const r = this.expansion();
        text += r.text;
        dynamic = true;
        if (r.variable) variableParts++;
        else sawLiteral = true;
      } else {
        if ((c === '*' || c === '?' || c === '[') && !heredocDelim) dynamic = true;
        if (c === '{' && /^\{[^}\s]*(,|\.\.)[^}\s]*\}/.test(s.slice(this.i))) dynamic = true;
        text += c;
        sawLiteral = true;
        this.i++;
      }
    }
    this.lastWordQuoted = quotedAny;
    return { text, dynamic, bareVariable: variableParts === 1 && !sawLiteral };
  }

  /** `$x`, `${x}`, `$(…)`, `$((…))`, `` `…` ``, `<(…)`, `>(…)` fuera de comillas. Devuelve el texto tal cual. */
  private expansion(): { text: string; variable: boolean } {
    const s = this.s;
    const c = s[this.i]!;
    const from = this.i;
    if (c === '`') {
      const end = findBacktick(s, this.i + 1);
      if (end < 0) {
        this.out.errors.push('backtick sin cerrar');
        this.i = s.length;
        return { text: s.slice(from), variable: false };
      }
      this.nested(s.slice(this.i + 1, end));
      this.i = end + 1;
      return { text: s.slice(from, this.i), variable: false };
    }
    if (c === '<' || c === '>' || (c === '$' && s[this.i + 1] === '(')) {
      const open = c === '$' ? this.i + 1 : this.i + 1;
      if (c === '$' && s[this.i + 2] === '(') {
        // Aritmética: $(( … )).
        const end = s.indexOf('))', this.i + 3);
        this.i = end < 0 ? s.length : end + 2;
        return { text: s.slice(from, this.i), variable: false };
      }
      const end = matchParen(s, open);
      if (end < 0) {
        this.out.errors.push('sustitución sin cerrar');
        this.i = s.length;
        return { text: s.slice(from), variable: false };
      }
      this.nested(s.slice(open + 1, end));
      this.i = end + 1;
      return { text: s.slice(from, this.i), variable: false };
    }
    // `$` seguido de nombre, `{…}` o un carácter especial.
    if (s[this.i + 1] === '{') {
      const end = matchBrace(s, this.i + 1);
      if (end < 0) {
        this.out.errors.push('${…} sin cerrar');
        this.i = s.length;
        return { text: s.slice(from), variable: true };
      }
      this.i = end + 1;
      return { text: s.slice(from, this.i), variable: true };
    }
    const m = /^\$(?:[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-])/.exec(s.slice(this.i, this.i + 80));
    if (m) {
      this.i += m[0].length;
      return { text: m[0], variable: true };
    }
    this.i++;
    return { text: '$', variable: false };
  }

  private doubleQuoted(): { text: string; dynamic: boolean; onlyVariable: boolean } {
    const s = this.s;
    this.i++; // abre
    let text = '';
    let dynamic = false;
    let literal = false;
    let vars = 0;
    for (;;) {
      if (this.i >= s.length) {
        this.out.errors.push('comilla doble sin cerrar');
        break;
      }
      const c = s[this.i]!;
      if (c === '"') {
        this.i++;
        break;
      }
      if (c === '\\') {
        const n = s[this.i + 1];
        if (n === '\n') {
          this.i += 2;
        } else if (n !== undefined && '$`"\\'.includes(n)) {
          text += n;
          literal = true;
          this.i += 2;
        } else {
          text += c;
          literal = true;
          this.i++;
        }
      } else if (c === '$' || c === '`') {
        const r = this.expansion();
        text += r.text;
        dynamic = true;
        if (r.variable) vars++;
        else literal = true;
      } else {
        text += c;
        literal = true;
        this.i++;
      }
    }
    return { text, dynamic, onlyVariable: vars === 1 && !literal };
  }
}

function emptySimple(): Simple {
  return { assigns: [], words: [], redirects: [], heredocs: [] };
}

/**
 * Índice del `)` que cierra el `(` de `open`. Cuenta paréntesis y respeta comillas, pero NO entiende
 * heredocs: es la lectura de bash 3.2.
 */
function matchParen(s: string, open: number): number {
  let depth = 0;
  for (let k = open; k < s.length; k++) {
    const c = s[k]!;
    if (c === '\\') k++;
    else if (c === "'") {
      const end = s.indexOf("'", k + 1);
      if (end < 0) return -1;
      k = end;
    } else if (c === '"') {
      k = skipDouble(s, k + 1);
      if (k < 0) return -1;
    } else if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return k;
    }
  }
  return -1;
}

/** Posición del `"` que cierra, o -1. Entra a `$(…)` para que sus comillas no cierren la cadena. */
function skipDouble(s: string, from: number): number {
  for (let k = from; k < s.length; k++) {
    const c = s[k]!;
    if (c === '\\') k++;
    else if (c === '"') return k;
    else if (c === '$' && s[k + 1] === '(') {
      const end = matchParen(s, k + 1);
      if (end < 0) return -1;
      k = end;
    }
  }
  return -1;
}

function matchBrace(s: string, open: number): number {
  let depth = 0;
  for (let k = open; k < s.length; k++) {
    const c = s[k]!;
    if (c === '\\') k++;
    else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return k;
    }
  }
  return -1;
}

function findBacktick(s: string, from: number): number {
  for (let k = from; k < s.length; k++) {
    if (s[k] === '\\') k++;
    else if (s[k] === '`') return k;
  }
  return -1;
}

function findAnsiEnd(s: string, from: number): number {
  for (let k = from; k < s.length; k++) {
    if (s[k] === '\\') k++;
    else if (s[k] === "'") return k;
  }
  return -1;
}
