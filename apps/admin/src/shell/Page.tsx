import { useEffect, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { cap } from '../api';
import { useLabels } from './labels';
import { buildCrumbs, documentTitle, type Crumb } from './titles';
import { useWorkspaceOrNull, type Workspace } from './workspace';

export function Breadcrumbs({ crumbs }: { crumbs: Crumb[] }) {
  return (
    <nav className="crumbs" aria-label="Dónde estoy">
      {crumbs.map((c, i) => (
        <span key={i}>
          {c.to ? <Link to={c.to}>{c.label}</Link> : <span aria-current="page">{c.label}</span>}
          {i < crumbs.length - 1 && ' ›'}
        </span>
      ))}
    </nav>
  );
}

/**
 * Cabecera de toda pantalla: migas, h1, subtítulo, acciones y el `<title>` del documento.
 *
 * - `title`: el h1 (en el resumen del workspace, su nombre).
 * - `section`: nombre de la pantalla ("Gente y roles"); es la miga actual y el título del documento.
 *   Sin `section`, el workspace es la miga actual y el documento se llama `docTitle` (o `title`).
 * - `trail`: migas intermedias con link (por ejemplo "Flows" en el detalle de un flow).
 * - `workspace`: para pantallas fuera de /workspaces/:id (detalle de flow) que conocen el suyo.
 */
export function Page({
  title,
  section,
  docTitle,
  trail,
  workspace,
  sub,
  actions,
  rootLabel: rootLabelProp,
  children,
}: {
  title: ReactNode;
  section?: string;
  docTitle?: string;
  trail?: Crumb[];
  workspace?: Workspace | null;
  sub?: ReactNode;
  actions?: ReactNode;
  rootLabel?: string;
  children?: ReactNode;
}) {
  const labels = useLabels();
  const rootLabel = rootLabelProp ?? cap(labels.workspace.plural);
  const fromRoute = useWorkspaceOrNull();
  const ws = workspace ?? fromRoute;
  const screen = section ?? docTitle ?? (typeof title === 'string' ? title : rootLabel);
  const crumbs = buildCrumbs({
    rootLabel,
    workspace: ws,
    section,
    trail,
    current: docTitle || typeof title !== 'string' ? undefined : title,
  });

  useEffect(() => {
    document.title = documentTitle(screen, ws);
  }, [screen, ws?.name]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <>
      <Breadcrumbs crumbs={crumbs} />
      <div className="row row--between" style={{ alignItems: 'flex-start' }}>
        <div>
          <h1>{title}</h1>
          {sub && <p className="page-sub">{sub}</p>}
        </div>
        {actions}
      </div>
      {children}
    </>
  );
}
