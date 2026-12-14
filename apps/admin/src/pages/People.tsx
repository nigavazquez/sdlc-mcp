import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, ApiError, ROLE_IDS, type Labels, type MemberRecord } from '../api';
import { role as roleCopy } from '../copy';
import { Page } from '../shell/Page';
import { useWorkspace } from '../shell/workspace';
import {
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  Field,
  Loading,
  Table,
  Tag,
  Td,
  useToast,
} from '../ui';
import {
  DEFAULT_ROLES,
  askRemove,
  buildPutPayload,
  cancelRemove,
  confirmRemove,
  fieldErrorsFromIssues,
  savedMessage,
  toggleRole,
  validateMember,
  type FieldErrors,
  type RemoveState,
} from './people-logic';
import './people.css';

/** Ruta: /workspaces/:id/people */
export function People({ labels }: { labels: Labels }) {
  const { id, name } = useWorkspace();
  const { toast, show } = useToast();
  return (
    <Page
      title="Gente y roles"
      section="Gente y roles"
      sub="Quién trabaja en este workspace y qué puede hacer."
    >
      <MembersView
        workspaceId={id}
        workspaceName={name}
        wsLabel={labels.workspace.singular}
        onSaved={show}
      />
      {toast}
    </Page>
  );
}

export function RolePicker({
  roles,
  onToggle,
  error,
}: {
  roles: string[];
  onToggle: (r: string) => void;
  error?: string;
}) {
  return (
    <Field label="Roles" help="Elegí al menos uno." error={error}>
      {(p) => (
        <fieldset className="roles-grid" {...p}>
          {ROLE_IDS.map((r) => {
            const c = roleCopy(r);
            return (
              <label key={r} className="role-opt">
                <input type="checkbox" checked={roles.includes(r)} onChange={() => onToggle(r)} />
                <span>
                  {c.label}
                  <small>{c.hint}</small>
                </span>
              </label>
            );
          })}
        </fieldset>
      )}
    </Field>
  );
}

function MembersView({
  workspaceId,
  workspaceName,
  wsLabel,
  onSaved,
}: {
  workspaceId: string;
  workspaceName: string;
  wsLabel: string;
  onSaved: (m: string) => void;
}) {
  const [members, setMembers] = useState<MemberRecord[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [email, setEmail] = useState('');
  const [roles, setRoles] = useState<string[]>(DEFAULT_ROLES);
  /** Email de quien se le cambian los roles; null = alta. */
  const [editing, setEditing] = useState<string | null>(null);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [remove, setRemove] = useState<RemoveState>(cancelRemove());
  const [removeError, setRemoveError] = useState<string | null>(null);

  const reload = useCallback(() => {
    setLoadError(null);
    api
      .members(workspaceId)
      .then((r) => setMembers(r.members))
      .catch((err) => setLoadError(err instanceof ApiError ? err.message : 'No se pudo conectar.'));
  }, [workspaceId]);

  useEffect(reload, [reload]);

  const startEdit = (m: MemberRecord) => {
    setEditing(m.email);
    setEmail(m.email);
    setRoles(m.roles);
    setErrors({});
  };
  const resetForm = () => {
    setEditing(null);
    setEmail('');
    setRoles(DEFAULT_ROLES);
    setErrors({});
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setErrors(validateMember(email, roles, editing === null));
    const payload = buildPutPayload(editing ?? email, roles, editing === null);
    if (!payload) return;
    try {
      const created = !members?.some((m) => m.email === payload.email);
      await api.putMember(workspaceId, payload.email, payload.roles);
      resetForm();
      onSaved(savedMessage(payload.email, created));
      reload();
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'No se pudo guardar.';
      setErrors(fieldErrorsFromIssues(err instanceof ApiError ? err.issues : undefined, msg));
    }
  };

  const doRemove = async () => {
    const target = confirmRemove(remove);
    setRemove(cancelRemove());
    if (!target) return;
    try {
      await api.removeMember(workspaceId, target);
      setRemoveError(null);
      onSaved(`${target} ya no está en el workspace.`);
      reload();
    } catch (err) {
      setRemoveError(err instanceof ApiError ? err.message : 'No se pudo quitar.');
    }
  };

  return (
    <>
      <Card>
        {members === null && !loadError && <Loading />}
        {loadError && <ErrorState onRetry={reload}>{loadError}</ErrorState>}
        {removeError && <ErrorState title="No se pudo quitar">{removeError}</ErrorState>}
        {members && members.length === 0 && (
          <EmptyState title="Todavía no hay nadie">
            Nadie puede entrar al MCP por este {wsLabel}. Sumá a la primera persona abajo.
          </EmptyState>
        )}
        {members && members.length > 0 && (
          <Table head={['Persona', 'Roles', '']}>
            {members.map((m) => (
              <tr key={m.email}>
                <Td label="Persona">
                  {m.email}
                  <span className="people-sub">
                    desde {new Date(m.created_at).toLocaleDateString('es-AR')}
                  </span>
                </Td>
                <Td label="Roles">
                  <span className="people-tags">
                    {m.roles.map((r) => (
                      <Tag key={r}>{roleCopy(r).label}</Tag>
                    ))}
                  </span>
                </Td>
                <Td>
                  <span className="people-actions">
                    <Button onClick={() => startEdit(m)}>Cambiar roles</Button>
                    <Button variant="danger" onClick={() => setRemove(askRemove(m.email))}>
                      Quitar
                    </Button>
                  </span>
                </Td>
              </tr>
            ))}
          </Table>
        )}
      </Card>
      <Card>
        <h2>{editing ? `Cambiar roles de ${editing}` : 'Sumar a alguien'}</h2>
        <form onSubmit={save} noValidate>
          {editing === null && (
            <Field label="Email" help="El mismo con el que entra con Google." error={errors.email}>
              {(p) => (
                <input
                  {...p}
                  type="email"
                  placeholder="persona@empresa.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
              )}
            </Field>
          )}
          <RolePicker
            roles={roles}
            onToggle={(r) => setRoles((rs) => toggleRole(rs, r))}
            error={errors.roles}
          />
          {editing !== null && errors.email && (
            <p className="field-error" role="alert">
              {errors.email}
            </p>
          )}
          <div className="people-actions" style={{ marginTop: 16 }}>
            <Button type="submit" variant="primary">
              {editing ? 'Guardar roles' : 'Sumar'}
            </Button>
            {editing && <Button onClick={resetForm}>Descartar</Button>}
          </div>
        </form>
      </Card>
      <ConfirmDialog
        open={remove.pending !== null}
        title={`¿Quitar a ${remove.pending ?? ''}?`}
        confirmLabel="Quitar"
        danger
        onConfirm={() => void doRemove()}
        onCancel={() => setRemove(cancelRemove())}
      >
        <p>
          Pierde acceso al workspace <b>{workspaceName}</b> y no puede reclamar historias. Sus
          historias en curso quedan como están.
        </p>
      </ConfirmDialog>
    </>
  );
}
