/** Lógica pura de Gente y roles: validación, qué se manda a la API y errores por campo. */

export type PeopleField = 'email' | 'roles';
export type FieldErrors = Partial<Record<PeopleField, string>>;

export const NO_ROLES_MESSAGE = 'Elegí al menos un rol.';
export const DEFAULT_ROLES = ['developer'];

export function toggleRole(roles: string[], role: string): string[] {
  return roles.includes(role) ? roles.filter((r) => r !== role) : [...roles, role];
}

/** Validación local; devuelve los errores por campo (vacío si se puede guardar). */
export function validateMember(email: string, roles: string[], needsEmail: boolean): FieldErrors {
  const errors: FieldErrors = {};
  if (needsEmail && !email.trim()) errors.email = 'Escribí el email de la persona.';
  if (roles.length === 0) errors.roles = NO_ROLES_MESSAGE;
  return errors;
}

/** Lo que se manda a `api.putMember`, o null si no hay que mandar nada. */
export function buildPutPayload(
  email: string,
  roles: string[],
  needsEmail = true,
): { email: string; roles: string[] } | null {
  if (Object.keys(validateMember(email, roles, needsEmail)).length > 0) return null;
  return { email: email.trim(), roles: [...roles] };
}

/**
 * Pasa el `issues` del server (lista tipo zod `{ path, message }` o mapa campo -> mensaje) a
 * errores por campo. Lo que no se asocia a un campo conocido va al campo email con `fallback`.
 */
export function fieldErrorsFromIssues(issues: unknown, fallback: string): FieldErrors {
  const out: FieldErrors = {};
  const put = (key: unknown, message: unknown) => {
    if (typeof message !== 'string') return;
    const k = String(key);
    if (k === 'email' || k === 'roles') out[k] ??= message;
  };
  if (Array.isArray(issues)) {
    for (const i of issues) {
      if (i && typeof i === 'object') {
        const it = i as { path?: unknown; message?: unknown };
        put(Array.isArray(it.path) ? it.path[0] : it.path, it.message);
      }
    }
  } else if (issues && typeof issues === 'object') {
    for (const [k, v] of Object.entries(issues)) put(k, Array.isArray(v) ? v[0] : v);
  }
  if (!out.email && !out.roles) out.email = fallback;
  return out;
}

/** Estado de la baja: sólo se llama a la API al confirmar. */
export interface RemoveState {
  pending: string | null;
}
export const askRemove = (email: string): RemoveState => ({ pending: email });
export const cancelRemove = (): RemoveState => ({ pending: null });
/** Email a dar de baja al confirmar (null si no hay nada pendiente). */
export const confirmRemove = (s: RemoveState): string | null => s.pending;

export const savedMessage = (email: string, created: boolean): string =>
  created ? `${email} ya forma parte del workspace.` : `Roles de ${email} actualizados.`;
