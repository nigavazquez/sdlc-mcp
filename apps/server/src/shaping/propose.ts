import type { Breakdown, DraftCriterion, StoryInput } from '@sdlc/core';

/**
 * Breakdown sugerido a partir del RFC: heurística v2 (RFC criterios-confirmados-por-pm,
 * historia B1). Determinista y pura: sin IO ni reloj, lineal sobre el texto.
 *
 * NO es la palabra final: el PMO la revisa con la persona y el PM confirma los
 * criterios. Por eso todo sale como borrador (`status: 'draft'`) y cada criterio dice
 * de dónde salió.
 *
 * Historias: una por subsección `###` de `## Design`, salvo las transversales
 * (Architecture overview, Security, Performance). Si una subsección lista operaciones
 * de primer nivel (bullets que empiezan con código), una historia por operación en vez
 * de una por la subsección; eso vale también para Architecture overview, que suele
 * ser donde se listan los comandos. Sin nada de eso, una historia con el título del flow.
 *
 * Criterios (2 a 5 por historia):
 * - `contract`: si la historia sale de Data model o API / Contracts.
 * - `goal`: cada bullet de `## Goals` que comparta términos con la historia.
 * - `risk`: cada fila de `## Risks` cuya mitigación comparta términos con la historia.
 * - `default`: los que falten para llegar a 2.
 */

export interface ProposedBreakdown {
  suggested: Breakdown & { status: 'draft' };
  /** Por índice de historia, los mismos criterios que `acceptance_criteria` con su source. */
  criteria_sources: DraftCriterion[][];
}

interface Section {
  level: number;
  heading: string;
  body: string[];
}

const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const TRANSVERSAL = ['architecture overview', 'security', 'performance', 'seguridad', 'rendimiento', 'arquitectura'];
const CONTRACT = ['data model', 'api contracts', 'modelo de datos', 'contratos'];
const MIN_CRITERIA = 2;
const MAX_CRITERIA = 5;
/** Términos en común para que un goal o una mitigación cuente como de la historia. */
const MIN_SHARED = 2;

const STOPWORDS = new Set(
  (
    'sobre desde entre cuando donde porque tiene tienen puede pueden hacer hace cada todos todas otros otras ' +
    'antes despues mismo misma tambien hasta segun mientras durante luego ahora siempre nunca aunque igual ' +
    'esto esta estos estas este eso esa esos esas ellos ellas nuestro nuestra usted queda quedan hecho ' +
    'their there which would should could about these those where while with from that this have been ' +
    'will into than then when what your more most only over such also each other flow flows historia historias'
  ).split(' '),
);

function normalize(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Palabras de más de 4 letras, sin stopwords ni acentos. */
function terms(s: string): Set<string> {
  return new Set(normalize(s).split(' ').filter((w) => w.length > 4 && !STOPWORDS.has(w) && !/^\d+$/.test(w)));
}

function shared(a: Set<string>, b: Set<string>): number {
  let n = 0;
  for (const w of a) if (b.has(w)) n++;
  return n;
}

function parse(markdown: string): Section[] {
  const out: Section[] = [];
  let inFence = false;
  let current: Section | undefined;
  for (const line of markdown.split('\n')) {
    if (/^\s*```/.test(line)) inFence = !inFence;
    const m = inFence ? null : HEADING_RE.exec(line);
    if (m) {
      current = { level: m[1]!.length, heading: m[2]!, body: [] };
      out.push(current);
    } else if (current) {
      current.body.push(line);
    }
  }
  return out;
}

function h2(sections: Section[], names: string[]): { index: number; section: Section } | undefined {
  const index = sections.findIndex((s) => s.level === 2 && names.includes(normalize(s.heading)));
  return index === -1 ? undefined : { index, section: sections[index]! };
}

function bullets(body: string[]): string[] {
  const out: string[] = [];
  let inFence = false;
  for (const line of body) {
    if (/^\s*```/.test(line)) inFence = !inFence;
    if (inFence) continue;
    const m = /^[-*]\s+(.*\S)\s*$/.exec(line);
    if (m) out.push(m[1]!);
  }
  return out;
}

/** Bullets de primer nivel que empiezan con código: `sdlc server init …`, `GET /x`. */
function operations(body: string[]): { code: string; text: string }[] {
  return bullets(body)
    .map((b) => ({ m: /^`([^`]+)`/.exec(b), text: b }))
    .filter((x): x is { m: RegExpExecArray; text: string } => x.m !== null)
    .map((x) => ({ code: x.m[1]!, text: x.text }));
}

/** `sdlc server init [--name n] [--yes]` → `sdlc server init`. */
function operationName(code: string): string {
  return code.replace(/\s*\[[^\]]*\]/g, '').replace(/\s+--\S+.*$/, '').trim() || code;
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

/** Filas de la tabla de `## Risks`: la última celda es la mitigación. */
function riskMitigations(body: string[]): string[] {
  const rows = body.filter((l) => /^\s*\|.*\|\s*$/.test(l) && !/^\s*\|[\s:|-]+\|\s*$/.test(l));
  return rows
    .slice(1) // encabezado
    .map((r) => r.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim()))
    .map((cells) => cells[cells.length - 1] ?? '')
    .filter((c) => c.length > 0);
}

interface Candidate {
  title: string;
  description: string;
  contract?: string;
}

export function proposeBreakdown(rfcMarkdown: string, flowTitle: string, rfcRef: string): ProposedBreakdown {
  const sections = parse(rfcMarkdown);
  const candidates: Candidate[] = [];

  const design = h2(sections, ['design', 'diseno']);
  if (design) {
    for (let i = design.index + 1; i < sections.length && sections[i]!.level > 2; i++) {
      const sub = sections[i]!;
      if (sub.level !== 3) continue;
      // El cuerpo de la subsección incluye sus ####.
      const body = [...sub.body];
      for (let j = i + 1; j < sections.length && sections[j]!.level > 3; j++) body.push(sections[j]!.heading, ...sections[j]!.body);
      const name = normalize(sub.heading);
      const isContract = CONTRACT.includes(name);
      const ops = operations(body);
      if (ops.length >= 2 && !['security', 'performance', 'seguridad', 'rendimiento'].includes(name)) {
        for (const op of ops) {
          const opName = operationName(op.code);
          candidates.push({
            title: truncate(`Implementar \`${opName}\``, 80),
            description: op.text,
            ...(isContract ? { contract: opName } : {}),
          });
        }
        continue;
      }
      if (TRANSVERSAL.includes(name)) continue;
      candidates.push({
        title: truncate(`Implementar: ${sub.heading.trim()}`, 80),
        description: truncate(body.join('\n').trim() || sub.heading.trim(), 2_000),
        ...(isContract ? { contract: sub.heading.trim() } : {}),
      });
    }
  }
  if (candidates.length === 0) {
    candidates.push({ title: flowTitle, description: `Historia inicial derivada del RFC: ${rfcRef}` });
  }

  const goals = bullets(h2(sections, ['goals', 'objetivos'])?.section.body ?? []);
  const mitigations = riskMitigations(h2(sections, ['risks', 'riesgos'])?.section.body ?? []);

  const stories: StoryInput[] = [];
  const criteria_sources: DraftCriterion[][] = [];
  for (const c of candidates) {
    const storyTerms = terms(`${c.title} ${c.description}`);
    const draft: DraftCriterion[] = [];
    if (c.contract) draft.push({ text: `El contrato ${c.contract} está cubierto por tests`, source: 'contract' });

    const ranked = (items: string[], source: 'goal' | 'risk', render: (s: string) => string) =>
      items
        .map((text, order) => ({ text, order, score: shared(storyTerms, terms(text)) }))
        .filter((x) => x.score >= MIN_SHARED)
        .sort((a, b) => b.score - a.score || a.order - b.order)
        .map((x) => ({ text: render(x.text), source }));

    draft.push(...ranked(goals, 'goal', (g) => g.replace(/\.$/, '')));
    draft.push(...ranked(mitigations, 'risk', (m) => `Se cumple la mitigación: ${m.replace(/\.$/, '')}`));

    const defaults = ['Cubierto por tests del seam de la historia', 'Documentado en el RFC o el runbook correspondiente'];
    for (const d of defaults) if (draft.length < MIN_CRITERIA) draft.push({ text: d, source: 'default' });

    const final = draft.slice(0, MAX_CRITERIA);
    criteria_sources.push(final);
    stories.push({ title: c.title, description: c.description, acceptance_criteria: final.map((d) => d.text) });
  }

  return {
    suggested: {
      status: 'draft',
      epic: { title: flowTitle, description: `Derivado del RFC: ${rfcRef}` },
      stories,
    },
    criteria_sources,
  };
}
