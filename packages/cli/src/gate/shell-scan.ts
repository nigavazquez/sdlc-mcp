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
  /** Su valor depende de algo que no se conoce (variable, sustitución, `=cmd`, `~user`): ni un patrón lo acota. */
  opaque: boolean;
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
  /** Rango del cuerpo en el texto original del nivel superior (`[start, end)`); -1 si no se conoce (backticks). */
  start: number;
  end: number;
}

export interface Simple {
  assigns: Array<{ name: string; value: Word; append?: boolean }>;
  words: Word[];
  redirects: Redirect[];
  heredocs: Heredoc[];
  /** Sigue a un `|` o `|&`: recibe como entrada la salida del comando anterior. */
  piped?: boolean;
}

export interface Scan {
  /** Todos los comandos simples, también los de sustituciones y subshells. */
  commands: Simple[];
  /** Algo que el lector no pudo cerrar (comilla o paréntesis sin cerrar, demasiado anidado). */
  errors: string[];
  /** Variables que un `for NOMBRE in …` asigna: git las lee del entorno como cualquier otra. */
  loopVars: string[];
  /**
   * Texto fuera de comillas, comentarios y cuerpos de heredoc, uno por nivel (el comando y cada sustitución): lo que el
   * shell puede leer como glob. Las palabras de las comillas y los `$(…)`/backticks (que se leen aparte) no están.
   */
  bare: string[];
  /** Igual pero conserva lo que está entre comillas dobles y los cuerpos de heredoc sin comillas (que se expanden). */
  expandable: string[];
  /** Hay un `$'…'` o `$"…"` fuera de comillas. */
  ansiQuote: boolean;
  /** Tramos inertes (comillas simples, `$'…'`, texto literal de comillas dobles, heredocs citados) en el texto del nivel superior: `[desde, hasta)`. */
  inert: Array<[number, number]>;
}

const MAX_DEPTH = 8;
const OPERATOR_CHARS = new Set([';', '&', '|', '(', ')', '<', '>', '\n']);
const SPACE = new Set([' ', '\t', '\r']);
const ASSIGN = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/;
/** Palabras reservadas que abren un comando sin ser el comando. */
const OPENERS = new Set(['if', 'then', 'else', 'elif', 'while', 'until', 'do', '!', '{', 'time', 'coproc']);
/** Palabras reservadas que no ejecutan nada. */
const NON_COMMANDS = new Set(['fi', 'done', 'esac', '}', 'in', 'for', 'select', 'case', ';;']);

/** Último comando leído en el nivel superior: el gate lo lee dos veces seguidas (rutas protegidas y capa de git). */
let last: { src: string; scan: Scan } | undefined;

/** El resultado se comparte entre quienes lo piden: no se modifica. */
/**
 * Presupuesto de trabajo de una lectura (en caracteres recorridos, contando las relecturas de cada nivel y las dos
 * lecturas del cierre de `$(…)`): una entrada hostil (`$(cat <<A\n1)\n` repetido) no puede volver cuadrática la lectura.
 * Al pasarlo, la lectura corta con un error y el comando queda ilegible (se analiza sin máscara).
 */
let work = 0;
let workLimit = 0;
let overBudget = false;

export function scanShell(src: string, depth = 0, base = depth === 0 ? 0 : -1): Scan {
  if (depth === 0) {
    if (last?.src === src) return last.scan;
    work = 0;
    workLimit = 6 * src.length + 30_000;
    overBudget = false;
    const scan = scanShellAt(src, 0, 0);
    last = { src, scan };
    return scan;
  }
  return scanShellAt(src, depth, base);
}

function scanShellAt(src: string, depth: number, base: number): Scan {
  const scan: Scan = { commands: [], errors: [], loopVars: [], bare: [], expandable: [], ansiQuote: false, inert: [] };
  if (depth > MAX_DEPTH) {
    scan.errors.push('demasiado anidado');
    return scan;
  }
  work += src.length;
  if (overBudget || work > workLimit) {
    overBudget = true;
    scan.errors.push('el comando excede el presupuesto de lectura');
    return scan;
  }
  new Scanner(src, depth, scan, base).script();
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
  private bare = '';
  private exp = '';
  private inDouble = false;

  constructor(
    private readonly s: string,
    private readonly depth: number,
    private readonly out: Scan,
    /** Posición de `s` en el texto del nivel superior; -1 si no se conoce. */
    private readonly base: number,
  ) {}

  /** Texto leído fuera de comillas (o dentro de comillas dobles, sólo para `expandable`). */
  private log(text: string): void {
    this.exp += text;
    if (!this.inDouble) this.bare += text;
  }

  /** Marca `[from, to)` de `this.s` como texto inerte (sólo si se sabe dónde está en el texto del nivel superior). */
  private mask(from: number, to: number): void {
    if (this.base >= 0 && to > from) this.out.inert.push([this.base + from, this.base + to]);
  }

  private abs(at: number): number {
    return this.base >= 0 && at >= 0 ? this.base + at : -1;
  }

  script(): void {
    const s = this.s;
    while (this.i < s.length) {
      const c = s[this.i]!;
      const from = this.i;
      if (SPACE.has(c)) {
        this.i++;
        this.log(' ');
      } else if (c === '\\' && s[this.i + 1] === '\n') {
        this.i += 2;
      } else if (c === '\n') {
        this.i++;
        this.log('\n');
        this.flush();
        this.readHeredocs();
      } else if (c === '#') {
        while (this.i < s.length && s[this.i] !== '\n') this.i++;
        // `*(#qe:…:)`: zsh lo lee como calificador de glob y no como comentario; el texto cuenta para `bare`.
        if (s[from - 1] === '(') this.log(s.slice(from, this.i));
      } else if (c === '(' && this.parenIsWord()) {
        this.addWord(this.word());
      } else if (c === ';' || c === '|' || c === '(' || c === ')') {
        this.i++;
        let pipe = c === '|';
        if ((c === ';' || c === '|') && (s[this.i] === c || s[this.i] === '&')) {
          if (c === '|' && s[this.i] === '|') pipe = false;
          this.i++;
        }
        this.log(s.slice(from, this.i));
        this.flush();
        if (pipe) this.cur.piped = true;
      } else if (c === '&') {
        if (s[this.i + 1] === '>') this.redirect();
        else {
          this.i++;
          if (s[this.i] === '&') this.i++;
          this.log(s.slice(from, this.i));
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
    this.out.bare.push(this.bare);
    this.out.expandable.push(this.exp);
  }

  private flush(): void {
    if (this.header === 'for') this.header = undefined;
    const c = this.cur;
    // Un `|` seguido de salto de línea o de `(`: el próximo comando sigue siendo el que recibe la entrada.
    if (c.piped && c.words.length === 0 && c.assigns.length === 0 && c.redirects.length === 0) return;
    this.cur = emptySimple();
    if (c.words.length === 0 && c.assigns.length === 0 && c.redirects.length === 0) return;
    this.out.commands.push(c);
  }

  private addWord(w: Word): void {
    if (this.header) {
      if (this.header === 'case' && !w.dynamic && w.text === 'in') this.header = undefined;
      else if (this.header === 'for' && !this.sawLoopVar) {
        this.sawLoopVar = true;
        this.out.loopVars.push(w.text);
      }
      return;
    }
    // Una llave suelta abre un grupo o el cuerpo de una función: lo que sigue es otro comando.
    if (!w.dynamic && w.text === '{' && (this.cur.words.length > 0 || this.cur.assigns.length > 0)) this.flush();
    const cur = this.cur;
    if (cur.words.length === 0) {
      // Reservadas al principio del comando: se saltean (`if git …`, `then git …`, `{ git …`).
      if (!w.dynamic && OPENERS.has(w.text)) return;
      if (!w.dynamic && (w.text === 'case' || w.text === 'for' || w.text === 'select')) {
        // `case x in`: el encabezado se descarta hasta `in`; en `for`/`select`, hasta el separador. Lo que sigue
        // (`x) git …`) sí es un comando.
        this.header = w.text === 'case' ? 'case' : 'for';
        this.sawLoopVar = false;
        return;
      }
      if (!w.dynamic && NON_COMMANDS.has(w.text)) return;
      const m = ASSIGN.exec(w.text);
      if (m && !w.bareVariable) {
        cur.assigns.push({ name: m[1]!, value: { ...w, text: w.text.slice(m[0].length) }, append: m[0].endsWith('+=') });
        return;
      }
    }
    cur.words.push(w);
  }

  /** `(` en posición de argumento (ya hay un comando) y que no es el `()` de una función. */
  private parenIsWord(): boolean {
    if (this.header || this.cur.words.length === 0) return false;
    // Dentro de `[[ … ]]` el `(` agrupa (`=~ ^(a|b)`), no es un argumento.
    if (this.cur.words[0]!.text === '[[') return false;
    let k = this.i + 1;
    while (k < this.s.length && SPACE.has(this.s[k]!)) k++;
    return this.s[k] !== ')';
  }

  private header: 'case' | 'for' | undefined;
  private sawLoopVar = false;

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
    this.log(op + ' ');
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

  /** Hasta acá ninguna `{` abre una expansión de llaves (ya se miró la tanda y no había). */
  private braceFreeUntil = 0;

  /**
   * `{a,b}` o `{1..3}` en `this.i`: una tanda de caracteres sin `}` ni espacio con una coma o `..`, y la `}` que la cierra.
   * Lineal: si la tanda no cierra en expansión, ninguna `{` de la misma tanda lo hace (la incluye), y no se vuelve a mirar.
   */
  private braceExpansionAt(): boolean {
    const s = this.s;
    let e = this.i + 1;
    while (e < s.length && s[e] !== '}' && !SPACE.has(s[e]!) && s[e] !== '\n') e++;
    const body = s.slice(this.i + 1, e);
    if (s[e] === '}' && (body.includes(',') || body.includes('..'))) return true;
    this.braceFreeUntil = e;
    return false;
  }

  private readHeredocs(): void {
    const s = this.s;
    for (const p of this.pending) {
      const lines: string[] = [];
      let found = false;
      const bodyStart = this.i;
      let bodyEnd = s.length;
      while (this.i < s.length) {
        const lineStart = this.i;
        let end = s.indexOf('\n', this.i);
        if (end < 0) end = s.length;
        let line = s.slice(this.i, end);
        this.i = Math.min(end + 1, s.length);
        if (p.strip) line = line.replace(/^\t+/, '');
        if (line === p.delim) {
          found = true;
          bodyEnd = Math.max(bodyStart, lineStart - 1);
          break;
        }
        lines.push(line);
      }
      // Dentro de un `$(…)`, un `)` del cuerpo lo cierra en bash 3.2 y no en bash 5: el heredoc queda sin cerrar.
      if (!found) this.out.errors.push(`heredoc sin cerrar (falta la línea ${p.delim})`);
      const body = lines.join('\n');
      if (p.quoted) this.mask(bodyStart, bodyEnd);
      p.owner.heredocs.push({ body, quoted: p.quoted, start: this.abs(bodyStart), end: this.abs(bodyEnd) });
      // Un cuerpo sin comillas en el delimitador se expande: sus `$(…)` se ejecutan y sus `${…}` se evalúan.
      if (!p.quoted) {
        // El texto crudo (con las tabulaciones de `<<-`): los desplazamientos de las sustituciones salen de una sola fuente.
        const raw = s.slice(bodyStart, bodyEnd);
        this.exp += raw;
        this.expansionsIn(raw, bodyStart);
      }
    }
    this.pending = [];
  }

  /** `$(…)` y backticks dentro de un texto que el shell expande; `at` es la posición de `text` en `this.s` (-1 si no se sabe). */
  private expansionsIn(text: string, at: number): void {
    for (let k = 0; k < text.length; k++) {
      const c = text[k]!;
      if (c === '\\') k++;
      else if (c === '$' && text[k + 1] === '(' && text[k + 2] !== '(') {
        const end = matchParen(text, k + 1);
        if (end < 0) {
          this.out.errors.push('sustitución sin cerrar');
          return;
        }
        this.nested(text.slice(k + 2, end), at >= 0 ? at + k + 2 : -1);
        k = end;
      } else if (c === '`') {
        const end = findBacktick(text, k + 1);
        if (end < 0) {
          this.out.errors.push('backtick sin cerrar');
          return;
        }
        this.nested(unescapeBacktick(text.slice(k + 1, end)), -1);
        k = end;
      }
    }
  }

  /** `quiet`: la lectura alternativa de un cierre (bash 3.2): sus comandos cuentan, no sus errores ni sus tramos inertes. */
  private nested(src: string, at: number, quiet = false): void {
    const inner = scanShell(src, this.depth + 1, quiet ? -1 : this.abs(at));
    this.out.bare.push(...inner.bare);
    this.out.expandable.push(...inner.expandable);
    if (inner.ansiQuote) this.out.ansiQuote = true;
    this.out.inert.push(...inner.inert);
    this.out.commands.push(...inner.commands);
    if (!quiet) this.out.errors.push(...inner.errors);
    this.out.loopVars.push(...inner.loopVars);
  }

  /** Una palabra: hasta un espacio u operador sin comillas. */
  private word(heredocDelim = false): Word {
    const s = this.s;
    let text = '';
    let dynamic = false;
    let quotedAny = false;
    let sawLiteral = false;
    let variableParts = 0;
    let opaque = false;
    const start = this.i;
    while (this.i < s.length) {
      const c = s[this.i]!;
      // `<(` y `>(` son sustituciones de proceso, no redirecciones.
      // zsh: un `(` en posición de argumento es un grupo de glob (`sdlc (i)nit`), parte de la palabra hasta su `)`.
      if (c === '(' && this.parenIsWord()) {
        const close = matchParen(s, this.i);
        const body = close < 0 ? s.slice(this.i + 1) : s.slice(this.i + 1, close);
        if (close < 0) this.out.errors.push('paréntesis sin cerrar');
        // zsh ejecuta el cuerpo en `=(…)` y en `repeat N (…)`: se lee siempre como comandos.
        this.nested(body, this.abs(this.i + 1));
        text += close < 0 ? s.slice(this.i) : s.slice(this.i, close + 1);
        dynamic = opaque = sawLiteral = true;
        this.i = close < 0 ? s.length : close + 1;
        continue;
      }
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
        this.mask(this.i + 1, end);
        // Sólo las comillas, sin el contenido: en `*(e'cmd')` son el delimitador del calificador de zsh.
        this.log("''");
        sawLiteral = true;
        quotedAny = true;
        this.i = end + 1;
      } else if (c === '"') {
        this.log('""');
        quotedAny = true;
        const r = this.doubleQuoted();
        text += r.text;
        if (r.dynamic) {
          dynamic = true;
          opaque = true;
        }
        if (r.onlyVariable) variableParts++;
        else sawLiteral = true;
      } else if (c === '$' && s[this.i + 1] === "'") {
        const end = findAnsiEnd(s, this.i + 2);
        const body = end < 0 ? s.slice(this.i + 2) : s.slice(this.i + 2, end);
        this.out.ansiQuote = true;
        this.mask(this.i + 2, end < 0 ? s.length : end);
        if (end < 0) this.out.errors.push('comilla $\'…\' sin cerrar');
        text += decodeAnsi(body);
        sawLiteral = true;
        quotedAny = true;
        this.i = end < 0 ? s.length : end + 1;
      } else if (c === '$' && s[this.i + 1] === '"') {
        this.out.ansiQuote = true;
        this.i++;
      } else if (c === '$' || c === '`' || c === '<' || c === '>') {
        const r = this.expansion();
        text += r.text;
        dynamic = true;
        opaque = true;
        if (r.variable) variableParts++;
        else sawLiteral = true;
      } else {
        if ((c === '*' || c === '?' || c === '[') && !heredocDelim) dynamic = true;
        // zsh: `=git` es la ruta de git; `~user`, `~+` y `~-` se expanden.
        if (this.i === start && c === '=' && s[this.i + 1] !== undefined && !SPACE.has(s[this.i + 1]!) && !OPERATOR_CHARS.has(s[this.i + 1]!)) dynamic = opaque = true;
        if (this.i === start && c === '~' && /^~[A-Za-z0-9_+-]/.test(s.slice(this.i, this.i + 2))) dynamic = opaque = true;
        if (c === '{' && this.i >= this.braceFreeUntil && this.braceExpansionAt()) dynamic = true;
        text += c;
        this.log(c);
        sawLiteral = true;
        this.i++;
      }
    }
    this.lastWordQuoted = quotedAny;
    return { text, dynamic, opaque, bareVariable: variableParts === 1 && !sawLiteral };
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
      this.nested(unescapeBacktick(s.slice(this.i + 1, end)), -1);
      this.i = end + 1;
      return { text: s.slice(from, this.i), variable: false };
    }
    if (c === '<' || c === '>' || (c === '$' && s[this.i + 1] === '(')) {
      const open = c === '$' ? this.i + 1 : this.i + 1;
      if (c === '$' && s[this.i + 2] === '(') {
        // Aritmética: $(( … )); lo que tenga adentro (`$(…)`) se ejecuta, así que se abre.
        const close = matchParen(s, open);
        if (close < 0 || s[close - 1] !== ')') {
          this.out.errors.push('aritmética sin cerrar');
          this.i = s.length;
          return { text: s.slice(from), variable: false };
        }
        this.expansionsIn(s.slice(this.i + 3, close - 1), this.i + 3);
        this.i = close + 1;
        return { text: s.slice(from, this.i), variable: false };
      }
      // Con un heredoc adentro, la lectura de bash 3.2 y la que entiende heredocs (zsh, bash 5) pueden cerrar distinto
      // (`1)` en el cuerpo). Si difieren se analizan los comandos de las dos y se sigue desde el cierre de bash 3.2 (la
      // más estricta): lo que queda después de ese `)` lo lee el lector externo, que lo toma como texto si sigue dentro de
      // unas comillas dobles (el cuerpo de un `--body "$(…)"`) y como comandos si no (`)"; git commit …`).
      const a = matchParenMode(s, open, 0, false);
      const b = s.indexOf('<<', open) >= 0 ? matchParenMode(s, open, 0, true) : -1;
      if (a < 0 && b < 0) {
        this.out.errors.push('sustitución sin cerrar');
        this.i = s.length;
        return { text: s.slice(from), variable: false };
      }
      if (a >= 0 && b >= 0 && a !== b) {
        // Inofensivo sólo si el `)` que bash 3.2 toma como cierre queda dentro de unas comillas dobles que siguen abiertas
        // hasta pasado el cierre real (un `--body "$(cat <<'EOF' … 1) … EOF)"`): lo disputado es texto. Si la comilla
        // cierra antes (`)"; git commit …`), bash 3.2 ejecutaría lo que sigue: ilegible.
        const q = this.inDouble ? s.indexOf('"', a + 1) : -1;
        if (!(q > b)) this.out.errors.push('heredoc dentro de $(…): bash 3.2 y bash 5 cierran distinto');
        this.nested(s.slice(open + 1, b), open + 1);
        this.nested(s.slice(open + 1, a), open + 1, true);
        // Texto disputado dentro de las comillas dobles: sigue el cierre real (zsh, bash 5; el heredoc ya se analizó
        // arriba). Lo que bash 3.2 ejecutaría de ese texto (backticks, `$(…)`) no lo ejecuta zsh, el shell del harness.
        this.i = q > b ? b + 1 : a + 1;
        return { text: s.slice(from, this.i), variable: false };
      }
      const end = a >= 0 ? a : b;
      this.nested(s.slice(open + 1, end), open + 1);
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
      // `${x:-$(…)}`: el valor por defecto se ejecuta.
      this.expansionsIn(s.slice(this.i + 2, end), this.i + 2);
      this.i = end + 1;
      // Una variable sola es `${X}` o `${X:-lit}`; con modificador o subíndice (`${X%q}`, `${X:0:4}`, `${X[1,4]}`) no.
      const inner = s.slice(from + 2, end);
      const plain = /^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-])(?::?-[^${}()`]*)?$/.test(inner);
      this.log(s.slice(from, this.i));
      return { text: s.slice(from, this.i), variable: plain };
    }
    const m = /^\$(?:[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-])/.exec(s.slice(this.i, this.i + 80));
    if (m) {
      this.i += m[0].length;
      // `$X` se devuelve delimitado (`${X}`): pegado a lo que sigue (`$Y''it`) no se confunde con `$Yit`.
      const named = /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(m[0]);
      this.log(m[0]);
      return { text: named ? `\${${named[1]}}` : m[0], variable: true };
    }
    this.i++;
    this.log('$');
    return { text: '$', variable: false };
  }

  private doubleQuoted(): { text: string; dynamic: boolean; onlyVariable: boolean } {
    const s = this.s;
    this.i++; // abre
    const wasDouble = this.inDouble;
    this.inDouble = true;
    let text = '';
    let dynamic = false;
    let literal = false;
    let vars = 0;
    // Tramo de texto literal (inerte): se corta en cada expansión, que sí ejecuta o evalúa.
    let run = -1;
    const flush = (): void => {
      if (run >= 0) this.mask(run, this.i);
      run = -1;
    };
    for (;;) {
      if (this.i >= s.length) {
        this.out.errors.push('comilla doble sin cerrar');
        flush();
        break;
      }
      const c = s[this.i]!;
      if (c === '"') {
        flush();
        this.i++;
        break;
      }
      if (c !== '$' && c !== '`' && run < 0) run = this.i;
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
        flush();
        const r = this.expansion();
        text += r.text;
        dynamic = true;
        if (r.variable) vars++;
        else literal = true;
      } else {
        text += c;
        this.log(c);
        literal = true;
        this.i++;
      }
    }
    this.inDouble = wasDouble;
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
const MAX_NESTING = 48;

/** Un backtick anidado va escapado (`\``): se desescapa antes de leer el comando de adentro. */
function unescapeBacktick(src: string): string {
  return src.replace(/\\([`$\\])/g, '$1');
}

/**
 * Lee como bash 3.2 (un `)` o una comilla del cuerpo de un heredoc cuenta). Si así no cierra (una comilla suelta en el
 * cuerpo: bash 3.2 falla y zsh no), se reintenta entendiendo heredocs: nada se ejecuta de más, sólo se lee lo que zsh lee.
 */
function matchParen(s: string, open: number, level = 0): number {
  const r = matchParenMode(s, open, level, false);
  return r >= 0 ? r : matchParenMode(s, open, level, true);
}

/**
 * El delimitador de un `<<` como lo lee zsh: partes con y sin comillas concatenadas, sin las comillas
 * (`<<'A'B` y `<<A'B'` son `AB`). `undefined` si trae una expansión (`$`, backtick) o no cierra.
 */
function readHeredocDelim(s: string, at: number): { delim: string; strip: boolean; end: number } | undefined {
  let k = at + 2;
  const strip = s[k] === '-';
  if (strip) k++;
  while (s[k] === ' ' || s[k] === '\t') k++;
  let delim = '';
  const start = k;
  while (k < s.length && !/[\s;&|()<>]/.test(s[k]!)) {
    const c = s[k]!;
    if (c === "'") {
      const e = s.indexOf("'", k + 1);
      if (e < 0) return undefined;
      delim += s.slice(k + 1, e);
      k = e + 1;
    } else if (c === '"') {
      const e = s.indexOf('"', k + 1);
      if (e < 0) return undefined;
      const part = s.slice(k + 1, e);
      if (/[$`\\]/.test(part)) return undefined;
      delim += part;
      k = e + 1;
    } else if (c === '\\') {
      if (k + 1 >= s.length) return undefined;
      delim += s[k + 1];
      k += 2;
    } else if (c === '$' || c === '`') {
      return undefined;
    } else {
      delim += c;
      k++;
    }
  }
  return k > start ? { delim, strip, end: k } : undefined;
}

function matchParenMode(s: string, open: number, level: number, heredocs: boolean): number {
  if (level > MAX_NESTING || overBudget) return -1;
  let depth = 0;
  const pending: Array<{ delim: string; strip: boolean }> = [];
  for (let k = open; k < s.length; k++) {
    if (++work > workLimit) {
      overBudget = true;
      return -1;
    }
    const c = s[k]!;
    if (c === '\\') k++;
    else if (c === "'") {
      const end = s.indexOf("'", k + 1);
      if (end < 0) return -1;
      k = end;
    } else if (c === '"') {
      k = skipDouble(s, k + 1, level + 1, heredocs);
      if (k < 0) return -1;
    } else if (heredocs && c === '<' && s[k + 1] === '<' && s[k + 2] === '<') {
      k += 2; // `<<<` (herestring)
    } else if (heredocs && c === '<' && s[k + 1] === '<') {
      const d = readHeredocDelim(s, k);
      if (!d) return -1; // un delimitador que no se puede leer con certeza: el comando no cierra
      pending.push({ delim: d.delim, strip: d.strip });
      k = d.end - 1;
    } else if (heredocs && c === '\n' && pending.length > 0) {
      for (const p of pending) {
        let pos = k + 1;
        for (;;) {
          if (pos >= s.length) return -1;
          let end = s.indexOf('\n', pos);
          if (end < 0) end = s.length;
          work += end - pos + 1;
          if (work > workLimit) {
            overBudget = true;
            return -1;
          }
          let line = s.slice(pos, end);
          if (p.strip) line = line.replace(/^\t+/, '');
          pos = end;
          if (line === p.delim) break;
          pos = end + 1;
        }
        k = pos;
      }
      pending.length = 0;
    } else if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return k;
    }
  }
  return -1;
}

/** Posición del `"` que cierra, o -1. Entra a `$(…)` para que sus comillas no cierren la cadena. */
function skipDouble(s: string, from: number, level: number, heredocs = false): number {
  for (let k = from; k < s.length; k++) {
    if (++work > workLimit) {
      overBudget = true;
      return -1;
    }
    const c = s[k]!;
    if (c === '\\') k++;
    else if (c === '"') return k;
    else if (c === '$' && s[k + 1] === '(') {
      const end = matchParenMode(s, k + 1, level + 1, heredocs);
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

/** El contenido de `$'…'`: las secuencias de escape de bash y zsh, resueltas. */
export function decodeAnsi(body: string): string {
  const simple: Record<string, string> = { a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' };
  let out = '';
  for (let k = 0; k < body.length; k++) {
    const c = body[k]!;
    if (c !== '\\') {
      out += c;
      continue;
    }
    const n = body[++k];
    if (n === undefined) out += '\\';
    else if (n in simple) out += simple[n];
    else if (n === 'x' || n === 'u' || n === 'U') {
      const max = n === 'x' ? 2 : n === 'u' ? 4 : 8;
      const m = new RegExp(`^[0-9A-Fa-f]{1,${max}}`).exec(body.slice(k + 1));
      if (m) {
        const cp = parseInt(m[0], 16);
        out += cp === 0 ? '' : String.fromCodePoint(cp > 0x10ffff ? 0xfffd : cp);
        k += m[0].length;
      } else out += `\\${n}`;
    } else if (/[0-7]/.test(n)) {
      const m = /^[0-7]{1,3}/.exec(body.slice(k))!;
      const cp = parseInt(m[0], 8) & 0xff;
      out += cp === 0 ? '' : String.fromCharCode(cp);
      k += m[0].length - 1;
    } else if (n === 'c' && body[k + 1] !== undefined) {
      out += String.fromCharCode(body[++k]!.charCodeAt(0) & 0x1f);
    } else out += `\\${n}`;
  }
  return out;
}

function findAnsiEnd(s: string, from: number): number {
  for (let k = from; k < s.length; k++) {
    if (s[k] === '\\') k++;
    else if (s[k] === "'") return k;
  }
  return -1;
}
