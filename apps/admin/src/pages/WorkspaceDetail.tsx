import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { MetricsTab } from './MetricsTab';
import { api, ApiError, cap, ROLE_IDS, type FlowSummary, type IntegrationRef, type IntegrationRow, type MemberRecord, type Labels } from '../api';
import {
  addDocDraft,
  buildDocStore,
  buildIntegrationConfig,
  CREATION_VALUES,
  docFormFrom,
  docStoreBadges,
  FLOW_ORIGINS,
  FUNCTIONAL_QA_VALUES,
  issuesAt,
  normalizeIssues,
  processCopy,
  processFormFrom,
  remapDocIssues,
  removeDocDraft,
  setPrimaryDoc,
  toggleOrigin,
  unplacedIssues,
  type DocFormState,
  type ProcessValue,
  type ServerIssue,
} from '../process';
import { selfSignoffOf, selfSignoffCopy, toggleSelfSignoff } from '../self-signoff';

type Tab = 'integration' | 'members' | 'flows' | 'metrics';
const TABS: Tab[] = ['integration', 'members', 'flows', 'metrics'];

export function WorkspaceDetail({ labels }: { labels: Labels }) {
  const { id } = useParams<{ id: string }>();
  const [params, setParams] = useSearchParams();
  const tab: Tab = TABS.find((t) => t === params.get('tab')) ?? 'integration';
  const setTab = (t: Tab) =>
    setParams(
      (p) => {
        const next = new URLSearchParams();
        if (t !== 'integration') next.set('tab', t);
        // Los filtros de métricas sólo viven en su tab.
        if (t === 'metrics') for (const k of ['days', 'initiative']) if (p.get(k)) next.set(k, p.get(k) as string);
        return next;
      },
      { replace: true },
    );
  if (!id) return null;
  return (
    <>
      <h1>
        {cap(labels.workspace.singular)} <code>{id}</code>
      </h1>
      <SelfSignoffCard workspaceId={id} wsLabel={labels.workspace.singular} wsPlural={labels.workspace.plural} storyLabel={labels.story.singular} />
      <div className="tabs">
        <button className={tab === 'integration' ? 'active' : ''} onClick={() => setTab('integration')}>
          Integración
        </button>
        <button className={tab === 'members' ? 'active' : ''} onClick={() => setTab('members')}>
          Miembros
        </button>
        <button className={tab === 'flows' ? 'active' : ''} onClick={() => setTab('flows')}>
          {cap(labels.flow.plural)}
        </button>
        <button className={tab === 'metrics' ? 'active' : ''} onClick={() => setTab('metrics')}>
          Métricas
        </button>
      </div>
      {tab === 'integration' && <IntegrationTab workspaceId={id} wsLabel={labels.workspace.singular} flowLabel={labels.flow} />}
      {tab === 'members' && <MembersTab workspaceId={id} wsLabel={labels.workspace.singular} />}
      {tab === 'flows' && <FlowsTab workspaceId={id} wsLabel={labels.workspace.singular} flowPlural={labels.flow.plural} />}
      {tab === 'metrics' && <MetricsTab workspaceId={id} wsLabel={labels.workspace.singular} />}
    </>
  );
}

function SelfSignoffCard({
  workspaceId,
  wsLabel,
  wsPlural,
  storyLabel,
}: {
  workspaceId: string;
  wsLabel: string;
  wsPlural: string;
  storyLabel: string;
}) {
  const [value, setValue] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .workspaces()
      .then((r) => {
        const ws = r.workspaces.find((w) => w.workspace_id === workspaceId);
        if (ws) setValue(selfSignoffOf(ws));
        else setError(`${wsLabel} no encontrado`);
      })
      .catch((err) => setError(err instanceof ApiError ? err.message : 'error'));
  }, [workspaceId, wsLabel]);

  const change = async (next: boolean) => {
    if (value === null) return;
    setError(null);
    setSaving(true);
    const out = await toggleSelfSignoff(value, next, (v) => api.putSettings(workspaceId, { self_signoff: v }), setValue);
    setSaving(false);
    if (out.error) setError(`No se pudo guardar: ${out.error}`);
  };

  return (
    <div className="card">
      <h2>QA y review propios</h2>
      <label>
        <input
          type="checkbox"
          checked={value ?? false}
          disabled={value === null || saving}
          onChange={(e) => change(e.target.checked)}
        />{' '}
        {selfSignoffCopy(storyLabel).checkbox}
      </label>
      <p className="muted">
        Apagalo en los {wsPlural} con equipo: ahí el QA y el review los tiene que firmar otra persona.
      </p>
      {error && <p className="error">{error}</p>}
    </div>
  );
}

const INTEGRATION_PLACEHOLDER = JSON.stringify(
  {
    task_system: { kind: 'azure-devops', secret_ref: 'aws-sm://ado-pat#pat', settings: { org: 'acme', project: 'Demo' } },
    pr_provider: { kind: 'github', secret_ref: 'aws-sm://gh-token', settings: {} },
  },
  null,
  2,
);

function IntegrationTab({ workspaceId, wsLabel, flowLabel }: { workspaceId: string; wsLabel: string; flowLabel: Labels['flow'] }) {
  const [row, setRow] = useState<IntegrationRow | null>(null);
  const [json, setJson] = useState('');
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(() => {
    api
      .integration(workspaceId)
      .then((r) => setRow(r.integration))
      .catch((err) => setError(err instanceof ApiError ? err.message : 'error'));
  }, [workspaceId]);

  useEffect(reload, [reload]);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    let config: unknown;
    try {
      config = JSON.parse(json);
    } catch {
      setError('JSON inválido');
      return;
    }
    try {
      await api.putIntegration(workspaceId, config);
      setJson('');
      reload();
    } catch (err) {
      setError(errorText(err));
    }
  };

  const remove = async () => {
    if (!window.confirm(`¿Borrar la integración del workspace "${workspaceId}"?`)) return;
    await api.deleteIntegration(workspaceId);
    reload();
  };

  const describe = (r: IntegrationRow) =>
    (['task_system', 'doc_store', 'pr_provider'] as const)
      .filter((k) => r.config[k])
      .flatMap((k) =>
        k === 'doc_store'
          ? docStoreBadges(r.config.doc_store).map((d, i) => (
              <div key={`${k}-${i}`}>
                <span className="badge">{k}</span> {d.kind}
                {d.primary && docStoreBadges(r.config.doc_store).length > 1 && <span className="muted"> · principal</span>}
                {d.secret_ref && <span className="muted"> · {d.secret_ref}</span>}
              </div>
            ))
          : [
              <div key={k}>
                <span className="badge">{k}</span> {(r.config[k] as IntegrationRef).kind}
                {(r.config[k] as IntegrationRef).secret_ref && (
                  <span className="muted"> · {(r.config[k] as IntegrationRef).secret_ref}</span>
                )}
              </div>,
            ],
      );

  return (
    <>
      <div className="card">
        {row ? (
          <>
            {describe(row)}
            <p>
              <button className="btn danger" onClick={() => void remove()}>
                Borrar
              </button>
            </p>
          </>
        ) : (
          <p className="muted">
            Sin integración. El {wsLabel} resuelve providers in-memory/no-op hasta que cargues una config.
          </p>
        )}
      </div>
      <ProcessSection
        key={row ? JSON.stringify(row.config) : 'none'}
        workspaceId={workspaceId}
        row={row}
        flowLabel={flowLabel}
        onSaved={reload}
      />
      <div className="card">
        <h2>Upsert integración</h2>
        <p className="muted">
          Una config por {wsLabel}. Solo referencias de secretos (<code>aws-sm://...</code>) — el valor se crea en AWS
          Secrets Manager por consola/CLI. La fila reemplaza por completo la configuración del {wsLabel}.
        </p>
        <form onSubmit={save}>
          <textarea
            className="json"
            rows={10}
            placeholder={INTEGRATION_PLACEHOLDER}
            value={json}
            onChange={(e) => setJson(e.target.value)}
            required
          />
          <p>
            <button className="btn">Guardar</button>
          </p>
        </form>
        {error && <p className="error">{error}</p>}
      </div>
    </>
  );
}

function errorText(err: unknown): string {
  if (!(err instanceof ApiError)) return 'error';
  const issues = normalizeIssues(err.issues);
  return issues.length ? issues.map((i) => i.message).join(' ') : err.message;
}

function FieldErrors({ issues, path }: { issues: ServerIssue[]; path: string }) {
  return (
    <>
      {issuesAt(issues, path).map((m, i) => (
        <p key={i} className="error">
          {m}
        </p>
      ))}
    </>
  );
}

const PROCESS_PATHS = [
  'process.flow_origins',
  'process.default_origin',
  'process.creation',
  'process.docs',
  'process.functional_qa',
];

function ProcessSection({
  workspaceId,
  row,
  flowLabel,
  onSaved,
}: {
  workspaceId: string;
  row: IntegrationRow | null;
  flowLabel: Labels['flow'];
  onSaved: () => void;
}) {
  const [form, setForm] = useState<ProcessValue>(() => processFormFrom(row?.config.process));
  const [docs, setDocs] = useState<DocFormState>(() => docFormFrom(row?.config.doc_store));
  const [issues, setIssues] = useState<ServerIssue[]>([]);
  const [saved, setSaved] = useState(false);
  const copy = processCopy(flowLabel.singular, flowLabel.plural);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setSaved(false);
    const built = buildDocStore(docs);
    if (!built.ok) {
      setIssues(Object.entries(built.errors).map(([path, message]) => ({ path, message })));
      return;
    }
    try {
      await api.putIntegration(workspaceId, buildIntegrationConfig(row?.config as Record<string, unknown> | undefined, form, built.value));
      setIssues([]);
      setSaved(true);
      onSaved();
    } catch (err) {
      const found = err instanceof ApiError ? remapDocIssues(normalizeIssues(err.issues), docs) : [];
      setIssues(found.length ? found : [{ path: '', message: errorText(err) }]);
    }
  };

  const setDoc = (i: number, patch: Partial<DocFormState['drafts'][number]>) =>
    setDocs((d) => ({ ...d, drafts: d.drafts.map((x, j) => (j === i ? { ...x, ...patch } : x)) }));

  return (
    <div className="card">
      <h2>Proceso</h2>
      <p className="muted">{copy.hint}</p>
      <form onSubmit={save}>
        <p>
          <strong>{copy.origins}</strong>
          <br />
          {FLOW_ORIGINS.map((o) => (
            <label key={o} style={{ marginRight: 12 }}>
              <input type="checkbox" checked={form.flow_origins.includes(o)} onChange={(e) => setForm((f) => toggleOrigin(f, o, e.target.checked))} /> {o}
            </label>
          ))}
        </p>
        <FieldErrors issues={issues} path="process.flow_origins" />
        <p>
          <label>
            {copy.defaultOrigin}{' '}
            <select value={form.default_origin} onChange={(e) => setForm({ ...form, default_origin: e.target.value as ProcessValue['default_origin'] })}>
              {FLOW_ORIGINS.map((o) => (
                <option key={o}>{o}</option>
              ))}
            </select>
          </label>
        </p>
        <FieldErrors issues={issues} path="process.default_origin" />
        <p>
          <label>
            Quién crea las tareas por defecto{' '}
            <select
              value={form.creation.default}
              onChange={(e) => setForm({ ...form, creation: { ...form.creation, default: e.target.value as ProcessValue['creation']['default'] } })}
            >
              {CREATION_VALUES.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </label>
        </p>
        <p>
          <label>
            <input
              type="checkbox"
              checked={form.creation.allow_override}
              onChange={(e) => setForm({ ...form, creation: { ...form.creation, allow_override: e.target.checked } })}
            />{' '}
            {copy.creationOverride}
          </label>
        </p>
        <FieldErrors issues={issues} path="process.creation" />
        <p>
          <label>
            <input type="checkbox" checked={form.docs.allow_override} onChange={(e) => setForm({ ...form, docs: { allow_override: e.target.checked } })} />{' '}
            {copy.docsOverride}
          </label>
        </p>
        <FieldErrors issues={issues} path="process.docs" />
        <p>
          <label>
            QA funcional{' '}
            <select value={form.functional_qa} onChange={(e) => setForm({ ...form, functional_qa: e.target.value as ProcessValue['functional_qa'] })}>
              {FUNCTIONAL_QA_VALUES.map((v) => (
                <option key={v}>{v}</option>
              ))}
            </select>
          </label>
        </p>
        <FieldErrors issues={issues} path="process.functional_qa" />

        <h3>Destinos de documentos</h3>
        {docs.drafts.length === 0 && <p className="muted">Sin destino de documentos configurado.</p>}
        {docs.drafts.map((d, i) => (
          <div key={i} style={{ marginBottom: 12 }}>
            <label>
              <input type="radio" name="doc-primary" checked={docs.primary === i} onChange={() => setDocs((s) => setPrimaryDoc(s, i))} /> principal
            </label>{' '}
            <input placeholder="kind (gdrive, repo…)" value={d.kind} onChange={(e) => setDoc(i, { kind: e.target.value })} />{' '}
            <input placeholder="secret_ref" value={d.secret_ref} onChange={(e) => setDoc(i, { secret_ref: e.target.value })} />{' '}
            <button type="button" className="btn danger" onClick={() => setDocs((s) => removeDocDraft(s, i))}>
              Quitar
            </button>
            <textarea className="json" rows={3} value={d.settings} onChange={(e) => setDoc(i, { settings: e.target.value })} />
            <FieldErrors issues={issues} path={`doc_store[${i}]`} />
          </div>
        ))}
        <p>
          <button type="button" className="btn" onClick={() => setDocs((s) => addDocDraft(s))}>
            Agregar destino
          </button>
        </p>
        {unplacedIssues(issues, PROCESS_PATHS.concat(docs.drafts.map((_, i) => `doc_store[${i}]`))).map((i, k) => (
          <p key={k} className="error">
            {i.message}
          </p>
        ))}
        <p>
          <button className="btn">Guardar proceso</button> {saved && <span className="muted">Guardado</span>}
        </p>
      </form>
    </div>
  );
}

function MembersTab({ workspaceId, wsLabel }: { workspaceId: string; wsLabel: string }) {
  const [members, setMembers] = useState<MemberRecord[]>([]);
  const [email, setEmail] = useState('');
  const [roles, setRoles] = useState<string[]>(['developer']);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(() => {
    api
      .members(workspaceId)
      .then((r) => setMembers(r.members))
      .catch((err) => setError(err instanceof ApiError ? err.message : 'error'));
  }, [workspaceId]);

  useEffect(reload, [reload]);

  const toggleRole = (role: string) => {
    setRoles((rs) => (rs.includes(role) ? rs.filter((r) => r !== role) : [...rs, role]));
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (roles.length === 0) {
      setError('Elegí al menos un rol');
      return;
    }
    try {
      await api.putMember(workspaceId, email.trim(), roles);
      setEmail('');
      setRoles(['developer']);
      reload();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'error');
    }
  };

  const remove = async (memberEmail: string) => {
    if (!window.confirm(`¿Dar de baja a ${memberEmail} de este workspace?`)) return;
    await api.removeMember(workspaceId, memberEmail);
    reload();
  };

  return (
    <>
      <div className="card">
        <p className="muted">
          El alta acá autoriza el login con Google en el MCP: el token del dev incluye este workspace y estos roles. Una
          persona puede pertenecer a varios workspaces con roles distintos.
        </p>
        <table className="table">
          <thead>
            <tr>
              <th>Email</th>
              <th>Roles</th>
              <th>Alta</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {members.map((m) => (
              <tr key={m.email}>
                <td>{m.email}</td>
                <td>
                  {m.roles.map((r) => (
                    <span key={r} className="badge" style={{ marginRight: 4 }}>
                      {r}
                    </span>
                  ))}
                </td>
                <td>{new Date(m.created_at).toLocaleDateString()}</td>
                <td>
                  <button className="btn danger" onClick={() => void remove(m.email)}>
                    Baja
                  </button>
                </td>
              </tr>
            ))}
            {members.length === 0 && (
              <tr>
                <td colSpan={4} className="muted">
                  Sin miembros. Nadie puede loguearse al MCP por este {wsLabel} todavía.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="card">
        <h2>Alta / actualización de miembro</h2>
        <form onSubmit={save}>
          <p>
            <input
              type="email"
              placeholder="persona@example.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              style={{ minWidth: 260 }}
            />
          </p>
          <p>
            {ROLE_IDS.map((r) => (
              <label key={r} style={{ marginRight: 12, fontSize: 14 }}>
                <input type="checkbox" checked={roles.includes(r)} onChange={() => toggleRole(r)} /> {r}
              </label>
            ))}
          </p>
          <button className="btn">Guardar</button>
        </form>
        {error && <p className="error">{error}</p>}
      </div>
    </>
  );
}

function FlowsTab({ workspaceId, wsLabel, flowPlural }: { workspaceId: string; wsLabel: string; flowPlural: string }) {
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
              <td>{f.initiative_type ? <span className="badge">{f.initiative_type}</span> : <span className="muted">—</span>}</td>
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
