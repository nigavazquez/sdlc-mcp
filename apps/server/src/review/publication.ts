import type { CommentableLines, FindingComment } from '@sdlc/adapters-contracts';
import type {
  ReviewAxis,
  ReviewEnvelopeInputV2,
  ReviewFindingV2,
  StoryReviewEnvelopeAny,
} from '@sdlc/core';
import { REVIEW_ENVELOPE_SCHEMA_V2 } from '@sdlc/core';

const AXES: ReviewAxis[] = ['standards', 'spec', 'correctness'];

const norm = (p: string) => p.replace(/^\.?\//, '');

/** ¿Se puede comentar en `line` de `file` según lo que informó el provider? */
function commentable(
  changed: Map<string, CommentableLines>,
  file: string,
  line: number | undefined,
): boolean {
  if (line === undefined) return false;
  const lines = changed.get(file) ?? changed.get(norm(file));
  if (lines === undefined || lines === 'none') return false;
  return lines === 'any' || lines.has(line);
}

export interface V2Publication {
  body: string;
  comments: FindingComment[];
  /** Hallazgos que no van en línea. */
  inSummary: number;
  /** Hallazgos en línea que ya estaban abiertos en la ronda anterior: su hilo existe y no se republica. */
  carried: number;
}

/**
 * Arma lo que se publica en el PR para un review v2: cada `important` con línea dentro del diff
 * va en línea; el resto (fuera del diff, nit, pre_existing, o todo con `inline: false`) va al
 * resumen. Un hallazgo que ya estaba abierto en la ronda anterior conserva su clave, así que el
 * adapter encuentra su hilo y no lo repite: en el resumen aparece como "sigue abierto".
 * El envelope que entra ya está redactado.
 */
export function buildV2Publication(args: {
  storyId: string;
  round: number;
  outcome: 'approved' | 'changes_requested';
  envelope: ReviewEnvelopeInputV2;
  /** Sin esto (inline=false o provider sin soporte) no se arma ningún comentario en línea. */
  changed?: Map<string, CommentableLines>;
  previous?: StoryReviewEnvelopeAny;
  extra?: string;
}): V2Publication {
  const { envelope: env } = args;
  const comments: FindingComment[] = [];
  const summary: string[] = [];
  const previousIds = new Set<string>();
  if (args.previous?.schema === REVIEW_ENVELOPE_SCHEMA_V2) {
    const done = new Set(args.previous.resolved_ids ?? []);
    for (const a of AXES)
      for (const f of args.previous[a].findings) if (!done.has(f.id)) previousIds.add(f.id);
  }
  const stillOpen: string[] = [];
  let carried = 0;

  const where = (f: ReviewFindingV2) =>
    `\`${f.file}${f.line !== undefined ? `:${f.line}${f.line_end ? `-${f.line_end}` : ''}` : ''}\``;

  for (const axis of AXES) {
    for (const f of env[axis].findings) {
      if (previousIds.has(f.id)) stillOpen.push(f.id);
      const inline =
        args.changed !== undefined &&
        f.severity === 'important' &&
        commentable(args.changed, f.file, f.line);
      if (inline) {
        if (previousIds.has(f.id)) carried++;
        const endOk =
          f.line_end !== undefined &&
          f.line_end > (f.line as number) &&
          commentable(args.changed!, f.file, f.line_end);
        comments.push({
          key: `${args.storyId}:${f.id}`,
          path: norm(f.file),
          line: f.line as number,
          ...(endOk ? { line_end: f.line_end as number } : {}),
          body: `**${axis} · important** (${f.id})\n\n${f.why}`,
        });
      } else {
        summary.push(`- [${axis}, ${f.severity}] ${where(f)} (${f.id}) — ${f.why}`);
      }
    }
  }

  const lines: string[] = [
    `**Review ronda ${args.round} (${env.level}): ${args.outcome === 'approved' ? 'aprobado' : 'cambios pedidos'}**`,
    '',
    ...AXES.map((a) => `- ${a}: ${env[a].verdict}${env[a].summary ? ` — ${env[a].summary}` : ''}`),
  ];
  if (comments.length > 0) lines.push('', `${comments.length} hallazgo(s) en línea en el diff.`);
  if (summary.length > 0) lines.push('', '**Hallazgos en el resumen**', ...summary);
  if (stillOpen.length > 0) {
    lines.push(
      '',
      `**Sigue abierto** (de la ronda anterior): ${stillOpen.map((i) => `\`${i}\``).join(', ')}`,
    );
  }
  if (env.resolved_ids.length > 0) {
    lines.push('', `**Resuelto**: ${env.resolved_ids.map((i) => `\`${i}\``).join(', ')}`);
  }
  if (env.discarded.length > 0)
    lines.push('', `Descartados tras verificar: ${env.discarded.length}.`);
  if (args.extra?.trim()) lines.push('', args.extra.trim());

  return { body: lines.join('\n'), comments, inSummary: summary.length, carried };
}
