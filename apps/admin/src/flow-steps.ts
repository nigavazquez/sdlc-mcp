/** Recorrido de 6 pasos del detalle de flow (RFC admin-ux-redesign, "Detalle de flow"). */
export const STEP_PHASES = ['prd', 'rfc', 'shaping', 'implementation', 'qa', 'review'] as const;
export type StepState = 'done' | 'current' | 'todo' | 'off';

/**
 * Estado de cada paso según la fase actual. `done` completa todos; un flow cancelado deja todo
 * en `off` (gris). Una fase desconocida deja todo pendiente.
 */
export function flowSteps(currentPhase: string, status: string): StepState[] {
  if (status === 'aborted') return STEP_PHASES.map((): StepState => 'off');
  if (currentPhase === 'done') return STEP_PHASES.map((): StepState => 'done');
  const idx = (STEP_PHASES as readonly string[]).indexOf(currentPhase);
  return STEP_PHASES.map((_, i): StepState =>
    idx < 0 ? 'todo' : i < idx ? 'done' : i === idx ? 'current' : 'todo',
  );
}

/** pr_url, prd_ref.url y rfc_ref.url vienen de tenants: sólo se linkea http(s). */
export function safeHttpUrl(url: unknown): string | null {
  if (typeof url !== 'string' || !url) return null;
  try {
    const p = new URL(url);
    return p.protocol === 'http:' || p.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

export function refUrl(ref: unknown): string | null {
  return ref && typeof ref === 'object' ? safeHttpUrl((ref as { url?: unknown }).url) : null;
}
