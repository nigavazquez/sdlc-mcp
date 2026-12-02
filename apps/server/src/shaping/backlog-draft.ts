import { createHash } from 'node:crypto';
import { cap, DEFAULT_LABELS, label, type Labels } from '../config/labels.js';
import type { EpicInput, Flow, StoryInput } from '@sdlc/core';

/**
 * Borrador de backlog (RFC criterios-confirmados-por-pm, historias B2 y B3).
 *
 * El `sha256` sale de una serialización **canónica**: claves ordenadas, strings sin
 * espacios de más y sin campos vacíos. Así una diferencia trivial (orden de claves,
 * un espacio, un `labels: []`) no cambia el hash, y cualquier cambio de contenido sí.
 * La aprobación del PM queda atada a ese hash.
 */

type Json = string | number | boolean | null | Json[] | { [k: string]: Json };

function canonical(value: unknown): Json | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') {
    const s = value.replace(/\s+/g, ' ').trim();
    return s === '' ? undefined : s;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    const items = value.map(canonical).filter((v): v is Json => v !== undefined);
    return items.length === 0 ? undefined : items;
  }
  if (typeof value === 'object') {
    const out: Record<string, Json> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = canonical((value as Record<string, unknown>)[key]);
      if (v !== undefined) out[key] = v;
    }
    return Object.keys(out).length === 0 ? undefined : out;
  }
  return undefined;
}

/** JSON canónico de épica + historias (el orden de las historias sí cuenta). */
export function canonicalBacklog(epic: EpicInput, stories: StoryInput[]): string {
  return JSON.stringify(canonical({ epic, stories }) ?? {});
}

export function backlogSha256(epic: EpicInput, stories: StoryInput[]): string {
  return createHash('sha256').update(canonicalBacklog(epic, stories)).digest('hex');
}

/** Cualquier valor en forma canónica (claves ordenadas, espacios normalizados). */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonical(value) ?? {});
}

/** Una historia en forma canónica, para comparar la que se crea con la aprobada (B3). */
export function canonicalStory(story: StoryInput): string {
  return JSON.stringify(canonical(story) ?? {});
}

/**
 * El documento "Backlog" para el PM: épica, historias y sus criterios. Lleva la fila
 * `| Estado | Draft |`, que A5 reescribe a "Aprobado por X el Y" al aprobar.
 */
export function renderBacklogMarkdown(
  flow: Pick<Flow, 'title' | 'slug'>,
  epic: EpicInput,
  stories: StoryInput[],
  sha256: string,
  labels: Labels = DEFAULT_LABELS,
): string {
  const flowName = cap(label(labels, 'flow'));
  const storiesName = cap(label(labels, 'story', 2));
  const lines: string[] = [
    `# Backlog: ${flow.title}`,
    '',
    '| Campo | Valor |',
    '|---|---|',
    '| Estado | Draft |',
    `| ${flowName} | ${flow.slug} |`,
    `| Versión | ${sha256.slice(0, 12)} |`,
    `| ${storiesName} | ${stories.length} |`,
    '',
    '> Borrador de criterios de aceptación. Lo aprueba una persona con rol product-manager desde el link de aprobación; si hay que cambiar algo, el PMO reenvía el borrador y el link anterior deja de valer.',
    '',
    `## Épica: ${epic.title}`,
    '',
    epic.description.trim() || '_Sin descripción._',
    '',
    `## ${storiesName}`,
  ];
  stories.forEach((s, i) => {
    lines.push('', `### ${i + 1}. ${s.title}`, '');
    if (s.component) lines.push(`Componente: \`${s.component}\``, '');
    if (s.external_ref) lines.push(`Ticket: \`${s.external_ref}\``, '');
    if (s.blocked_by?.length) lines.push(`Bloqueada por: ${s.blocked_by.map((k) => `\`${k}\``).join(', ')}`, '');
    lines.push(s.description.trim() || '_Sin descripción._', '', '**Criterios de aceptación**', '');
    if (s.criteria_inherited) lines.push('_Criterios heredados del ancla: el ticket no tiene los suyos._', '');
    for (const c of s.acceptance_criteria) lines.push(`- [ ] ${c}`);
  });
  lines.push('');
  return lines.join('\n');
}
