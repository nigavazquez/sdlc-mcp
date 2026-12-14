import { useEffect, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, ApiError, type Labels } from '../api';
import { Page } from '../shell/Page';
import { useWorkspace } from '../shell/workspace';
import {
  barPct,
  filtersFromParams,
  formatDuration,
  initiativeOptions,
  isEmptyMetrics,
  metricsErrorCopy,
  metricsPath,
  paramsWithFilters,
  PERIOD_DAYS,
  ratio,
  type WorkspaceMetrics,
} from '../metrics';

function Bar({ value, max, alt }: { value: number; max: number; alt?: boolean }) {
  return <span className={alt ? 'bar alt' : 'bar'} style={{ width: `${barPct(value, max)}%` }} />;
}

function Section({
  title,
  head,
  empty,
  cols,
  children,
}: {
  title: string;
  head: string[];
  empty: string;
  cols: number;
  children: ReactNode[];
}) {
  return (
    <div className="card">
      <h2>{title}</h2>
      <table className="table">
        <thead>
          <tr>
            {head.map((h, i) => (
              <th key={i} className={h === '' ? 'bar-cell' : ''}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {children}
          {children.length === 0 && (
            <tr>
              <td colSpan={cols} className="muted">
                {empty}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

/** Ruta: /workspaces/:id/metrics (filtros en ?days= y ?initiative=). */
export function Metrics({ labels }: { labels: Labels }) {
  const { id } = useWorkspace();
  return (
    <Page title="Métricas" section="Métricas">
      <MetricsTab workspaceId={id} wsLabel={labels.workspace.singular} />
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

  useEffect(() => {
    let live = true;
    setLoading(true);
    // Si se entra con ?initiative=, las opciones salen de una consulta aparte sin ese filtro.
    if (filters.initiative && options.length === 0) {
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
        if (!filters.initiative) setOptions(initiativeOptions(m, ''));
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
  }, [workspaceId, filters.days, filters.initiative]);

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
              <option key={o}>{o}</option>
            ))}
          </select>
        </label>
        {data && (
          <span className="muted">
            {data.period.from} a {data.period.to}
          </span>
        )}
      </div>
      {loading && <p className="muted">Cargando…</p>}
      {error && !loading && (
        <div className="card">
          <p className={error.disabled ? 'muted' : 'error'}>{error.text}</p>
        </div>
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
  // La fila "total" dura mucho más que cada fase: se escala aparte para no aplastar las demás.
  const phaseMax = Math.max(0, ...m.phases.filter((p) => p.phase !== 'total').map((p) => p.p90_s));
  const totalMax = Math.max(0, ...m.phases.filter((p) => p.phase === 'total').map((p) => p.p90_s));
  const apprMax = Math.max(0, ...m.approvals.map((a) => a.p90_s));
  const gateMax = Math.max(
    0,
    ...m.gate.by_repo.map(
      (r) => r.commit_allowed + r.commit_blocked + r.edit_blocked + r.protected_blocked,
    ),
  );
  return (
    <>
      <div className="card">
        <h2>Flows</h2>
        {empty && <p className="muted">{noFlows}</p>}
        <p>
          <span className="badge">iniciados {m.flows.started}</span>{' '}
          <span className="badge">mergeados {m.flows.merged}</span>{' '}
          <span className="badge">abiertos {m.flows.open}</span>{' '}
          <span className="badge">abortados {m.flows.aborted}</span>
        </p>
      </div>

      <Section
        title="Tiempo por fase"
        head={['Fase', 'Iniciativa', 'n', 'Mediana', 'p90', '']}
        cols={6}
        empty={empty ? noFlows : 'Sin fases cerradas en el período.'}
      >
        {m.phases.map((p) => (
          <tr key={`${p.phase}-${p.initiative_type}`}>
            <td>{p.phase}</td>
            <td>
              <span className="badge">{p.initiative_type}</span>
            </td>
            <td>{p.n}</td>
            <td>{formatDuration(p.p50_s)}</td>
            <td>{formatDuration(p.p90_s)}</td>
            <td className="bar-cell">
              <Bar value={p.p90_s} max={p.phase === 'total' ? totalMax : phaseMax} alt />
              <Bar value={p.p50_s} max={p.phase === 'total' ? totalMax : phaseMax} />
            </td>
          </tr>
        ))}
      </Section>

      <Section
        title="Esperas de aprobación"
        head={['Artefacto', 'Pedidas', 'Otorgadas', 'Invalidadas', 'Mediana', 'p90', '']}
        cols={7}
        empty={empty ? noFlows : 'Sin aprobaciones en el período.'}
      >
        {m.approvals.map((a) => (
          <tr key={a.artifact}>
            <td>{a.artifact}</td>
            <td>{a.requested}</td>
            <td>{a.granted}</td>
            <td>{a.invalidated}</td>
            <td>{a.waits === 0 ? '—' : formatDuration(a.p50_s)}</td>
            <td>{a.waits === 0 ? '—' : formatDuration(a.p90_s)}</td>
            <td className="bar-cell">
              <Bar value={a.p90_s} max={apprMax} alt />
              <Bar value={a.p50_s} max={apprMax} />
            </td>
          </tr>
        ))}
      </Section>

      <div className="card">
        <h2>Primera pasada y retrabajo</h2>
        {empty && <p className="muted">{noFlows}</p>}
        <table className="table">
          <tbody>
            <tr>
              <th>QA aprobado a la primera</th>
              <td>{ratio(m.first_pass.qa.passed, m.first_pass.qa.stories)}</td>
              <td className="bar-cell">
                <Bar value={m.first_pass.qa.passed} max={m.first_pass.qa.stories} />
              </td>
            </tr>
            <tr>
              <th>Review aprobado a la primera</th>
              <td>{ratio(m.first_pass.review.approved, m.first_pass.review.stories)}</td>
              <td className="bar-cell">
                <Bar value={m.first_pass.review.approved} max={m.first_pass.review.stories} />
              </td>
            </tr>
            <tr>
              <th>Rondas de QA falladas</th>
              <td colSpan={2}>{m.rework.qa_failed_rounds}</td>
            </tr>
            <tr>
              <th>Cambios pedidos en review</th>
              <td colSpan={2}>{m.rework.changes_requested}</td>
            </tr>
            <tr>
              <th>Historias descartadas</th>
              <td colSpan={2}>{m.rework.stories_discarded}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <p className="muted">
        El gate, los bypass y los evals son de todo el workspace: no se filtran por tipo de
        iniciativa.
      </p>

      <Section
        title="Gate por repo"
        head={[
          'Repo',
          'Commits ok',
          'Commits bloqueados',
          'Ediciones bloqueadas',
          'Protegidos',
          'Releases ok / bloq.',
          '',
        ]}
        cols={7}
        empty="Sin actividad del gate en el período."
      >
        {m.gate.by_repo.map((r) => (
          <tr key={r.repo}>
            <td>{r.repo}</td>
            <td>{r.commit_allowed}</td>
            <td>{r.commit_blocked}</td>
            <td>{r.edit_blocked}</td>
            <td>{r.protected_blocked}</td>
            <td>
              {r.release_allowed} / {r.release_blocked}
            </td>
            <td className="bar-cell">
              <Bar
                value={r.commit_blocked + r.edit_blocked + r.protected_blocked}
                max={gateMax}
                alt
              />
              <Bar value={r.commit_allowed} max={gateMax} />
            </td>
          </tr>
        ))}
      </Section>

      {m.gate.by_reason.length > 0 && (
        <Section title="Motivos de bloqueo" head={['Motivo', 'Veces']} cols={2} empty="">
          {m.gate.by_reason.map((r) => (
            <tr key={r.reason}>
              <td>{r.reason}</td>
              <td>{r.n}</td>
            </tr>
          ))}
        </Section>
      )}

      <Section
        title="Bypass"
        head={['Quién', 'Motivo', 'Cuándo']}
        cols={3}
        empty="Sin bypass en el período."
      >
        {m.gate.bypasses.map((b, i) => (
          <tr key={i}>
            <td>{b.user}</td>
            <td>{b.reason}</td>
            <td>{new Date(b.created_at).toLocaleString()}</td>
          </tr>
        ))}
      </Section>

      <Section
        title="Evals"
        head={['Catálogo', 'Destino', 'Corridas', 'Última tasa de acierto', 'Última corrida']}
        cols={5}
        empty="Sin corridas de evals en el período."
      >
        {m.evals.map((e) => (
          <tr key={`${e.catalog_version}/${e.target}`}>
            <td>{e.catalog_version}</td>
            <td>{e.target}</td>
            <td>{e.runs}</td>
            <td>{Math.round(e.last_pass_rate * 100)}%</td>
            <td>{new Date(e.last_run_at).toLocaleString()}</td>
          </tr>
        ))}
      </Section>
    </>
  );
}
