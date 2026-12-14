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

/** Estado de la baja: sólo se llama a la API al confirmar; `error` es el de la última baja fallida. */
export interface RemoveState {
  pending: string | null;
  error: string | null;
}
/** Abrir el diálogo limpia el error de una baja anterior. */
export const askRemove = (email: string): RemoveState => ({ pending: email, error: null });
export const cancelRemove = (s?: RemoveState): RemoveState => ({
  pending: null,
  error: s?.error ?? null,
});
/** Email a dar de baja al confirmar (null si no hay nada pendiente). */
export const confirmRemove = (s: RemoveState): string | null => s.pending;
/** La baja falló: el mensaje dice a quién y qué hacer después. */
export const failRemove = (target: string, reason: string): RemoveState => ({
  pending: null,
  error: `${reason} No se quitó a ${target}: probá de nuevo o recargá la lista para ver cómo está.`,
});
/** Recargar la lista descarta el error de la baja. */
export const clearRemoveError = (s: RemoveState): RemoveState => ({ ...s, error: null });

/** Si se quitó a quien se estaba editando, el formulario tiene que volver a modo alta. */
export const shouldResetFormAfterRemove = (editing: string | null, removed: string): boolean =>
  editing !== null && editing.toLowerCase() === removed.toLowerCase();

/** Candado de un pedido en curso: el segundo intento mientras hay uno activo no arranca. */
export interface Busy {
  active: boolean;
}
export const idle = (): Busy => ({ active: false });
export function startBusy(b: Busy): { busy: Busy; started: boolean } {
  return b.active ? { busy: b, started: false } : { busy: { active: true }, started: true };
}
export const endBusy = (): Busy => idle();

export const savedMessage = (email: string, created: boolean): string =>
  created ? `${email} ya forma parte del workspace.` : `Roles de ${email} actualizados.`;

/** Se puede guardar o descartar el formulario sólo si no hay un guardado ni una baja en curso. */
export const canSave = (state: { saving: boolean; removing: boolean }): boolean =>
  !state.saving && !state.removing;

/** Si quien se edita ya no está en la lista (lo quitaron en otro lado), el formulario vuelve a alta (null). */
export function reconcileEditing(memberEmails: string[], editing: string | null): string | null {
  if (editing === null) return null;
  const e = editing.toLowerCase();
  return memberEmails.some((m) => m.toLowerCase() === e) ? editing : null;
}

/** Qué hacer si el DELETE falla: 404 = otro admin ya la quitó ('gone'); el resto, restaurar la edición. */
export function afterRemoveError(err: unknown): 'gone' | 'restore' {
  const status = (err as { status?: unknown } | null)?.status;
  return status === 404 ? 'gone' : 'restore';
}
