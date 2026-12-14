import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { RolePicker } from '../src/pages/People';
import {
  NO_ROLES_MESSAGE,
  askRemove,
  buildPutPayload,
  cancelRemove,
  afterRemoveError,
  canSave,
  clearRemoveError,
  confirmRemove,
  endBusy,
  failRemove,
  idle,
  reconcileEditing,
  shouldResetFormAfterRemove,
  startBusy,
  fieldErrorsFromIssues,
  savedMessage,
  toggleRole,
  validateMember,
} from '../src/pages/people-logic';
import { ApiError, ROLE_IDS } from '../src/api';
import { role } from '../src/copy';

describe('Gente y roles', () => {
  it('muestra cada rol con nombre y explicación en checkboxes', () => {
    const html = renderToStaticMarkup(<RolePicker roles={['qa']} onToggle={() => {}} />);
    for (const r of ROLE_IDS) expect(html).toContain(role(r).label);
    expect(html.match(/type="checkbox"/g)).toHaveLength(ROLE_IDS.length);
    expect(html.match(/<small>/g)!.length).toBeGreaterThanOrEqual(ROLE_IDS.length);
  });

  it('sin roles no deja guardar y el error queda junto al campo', () => {
    expect(validateMember('a@b.com', [], true).roles).toBe(NO_ROLES_MESSAGE);
    expect(buildPutPayload('a@b.com', [])).toBeNull();
    const html = renderToStaticMarkup(
      <RolePicker roles={[]} onToggle={() => {}} error={NO_ROLES_MESSAGE} />,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain(NO_ROLES_MESSAGE);
    expect(html).toContain('aria-invalid');
  });

  it('manda email recortado y roles; al cambiar roles no pide email', () => {
    expect(buildPutPayload('  a@b.com ', ['qa'])).toEqual({ email: 'a@b.com', roles: ['qa'] });
    expect(validateMember('', ['qa'], true).email).toBeTruthy();
    expect(buildPutPayload('ana@b.com', ['qa'], false)).toEqual({
      email: 'ana@b.com',
      roles: ['qa'],
    });
    expect(toggleRole(['qa'], 'qa')).toEqual([]);
    expect(toggleRole(['qa'], 'developer')).toEqual(['qa', 'developer']);
  });

  it('quitar sólo devuelve a quién dar de baja tras confirmar', () => {
    const asked = askRemove('ana@b.com');
    expect(asked.pending).toBe('ana@b.com');
    expect(confirmRemove(cancelRemove())).toBeNull(); // Cancelar y Escape
    expect(confirmRemove(asked)).toBe('ana@b.com');
  });

  it('quitar a quien se edita resetea el formulario a alta; a otra persona, no', () => {
    expect(shouldResetFormAfterRemove('ana@b.com', 'ana@b.com')).toBe(true);
    expect(shouldResetFormAfterRemove('Ana@b.com', 'ana@B.com')).toBe(true);
    expect(shouldResetFormAfterRemove('ana@b.com', 'luis@b.com')).toBe(false);
    expect(shouldResetFormAfterRemove(null, 'ana@b.com')).toBe(false);
  });

  it('un doble clic arranca un solo pedido hasta que el primero termina', () => {
    const first = startBusy(idle());
    expect(first.started).toBe(true);
    const second = startBusy(first.busy);
    expect(second.started).toBe(false);
    expect(startBusy(endBusy()).started).toBe(true);
  });

  it('el error de baja dice a quién y el próximo paso, y se limpia al abrir otro diálogo o recargar', () => {
    const failed = failRemove('ana@b.com', 'Sin permiso.');
    expect(failed.error).toContain('ana@b.com');
    expect(failed.error).toContain('Sin permiso.');
    expect(failed.error).toMatch(/probá de nuevo|recargá/);
    expect(cancelRemove(failed).error).toBe(failed.error); // cerrar el diálogo no lo borra
    expect(askRemove('luis@b.com').error).toBeNull();
    expect(clearRemoveError(failed).error).toBeNull();
  });

  it('con una baja o un guardado en curso no se puede guardar ni descartar', () => {
    expect(canSave({ saving: false, removing: false })).toBe(true);
    expect(canSave({ saving: false, removing: true })).toBe(false);
    expect(canSave({ saving: true, removing: false })).toBe(false);
  });

  it('si quien se edita ya no está en la lista, el formulario vuelve a alta', () => {
    expect(reconcileEditing(['luis@b.com'], 'ana@b.com')).toBeNull();
    expect(reconcileEditing([], 'ana@b.com')).toBeNull();
    expect(reconcileEditing(['Ana@b.com'], 'ana@b.com')).toBe('ana@b.com');
    expect(reconcileEditing(['luis@b.com'], null)).toBeNull();
  });

  it('si el DELETE da 404 (ya la quitó otro admin) no se restaura la edición', () => {
    expect(afterRemoveError(new ApiError('No existe', 404))).toBe('gone');
    expect(afterRemoveError(new ApiError('Error', 500))).toBe('restore');
    expect(afterRemoveError(new Error('red'))).toBe('restore');
  });

  it('el grupo de roles tiene nombre accesible con legend', () => {
    const html = renderToStaticMarkup(<RolePicker roles={[]} onToggle={() => {}} />);
    expect(html).toMatch(/<fieldset[^>]*>\s*<legend>Roles<\/legend>/);
    expect(html).not.toContain('<label for=');
  });

  it('el error del server aparece junto al campo que lo causó', () => {
    expect(fieldErrorsFromIssues([{ path: ['email'], message: 'Email inválido' }], 'x')).toEqual({
      email: 'Email inválido',
    });
    expect(fieldErrorsFromIssues({ roles: ['Rol desconocido'] }, 'x')).toEqual({
      roles: 'Rol desconocido',
    });
    expect(fieldErrorsFromIssues(undefined, 'Falló')).toEqual({ email: 'Falló' });
  });

  it('el aviso de guardado distingue alta y cambio', () => {
    expect(savedMessage('a@b.com', true)).toContain('forma parte');
    expect(savedMessage('a@b.com', false)).toContain('actualizados');
  });
});
