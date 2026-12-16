import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { Page } from '../shell/Page';
import { api, ApiError, cap, type FlowDetail as FlowDetailData, type Labels } from '../api';
import { describeEvent, flowStatus, initiative, nextStep, phase, storyStatus } from '../copy';
import { flowSteps, refUrl, safeHttpUrl, STEP_PHASES } from '../flow-steps';
import { Card, ErrorState, Loading, Notice, Table, Tag, Td, type TagTone } from '../ui';
import './flow-detail.css';

const STATUS_TONE: Record<string, TagTone> = {
  aborted: 'bad',
  merged: 'ok',
  impl_in_review: 'accent',
};
const STORY_TONE: Record<string, TagTone> = {
  merged: 'ok',
  qa_passed: 'ok',
  in_progress: 'accent',
  claimed: 'accent',
  in_review: 'warn',
  blocked: 'bad',
};

const when = (ts: string): string => {
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? ts : d.toLocaleString();
};

/** Vista pura (sin hooks de datos) para poder renderizarla en tests. */
export function FlowDetailView({
  data,
  labels,
  workspaceName,
}: {
  data: FlowDetailData;
  labels: Labels;
  workspaceName?: string;
}) {
  const { flow, stories, events } = data;
  const wsId =
    typeof flow.project === 'string' && flow.project
      ? flow.project
      : typeof flow.workspace_id === 'string'
        ? flow.workspace_id
        : (String(flow.flow_id).split(':')[1] ?? '');
  const aborted = flow.status === 'aborted';
  const mergedFrom = typeof flow.merged_from === 'string' && flow.merged_from ? flow.merged_from : null;
  const steps = flowSteps(flow.current_phase, flow.status);
  const st = flowStatus(flow.status);
  const init = flow.initiative_type != null ? initiative(String(flow.initiative_type)) : null;
  const prd = refUrl(flow.prd_ref);
  const rfc = refUrl(flow.rfc_ref);
  const showComponent = new Set(stories.map((s) => s.component).filter(Boolean)).size > 1;
  const ordered = [...events].sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0));

  return (
    <Page
      title={String(flow.title)}
      workspace={wsId ? { id: wsId, name: workspaceName || wsId } : null}
      trail={wsId ? [{ label: cap(labels.flow.plural), to: `/workspaces/${wsId}/flows` }] : []}
      sub={
        <>
          {init && <Tag>{init.label}</Tag>}{' '}
          <Tag tone={STATUS_TONE[flow.status] ?? 'neutral'}>{st.label}</Tag>{' '}
          <span className="flow-id">{flow.flow_id}</span>
        </>
      }
    >
      {mergedFrom && (
        <Notice title={`Historial de ${mergedFrom}`}>
          Este {labels.flow.singular} viene de {mergedFrom}, que se unió a {workspaceName || wsId || `otro ${labels.workspace.singular}`}. Se puede
          ver, no se modifica.
        </Notice>
      )}
      {aborted && (
        <Notice tone="bad" title="Flow cancelado">
          Este flow se abandonó y no sigue.
        </Notice>
      )}
      <Card title="Recorrido">
        <ol className="flow-steps">
          {STEP_PHASES.map((p, i) => (
            <li
              key={p}
              className={`flow-step flow-step--${steps[i]}`}
              aria-current={steps[i] === 'current' ? 'step' : undefined}
              title={phase(p).hint}
            >
              <i />
              {phase(p).label}
            </li>
          ))}
        </ol>
        <div className="flow-next">
          <strong>Qué falta:</strong> {nextStep(flow, stories)}
        </div>
        {(prd || rfc) && (
          <div className="flow-links">
            {prd && (
              <a href={prd} target="_blank" rel="noreferrer">
                PRD
              </a>
            )}
            {rfc && (
              <a href={rfc} target="_blank" rel="noreferrer">
                RFC
              </a>
            )}
          </div>
        )}
      </Card>

      <Card title={cap(labels.story.plural)}>
        {stories.length === 0 ? (
          <p className="muted">Todavía no hay {labels.story.plural}.</p>
        ) : (
          <Table head={['Historia', 'Estado', ...(showComponent ? ['Componente'] : []), 'PR', ...(mergedFrom ? ['Issue original'] : [])]}>
            {stories.map((s) => {
              const pr = safeHttpUrl(s.pr_url);
              const issue = safeHttpUrl(s.external_url);
              return (
                <tr key={s.story_id}>
                  <Td label="Historia">{s.title}</Td>
                  <Td label="Estado">
                    <Tag tone={STORY_TONE[s.status] ?? 'neutral'}>{storyStatus(s.status).label}</Tag>
                  </Td>
                  {showComponent && (
                    <Td label="Componente">{s.component ?? <span className="muted">—</span>}</Td>
                  )}
                  <Td label="PR">
                    {pr ? (
                      <a href={pr} target="_blank" rel="noreferrer">
                        Ver PR
                      </a>
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </Td>
                  {mergedFrom && (
                    <Td label="Issue original">
                      {issue ? (
                        <a href={issue} target="_blank" rel="noreferrer">
                          Ver issue
                        </a>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </Td>
                  )}
                </tr>
              );
            })}
          </Table>
        )}
      </Card>

      <Card title="Qué pasó">
        {ordered.length === 0 ? (
          <p className="muted">Todavía no pasó nada.</p>
        ) : (
          <ul className="flow-events">
            {ordered.map((e, i) => (
              <li key={i}>
                <time dateTime={e.ts}>{when(e.ts)}</time>
                <div>
                  {describeEvent(e)}
                  <details>
                    <summary>Detalle técnico</summary>
                    <pre>{JSON.stringify({ type: e.type, actor: e.actor, ...e.payload }, null, 2)}</pre>
                  </details>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </Page>
  );
}

export function FlowDetail({ labels }: { labels: Labels }) {
  const { flowId } = useParams<{ flowId: string }>();
  const [data, setData] = useState<FlowDetailData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [wsName, setWsName] = useState<string | undefined>();

  useEffect(() => {
    if (!flowId) return;
    let live = true;
    setData(null);
    setError(null);
    api
      .flow(flowId)
      .then((d) => {
        if (!live) return;
        setData(d);
        const project = typeof d.flow.project === 'string' ? d.flow.project : null;
        if (project)
          api
            .workspaces()
            .then((r) => {
              if (live) setWsName(r.workspaces.find((w) => w.workspace_id === project)?.name);
            })
            .catch(() => undefined);
      })
      .catch((err) => {
        if (live) setError(err instanceof ApiError ? err.message : 'No se pudo cargar el flow.');
      });
    return () => {
      live = false;
    };
  }, [flowId]);

  if (error)
    return (
      <Page title="Flow">
        <ErrorState>{error}</ErrorState>
      </Page>
    );
  if (!data)
    return (
      <Page title="Flow">
        <Loading />
      </Page>
    );
  return <FlowDetailView data={data} labels={labels} workspaceName={wsName} />;
}
