import { useEffect, useState } from 'react';
import { NavLink, Outlet, useLocation, useMatch, useNavigate } from 'react-router-dom';
import { api, cap, type Labels } from '../api';
import { Button } from '../ui';
import { LabelsContext } from './labels';
import { WorkspaceProvider, useWorkspaceOrNull } from './workspace';
import './shell.css';

/** Entradas del menú de un workspace. Un solo lugar para el menú y para los tests. */
export function workspaceNav(
  id: string,
  labels: Labels,
): { to: string; label: string; end?: boolean }[] {
  const base = `/workspaces/${id}`;
  return [
    { to: base, label: 'Resumen', end: true },
    { to: `${base}/flows`, label: cap(labels.flow.plural) },
    { to: `${base}/people`, label: 'Gente y roles' },
    { to: `${base}/settings`, label: 'Configuración' },
    { to: `${base}/metrics`, label: 'Métricas' },
  ];
}

function Nav({
  labels,
  open,
  onNavigate,
}: {
  labels: Labels;
  open: boolean;
  onNavigate: () => void;
}) {
  const ws = useWorkspaceOrNull();
  const navigate = useNavigate();
  const [email, setEmail] = useState<string | null>(null);

  useEffect(() => {
    api
      .me()
      .then((r) => setEmail(r.email))
      .catch(() => undefined);
  }, []);

  const cls = ({ isActive }: { isActive: boolean }) => (isActive ? 'on' : undefined);
  return (
    <nav
      id="shell-nav"
      className={open ? 'shell-nav open' : 'shell-nav'}
      aria-label="Menú principal"
    >
      <NavLink to="/" className="brand" onClick={onNavigate}>
        <i aria-hidden="true" />
        SDLC Admin
      </NavLink>
      <NavLink to="/" end className={cls} onClick={onNavigate}>
        {cap(labels.workspace.plural)}
      </NavLink>
      {ws && (
        <>
          <div className="sec">{ws.name}</div>
          {workspaceNav(ws.id, labels).map((n) => (
            <NavLink key={n.to} to={n.to} end={n.end} className={cls} onClick={onNavigate}>
              {n.label}
            </NavLink>
          ))}
        </>
      )}
      <div className="foot">
        {email && (
          <div
            className="muted"
            style={{ fontSize: 13, padding: '0 10px 8px', overflowWrap: 'anywhere' }}
          >
            {email}
          </div>
        )}
        <Button
          style={{ width: '100%' }}
          onClick={() => {
            void api.logout().finally(() => navigate('/login'));
          }}
        >
          Salir
        </Button>
      </div>
    </nav>
  );
}

/** Marco de toda pantalla autenticada: menú lateral (botón en < 820 px) y contenido. */
export function Shell({ labels }: { labels: Labels }) {
  const [open, setOpen] = useState(false);
  const match = useMatch('/workspaces/:id/*');
  const location = useLocation();

  useEffect(() => setOpen(false), [location.pathname]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  return (
    <LabelsContext.Provider value={labels}>
      <WorkspaceProvider id={match?.params.id}>
        <div className="shell">
          <Nav labels={labels} open={open} onNavigate={() => setOpen(false)} />
          <div
            className={open ? 'shell-scrim open' : 'shell-scrim'}
            onClick={() => setOpen(false)}
            aria-hidden="true"
          />
          <main className="shell-main">
            <Button
              className="menu-btn"
              aria-controls="shell-nav"
              aria-expanded={open}
              onClick={() => setOpen((o) => !o)}
            >
              Menú
            </Button>
            <Outlet />
          </main>
        </div>
      </WorkspaceProvider>
    </LabelsContext.Provider>
  );
}
