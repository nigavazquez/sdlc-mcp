import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, ApiError, ROLE_IDS, type Labels, type MemberRecord } from '../api';
import { Page } from '../shell/Page';
import { useWorkspace } from '../shell/workspace';

/** Ruta: /workspaces/:id/people */
export function People({ labels }: { labels: Labels }) {
  const { id } = useWorkspace();
  return (
    <Page title="Gente y roles" section="Gente y roles">
      <MembersTab workspaceId={id} wsLabel={labels.workspace.singular} />
    </Page>
  );
}

function MembersTab({ workspaceId, wsLabel }: { workspaceId: string; wsLabel: string }) {
  const [members, setMembers] = useState<MemberRecord[]>([]);
  const [email, setEmail] = useState('');
  const [roles, setRoles] = useState<string[]>(['developer']);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(() => {
    api
      .members(workspaceId)
      .then((r) => setMembers(r.members))
      .catch((err) => setError(err instanceof ApiError ? err.message : 'error'));
  }, [workspaceId]);

  useEffect(reload, [reload]);

  const toggleRole = (role: string) => {
    setRoles((rs) => (rs.includes(role) ? rs.filter((r) => r !== role) : [...rs, role]));
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (roles.length === 0) {
      setError('Elegí al menos un rol');
      return;
    }
    try {
      await api.putMember(workspaceId, email.trim(), roles);
      setEmail('');
      setRoles(['developer']);
      reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'error');
    }
  };

  const remove = async (memberEmail: string) => {
    if (!window.confirm(`¿Dar de baja a ${memberEmail} de este workspace?`)) return;
    await api.removeMember(workspaceId, memberEmail);
    reload();
  };

  return (
    <>
      <div className="card">
        <p className="muted">
          El alta acá autoriza el login con Google en el MCP: el token del dev incluye este
          workspace y estos roles. Una persona puede pertenecer a varios workspaces con roles
          distintos.
        </p>
        <table className="table">
          <thead>
            <tr>
              <th>Email</th>
              <th>Roles</th>
              <th>Alta</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {members.map((m) => (
              <tr key={m.email}>
                <td>{m.email}</td>
                <td>
                  {m.roles.map((r) => (
                    <span key={r} className="badge" style={{ marginRight: 4 }}>
                      {r}
                    </span>
                  ))}
                </td>
                <td>{new Date(m.created_at).toLocaleDateString()}</td>
                <td>
                  <button className="btn danger" onClick={() => void remove(m.email)}>
                    Baja
                  </button>
                </td>
              </tr>
            ))}
            {members.length === 0 && (
              <tr>
                <td colSpan={4} className="muted">
                  Sin miembros. Nadie puede loguearse al MCP por este {wsLabel} todavía.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="card">
        <h2>Alta / actualización de miembro</h2>
        <form onSubmit={save}>
          <p>
            <input
              type="email"
              placeholder="persona@example.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              style={{ minWidth: 260 }}
            />
          </p>
          <p>
            {ROLE_IDS.map((r) => (
              <label key={r} style={{ marginRight: 12, fontSize: 14 }}>
                <input type="checkbox" checked={roles.includes(r)} onChange={() => toggleRole(r)} />{' '}
                {r}
              </label>
            ))}
          </p>
          <button className="btn">Guardar</button>
        </form>
        {error && <p className="error">{error}</p>}
      </div>
    </>
  );
}
