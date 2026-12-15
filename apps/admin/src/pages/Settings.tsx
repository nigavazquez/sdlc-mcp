import { useCallback, useEffect, useState } from 'react';
import { Link, Navigate, useParams } from 'react-router-dom';
import { api, ApiError, type IntegrationRow, type Labels } from '../api';
import { Loading, ErrorState, Notice, useToast } from '../ui';
import { Page } from '../shell/Page';
import { useWorkspace } from '../shell/workspace';
import { AdvancedSection } from './settings/AdvancedSection';
import { ProcessSection, SelfSignoffCard } from './settings/ProcessSection';
import { GateSection, ReviewSection } from './settings/ReviewGateSection';
import { DocsSection, ToolSection } from './settings/ToolSection';
import type { Config, Saved } from './settings/shared';
import './settings.css';

export const SETTINGS_SECTIONS = [
  { id: 'tasks', label: 'Tareas' },
  { id: 'docs', label: 'Documentos' },
  { id: 'prs', label: 'Pull requests' },
  { id: 'process', label: 'Proceso' },
  { id: 'review', label: 'Review' },
  { id: 'gate', label: 'Gate' },
  { id: 'advanced', label: 'Avanzado (JSON)' },
] as const;

export type SettingsSectionId = (typeof SETTINGS_SECTIONS)[number]['id'];

export function isSectionId(v: string | undefined): v is SettingsSectionId {
  return SETTINGS_SECTIONS.some((s) => s.id === v);
}

export function SettingsTabs({ workspaceId, current }: { workspaceId: string; current: SettingsSectionId }) {
  return (
    <nav className="settings-tabs" aria-label="Secciones de la configuración">
      {SETTINGS_SECTIONS.map((s) => (
        <Link
          key={s.id}
          to={`/workspaces/${workspaceId}/settings/${s.id}`}
          aria-current={s.id === current ? 'page' : undefined}
        >
          {s.label}
        </Link>
      ))}
    </nav>
  );
}

/** Ruta: /workspaces/:id/settings/:section? (tasks, docs, prs, process, review, gate, advanced). */
export function Settings({ labels }: { labels: Labels }) {
  const { id } = useWorkspace();
  const { section } = useParams<{ section?: string }>();
  const [row, setRow] = useState<IntegrationRow | null | undefined>(undefined);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [version, setVersion] = useState(0);
  const { toast, show } = useToast();

  const reload = useCallback(
    () =>
      api
        .integration(id)
        .then((r) => {
          setRow(r.integration);
          setVersion((v) => v + 1);
        })
        .catch((err) => setLoadError(err instanceof ApiError ? err.message : 'No se pudo leer la configuración.')),
    [id],
  );
  useEffect(() => {
    setRow(undefined);
    setWarnings([]);
    void reload();
  }, [reload]);

  if (section !== undefined && !isSectionId(section)) return <Navigate to={`/workspaces/${id}/settings/tasks`} replace />;
  const current: SettingsSectionId = isSectionId(section) ? section : 'tasks';
  const config: Config = (row?.config as Config | undefined) ?? {};

  const saved = (res: Saved, message: string) => {
    setRow(res.integration);
    setVersion((v) => v + 1);
    setWarnings(res.warnings);
    show(message);
  };
  const changed = (message: string) => {
    setWarnings([]);
    void reload().then(() => show(message));
  };

  const common = { workspaceId: id, config, onSaved: saved };
  // `key`: tras guardar, el formulario arranca de lo que quedó en el server.
  const key = `${current}-${version}`;

  return (
    <Page
      title="Configuración"
      section="Configuración"
      sub={`Las herramientas y reglas que usa el ${labels.workspace.singular}. Cada sección se guarda por separado.`}
    >
      {toast}
      <SettingsTabs workspaceId={id} current={current} />
      {loadError && <ErrorState title="No se pudo cargar la configuración" onRetry={() => void reload()}>{loadError}</ErrorState>}
      {row === undefined && !loadError && <Loading />}
      {row !== undefined && (
        <>
          {warnings.map((w, i) => (
            <Notice key={i} tone="warn" title="Aviso del server.">
              {w}
            </Notice>
          ))}
          {current === 'tasks' && <ToolSection key={key} section="task_system" {...common} />}
          {current === 'docs' && <DocsSection key={key} {...common} />}
          {current === 'prs' && <ToolSection key={key} section="pr_provider" {...common} />}
          {current === 'process' && (
            <>
              <ProcessSection key={key} labels={labels} {...common} />
              <SelfSignoffCard workspaceId={id} labels={labels} onSaved={(m, tone) => show(m, tone)} />
            </>
          )}
          {current === 'review' && <ReviewSection key={key} {...common} />}
          {current === 'gate' && <GateSection config={config} />}
          {current === 'advanced' && (
            <AdvancedSection key={key} workspaceId={id} config={config} hasRow={row !== null} onChanged={changed} />
          )}
        </>
      )}
    </Page>
  );
}
