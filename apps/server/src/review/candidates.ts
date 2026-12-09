/** Forma de un hallazgo candidato (el schema zod vive en la tool que los recibe). */
export interface CandidateFinding {
  file: string;
  line?: number | undefined;
  line_end?: number | undefined;
  severity: 'important' | 'nit' | 'pre_existing';
  why: string;
}

interface CandidatesEvent {
  type: string;
  payload: Record<string, unknown>;
}

/**
 * Candidatos de la ronda: el último envío de cada (eje, pasada) y nada de rondas anteriores.
 * Salen en el orden del plan (eje y pasada) para que el consolidador los lea agrupados.
 */
export function currentCandidates(
  events: readonly CandidatesEvent[],
  storyId: string,
  round: number,
  plan: readonly { axis: string; pass: string }[],
): { axis: string; pass: string; findings: CandidateFinding[] }[] {
  const last = new Map<string, { axis: string; pass: string; findings: CandidateFinding[] }>();
  for (const e of events) {
    if (e.type !== 'review.candidates.submitted') continue;
    const p = e.payload as {
      story_id?: unknown;
      round?: unknown;
      axis?: string;
      pass?: string;
      findings?: CandidateFinding[];
    };
    if (p.story_id !== storyId || p.round !== round || !p.axis || !p.pass) continue;
    last.set(`${p.axis}/${p.pass}`, { axis: p.axis, pass: p.pass, findings: p.findings ?? [] });
  }
  const order = (c: { axis: string; pass: string }) => plan.findIndex((s) => s.axis === c.axis && s.pass === c.pass);
  return [...last.values()].sort((a, b) => order(a) - order(b));
}

