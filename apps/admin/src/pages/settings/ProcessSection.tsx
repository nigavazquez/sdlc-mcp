import { useEffect, useState } from 'react';
import { api, ApiError, type Labels } from '../../api';
import { creation, functionalQa, origin } from '../../copy';
import {
  CREATION_VALUES,
  FLOW_ORIGINS,
  FUNCTIONAL_QA_VALUES,
  byRepoFrom,
  processCopy,
  processFormFrom,
  REPO_MODES,
  repoIssues,
  repoRowErrors,
  repoRowsFrom,
  toggleOrigin,
  unplacedIssues,
  type ProcessValue,
  type RepoMode,
  type RepoRow,
  type ServerIssue,
} from '../../process';
import { selfSignoffCopy, selfSignoffOf, toggleSelfSignoff } from '../../self-signoff';
import { buildProcessPatch, diffSection, hasChanges, mergeCreationFromServer, untouchedKeys } from '../../settings/patch';
import { Button, Card, Field } from '../../ui';
import { Actions, DiffView, IssueList, issuesAt, readFreshConfig, sendPatch, type SectionProps, type SendResult } from './shared';

const PATHS = [
  'process.flow_origins',
  'process.default_origin',
  'process.creation.default',
  'process.creation.allow_override',
  'process.docs',
  'process.functional_qa',
];

function Err({ issues, path }: { issues: ServerIssue[]; path: string }) {
  const m = issuesAt(issues, path);
  return m.length ? (
    <p className="error" role="alert">
      {m.join(' ')}
    </p>
  ) : null;
}

/** Relee la config vigente y manda el proceso con la creación mezclada sobre ella. */
export async function saveProcess(workspaceId: string, loaded: ProcessValue, edited: ProcessValue): Promise<SendResult> {
  const fresh = await readFreshConfig(workspaceId);
  if (!fresh.ok) return { ok: false, issues: [], message: fresh.message };
  const current = processFormFrom(fresh.config.process as Partial<ProcessValue> | undefined);
  const merged = mergeCreationFromServer(current.creation, loaded.creation, edited.creation);
  return sendPatch(workspaceId, buildProcessPatch({ ...edited, creation: merged }));
}

/** Excepciones a quién crea las tareas, una fila por repo. */
export function CreationByRepoFields({
  rows,
  errors,
  issues,
  onChange,
}: {
  rows: RepoRow[];
  /** Errores propios del panel, por índice de fila. */
  errors: Record<number, string>;
  issues: ServerIssue[];
  onChange: (rows: RepoRow[]) => void;
}) {
  const set = (i: number, patch: Partial<RepoRow>) => onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <fieldset className="field settings-fieldset">
      <legend>Excepciones por repo</legend>
      {rows.length === 0 && <p className="muted">Ningún repo tiene una excepción: todos usan el valor por defecto.</p>}
      {rows.map((r, i) => {
        const messages = [...(errors[i] ? [errors[i]] : []), ...repoIssues(issues, r.repo).map((x) => x.message)];
        return (
          <div key={i}>
            <div className="row">
              <input
                type="text"
                className="mono"
                aria-label={`Repo ${i + 1}`}
                placeholder="github.com/owner/repo"
                value={r.repo}
                onChange={(e) => set(i, { repo: e.target.value })}
              />
              <select
                aria-label={`Quién crea las tareas del repo ${i + 1}`}
                value={r.mode}
                onChange={(e) => set(i, { mode: e.target.value as RepoMode })}
              >
                {REPO_MODES.map((m) => (
                  <option key={m} value={m}>
                    {creation(m).label}
                  </option>
                ))}
              </select>
              <Button onClick={() => onChange(rows.filter((_, j) => j !== i))}>Quitar</Button>
            </div>
            {messages.length > 0 && (
              <p className="error" role="alert">
                {messages.join(' ')}
              </p>
            )}
          </div>
        );
      })}
      <Button onClick={() => onChange([...rows, { repo: '', mode: 'none' }])}>Agregar repo</Button>
    </fieldset>
  );
}

/** QA y review propios: se guarda con PUT /settings (no es parte de la integración). */
export function SelfSignoffCard({
  workspaceId,
  labels,
  onSaved,
}: {
  workspaceId: string;
  labels: Labels;
  onSaved: (message: string, tone?: 'ok' | 'bad') => void;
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
        else setError(`${labels.workspace.singular} no encontrado`);
      })
      .catch((err) => setError(err instanceof ApiError ? err.message : 'No se pudo leer el valor actual.'));
  }, [workspaceId, labels.workspace.singular]);

  const change = async (next: boolean) => {
    if (value === null) return;
    setError(null);
    setSaving(true);
    const out = await toggleSelfSignoff(
      value,
      next,
      (v) => api.putSettings(workspaceId, { self_signoff: v }),
      setValue,
    );
    setSaving(false);
    if (out.error) setError(`No se pudo guardar: ${out.error}`);
    else onSaved('Guardado: QA y review propios.');
  };

  return (
    <Card title="QA y review propios">
      <label className="check">
        <input
          type="checkbox"
          checked={value ?? false}
          disabled={value === null || saving}
          onChange={(e) => void change(e.target.checked)}
        />{' '}
        {selfSignoffCopy(labels.story.singular).checkbox}
      </label>
      <p className="muted">
        Apagalo en los {labels.workspace.plural} con equipo: ahí el QA y el review los tiene que firmar otra persona. Se guarda al
        instante.
      </p>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </Card>
  );
}

/** Proceso: orígenes, creación, QA funcional y destinos de documentos. PATCH sólo con esas subclaves de `process`. */
export function ProcessSection({
  workspaceId,
  config,
  onSaved,
  labels,
}: SectionProps & { labels: Labels }) {
  const saved = config.process as Partial<ProcessValue> | undefined;
  const [form, setForm] = useState<ProcessValue>(() => processFormFrom(saved));
  const [rows, setRows] = useState<RepoRow[]>(() => repoRowsFrom(saved?.creation?.by_repo));
  const [rowErrors, setRowErrors] = useState<Record<number, string>>({});
  const [issues, setIssues] = useState<ServerIssue[]>([]);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const copy = processCopy(labels.flow.singular, labels.flow.plural);
  const loaded = processFormFrom(saved);
  const edited = { ...form, creation: { ...form.creation, by_repo: byRepoFrom(rows) } };
  // Lo mismo que se va a guardar si nadie cambió nada por fuera: sin filas, la creación queda como estaba.
  const body = buildProcessPatch({ ...edited, creation: mergeCreationFromServer(loaded.creation, loaded.creation, edited.creation) });
  const invalidRows = Object.keys(repoRowErrors(rows)).length > 0;
  const otherIssues = issues.filter((i) => !rows.some((r) => repoIssues([i], r.repo).length > 0));
  const changeRows = (next: RepoRow[]) => {
    setRows(next);
    setRowErrors({});
  };
  const diff = diffSection('process', config, body.process);

  const save = async () => {
    const local = repoRowErrors(rows);
    setRowErrors(local);
    if (Object.keys(local).length > 0) return;
    setBusy(true);
    const r = await saveProcess(workspaceId, loaded, edited);
    setBusy(false);
    if (r.ok) {
      setIssues([]);
      setMessage('');
      onSaved(r.res, 'Guardado: el proceso.');
    } else {
      setIssues(r.issues);
      setMessage(r.message);
    }
  };

  return (
    <Card title="Proceso">
      <p className="muted">{copy.hint}</p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <fieldset className="field settings-fieldset">
          <legend>{copy.origins}</legend>
          {FLOW_ORIGINS.map((o) => (
            <label key={o} className="check">
              <input
                type="checkbox"
                checked={form.flow_origins.includes(o)}
                onChange={(e) => setForm((f) => toggleOrigin(f, o, e.target.checked))}
              />{' '}
              {origin(o).label} <span className="muted">({origin(o).hint})</span>
            </label>
          ))}
        </fieldset>
        <Err issues={issues} path="process.flow_origins" />
        <Field label={copy.defaultOrigin} id="proc-default-origin">
          {(p) => (
            <select
              {...p}
              value={form.default_origin}
              onChange={(e) => setForm({ ...form, default_origin: e.target.value as ProcessValue['default_origin'] })}
            >
              {FLOW_ORIGINS.map((o) => (
                <option key={o} value={o}>
                  {origin(o).label}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Err issues={issues} path="process.default_origin" />
        <Field label="Quién crea las tareas por defecto" help={creation(form.creation.default).hint} id="proc-creation">
          {(p) => (
            <select
              {...p}
              value={form.creation.default}
              onChange={(e) =>
                setForm({
                  ...form,
                  creation: { ...form.creation, default: e.target.value as ProcessValue['creation']['default'] },
                })
              }
            >
              {CREATION_VALUES.map((c) => (
                <option key={c} value={c}>
                  {creation(c).label}
                </option>
              ))}
            </select>
          )}
        </Field>
        <label className="check">
          <input
            type="checkbox"
            checked={form.creation.allow_override}
            onChange={(e) => setForm({ ...form, creation: { ...form.creation, allow_override: e.target.checked } })}
          />{' '}
          {copy.creationOverride}
        </label>
        <Err issues={issues} path="process.creation.default" />
        <Err issues={issues} path="process.creation.allow_override" />
        <CreationByRepoFields rows={rows} errors={rowErrors} issues={issues} onChange={changeRows} />
        <h3>Destinos de documentos</h3>
        <label className="check">
          <input
            type="checkbox"
            checked={form.docs.allow_override}
            onChange={(e) => setForm({ ...form, docs: { allow_override: e.target.checked } })}
          />{' '}
          {copy.docsOverride}
        </label>
        <p className="muted">Los destinos se cargan en la sección Documentos.</p>
        <Err issues={issues} path="process.docs" />
        <Field label="QA funcional" help={functionalQa(form.functional_qa).hint} id="proc-fqa">
          {(p) => (
            <select
              {...p}
              value={form.functional_qa}
              onChange={(e) => setForm({ ...form, functional_qa: e.target.value as ProcessValue['functional_qa'] })}
            >
              {FUNCTIONAL_QA_VALUES.map((v) => (
                <option key={v} value={v}>
                  {functionalQa(v).label}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Err issues={issues} path="process.functional_qa" />
        <DiffView diff={diff} untouched={[...untouchedKeys('process'), 'process.review', 'process.gate']} />
        <IssueList issues={unplacedIssues(otherIssues, PATHS)} message={message} />
        <Actions>
          <Button variant="primary" type="submit" disabled={busy || (!hasChanges(diff) && !invalidRows)}>
            Guardar proceso
          </Button>
          <Button
            onClick={() => {
              setForm(processFormFrom(saved));
              changeRows(repoRowsFrom(saved?.creation?.by_repo));
              setIssues([]);
              setMessage('');
            }}
          >
            Descartar
          </Button>
        </Actions>
      </form>
    </Card>
  );
}
