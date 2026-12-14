import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { RolePicker } from '../src/pages/People';
import {
  NO_ROLES_MESSAGE,
  askRemove,
  buildPutPayload,
  cancelRemove,
  confirmRemove,
  fieldErrorsFromIssues,
  savedMessage,
  toggleRole,
  validateMember,
} from '../src/pages/people-logic';
import { ROLE_IDS } from '../src/api';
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
