import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError, cap, type FlowSummary, type Labels } from '../api';
import { Page } from '../shell/Page';
import { useWorkspace } from '../shell/workspace';

/** Ruta: /workspaces/:id/flows */
export function WorkspaceFlows({ labels }: { labels: Labels }) {
  const { id } = useWorkspace();
  return (
    <Page title={cap(labels.flow.plural)} section={cap(labels.flow.plural)}>
      <FlowsTab
        workspaceId={id}
        wsLabel={labels.workspace.singular}
        flowPlural={labels.flow.plural}
      />
    </Page>
  );
}

function FlowsTab({
  workspaceId,
  wsLabel,
  flowPlural,
}: {
  workspaceId: string;
  wsLabel: string;
  flowPlural: string;
}) {
  const [flows, setFlows] = useState<FlowSummary[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .flows(workspaceId)
      .then((r) => setFlows(r.flows))
      .catch((err) => setError(err instanceof ApiError ? err.message : 'error'));
  }, [workspaceId]);

  return (
    <div className="card">
      {error && <p className="error">{error}</p>}
      <table className="table">
        <thead>
          <tr>
            <th>Título</th>
            <th>Iniciativa</th>
            <th>Status</th>
            <th>Fase</th>
            <th>Actualizado</th>
          </tr>
        </thead>
        <tbody>
          {flows.map((f) => (
            <tr key={f.flow_id}>
              <td>
                <Link to={`/flows/${f.flow_id}`}>{f.title}</Link>
              </td>
              <td>
                {f.initiative_type ? (
                  <span className="badge">{f.initiative_type}</span>
                ) : (
                  <span className="muted">—</span>
                )}
              </td>
              <td>
                <span className="badge">{f.status}</span>
              </td>
              <td>{f.current_phase}</td>
              <td>{new Date(f.updated_at).toLocaleString()}</td>
            </tr>
          ))}
          {flows.length === 0 && (
            <tr>
              <td colSpan={5} className="muted">
                Sin {flowPlural} para este {wsLabel}.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
