import { Link } from 'react-router-dom';
import { cap, type Labels } from '../api';
import { Page } from '../shell/Page';
import { useWorkspace } from '../shell/workspace';
import { Card } from '../ui';

/** Ruta: /workspaces/:id. Pantalla de entrada del workspace; la completa la historia de Resumen. */
export function WorkspaceSummary({ labels }: { labels: Labels }) {
  const { id, name } = useWorkspace();
  const base = `/workspaces/${id}`;
  return (
    <Page title={name} docTitle="Resumen" sub={`Resumen del ${labels.workspace.singular}`}>
      <Card title="Qué querés hacer">
        <ul style={{ margin: 0, paddingLeft: 20, lineHeight: 2 }}>
          <li>
            <Link to={`${base}/flows`}>Ver los {labels.flow.plural}</Link>
          </li>
          <li>
            <Link to={`${base}/people`}>Gente y roles</Link>
          </li>
          <li>
            <Link to={`${base}/settings`}>Configuración</Link>
          </li>
          <li>
            <Link to={`${base}/metrics`}>Métricas</Link>
          </li>
        </ul>
        <p className="muted">
          {cap(labels.workspace.singular)} <code>{id}</code>
        </p>
      </Card>
    </Page>
  );
}
