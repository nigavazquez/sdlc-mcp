/**
 * Lo que comparten `credentials`, `doctor` e `integrations` sobre los secretos de la instancia:
 * cómo un `secret_ref` se vuelve la variable del `.env` y cómo se lee su valor.
 */

/** Mismo mapeo que el resolver del server (apps/server/src/secrets/env.ts): `aws-sm://jira-prj` → `SECRET_JIRA_PRJ`. */
export function secretEnvName(ref: string): string {
  const noScheme = ref.includes('://') ? ref.slice(ref.indexOf('://') + 3) : ref;
  const name = noScheme.split('#')[0]!;
  return `SECRET_${name.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
}

/** El valor de una clave del `.env`, sin las comillas simples con las que lo escribe `credentials`. */
export function envValue(env: string, key: string): string | undefined {
  const raw = new RegExp(`^${key}=(.*)$`, 'm').exec(env)?.[1];
  if (raw === undefined) return undefined;
  return raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2 ? raw.slice(1, -1).replace(/'\\''/g, "'") : raw;
}

/** Permisos de Jira de escritura: la integración sólo lee, así que un token con alguno de ellos merece un aviso. */
export const JIRA_WRITE_PERMISSIONS = ['ADD_COMMENTS', 'CREATE_ISSUES', 'EDIT_ISSUES', 'TRANSITION_ISSUES'] as const;
