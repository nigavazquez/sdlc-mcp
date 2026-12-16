import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError, cap, type FlowSummary, type Labels } from '../api';
import { flowStatus, initiative, phase } from '../copy';
import { Page } from '../shell/Page';
import { useWorkspace } from '../shell/workspace';
import { Button, Card, EmptyState, ErrorState, Loading, Table, Tag, Td } from '../ui';
import { FILTERS, isActive, matchesFilter, sortFlows, type FlowFilter } from './workspaces-view';
import './workspaces.css';

export type FlowsState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; flows: FlowSummary[] };

export function StatusTag({ status }: { status: string }) {
  const c = flowStatus(status);
  const tone = status === 'merged' ? 'ok' : status === 'aborted' ? 'neutral' : 'accent';
  return (
    <span title={c.hint}>
      <Tag tone={tone}>{c.label}</Tag>
    </span>
  );
}

export function FlowsView({
  state,
  labels,
  filter,
  onFilter,
  onRetry,
}: {
  state: FlowsState;
  labels: Labels;
  filter: FlowFilter;
  onFilter: (f: FlowFilter) => void;
  onRetry: () => void;
}) {
  if (state.kind === 'loading') return <Loading>Cargando {labels.flow.plural}…</Loading>;
  if (state.kind === 'error')
    return (
      <ErrorState title={`No se pudieron cargar los ${labels.flow.plural}`} onRetry={onRetry}>
        <p>{state.message}. Reintentá; si sigue igual, revisá que la sesión no haya vencido.</p>
      </ErrorState>
    );
  const shown = sortFlows(state.flows).filter((f) => matchesFilter(f, filter));
  const emptyText: Record<FlowFilter, string> = {
    active: `No hay ${labels.flow.plural} activos. Se crean con start_flow desde Claude Code.`,
    done: `Todavía no terminó ningún ${labels.flow.singular}.`,
    aborted: `No se canceló ningún ${labels.flow.singular}.`,
  };
  return (
    <Card>
      <div className="ws-filter" role="group" aria-label="Filtrar por estado">
        {FILTERS.map((f) => (
          <Button key={f.id} aria-pressed={filter === f.id} onClick={() => onFilter(f.id)}>
            {f.label}
          </Button>
        ))}
      </div>
      {shown.length === 0 ? (
        <EmptyState title={`Sin ${labels.flow.plural} en este filtro`}>
          <p>{emptyText[filter]}</p>
        </EmptyState>
      ) : (
        <Table head={['Título', 'Tipo', 'Estado', 'Fase', 'Actualizado']}>
          {shown.map((f) => (
            <tr key={f.flow_id}>
              <Td label="Título">
                <Link to={`/flows/${f.flow_id}`}>{f.title}</Link>
                {f.merged_from && (
                  <span className="ws-archived">
                    <Tag>Historial de {f.merged_from}</Tag>
                  </span>
                )}
              </Td>
              <Td label="Tipo">
                {f.initiative_type ? (
                  initiative(f.initiative_type).label
                ) : (
                  <span className="muted">—</span>
                )}
              </Td>
              <Td label="Estado">
                <StatusTag status={f.status} />
              </Td>
              <Td label="Fase">{phase(f.current_phase).label}</Td>
              <Td label="Actualizado">{new Date(f.updated_at).toLocaleString()}</Td>
            </tr>
          ))}
        </Table>
      )}
    </Card>
  );
}

/** Ruta: /workspaces/:id/flows */
export function WorkspaceFlows({ labels }: { labels: Labels }) {
  const { id } = useWorkspace();
  const [state, setState] = useState<FlowsState>({ kind: 'loading' });
  const [filter, setFilter] = useState<FlowFilter>('active');
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let live = true;
    setState({ kind: 'loading' });
    api
      .flows(id)
      .then((r) => {
        if (!live) return;
        setState({ kind: 'ready', flows: r.flows });
        // Sin activos, arrancar en el primer grupo con datos.
        if (r.flows.length > 0 && !r.flows.some(isActive))
          setFilter(r.flows.some((f) => f.status === 'merged') ? 'done' : 'aborted');
      })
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
    <Page title={cap(labels.flow.plural)} section={cap(labels.flow.plural)}>
      <FlowsView
        state={state}
        labels={labels}
        filter={filter}
        onFilter={setFilter}
        onRetry={() => setTick((t) => t + 1)}
      />
    </Page>
  );
}
