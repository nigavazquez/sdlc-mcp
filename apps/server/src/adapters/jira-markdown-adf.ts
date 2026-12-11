/**
 * Conversor del subconjunto de markdown que generan las anotaciones del SDLC a ADF
 * (Atlassian Document Format): encabezados, tablas GFM, links, negrita y código en línea.
 * Lo que no reconoce queda como texto. Lineal, sin IO.
 *
 * Jira responde 400 ante un nodo `text` vacío: ningún camino lo emite.
 */

export interface AdfOut {
  type: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: Array<{ type: string; attrs?: Record<string, unknown> }>;
  content?: AdfOut[];
}

const DEFAULT_TEXT = 'Anotación del SDLC';
const HEADING_RE = /^(#{1,6})\s+(\S.*)$/;
const SEPARATOR_CELL_RE = /^:?-+:?$/;
const ALLOWED_HREF_RE = /^(https?:\/\/|mailto:)\S+$/i;
// Link, negrita o código en línea; el primero que aparezca.
// Incluye la captura `![alt](url)` (el `!` se descarta) y el código con N backticks.
const INLINE_RE =
  /(!?)\[([^[\]\n]*)\]\(([^()\s]+)\)|\*\*([^*\n]+)\*\*|(?<!`)(`+)(?!`)([^\n]*?[^`\n])\5(?!`)/g;

type Mark = NonNullable<AdfOut['marks']>[number];

/** Delimitadores de N backticks: quita un espacio de padding a cada lado (CommonMark). */
function codeContent(raw: string): string {
  return raw.length > 2 && raw.startsWith(' ') && raw.endsWith(' ') && raw.trim() !== ''
    ? raw.slice(1, -1)
    : raw;
}

function textNode(text: string, marks?: Mark[]): AdfOut {
  return { type: 'text', text, ...(marks ? { marks } : {}) };
}

/** Texto en línea a nodos; nunca devuelve un text vacío. */
function inlineToAdf(src: string): AdfOut[] {
  const out: AdfOut[] = [];
  const pushPlain = (s: string): void => {
    if (s === '') return;
    const last = out[out.length - 1];
    if (last && last.type === 'text' && !last.marks) last.text += s;
    else out.push(textNode(s));
  };
  let pos = 0;
  const re = new RegExp(INLINE_RE.source, 'g');
  for (let m = re.exec(src); m !== null; m = re.exec(src)) {
    const [whole, bang, linkText, href, bold, , code] = m;
    let node: AdfOut | undefined;
    if (linkText !== undefined && href !== undefined) {
      if (ALLOWED_HREF_RE.test(href)) {
        // Captura con alt vacío: Jira rechaza un text vacío, el texto pasa a ser la URL.
        const label = linkText.trim() !== '' ? linkText : bang === '!' ? href : '';
        if (label !== '') node = textNode(label, [{ type: 'link', attrs: { href } }]);
      }
    } else if (bold !== undefined && bold.trim() !== '') {
      node = textNode(bold, [{ type: 'strong' }]);
    } else if (code !== undefined && code.trim() !== '') {
      node = textNode(codeContent(code), [{ type: 'code' }]);
    }
    if (!node) continue; // no reconocido: sigue como texto plano
    pushPlain(src.slice(pos, m.index));
    out.push(node);
    pos = m.index + whole.length;
  }
  pushPlain(src.slice(pos));
  return out;
}

/** Celdas de una fila `| a | b |`; `\|` es un pipe literal. */
function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === '\\' && s[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (c === '|') {
      cells.push(cur.trim());
      cur = '';
    } else cur += c;
  }
  cells.push(cur.trim());
  return cells;
}

function isSeparator(line: string): boolean {
  const t = line.trim();
  if (!t.includes('-') || !t.includes('|')) return false;
  return splitRow(t).every((c) => SEPARATOR_CELL_RE.test(c));
}

function isRow(line: string): boolean {
  return line.trim().startsWith('|');
}

function tableToAdf(header: string, rows: string[]): AdfOut {
  const headerCells = splitRow(header);
  const width = headerCells.length;
  const row = (cells: string[], cellType: 'tableHeader' | 'tableCell'): AdfOut => ({
    type: 'tableRow',
    content: Array.from({ length: width }, (_, i) => ({
      type: cellType,
      content: [{ type: 'paragraph', content: inlineToAdf(cells[i] ?? '') }],
    })),
  });
  return {
    type: 'table',
    attrs: { isNumberColumnEnabled: false, layout: 'default' },
    content: [row(headerCells, 'tableHeader'), ...rows.map((r) => row(splitRow(r), 'tableCell'))],
  };
}

export function markdownToAdf(markdown: string): { type: 'doc'; version: 1; content: AdfOut[] } {
  const lines = markdown.split(/\r?\n/).map((l) => l.trimEnd());
  const blocks: AdfOut[] = [];
  let para: string[] = [];
  const flush = (): void => {
    if (para.length === 0) return;
    const content: AdfOut[] = [];
    para.forEach((l, i) => {
      if (i > 0) content.push({ type: 'hardBreak' });
      content.push(...inlineToAdf(l.trim()));
    });
    blocks.push({ type: 'paragraph', content });
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === '') {
      flush();
      continue;
    }
    const h = HEADING_RE.exec(line.trim());
    if (h) {
      flush();
      blocks.push({
        type: 'heading',
        attrs: { level: h[1]!.length },
        content: inlineToAdf(h[2]!.trim()),
      });
      continue;
    }
    if (isRow(line) && i + 1 < lines.length && isSeparator(lines[i + 1]!)) {
      flush();
      const rows: string[] = [];
      let j = i + 2;
      while (j < lines.length && isRow(lines[j]!)) rows.push(lines[j++]!);
      blocks.push(tableToAdf(line, rows));
      i = j - 1;
      continue;
    }
    para.push(line);
  }
  flush();
  if (blocks.length === 0) blocks.push({ type: 'paragraph', content: [textNode(DEFAULT_TEXT)] });
  return { type: 'doc', version: 1, content: blocks };
}
