import { REDACTED, redactSecrets } from '../signoff/redact.js';

/** Reglas de texto del gate (RFC gate-valida-desde-git, REQ-6): `detail.rule` de un bloqueo por texto. */
export const TEXT_RULES = ['commit_regex', 'protected_text', 'release_scan'] as const;
export type TextRule = (typeof TEXT_RULES)[number];

const BLOCKED_KINDS: ReadonlySet<string> = new Set([
  'commit.blocked',
  'edit.blocked',
  'protected.blocked',
  'release.blocked',
]);

export const MAX_TRIGGER_CHARS = 200;

/** La regla de texto de un bloqueo, o `undefined` si el evento no es un bloqueo por texto. */
export function textRuleOf(kind: string, detail: Record<string, unknown>): TextRule | undefined {
  if (!BLOCKED_KINDS.has(kind)) return undefined;
  return TEXT_RULES.find((r) => r === detail.rule);
}

const SECRET_NAME = String.raw`(?:token|passw(?:or)?d|pass|pwd|secret|api[_-]?key|key|credential)`;

/** Secretos típicos de una línea de comandos git/gh, que `redactSecrets` (pensado para prosa) no cubre. */
const COMMAND_PATTERNS: RegExp[] = [
  // NOMBRE=valor donde el nombre contiene TOKEN, PASSWORD, SECRET, KEY... (GH_TOKEN=x, DB_PASSWORD='x y').
  new RegExp(String.raw`[\w.-]*${SECRET_NAME}[\w.-]*\s*=\s*(?:"[^"]*"|'[^']*'|\S+)`, 'gi'),
  // --password valor / --token valor (valor separado por espacio).
  new RegExp(String.raw`(?<=\s|^)--?[\w-]*${SECRET_NAME}[\w-]*\s+(?:"[^"]*"|'[^']*'|[^\s-]\S*)`, 'gi'),
  // user:pass@ o token@ en el userinfo de una URL.
  /(?<=:\/\/)[^\s/@'"]+@/g,
  // Header Authorization (hasta el cierre de la comilla o el fin) y esquemas bearer/basic sueltos.
  /\b(?:proxy-)?authorization\b\s*[:=][^"'\n]*/gi,
  /\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]+/gi,
];

/**
 * Redacta secretos y recién después trunca: cortar primero podría dejar un pedazo de token
 * sin patrón que lo reconozca. Nunca devuelve más de 200 caracteres ni un par sustituto partido.
 * La redacción es por patrones (mejor esfuerzo): un secreto sin forma reconocible no se detecta.
 */
export function sanitizeTrigger(raw: string): string {
  let text = raw;
  for (const re of COMMAND_PATTERNS) text = text.replace(re, REDACTED);
  const redacted = redactSecrets(text).text;
  return Array.from(redacted).slice(0, MAX_TRIGGER_CHARS).join('');
}
