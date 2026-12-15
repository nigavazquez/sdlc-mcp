import { redactSecrets } from '../signoff/redact.js';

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

/**
 * Redacta secretos y recién después trunca: cortar primero podría dejar un pedazo de token
 * sin patrón que lo reconozca. Nunca devuelve más de 200 caracteres ni un par sustituto partido.
 */
export function sanitizeTrigger(raw: string): string {
  const redacted = redactSecrets(raw).text;
  return Array.from(redacted).slice(0, MAX_TRIGGER_CHARS).join('');
}
