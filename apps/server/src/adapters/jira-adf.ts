import { createHash } from 'node:crypto';

/**
 * Conversor de ADF (Atlassian Document Format) a markdown acotado, y hash canónico.
 * Lineal sobre el documento y sin IO (RFC jira-y-flujo-configurable).
 *
 * Soporta párrafos, encabezados, listas, código, citas, tablas, menciones (como texto) y las
 * marcas básicas. Un nodo desconocido no se descarta: sale como el texto que contenga con la
 * marca `[adf:tipo]` delante, así quien lee sabe que ahí hubo algo que el conversor no entiende.
 */

export interface AdfNode {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: Array<{ type: string; attrs?: Record<string, unknown> }>;
  content?: AdfNode[];
}

/** JSON con claves ordenadas y sin espacios: el mismo ADF da siempre los mismos bytes. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value)) ?? 'null';
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = sortKeys((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}

/** sha256 (hex) del ADF canónico. Una descripción vacía (`null`) también tiene hash. */
export function adfSha256(adf: unknown): string {
  return createHash('sha256')
    .update(canonicalJson(adf ?? null))
    .digest('hex');
}

export function adfToMarkdown(adf: unknown): string {
  if (adf === null || adf === undefined) return '';
  if (typeof adf === 'string') return adf;
  return blocks((adf as AdfNode).content ?? []).trim();
}

function blocks(nodes: AdfNode[]): string {
  return nodes
    .map((n) => block(n))
    .filter((s) => s !== '')
    .join('\n\n');
}

function inline(nodes: AdfNode[] | undefined): string {
  return (nodes ?? []).map(inlineNode).join('');
}

const INLINE_TYPES = ['text', 'hardBreak', 'mention', 'emoji', 'inlineCard', 'status', 'date'];

function inlineNode(n: AdfNode): string {
  switch (n.type) {
    case 'text':
      return applyMarks(n.text ?? '', n.marks);
    case 'hardBreak':
      return '  \n';
    case 'mention':
      return String(n.attrs?.text ?? '@usuario');
    case 'emoji':
      return String(n.attrs?.text ?? n.attrs?.shortName ?? '');
    case 'inlineCard':
      return String(n.attrs?.url ?? '');
    case 'status':
      return `[${String(n.attrs?.text ?? '')}]`;
    case 'date':
      return String(n.attrs?.timestamp ?? '');
    default:
      return unknown(n);
  }
}

function applyMarks(text: string, marks: AdfNode['marks']): string {
  let out = text;
  for (const m of marks ?? []) {
    if (m.type === 'code') out = `\`${out}\``;
    else if (m.type === 'strong') out = `**${out}**`;
    else if (m.type === 'em') out = `*${out}*`;
    else if (m.type === 'strike') out = `~~${out}~~`;
    else if (m.type === 'link') out = `[${out}](${String(m.attrs?.href ?? '')})`;
  }
  return out;
}

function block(n: AdfNode): string {
  switch (n.type) {
    case 'paragraph':
      return inline(n.content);
    case 'heading': {
      const level = Math.min(Math.max(Number(n.attrs?.level ?? 1), 1), 6);
      return `${'#'.repeat(level)} ${inline(n.content)}`;
    }
    case 'bulletList':
      return (n.content ?? []).map((li) => listItem(li, '- ')).join('\n');
    case 'orderedList': {
      const start = Number(n.attrs?.order ?? 1);
      return (n.content ?? []).map((li, i) => listItem(li, `${start + i}. `)).join('\n');
    }
    case 'codeBlock': {
      const lang = typeof n.attrs?.language === 'string' ? n.attrs.language : '';
      return `\`\`\`${lang}\n${(n.content ?? []).map((c) => c.text ?? '').join('')}\n\`\`\``;
    }
    case 'blockquote':
      return blocks(n.content ?? [])
        .split('\n')
        .map((l) => (l === '' ? '>' : `> ${l}`))
        .join('\n');
    case 'rule':
      return '---';
    case 'panel':
      return blocks(n.content ?? []);
    case 'table':
      return table(n);
    default:
      // Un nodo inline suelto en un lugar de bloque (o un tipo nuevo): se conserva su texto.
      return INLINE_TYPES.includes(n.type ?? '') ? inlineNode(n) : unknown(n);
  }
}

function listItem(li: AdfNode, bullet: string): string {
  const pad = ' '.repeat(bullet.length);
  return blocks(li.content ?? [])
    .split('\n')
    .map((l, i) => (i === 0 ? bullet + l : l === '' ? '' : pad + l))
    .join('\n');
}

function table(n: AdfNode): string {
  const rows = (n.content ?? []).map((row) =>
    (row.content ?? []).map((cell) =>
      blocks(cell.content ?? [])
        .replace(/\n+/g, ' ')
        .replace(/\|/g, '\\|'),
    ),
  );
  if (rows.length === 0) return '';
  const width = Math.max(...rows.map((r) => r.length));
  const line = (r: string[]): string =>
    `| ${[...r, ...Array<string>(width - r.length).fill('')].join(' | ')} |`;
  const [head, ...rest] = rows;
  return [line(head!), line(Array<string>(width).fill('---')), ...rest.map(line)].join('\n');
}

/** Nodo que el conversor no conoce: se conserva su texto con una marca, nunca se descarta. */
function unknown(n: AdfNode): string {
  const inner = n.content ? blocks(n.content) : (n.text ?? '');
  return `[adf:${n.type ?? 'desconocido'}]${inner ? ' ' + inner : ''}`;
}
