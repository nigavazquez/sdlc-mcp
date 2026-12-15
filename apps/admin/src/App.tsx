import { useEffect, useState } from 'react';
import { HashRouter, Navigate, Route, Routes, useLocation, useParams } from 'react-router-dom';
import { api, DEFAULT_LABELS } from './api';
import type { Labels } from './api';
import { Login } from './pages/Login';
import { Workspaces } from './pages/Workspaces';
import { WorkspaceSummary } from './pages/WorkspaceSummary';
import { WorkspaceFlows } from './pages/WorkspaceFlows';
import { People } from './pages/People';
import { Settings } from './pages/Settings';
import { Metrics } from './pages/Metrics';
import { FlowDetail } from './pages/FlowDetail';
import { Shell } from './shell/Shell';
import { legacyTabTarget } from './shell/titles';

/** `/workspaces/:id` es el resumen; las URLs viejas con `?tab=` van a la pantalla nueva. */
function WorkspaceIndex({ labels }: { labels: Labels }) {
  const { id } = useParams<{ id: string }>();
  const { search } = useLocation();
  const target = id ? legacyTabTarget(id, search) : null;
  if (target) return <Navigate to={target} replace />;
  return <WorkspaceSummary labels={labels} />;
}

export function App() {
  const [labels, setLabels] = useState<Labels>(DEFAULT_LABELS);

  useEffect(() => {
    api
      .meta()
      .then((r) => setLabels(r.labels))
      .catch(() => {
        // Silently fall back to defaults if meta fails (e.g. not authenticated yet)
      });
  }, []);

  return (
    <HashRouter>
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route element={<Shell labels={labels} />}>
          <Route path="/" element={<Workspaces labels={labels} />} />
          <Route path="/workspaces/:id" element={<WorkspaceIndex labels={labels} />} />
          <Route path="/workspaces/:id/flows" element={<WorkspaceFlows labels={labels} />} />
          <Route path="/workspaces/:id/people" element={<People labels={labels} />} />
          <Route path="/workspaces/:id/settings/:section?" element={<Settings labels={labels} />} />
          <Route path="/workspaces/:id/metrics" element={<Metrics labels={labels} />} />
          <Route path="/flows/:flowId" element={<FlowDetail labels={labels} />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </HashRouter>
  );
}
