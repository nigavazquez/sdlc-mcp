import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  api,
  ApiError,
  cap,
  type FlowDetail,
  type FlowSummary,
  type Labels,
  type WorkspaceSummary as Ws,
} from '../api';
import { flowStatus, initiative, nextStep, phase } from '../copy';
import { Page } from '../shell/Page';
import { useWorkspace } from '../shell/workspace';
import { Card, EmptyState, ErrorState, Loading, Notice, Table, Td } from '../ui';
import { StatusTag } from './WorkspaceFlows';
import {
  DETAIL_STATUSES,
  FLOW_DETAIL_CAP,
  flowsToDetail,
  isActive,
  missingNames,
} from './workspaces-view';
import './workspaces.css';

export interface SummaryData {
  info: Ws | null;
  flows: FlowSummary[];
  /** Historias por flow_id (sólo de los flows activos). */
  stories: Record<string, FlowDetail['stories']>;
  /** Había más flows en implementación que los que se consultaron. */
  truncated?: boolean;
  /** Workspace al que se unió este (abierto por URL directa): sólo historial, sin altas ni cambios. */
  mergedInto?: string;
}

export type SummaryState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; data: SummaryData };

/** Historias esperando QA o review. */
export const IN_REVIEW_STATUSES = ['in_review', 'qa_passed'];

export function countInReview(stories: SummaryData['stories']): number {
  return Object.values(stories)
    .flat()
    .filter((s) => IN_REVIEW_STATUSES.includes(s.status)).length;
}

export function SummaryView({
  state,
  labels,
  base,
  onRetry,
}: {
  state: SummaryState;
  labels: Labels;
  base: string;
  onRetry: () => void;
}) {
  if (state.kind === 'loading') return <Loading>Cargando el resumen…</Loading>;
  if (state.kind === 'error')
    return (
      <ErrorState title="No se pudo cargar el resumen" onRetry={onRetry}>
        <p>{state.message}. Reintentá; si sigue igual, revisá que la sesión no haya vencido.</p>
      </ErrorState>
    );
  const { info, flows, stories, truncated, mergedInto } = state.data;
  const active = flows.filter(isActive);
  const missing = mergedInto ? [] : (info?.missing_config ?? []);
  return (
    <>
      {mergedInto && (
        <Notice title={`Se unió a ${mergedInto}`}>
          Este {labels.workspace.singular} es historial: no admite altas ni cambios de configuración.{' '}
          <Link to={`/workspaces/${mergedInto}`}>Ir a {mergedInto}</Link>
        </Notice>
      )}
      {missing.length > 0 && (
        <Notice title="Falta configurar:">
          {missingNames(missing).join(', ')}.{' '}
          <Link to={`${base}/settings`}>Ir a Configuración</Link>
        </Notice>
      )}
      <div className="ws-stats">
        <Card>
          <div className="stat">
            <b>{active.length}</b>
            <span>{cap(labels.flow.plural)} activos</span>
          </div>
        </Card>
        <Card>
          <div className="stat">
            <b>{countInReview(stories)}</b>
            <span>
              {cap(labels.story.plural)} en revisión
              {truncated ? ` (en los ${FLOW_DETAIL_CAP} más recientes)` : ''}
            </span>
          </div>
        </Card>
        <Card>
          <div className="stat">
            <b>{info?.members ?? 0}</b>
            <span>{mergedInto ? 'Gente' : <Link to={`${base}/people`}>Gente</Link>}</span>
          </div>
        </Card>
      </div>
      <Card title={`${cap(labels.flow.plural)} activos`}>
        {active.length === 0 ? (
          <EmptyState title={`No hay ${labels.flow.plural} activos`}>
            <p>
              Se crean con start_flow desde Claude Code. Los terminados están en{' '}
              <Link to={`${base}/flows`}>{cap(labels.flow.plural)}</Link>.
            </p>
          </EmptyState>
        ) : (
          <Table head={['Título', 'Tipo', 'Fase', 'En qué anda']}>
            {active.map((f) => (
              <tr key={f.flow_id}>
                <Td label="Título">
                  <Link to={`/flows/${f.flow_id}`}>{f.title}</Link>
                </Td>
                <Td label="Tipo">
                  {f.initiative_type ? (
                    initiative(f.initiative_type).label
                  ) : (
                    <span className="muted">—</span>
                  )}
                </Td>
                <Td label="Fase">{phase(f.current_phase).label}</Td>
                <Td label="En qué anda">
                  <StatusTag status={f.status} />{' '}
                  {!stories[f.flow_id] && DETAIL_STATUSES.includes(f.status)
                    ? flowStatus(f.status).hint
                    : nextStep(f, stories[f.flow_id] ?? [])}
                </Td>
              </tr>
            ))}
          </Table>
        )}
      </Card>
    </>
  );
}

/** Ruta: /workspaces/:id */
export function WorkspaceSummary({ labels }: { labels: Labels }) {
  const { id, name } = useWorkspace();
  const [state, setState] = useState<SummaryState>({ kind: 'loading' });
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let live = true;
    setState({ kind: 'loading' });
    (async () => {
      const [wsList, flowList, mergedList] = await Promise.all([
        api.workspaces(),
        api.flows(id),
        // Si falla, el resumen se muestra igual (sin el aviso de unión).
        api.mergedWorkspaces().catch(() => ({ workspaces: [] })),
      ]);
      const mergedInto = mergedList.workspaces.find((w) => w.workspace_id === id)?.merged_into;
      const flows = flowList.flows;
      const { ids, truncated } = flowsToDetail(flows);
      const details = await Promise.all(
        ids.map((f) =>
          api
            .flow(f)
            .then((d) => [f, d.stories] as const)
            .catch(() => null),
        ),
      );
      return {
        info: wsList.workspaces.find((w) => w.workspace_id === id) ?? null,
        flows,
        stories: Object.fromEntries(details.filter((d) => d !== null)),
        truncated,
        ...(mergedInto ? { mergedInto } : {}),
      };
    })()
      .then((data) => live && setState({ kind: 'ready', data }))
      .catch((err) => {
        if (live)
          setState({
            kind: 'error',
            message: err instanceof ApiError ? err.message : 'Error de red',
          });
      });
    return () => {
      live = false;
    };
  }, [id, tick]);

  return (
    <Page title={name} docTitle="Resumen" sub={`Resumen del ${labels.workspace.singular}`}>
      <SummaryView
        state={state}
        labels={labels}
        base={`/workspaces/${id}`}
        onRetry={() => setTick((t) => t + 1)}
      />
    </Page>
  );
}
