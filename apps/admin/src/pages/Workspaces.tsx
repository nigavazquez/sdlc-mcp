import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError, cap, type MergedWorkspace, type WorkspaceSummary, type Labels } from '../api';
import { Page } from '../shell/Page';
import {
  Button,
  Card,
  EmptyState,
  ErrorState,
  Field,
  Loading,
  Table,
  Tag,
  Td,
  useToast,
} from '../ui';
import { configState, createErrors } from './workspaces-view';
import './workspaces.css';

export type WorkspacesState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; workspaces: WorkspaceSummary[] };

export function ConfigTag({ missing }: { missing: WorkspaceSummary['missing_config'] }) {
  const c = configState(missing);
  if (c.kind === 'complete') return <Tag tone="ok">Completa</Tag>;
  if (c.kind === 'none') return <Tag tone="bad">Sin herramientas</Tag>;
  return <Tag tone="warn">{c.text}</Tag>;
}

export function WorkspacesTable({
  workspaces,
  labels,
}: {
  workspaces: WorkspaceSummary[];
  labels: Labels;
}) {
  const flowsHead = `${cap(labels.flow.plural)} activos`;
  return (
    <Table head={['Nombre', 'Gente', flowsHead, 'Configuración']}>
      {workspaces.map((ws) => (
        <tr key={ws.workspace_id}>
          <Td label="Nombre">
            <Link to={`/workspaces/${ws.workspace_id}`}>{ws.name || ws.workspace_id}</Link>
            <span className="ws-id">{ws.workspace_id}</span>
          </Td>
          <Td label="Gente">{ws.members}</Td>
          <Td label={flowsHead}>{ws.active_flows}</Td>
          <Td label="Configuración">
            <ConfigTag missing={ws.missing_config} />
          </Td>
        </tr>
      ))}
    </Table>
  );
}

const mergedDate = (ts: string | null): string => {
  if (!ts) return '—';
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? ts : d.toLocaleDateString();
};

/** Workspaces unidos a otro: historial, con su destino y la fecha de la unión. */
export function MergedWorkspacesTable({
  workspaces,
  names,
}: {
  workspaces: MergedWorkspace[];
  names: Record<string, string>;
}) {
  if (workspaces.length === 0) return <p className="muted">Todavía no se unió ninguno.</p>;
  return (
    <Table head={['Nombre', 'Unido a', 'Fecha de la unión']}>
      {workspaces.map((ws) => (
        <tr key={ws.workspace_id}>
          <Td label="Nombre">
            {ws.name || ws.workspace_id}
            <span className="ws-id">{ws.workspace_id}</span>
          </Td>
          <Td label="Unido a">
            <Link to={`/workspaces/${ws.merged_into}`}>{names[ws.merged_into] ?? ws.merged_into}</Link>
          </Td>
          <Td label="Fecha de la unión">{mergedDate(ws.merged_at)}</Td>
        </tr>
      ))}
    </Table>
  );
}

export function NewWorkspaceForm({
  workspaceId,
  name,
  error,
  fieldErrors,
  busy,
  onId,
  onName,
  onSubmit,
  onCancel,
  singular,
}: {
  workspaceId: string;
  name: string;
  error?: string | null;
  fieldErrors?: { id?: string; name?: string };
  busy?: boolean;
  onId: (v: string) => void;
  onName: (v: string) => void;
  onSubmit: (e: FormEvent) => void;
  onCancel: () => void;
  singular: string;
}) {
  return (
    <Card title={`Nuevo ${singular}`}>
      <form className="ws-form" onSubmit={onSubmit} noValidate>
        <Field
          label="Identificador"
          help="Minúsculas, números, guiones y guiones bajos. No se puede cambiar después."
          error={fieldErrors?.id}
        >
          {(p) => (
            <input
              {...p}
              value={workspaceId}
              onChange={(e) => onId(e.target.value)}
              placeholder="mi-proyecto"
            />
          )}
        </Field>
        <Field label="Nombre" help="Cómo lo ve la gente en el panel." error={fieldErrors?.name}>
          {(p) => (
            <input
              {...p}
              value={name}
              onChange={(e) => onName(e.target.value)}
              placeholder="Mi proyecto"
            />
          )}
        </Field>
        {error && (
          <p className="field-error" role="alert">
            {error}
          </p>
        )}
        <div className="row">
          <Button type="submit" variant="primary" disabled={busy}>
            Crear
          </Button>
          <Button onClick={onCancel}>Cancelar</Button>
        </div>
      </form>
    </Card>
  );
}

export function WorkspacesView({
  state,
  labels,
  onRetry,
  onNew,
}: {
  state: WorkspacesState;
  labels: Labels;
  onRetry: () => void;
  onNew: () => void;
}) {
  if (state.kind === 'loading') return <Loading>Cargando {labels.workspace.plural}…</Loading>;
  if (state.kind === 'error')
    return (
      <ErrorState title={`No se pudieron cargar los ${labels.workspace.plural}`} onRetry={onRetry}>
        <p>{state.message}. Reintentá; si sigue igual, revisá que la sesión no haya vencido.</p>
      </ErrorState>
    );
  if (state.workspaces.length === 0)
    return (
      <EmptyState
        title={`Todavía no hay ${labels.workspace.plural}`}
        action={
          <Button variant="primary" onClick={onNew}>
            Nuevo {labels.workspace.singular}
          </Button>
        }
      >
        <p>Creá el primero para empezar a cargar gente, herramientas y flows.</p>
      </EmptyState>
    );
  return (
    <Card>
      <WorkspacesTable workspaces={state.workspaces} labels={labels} />
    </Card>
  );
}

const ID_RE = /^[a-z0-9_-]+$/;

export type MergedState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; workspaces: MergedWorkspace[] };

/** "Ver unidos": el botón sólo alterna (`aria-expanded`); reintentar una carga fallida es `onRetry`. */
export function MergedSection({
  show,
  merged,
  names,
  onToggle,
  onRetry,
}: {
  show: boolean;
  merged: MergedState;
  names: Record<string, string>;
  onToggle: () => void;
  onRetry: () => void;
}) {
  return (
    <>
      <div className="ws-merged-toggle">
        <Button aria-expanded={show} onClick={onToggle}>
          {show ? 'Ocultar unidos' : 'Ver unidos'}
        </Button>
      </div>
      {show && (
        <Card title="Unidos">
          {merged.kind === 'loading' && <Loading>Cargando…</Loading>}
          {merged.kind === 'error' && <ErrorState onRetry={onRetry}>{merged.message}</ErrorState>}
          {merged.kind === 'ready' && <MergedWorkspacesTable workspaces={merged.workspaces} names={names} />}
        </Card>
      )}
    </>
  );
}

export function Workspaces({ labels }: { labels: Labels }) {
  const [state, setState] = useState<WorkspacesState>({ kind: 'loading' });
  const [open, setOpen] = useState(false);
  const [workspaceId, setWorkspaceId] = useState('');
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<{ id?: string; name?: string }>({});
  const [busy, setBusy] = useState(false);
  const { toast, show } = useToast();
  const [showMerged, setShowMerged] = useState(false);
  const [merged, setMerged] = useState<
    { kind: 'loading' } | { kind: 'error'; message: string } | { kind: 'ready'; workspaces: MergedWorkspace[] }
  >({ kind: 'loading' });

  const loadMerged = () => {
    setMerged({ kind: 'loading' });
    api
      .mergedWorkspaces()
      .then((r) => setMerged({ kind: 'ready', workspaces: r.workspaces }))
      .catch((err) =>
        setMerged({ kind: 'error', message: err instanceof ApiError ? err.message : 'Error de red' }),
      );
  };
  // El botón sólo alterna; el reintento de un error de carga es `loadMerged`.
  const toggleMerged = () => {
    const next = !showMerged;
    setShowMerged(next);
    if (next) loadMerged();
  };

  const wsPlural = cap(labels.workspace.plural);

  const reload = () => {
    api
      .workspaces()
      .then((r) => setState({ kind: 'ready', workspaces: r.workspaces }))
      .catch((err) =>
        setState({
          kind: 'error',
          message: err instanceof ApiError ? err.message : 'Error de red',
        }),
      );
  };

  useEffect(reload, []);

  const create = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const fe: { id?: string; name?: string } = {};
    if (!ID_RE.test(workspaceId.trim()))
      fe.id = 'Usá sólo minúsculas, números, guiones y guiones bajos.';
    if (!name.trim()) fe.name = 'Escribí un nombre.';
    setFieldErrors(fe);
    if (fe.id || fe.name) return;
    setBusy(true);
    try {
      await api.createWorkspace(workspaceId.trim(), name.trim());
      show(`${cap(labels.workspace.singular)} "${name.trim()}" creado`);
      setWorkspaceId('');
      setName('');
      setOpen(false);
      reload();
    } catch (err) {
      const e = createErrors(err instanceof ApiError ? err : null, labels.workspace.singular);
      setFieldErrors({ id: e.id, name: e.name });
      setError(e.general ?? null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Page
      title={wsPlural}
      rootLabel={wsPlural}
      sub={`Cada ${labels.workspace.singular} es un proyecto con su gente, sus flows y sus herramientas.`}
      actions={
        !open && (
          <Button variant="primary" onClick={() => setOpen(true)}>
            Nuevo {labels.workspace.singular}
          </Button>
        )
      }
    >
      {toast}
      {open && (
        <NewWorkspaceForm
          workspaceId={workspaceId}
          name={name}
          error={error}
          fieldErrors={fieldErrors}
          busy={busy}
          onId={setWorkspaceId}
          onName={setName}
          onSubmit={create}
          onCancel={() => {
            setOpen(false);
            setError(null);
            setFieldErrors({});
          }}
          singular={labels.workspace.singular}
        />
      )}
      <WorkspacesView state={state} labels={labels} onRetry={reload} onNew={() => setOpen(true)} />
      <MergedSection
        show={showMerged}
        merged={merged}
        names={state.kind === 'ready' ? Object.fromEntries(state.workspaces.map((w) => [w.workspace_id, w.name])) : {}}
        onToggle={toggleMerged}
        onRetry={loadMerged}
      />
    </Page>
  );
}
