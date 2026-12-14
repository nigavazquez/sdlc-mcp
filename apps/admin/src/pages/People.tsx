import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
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
  type Busy,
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
  const fid = useId();
  const describedBy = ['help', error ? 'error' : ''].filter(Boolean).map((x) => `${fid}-${x}`);
  return (
    <div className="field">
      <fieldset
        className="roles-grid"
        aria-describedby={describedBy.join(' ')}
        aria-invalid={error ? true : undefined}
      >
        <legend>Roles</legend>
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
      <small id={`${fid}-help`}>Elegí al menos uno.</small>
      {error && (
        <small id={`${fid}-error`} className="field-error" role="alert">
          {error}
        </small>
      )}
    </div>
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
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);
  // Los candados van en refs: el estado no se actualiza entre dos clics seguidos.
  const saveLock = useRef<Busy>(idle());
  const removeLock = useRef<Busy>(idle());
  const formTitle = useRef<HTMLHeadingElement>(null);

  const reload = useCallback(() => {
    setLoadError(null);
    setRemove(clearRemoveError);
    api
      .members(workspaceId)
      .then((r) => setMembers(r.members))
      .catch((err) => setLoadError(err instanceof ApiError ? err.message : 'No se pudo conectar.'));
  }, [workspaceId]);

  useEffect(reload, [reload]);

  // Si quien se edita ya no está en la lista, el formulario vuelve a alta.
  useEffect(() => {
    if (
      members &&
      editing !== null &&
      reconcileEditing(
        members.map((m) => m.email),
        editing,
      ) === null
    )
      resetForm();
  }, [members, editing]); // eslint-disable-line react-hooks/exhaustive-deps

  const startEdit = (m: MemberRecord) => {
    setEditing(m.email);
    setEmail(m.email);
    setRoles(m.roles);
    setErrors({});
    formTitle.current?.focus();
  };
  const resetForm = () => {
    setEditing(null);
    setEmail('');
    setRoles(DEFAULT_ROLES);
    setErrors({});
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!canSave({ saving: saveLock.current.active, removing: removeLock.current.active })) return;
    setErrors(validateMember(email, roles, editing === null));
    const payload = buildPutPayload(editing ?? email, roles, editing === null);
    if (!payload) return;
    const lock = startBusy(saveLock.current);
    if (!lock.started) return;
    saveLock.current = lock.busy;
    setSaving(true);
    try {
      const created = !members?.some((m) => m.email === payload.email);
      await api.putMember(workspaceId, payload.email, payload.roles);
      resetForm();
      onSaved(savedMessage(payload.email, created));
      reload();
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'No se pudo guardar.';
      setErrors(fieldErrorsFromIssues(err instanceof ApiError ? err.issues : undefined, msg));
    } finally {
      saveLock.current = endBusy();
      setSaving(false);
    }
  };

  const doRemove = async () => {
    const target = confirmRemove(remove);
    setRemove(cancelRemove(remove));
    if (!target) return;
    if (saveLock.current.active) return;
    const lock = startBusy(removeLock.current);
    if (!lock.started) return;
    removeLock.current = lock.busy;
    setRemoving(true);
    // Si se edita a quien se quita, el formulario vuelve a alta antes del DELETE.
    const snapshot = shouldResetFormAfterRemove(editing, target) ? { editing, email, roles } : null;
    if (snapshot) resetForm();
    try {
      await api.removeMember(workspaceId, target);
      onSaved(`${target} ya no está en el workspace.`);
      reload();
    } catch (err) {
      if (afterRemoveError(err) === 'gone') {
        // Ya la quitó otro admin: es una baja lograda, no se restaura la edición.
        onSaved(`${target} ya no estaba en el workspace.`);
        reload();
        return;
      }
      if (snapshot) {
        setEditing(snapshot.editing);
        setEmail(snapshot.email);
        setRoles(snapshot.roles);
      }
      setRemove(failRemove(target, err instanceof ApiError ? err.message : 'No se pudo conectar.'));
    } finally {
      removeLock.current = endBusy();
      setRemoving(false);
    }
  };

  return (
    <>
      <Card>
        {members === null && !loadError && <Loading />}
        {loadError && <ErrorState onRetry={reload}>{loadError}</ErrorState>}
        {remove.error && <ErrorState title="No se pudo quitar">{remove.error}</ErrorState>}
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
                    <Button onClick={() => startEdit(m)} disabled={!canSave({ saving, removing })}>
                      Cambiar roles
                    </Button>
                    <Button
                      variant="danger"
                      disabled={!canSave({ saving, removing })}
                      onClick={() => setRemove(askRemove(m.email))}
                    >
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
        <h2 ref={formTitle} tabIndex={-1}>
          {editing ? `Cambiar roles de ${editing}` : 'Sumar a alguien'}
        </h2>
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
            <Button type="submit" variant="primary" disabled={!canSave({ saving, removing })}>
              {editing ? 'Guardar roles' : 'Sumar'}
            </Button>
            {editing && (
              <Button onClick={resetForm} disabled={!canSave({ saving, removing })}>
                Descartar
              </Button>
            )}
          </div>
        </form>
      </Card>
      <ConfirmDialog
        open={remove.pending !== null}
        title={`¿Quitar a ${remove.pending ?? ''}?`}
        confirmLabel="Quitar"
        danger
        onConfirm={() => void doRemove()}
        onCancel={() => setRemove(cancelRemove(remove))}
      >
        <p>
          Pierde acceso al workspace <b>{workspaceName}</b> y no puede reclamar historias. Sus
          historias en curso quedan como están.
        </p>
      </ConfirmDialog>
    </>
  );
}
