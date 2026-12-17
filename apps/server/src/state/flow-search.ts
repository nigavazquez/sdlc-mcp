import type { FlowSummary } from './store.js';

/**
 * Comparación y orden de `find_flows`. Es una sola función para los dos stores: ambos
 * devuelven resúmenes y la búsqueda corre acá, en memoria, como texto. El texto buscado
 * no se arma nunca como SQL ni como expresión regular.
 */

/** Cuántos resultados devuelve una búsqueda; con más, se afina el texto. */
export const MAX_FLOW_RESULTS = 10;
export const MIN_QUERY_LENGTH = 2;
export const MAX_QUERY_LENGTH = 200;

/** Sin mayúsculas ni tildes (la ñ pierde la tilde, igual en los dos lados de la comparación). */
export function foldText(s: string): string {
  return s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

/** Clave de ticket para comparar: sin espacios en los bordes, sin `#` inicial, sin mayúsculas ni tildes. */
export function foldKey(s: string): string {
  return foldText(s.trim().replace(/^#/, ''));
}

export type QueryParse = { ok: true; words: string[]; whole: string } | { ok: false; error: string };

/** Valida el texto (2 a 200 caracteres sin los bordes; 1 si es un dígito) y lo separa en palabras. */
export function parseQuery(raw: string): QueryParse {
  const text = raw.trim();
  const tooShort = text.length < MIN_QUERY_LENGTH && !/^\d$/.test(text);
  if (tooShort || text.length > MAX_QUERY_LENGTH) {
    return {
      ok: false,
      error: `La búsqueda tiene que tener entre ${MIN_QUERY_LENGTH} y ${MAX_QUERY_LENGTH} caracteres (1 si es un dígito).`,
    };
  }
  const words = text.split(/\s+/).map(foldKey).filter((w) => w.length > 0);
  return { ok: true, words, whole: words.join(' ') };
}

/** Arma el resumen con sólo los campos que usa la búsqueda; las claves de ticket salen sin repetir ni vacías. */
export function toFlowSummary(
  f: Omit<FlowSummary, 'ticket_keys'>,
  keys: ReadonlyArray<string | null | undefined>,
): FlowSummary {
  return {
    flow_id: f.flow_id,
    project: f.project,
    slug: f.slug,
    title: f.title,
    status: f.status,
    current_phase: f.current_phase,
    updated_at: f.updated_at,
    ...(f.merged_from ? { merged_from: f.merged_from } : {}),
    ticket_keys: [...new Set(keys.filter((k): k is string => !!k))],
    ...(f.prd_url ? { prd_url: f.prd_url } : {}),
    ...(f.rfc_url ? { rfc_url: f.rfc_url } : {}),
    ...(f.change_note_url ? { change_note_url: f.change_note_url } : {}),
  };
}

/**
 * Los resúmenes que cumplen todas las palabras, ordenados. Cada palabra tiene que estar en el
 * título o en el slug, o ser igual (completa) a una clave de ticket. Primero van los de slug o
 * ticket igual a la búsqueda entera; dentro de cada grupo, `updated_at` descendente y `flow_id`.
 * Recibe sólo lo que el token ya puede ver: filtrar es responsabilidad de quien llama.
 */
export function matchFlows(summaries: readonly FlowSummary[], words: readonly string[], whole: string): FlowSummary[] {
  if (words.length === 0) return [];
  const scored: Array<{ f: FlowSummary; exact: boolean }> = [];
  for (const f of summaries) {
    const title = foldText(f.title);
    const slug = foldText(f.slug);
    const keys = f.ticket_keys.map(foldKey);
    if (!words.every((w) => title.includes(w) || slug.includes(w) || keys.includes(w))) continue;
    scored.push({ f, exact: slug === whole || keys.includes(whole) });
  }
  scored.sort((a, b) => {
    if (a.exact !== b.exact) return a.exact ? -1 : 1;
    if (a.f.updated_at !== b.f.updated_at) return a.f.updated_at > b.f.updated_at ? -1 : 1;
    return a.f.flow_id < b.f.flow_id ? -1 : a.f.flow_id > b.f.flow_id ? 1 : 0;
  });
  return scored.map((s) => s.f);
}
