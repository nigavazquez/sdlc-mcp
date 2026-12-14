/**
 * El QA queda atado al head del PR (#518).
 *
 * `submit_qa_results` guarda en `qa.results.submitted` el `head_sha` del PR que se probó.
 * `request_code_review` y `submit_review_outcome approved` exigen que el head del PR siga
 * siendo ése: un commit después del QA es código que nadie verificó.
 *
 * Un QA sin `head_sha` (workspace sin provider, PR ilegible, historias anteriores a este
 * cambio) no ata nada: el flujo sigue como antes, incluido el destrabe de
 * docs/runbook-review.md.
 */

type EventLike = { type: string; payload: Record<string, unknown> };

// Los adapters parsean la URL sin anclar el final (toleran /files, ?x=1, #...): el sufijo se ignora
// a propósito. Acá se hace igual, explícito, para comparar el PR y no el string.
const GH_PR = /^https:\/\/github\.com\/([^/?#]+)\/([^/?#]+)\/pull\/(\d+)/i;
const ADO_PR = /^https:\/\/dev\.azure\.com\/([^/?#]+)\/([^/?#]+)\/_git\/([^/?#]+)\/pullrequest\/(\d+)/i;

/** Forma canónica de la URL de un PR de GitHub o ADO (sin sufijos); `undefined` si no se reconoce. */
export function canonicalPrUrl(url: string): string | undefined {
  const gh = GH_PR.exec(url);
  if (gh) return `https://github.com/${gh[1]}/${gh[2]}/pull/${parseInt(gh[3]!, 10)}`;
  const ado = ADO_PR.exec(url);
  if (ado) return `https://dev.azure.com/${ado[1]}/${ado[2]}/_git/${ado[3]}/pullrequest/${parseInt(ado[4]!, 10)}`;
  return undefined;
}

/** ¿Dos URLs son el mismo PR (provider, repo y número)? Una URL no reconocida sólo iguala a sí misma. */
export function samePr(a: unknown, b: string): boolean {
  if (typeof a !== 'string') return false;
  const ca = canonicalPrUrl(a);
  const cb = canonicalPrUrl(b);
  if (ca && cb) return ca.toLowerCase() === cb.toLowerCase();
  return a === b;
}

/**
 * `head_sha` del último `qa.results.submitted` con verdict passed de la story **que lo tenga**,
 * para el PR actual. Un QA passed sin sha no desata el vínculo previo: si antes hubo uno con
 * sha, sigue valiendo y el head actual tiene que coincidir (falla cerrado: se pide un QA nuevo
 * con el provider arriba).
 */
export function qaHeadSha(
  events: readonly EventLike[],
  storyId: string,
  prUrl: string,
): string | undefined {
  let sha: string | undefined;
  for (const e of events) {
    if (e.type !== 'qa.results.submitted') continue;
    const p = e.payload as { story_id?: unknown; verdict?: unknown; pr_url?: unknown; head_sha?: unknown };
    if (p.story_id !== storyId || p.verdict !== 'passed' || !samePr(p.pr_url, prUrl)) continue;
    if (typeof p.head_sha === 'string' && p.head_sha !== '') sha = p.head_sha;
  }
  return sha;
}

/**
 * Mensaje de rechazo si el head actual del PR no es el que probó QA; `null` si coincide.
 * `current` ausente (el provider no lo informó) tampoco se puede constatar: se rechaza.
 */
export function qaHeadMismatch(
  qaSha: string,
  current: string | undefined,
  prUrl: string,
  action: string,
): string | null {
  if (current && current.toLowerCase() === qaSha.toLowerCase()) return null;
  const detalle = current
    ? `el head actual del PR (${current}) no es el que probó QA (${qaSha}): hubo commits después del QA`
    : `el provider no informó el head del PR y no se puede constatar que sea el que probó QA (${qaSha})`;
  return (
    `El PR ${prUrl} no se puede pasar a ${action}: ${detalle}. ` +
    'Hace falta un QA nuevo sobre el código actual: devolvé la historia a in_progress con ' +
    'report_progress({status:"in_progress"}), volvé a in_review con report_progress({status:"in_review", pr_url}) ' +
    'y repetí generate_qa_plan y submit_qa_results (con el pr_provider disponible) sobre el head nuevo. ' +
    'Si los commits no hay que probarlos, sacalos del PR.'
  );
}
