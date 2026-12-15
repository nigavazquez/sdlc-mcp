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

const SECRET_NAME = /token|passw(?:or)?d|pass|pwd|secret|api[_-]?key|key|credential/i;

/**
 * Tope del texto crudo que entra a las regex: el server recibe el trigger sin límite (el body admite
 * hasta 1 MiB), así que se acota antes de correr patrones. Sólo los primeros 200 se guardan.
 */
export const MAX_RAW_TRIGGER_CHARS = 1000;

// Regex lineales: el nombre se captura entero (anclado con lookbehind) y la palabra de secreto se
// busca en el callback, no dentro del patrón (`[\w.-]*KEY[\w.-]*` retrocede en forma cuadrática o peor).
/** NOMBRE=valor (GH_TOKEN=x, DB_PASSWORD='x y'). */
const ASSIGNMENT = /(?<![\w.-])([\w.-]+)\s*=\s*(?:"[^"]*"|'[^']*'|\S+)/g;
/** --password valor / --token valor (valor separado por espacio; no se come la comilla de cierre de un mensaje). */
const FLAG_VALUE = /(?<=\s|^)(--?[\w-]+)\s+(?:"[^"]*"|'[^']*'|[^\s"'-][^\s"']*)/g;

/** Secretos típicos de una línea de comandos git/gh, que `redactSecrets` (pensado para prosa) no cubre. */
const COMMAND_PATTERNS: RegExp[] = [
  // user:pass@ o token@ en el userinfo de una URL (la clave puede llevar '@': se llega hasta el último).
  /(?<=:\/\/)[^\s/'"]+@/g,
  // Header Authorization (hasta el cierre de la comilla o el fin) y esquemas bearer/basic sueltos.
  /\b(?:proxy-)?authorization\b\s*[:=][^"'\n]*/gi,
  /\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]+/gi,
];

/**
 * Un flag que no es de secreto no consume su valor: el scan sigue justo después del flag, así un
 * `-m "usa --token x"` no esconde el `--token` que va adentro.
 */
function redactFlags(text: string): string {
  const re = new RegExp(FLAG_VALUE.source, 'g');
  let out = '';
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (SECRET_NAME.test(m[1]!)) {
      out += text.slice(last, m.index) + REDACTED;
      last = m.index + m[0].length;
    } else {
      re.lastIndex = m.index + m[1]!.length;
    }
  }
  return out + text.slice(last);
}

/**
 * Redacta secretos y recién después trunca: cortar primero podría dejar un pedazo de token
 * sin patrón que lo reconozca. Nunca devuelve más de 200 caracteres ni un par sustituto partido.
 * La redacción es por patrones (mejor esfuerzo): un secreto sin forma reconocible no se detecta.
 */
export function sanitizeTrigger(raw: string): string {
  let text = Array.from(raw).slice(0, MAX_RAW_TRIGGER_CHARS).join('');
  text = text.replace(ASSIGNMENT, (m, name: string) => (SECRET_NAME.test(name) ? REDACTED : m));
  text = redactFlags(text);
  for (const re of COMMAND_PATTERNS) text = text.replace(re, REDACTED);
  const redacted = redactSecrets(text).text;
  return Array.from(redacted).slice(0, MAX_TRIGGER_CHARS).join('');
}
