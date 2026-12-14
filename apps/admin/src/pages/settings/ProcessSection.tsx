import { useEffect, useState } from 'react';
import { api, ApiError, type Labels } from '../../api';
import { creation, functionalQa, origin } from '../../copy';
import {
  CREATION_VALUES,
  FLOW_ORIGINS,
  FUNCTIONAL_QA_VALUES,
  processCopy,
  processFormFrom,
  toggleOrigin,
  unplacedIssues,
  type ProcessValue,
  type ServerIssue,
} from '../../process';
import { selfSignoffCopy, selfSignoffOf, toggleSelfSignoff } from '../../self-signoff';
import { buildProcessPatch, diffSection, hasChanges, untouchedKeys } from '../../settings/patch';
import { Button, Card, Field } from '../../ui';
import { Actions, DiffView, IssueList, issuesAt, sendPatch, type SectionProps } from './shared';

const PATHS = [
  'process.flow_origins',
  'process.default_origin',
  'process.creation',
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
  const [issues, setIssues] = useState<ServerIssue[]>([]);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const copy = processCopy(labels.flow.singular, labels.flow.plural);
  const body = buildProcessPatch(form);
  const diff = diffSection('process', config, body.process);

  const save = async () => {
    setBusy(true);
    const r = await sendPatch(workspaceId, body);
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
        <Err issues={issues} path="process.creation" />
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
        <IssueList issues={unplacedIssues(issues, PATHS)} message={message} />
        <Actions>
          <Button variant="primary" type="submit" disabled={busy || !hasChanges(diff)}>
            Guardar proceso
          </Button>
          <Button
            onClick={() => {
              setForm(processFormFrom(saved));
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
