/**
 * Validación de la especificación de un ticket ancla (RFC jira-y-flujo-configurable,
 * "Flow desde un ticket ancla", paso 4). Es estructural, como el resto de `validation/`:
 * exige una sección de alcance y al menos un criterio de aceptación, y cuenta los marcadores
 * de puntos pendientes (por defecto `PROPUESTO`).
 */

export interface ExternalSpecRules {
  scope_headings?: string[] | undefined;
  criteria_headings?: string[] | undefined;
  pending_marker?: string | undefined;
}

export const DEFAULT_SCOPE_HEADINGS = ['Alcance', 'Scope'];
export const DEFAULT_CRITERIA_HEADINGS = [
  'Criterios de aceptación',
  'Criterios de aceptacion',
  'Acceptance criteria',
];
export const DEFAULT_PENDING_MARKER = 'PROPUESTO';

export interface ExternalSpecResult {
  ok: boolean;
  /** Qué falta, en el lenguaje de quien edita el ticket en Jira. */
  problems: string[];
  has_scope: boolean;
  /** Criterios de la sección, uno por ítem de lista. */
  criteria: string[];
  /** El texto de cada línea con el marcador de pendiente. */
  pending: string[];
}

interface Section {
  heading: string;
  level: number;
  body: string[];
}

const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const ITEM_RE = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+?)\s*$/;

function normalize(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Secciones por encabezado; el cuerpo incluye las subsecciones hasta el próximo encabezado de igual o mayor nivel. */
function sectionsOf(markdown: string): Section[] {
  const out: Section[] = [];
  let inFence = false;
  const open: Section[] = [];
  for (const line of markdown.split('\n')) {
    if (/^\s*```/.test(line)) inFence = !inFence;
    const m = inFence ? null : line.match(HEADING_RE);
    if (m) {
      const level = m[1]!.length;
      while (open.length > 0 && open[open.length - 1]!.level >= level) open.pop();
      const section: Section = { heading: m[2]!, level, body: [] };
      out.push(section);
      open.push(section);
      continue;
    }
    for (const s of open) s.body.push(line);
  }
  return out;
}

function findSection(sections: Section[], aliases: string[]): Section | undefined {
  const wanted = aliases.map(normalize);
  return sections.find((s) => wanted.includes(normalize(s.heading)));
}

/** Los criterios de una sección (uno por ítem de lista); `undefined` si no hay tal sección. */
export function criteriaOf(markdown: string, headings: string[] = DEFAULT_CRITERIA_HEADINGS): string[] | undefined {
  const section = findSection(sectionsOf(markdown), headings);
  if (!section) return undefined;
  const items: string[] = [];
  for (const line of section.body) {
    const m = line.match(ITEM_RE);
    if (m && m[1]!.trim() !== '') items.push(m[1]!.trim());
  }
  return items;
}

/** Cada línea que lleva el marcador de pendiente (la palabra, en cualquier mayúscula). */
export function pendingOf(markdown: string, marker: string = DEFAULT_PENDING_MARKER): string[] {
  const re = new RegExp(`\\b${marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
  return markdown
    .split('\n')
    .filter((l) => re.test(l))
    .map((l) => l.trim().replace(/^[-*+]\s+(?:\[[ xX]\]\s+)?/, ''));
}

export function validateExternalSpec(markdown: string, rules: ExternalSpecRules = {}): ExternalSpecResult {
  const scopeHeadings = rules.scope_headings ?? DEFAULT_SCOPE_HEADINGS;
  const criteriaHeadings = rules.criteria_headings ?? DEFAULT_CRITERIA_HEADINGS;
  const scope = findSection(sectionsOf(markdown), scopeHeadings);
  const hasScope = scope !== undefined && scope.body.some((l) => l.trim() !== '');
  const criteria = criteriaOf(markdown, criteriaHeadings) ?? [];
  const problems: string[] = [];
  if (!hasScope) {
    problems.push(
      `falta la sección de alcance con contenido: agregá un encabezado "${scopeHeadings[0]}" en la descripción del ticket`,
    );
  }
  if (criteria.length === 0) {
    problems.push(
      `falta al menos un criterio de aceptación: agregá un encabezado "${criteriaHeadings[0]}" con una lista de criterios`,
    );
  }
  return {
    ok: problems.length === 0,
    problems,
    has_scope: hasScope,
    criteria,
    pending: pendingOf(markdown, rules.pending_marker),
  };
}
