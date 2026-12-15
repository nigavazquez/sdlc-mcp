import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, ApiError, type Labels } from '../api';
import { Page } from '../shell/Page';
import { Card, EmptyState, ErrorState, Loading, Table, Td } from '../ui';
import { approvalArtifact, cyclePhase, gateEvent, metricsInitiative } from '../copy';
import './metrics.css';
import { useWorkspace } from '../shell/workspace';
import {
  barPct,
  filtersFromParams,
  formatDuration,
  initiativeOptions,
  isEmptyMetrics,
  metricsErrorCopy,
  metricsPath,
  needsOptionsQuery,
  paramsWithFilters,
  PERIOD_DAYS,
  ratio,
  type WorkspaceMetrics,
} from '../metrics';

function Bar({ value, max, alt }: { value: number; max: number; alt?: boolean }) {
  return <span className={alt ? 'bar alt' : 'bar'} style={{ width: `${barPct(value, max)}%` }} />;
}

function Stat({ value, label }: { value: string; label: string }) {
  return (
    <div className="card stat">
      <b>{value}</b>
      <span>{label}</span>
    </div>
  );
}

function Section({
  title,
  intro,
  head,
  empty,
  cols,
  children,
}: {
  title: string;
  intro?: string;
  head: string[];
  empty: string;
  cols: number;
  children: ReactNode[];
}) {
  return (
    <Card title={title}>
      {intro && <p className="muted metrics-intro">{intro}</p>}
      {children.length === 0 ? (
        <p className="muted">
          {empty}
        </p>
      ) : (
        <Table head={head}>{children}</Table>
      )}
    </Card>
  );
}

/** Ruta: /workspaces/:id/metrics (filtros en ?days= y ?initiative=). */
export function Metrics({ labels }: { labels: Labels }) {
  const { id } = useWorkspace();
  return (
    <Page
      title="Métricas"
      section="Métricas"
      sub={`Cómo viene el trabajo del ${labels.workspace.singular}: cuánto tarda cada fase, cuánto se retrabaja y qué frena el gate.`}
    >
      {/* key: al cambiar de workspace se remonta y se resetean opciones y ref (HashRouter no remonta). */}
      <MetricsTab key={id} workspaceId={id} wsLabel={labels.workspace.singular} />
    </Page>
  );
}

function MetricsTab({ workspaceId, wsLabel }: { workspaceId: string; wsLabel: string }) {
  const [params, setParams] = useSearchParams();
  const filters = filtersFromParams(params);
  const [data, setData] = useState<WorkspaceMetrics | null>(null);
  const [options, setOptions] = useState<string[]>([]);
  const [error, setError] = useState<{ disabled: boolean; text: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  // Las opciones sin filtro se piden una sola vez, aunque el workspace no tenga fases.
  const optionsRequested = useRef(false);

  useEffect(() => {
    let live = true;
    setLoading(true);
    // Si se entra con ?initiative=, las opciones salen de una consulta aparte sin ese filtro.
    if (needsOptionsQuery(filters.initiative, optionsRequested.current)) {
      optionsRequested.current = true;
      api
        .metrics(metricsPath(workspaceId, { ...filters, initiative: '' }))
        .then((m) => live && setOptions(initiativeOptions(m, '')))
        .catch(() => undefined);
    }
    api
      .metrics(metricsPath(workspaceId, filters))
      .then((m) => {
        if (!live) return;
        setData(m);
        setError(null);
        // Las opciones salen de la respuesta sin filtrar, así no se pierden al elegir una.
        if (!filters.initiative) {
          optionsRequested.current = true;
          setOptions(initiativeOptions(m, ''));
        }
      })
      .catch((err) => {
        if (!live) return;
        setData(null);
        setError(
          metricsErrorCopy(
            err instanceof ApiError ? err.status : undefined,
            err instanceof Error ? err.message : 'error',
          ),
        );
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId, filters.days, filters.initiative, attempt]);

  const update = (patch: Partial<typeof filters>) =>
    setParams(paramsWithFilters(params, { ...filters, ...patch }), { replace: true });
  const choices = Array.from(
    new Set([...options, ...(filters.initiative ? [filters.initiative] : [])]),
  ).sort();

  return (
    <>
      <div className="filters">
        <label>
          Período{' '}
          <select
            value={filters.days}
            onChange={(e) => update({ days: Number(e.target.value) })}
            disabled={error?.disabled}
          >
            {PERIOD_DAYS.map((d) => (
              <option key={d} value={d}>
                Últimos {d} días
              </option>
            ))}
          </select>
        </label>
        <label>
          Tipo de iniciativa{' '}
          <select
            value={filters.initiative}
            onChange={(e) => update({ initiative: e.target.value })}
            disabled={error?.disabled}
          >
            <option value="">Todos</option>
            {choices.map((o) => (
              <option key={o} value={o}>
                {metricsInitiative(o).label}
              </option>
            ))}
          </select>
        </label>
        {data && (
          <span className="muted">
            {data.period.from} a {data.period.to}
          </span>
        )}
      </div>
      {loading && <Loading />}
      {error && !loading && (
        <ErrorState title={error.text} onRetry={error.disabled ? undefined : () => setAttempt((n) => n + 1)}>
          <p className="muted">
            {error.disabled
              ? 'Pedile a quien administra el servidor que active ADMIN_METRICS_ENABLED.'
              : 'Reintentá en un momento; si sigue igual, revisá que el servidor esté arriba.'}
          </p>
        </ErrorState>
      )}
      {data && <MetricsTables m={data} empty={isEmptyMetrics(data)} wsLabel={wsLabel} />}
    </>
  );
}

export function MetricsTables({
  m,
  empty,
  wsLabel,
}: {
  m: WorkspaceMetrics;
  empty: boolean;
  wsLabel: string;
}) {
  const noFlows = `Sin flows en el período para este ${wsLabel}.`;
  // La fila "total" dura mucho más que cada fase: va sin barra para no aplastar las demás.
  const phaseMax = Math.max(0, ...m.phases.filter((p) => p.phase !== 'total').map((p) => p.p90_s));
  const apprMax = Math.max(0, ...m.approvals.map((a) => a.p90_s));
  const gateMax = Math.max(
    0,
    ...m.gate.by_repo.map(
      (r) => r.commit_allowed + r.commit_blocked + r.edit_blocked + r.protected_blocked,
    ),
  );
  // Con más de un tipo de iniciativa no hay un único "total": se muestra "—".
  const totals = m.phases.filter((p) => p.phase === 'total');
  const total = totals.length === 1 ? totals[0] : undefined;
  const blocked = m.gate.by_repo.reduce((n, r) => n + r.commit_blocked, 0);
  return (
    <>
      {empty && (
        <EmptyState title="Todavía no hay flows en este período">
          <p className="muted">
            Probá con un período más largo o sacá el filtro de tipo de iniciativa. Las métricas
            aparecen cuando se inicia el primer flow del {wsLabel}.
          </p>
        </EmptyState>
      )}
      <div className="grid metrics-stats">
        <Stat
          value={String(m.flows.merged)}
          label={`${m.flows.merged === 1 ? 'flow mergeado' : 'flows mergeados'}: terminaron y su código llegó a la rama principal`}
        />
        <Stat
          value={total && total.n > 0 ? formatDuration(total.p50_s) : '—'}
          label={
            total
              ? `tiempo típico de un flow (${metricsInitiative(total.initiative_type).label.toLowerCase()}), de que arranca a que termina`
              : 'tiempo típico de un flow: con más de un tipo de iniciativa, mirá el total de cada uno abajo'
          }
        />
        <Stat
          value={ratio(m.first_pass.qa.passed, m.first_pass.qa.stories)}
          label="historias que pasaron QA sin volver a desarrollo"
        />
        <Stat
          value={String(blocked)}
          label={`${blocked === 1 ? 'commit frenado' : 'commits frenados'} por el gate: sin historia reclamada`}
        />
      </div>

      <Card title="Flows">
        {empty && <p className="muted">{noFlows}</p>}
        <p className="muted metrics-intro">Cuántos flows se movieron en el período y cómo están hoy.</p>
        <p>
          <span className="tag">iniciados {m.flows.started}</span>{' '}
          <span className="tag">mergeados {m.flows.merged}</span>{' '}
          <span className="tag">abiertos {m.flows.open}</span>{' '}
          <span className="tag">abortados {m.flows.aborted}</span>
        </p>
      </Card>

      <Card title="Tiempo por fase">
        <p className="muted metrics-intro">
          Cada barra clara es el p90 (9 de cada 10 tardan menos que eso) y la oscura es la mediana.
        </p>
        {m.phases.length === 0 ? (
          <p className="muted">{empty ? noFlows : 'Sin fases cerradas en el período.'}</p>
        ) : (
          <ul className="phase-bars">
            {m.phases.map((p) => {
              const isTotal = p.phase === 'total';
              const c = cyclePhase(p.phase);
              return (
                <li key={`${p.phase}-${p.initiative_type}`}>
                  <div className="phase-head">
                    <span>
                      <strong>{c.label}</strong>{' '}
                      <span className="tag">{metricsInitiative(p.initiative_type).label}</span>
                    </span>
                    <span className="muted">
                      mediana {formatDuration(p.p50_s)} · p90 {formatDuration(p.p90_s)} · {p.n}{' '}
                      {p.n === 1 ? 'caso' : 'casos'}
                    </span>
                  </div>
                  {!isTotal && (
                    <div className="phase-track">
                      <Bar value={p.p90_s} max={phaseMax} alt />
                      <Bar value={p.p50_s} max={phaseMax} />
                    </div>
                  )}
                  <small className="muted">{c.hint}</small>
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      <Section
        title="Esperas de aprobación"
        intro="Cuánto pasa entre que se pide una aprobación y alguien la da."
        head={['Artefacto', 'Pedidas', 'Otorgadas', 'Invalidadas', 'Mediana', 'p90', '']}
        cols={7}
        empty={empty ? noFlows : 'Sin aprobaciones en el período.'}
      >
        {m.approvals.map((a) => (
          <tr key={a.artifact}>
            <Td label="Artefacto">{approvalArtifact(a.artifact).label}</Td>
            <Td label="Pedidas">{a.requested}</Td>
            <Td label="Otorgadas">{a.granted}</Td>
            <Td label="Invalidadas">{a.invalidated}</Td>
            <Td label="Mediana">{a.waits === 0 ? '—' : formatDuration(a.p50_s)}</Td>
            <Td label="p90">{a.waits === 0 ? '—' : formatDuration(a.p90_s)}</Td>
            <Td className="bar-cell">
              <Bar value={a.p90_s} max={apprMax} alt />
              <Bar value={a.p50_s} max={apprMax} />
            </Td>
          </tr>
        ))}
      </Section>

      <Card title="Primera pasada y retrabajo">
        {empty && <p className="muted">{noFlows}</p>}
        <p className="muted metrics-intro">
          Qué parte de las historias pasa QA y review sin volver atrás, y cuánto trabajo se repite.
        </p>
        <Table head={['Medida', 'Valor', '']}>
          <tr>
            <Td label="Medida">QA aprobado a la primera</Td>
            <Td label="Valor">{ratio(m.first_pass.qa.passed, m.first_pass.qa.stories)}</Td>
            <Td className="bar-cell">
              <Bar value={m.first_pass.qa.passed} max={m.first_pass.qa.stories} />
            </Td>
          </tr>
          <tr>
            <Td label="Medida">Review aprobado a la primera</Td>
            <Td label="Valor">
              {ratio(m.first_pass.review.approved, m.first_pass.review.stories)}
            </Td>
            <Td className="bar-cell">
              <Bar value={m.first_pass.review.approved} max={m.first_pass.review.stories} />
            </Td>
          </tr>
          <tr>
            <Td label="Medida">Rondas de QA falladas</Td>
            <Td label="Valor" colSpan={2}>
              {m.rework.qa_failed_rounds}
            </Td>
          </tr>
          <tr>
            <Td label="Medida">Cambios pedidos en review</Td>
            <Td label="Valor" colSpan={2}>
              {m.rework.changes_requested}
            </Td>
          </tr>
          <tr>
            <Td label="Medida">Historias descartadas</Td>
            <Td label="Valor" colSpan={2}>
              {m.rework.stories_discarded}
            </Td>
          </tr>
        </Table>
      </Card>

      <p className="muted">
        El gate, los bypass y los evals son de todo el {wsLabel}: no se filtran por tipo de
        iniciativa.
      </p>

      <Section
        title="Gate por repo"
        intro="Qué dejó pasar y qué frenó el gate en cada repo."
        head={[
          'Repo',
          gateEvent('commit.allowed').label,
          gateEvent('commit.blocked').label,
          gateEvent('edit.blocked').label,
          gateEvent('protected.blocked').label,
          `${gateEvent('release.allowed').label} / ${gateEvent('release.blocked').label}`,
          `${gateEvent('ref.allowed').label} / ${gateEvent('ref.blocked').label} / ${gateEvent('ref.unattended').label}`,
          gateEvent('audit.unrecorded').label,
          '',
        ]}
        cols={9}
        empty="Sin actividad del gate en el período."
      >
        {m.gate.by_repo.map((r) => (
          <tr key={r.repo}>
            <Td label="Repo">{r.repo}</Td>
            <Td label={gateEvent('commit.allowed').label}>{r.commit_allowed}</Td>
            <Td label={gateEvent('commit.blocked').label}>{r.commit_blocked}</Td>
            <Td label={gateEvent('edit.blocked').label}>{r.edit_blocked}</Td>
            <Td label={gateEvent('protected.blocked').label}>{r.protected_blocked}</Td>
            <Td label="Releases">
              {r.release_allowed} / {r.release_blocked}
            </Td>
            <Td label="Refs de git">
              {r.ref_allowed} / {r.ref_blocked} / {r.ref_unattended}
            </Td>
            <Td label={gateEvent('audit.unrecorded').label}>{r.audit_unrecorded}</Td>
            <Td className="bar-cell">
              <Bar
                value={r.commit_blocked + r.edit_blocked + r.protected_blocked}
                max={gateMax}
                alt
              />
              <Bar value={r.commit_allowed} max={gateMax} />
            </Td>
          </tr>
        ))}
      </Section>

      {m.gate.by_reason.length > 0 && (
        <Section
          title="Motivos de bloqueo"
          intro="El motivo es el texto que devolvió el gate, tal cual."
          head={['Motivo', 'Veces']}
          cols={2}
          empty=""
        >
          {m.gate.by_reason.map((r) => (
            <tr key={r.reason}>
              <Td label="Motivo">{r.reason}</Td>
              <Td label="Veces">{r.n}</Td>
            </tr>
          ))}
        </Section>
      )}

      <Section
        title={gateEvent('bypass.created').label}
        intro="Veces que una persona saltó el gate a propósito."
        head={['Quién', 'Motivo', 'Cuándo']}
        cols={3}
        empty="Sin bypass en el período."
      >
        {m.gate.bypasses.map((b, i) => (
          <tr key={i}>
            <Td label="Quién">{b.user}</Td>
            <Td label="Motivo">{b.reason}</Td>
            <Td label="Cuándo">{new Date(b.created_at).toLocaleString()}</Td>
          </tr>
        ))}
      </Section>

      <Section
        title="Evals"
        intro="Corridas que miden si el catálogo de prompts hace lo esperado."
        head={['Catálogo', 'Destino', 'Corridas', 'Última tasa de acierto', 'Última corrida']}
        cols={5}
        empty="Sin corridas de evals en el período."
      >
        {m.evals.map((e) => (
          <tr key={`${e.catalog_version}/${e.target}`}>
            <Td label="Catálogo">{e.catalog_version}</Td>
            <Td label="Destino">{e.target}</Td>
            <Td label="Corridas">{e.runs}</Td>
            <Td label="Última tasa de acierto">{Math.round(e.last_pass_rate * 100)}%</Td>
            <Td label="Última corrida">{new Date(e.last_run_at).toLocaleString()}</Td>
          </tr>
        ))}
      </Section>
    </>
  );
}
