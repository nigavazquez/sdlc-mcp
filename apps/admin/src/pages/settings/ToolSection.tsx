import { useState } from 'react';
import { diffSection, buildToolPatch, hasChanges, untouchedKeys } from '../../settings/patch';
import { buildTool, toolFormFrom, type SettingsSection, type ToolForm, type ToolRef } from '../../settings/providers';
import { remapDocIssues, type DocFormState, type ServerIssue } from '../../process';
import { Button, Card, ConfirmDialog, Notice } from '../../ui';
import {
  Actions,
  DiffView,
  IssueList,
  leftover,
  readFreshConfig,
  sendPatch,
  toolIssueMap,
  ToolFields,
  type SectionProps,
} from './shared';

const TITLES: Record<'task_system' | 'pr_provider', { title: string; help: string; empty: string; saved: string; remove: string }> = {
  task_system: {
    title: 'Dónde se crean las tareas',
    help: 'La herramienta donde viven las tareas de cada historia.',
    empty: 'Sin herramienta de tareas: el workspace usa un backlog en memoria que se pierde al reiniciar.',
    saved: 'Guardado: las tareas.',
    remove: 'las tareas',
  },
  pr_provider: {
    title: 'Dónde están los pull requests',
    help: 'La herramienta donde se abren y revisan los pull requests.',
    empty: 'Sin herramienta de pull requests: el workspace no abre ni verifica PRs.',
    saved: 'Guardado: los pull requests.',
    remove: 'los pull requests',
  },
};

/** Tareas y Pull requests: una sola herramienta con su formulario. Guarda con PATCH sólo su clave. */
export function ToolSection({
  section,
  workspaceId,
  config,
  onSaved,
}: SectionProps & { section: 'task_system' | 'pr_provider' }) {
  const saved = (config[section] as ToolRef | undefined) ?? null;
  const t = TITLES[section];
  const [form, setForm] = useState<ToolForm>(() => toolFormFrom(section, saved));
  const [local, setLocal] = useState<Record<string, string>>({});
  const [issues, setIssues] = useState<ServerIssue[]>([]);
  const [message, setMessage] = useState('');
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [busy, setBusy] = useState(false);

  const built = buildTool(section, form, saved);
  const diff = diffSection(section, config, built.ok ? built.value : undefined);
  const shown = ['kind', 'secret_ref', 'settings'].map((k) => `${section}.${k === 'settings' ? 'settings' : k}`);
  const fieldErrors = { ...toolIssueMap(issues, section), ...local };

  const send = async (body: Record<string, unknown>) => {
    setBusy(true);
    const r = await sendPatch(workspaceId, body);
    setBusy(false);
    if (r.ok) {
      setIssues([]);
      setMessage('');
      setLocal({});
      onSaved(r.res, t.saved);
      return true;
    }
    setIssues(r.issues);
    setMessage(r.message);
    return false;
  };

  const save = async () => {
    if (!built.ok) {
      setLocal(built.errors);
      return;
    }
    setLocal({});
    // Se releen los settings vigentes: los que el formulario no muestra se conservan tal como están ahora.
    const fresh = await readFreshConfig(workspaceId);
    if (!fresh.ok) {
      setIssues([]);
      setMessage(fresh.message);
      return;
    }
    const again = buildTool(section, form, (fresh.config[section] as ToolRef | undefined) ?? null);
    if (!again.ok) {
      setLocal(again.errors);
      return;
    }
    await send(buildToolPatch(section, again.value));
  };

  const remove = async () => {
    setConfirmRemove(false);
    if (await send(buildToolPatch(section, null))) setForm(toolFormFrom(section, null));
  };

  const rest = leftover(issues, shown);
  return (
    <Card title={t.title}>
      <p className="muted">{t.help}</p>
      {!saved && <Notice tone="info">{t.empty}</Notice>}
      {section === 'task_system' && form.kind === 'jira' && (
        <Notice tone="info">
          Con Jira, "Quién crea las tareas" (sección Proceso) tiene que ser "Las crea tu equipo". Si no, el server rechaza el guardado.
        </Notice>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <ToolFields
          section={section}
          form={form}
          saved={saved}
          errors={fieldErrors}
          idPrefix={section}
          onChange={(f) => setForm(f)}
        />
        <DiffView diff={diff} untouched={untouchedKeys(section)} />
        <IssueList issues={rest} message={message} />
        <Actions>
          <Button variant="primary" type="submit" disabled={busy || (built.ok && !hasChanges(diff))}>
            Guardar {section === 'task_system' ? 'tareas' : 'pull requests'}
          </Button>
          <Button onClick={() => { setForm(toolFormFrom(section, saved)); setLocal({}); setIssues([]); setMessage(''); }}>
            Descartar
          </Button>
          {saved && (
            <Button variant="danger" onClick={() => setConfirmRemove(true)}>
              Quitar herramienta
            </Button>
          )}
        </Actions>
      </form>
      <ConfirmDialog
        open={confirmRemove}
        danger
        title={`¿Quitar ${t.remove}?`}
        confirmLabel="Quitar"
        onConfirm={() => void remove()}
        onCancel={() => setConfirmRemove(false)}
      >
        <p>El workspace deja de usar esta herramienta. Las otras secciones no cambian.</p>
      </ConfirmDialog>
    </Card>
  );
}

// --- Documentos: una lista de destinos, uno principal ---

export interface DocItems {
  forms: ToolForm[];
  /** Índice del principal dentro de `forms`. */
  primary: number;
}

export function docItemsFrom(saved: ToolRef | ToolRef[] | undefined | null): DocItems {
  const list = saved ? (Array.isArray(saved) ? saved : [saved]) : [];
  return { forms: list.map((r) => toolFormFrom('doc_store', r)), primary: 0 };
}

const emptyForm = (): ToolForm => ({ kind: '', secret_ref: '', values: {}, json: '', other: false });

/** El `doc_store` a guardar (un destino: objeto; varios: lista con el principal primero). */
export function buildDocItems(
  items: DocItems,
  saved: ToolRef | ToolRef[] | undefined | null,
): { ok: true; value: ToolRef | ToolRef[] | null } | { ok: false; errors: Record<number, Record<string, string>> } {
  const savedList = saved ? (Array.isArray(saved) ? saved : [saved]) : [];
  const errors: Record<number, Record<string, string>> = {};
  const refs: ToolRef[] = [];
  items.forms.forEach((f, i) => {
    const prev = savedList.find((s) => s.kind === f.kind);
    const b = buildTool('doc_store', f, prev);
    if (b.ok) refs.push(b.value);
    else errors[i] = b.errors;
  });
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  if (refs.length === 0) return { ok: true, value: null };
  const p = Math.min(items.primary, refs.length - 1);
  if (refs.length === 1) return { ok: true, value: refs[0]! };
  return { ok: true, value: [refs[p]!, ...refs.filter((_, i) => i !== p)] };
}

export function DocsSection({ workspaceId, config, onSaved }: SectionProps) {
  const saved = (config.doc_store as ToolRef | ToolRef[] | undefined) ?? null;
  const [items, setItems] = useState<DocItems>(() => docItemsFrom(saved));
  const [local, setLocal] = useState<Record<number, Record<string, string>>>({});
  const [issues, setIssues] = useState<ServerIssue[]>([]);
  const [message, setMessage] = useState('');
  const [confirmIdx, setConfirmIdx] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const savedList = saved ? (Array.isArray(saved) ? saved : [saved]) : [];

  const built = buildDocItems(items, saved);
  const diff = diffSection('doc_store', config, built.ok ? built.value : undefined);
  // El server numera doc_store[i] con el principal primero; el formulario conserva su orden.
  const state: DocFormState = {
    drafts: items.forms.map(() => ({ kind: '', secret_ref: '', settings: '' })),
    primary: items.primary,
  };
  // Con un solo destino el server lo guarda como objeto: `doc_store.kind`, no `doc_store[0].kind`.
  const indexed =
    items.forms.length === 1
      ? issues.map((i) => ({ ...i, path: i.path.replace(/^doc_store(?=\.)/, 'doc_store[0]') }))
      : issues;
  const mapped = items.forms.length ? remapDocIssues(indexed, state) : indexed;
  const shown = items.forms.flatMap((_, i) => [`doc_store[${i}]`]);
  const rest = leftover(mapped, shown);

  const send = async (body: Record<string, unknown>) => {
    setBusy(true);
    const r = await sendPatch(workspaceId, body);
    setBusy(false);
    if (r.ok) {
      setIssues([]);
      setMessage('');
      setLocal({});
      onSaved(r.res, 'Guardado: los documentos.');
      return true;
    }
    setIssues(r.issues);
    setMessage(r.message);
    return false;
  };

  const save = async () => {
    if (!built.ok) {
      setLocal(built.errors);
      return;
    }
    setLocal({});
    const fresh = await readFreshConfig(workspaceId);
    if (!fresh.ok) {
      setIssues([]);
      setMessage(fresh.message);
      return;
    }
    const again = buildDocItems(items, (fresh.config.doc_store as ToolRef | ToolRef[] | undefined) ?? null);
    if (!again.ok) {
      setLocal(again.errors);
      return;
    }
    await send(buildToolPatch('doc_store', again.value));
  };

  const removeAt = (i: number) => {
    setConfirmIdx(null);
    setItems((s) => {
      const forms = s.forms.filter((_, j) => j !== i);
      let primary = s.primary;
      if (i < primary) primary -= 1;
      else if (i === primary) primary = 0;
      return { forms, primary: Math.min(primary, Math.max(forms.length - 1, 0)) };
    });
  };

  return (
    <Card title="Dónde quedan los documentos">
      <p className="muted">
        Podés publicar en más de un destino (por ejemplo Drive y un repo). El principal es el que se lee primero; los otros reciben una copia.
      </p>
      {items.forms.length === 0 && (
        <Notice tone="info">Sin destino de documentos: los documentos no se publican en ningún lado.</Notice>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        {items.forms.map((f, i) => {
          const base = `doc_store[${i}]`;
          const errs = { ...toolIssueMap(mapped, base), ...(local[i] ?? {}) };
          return (
            <fieldset key={i} className="settings-dest">
              <legend>Destino {i + 1}</legend>
              <label className="check">
                <input
                  type="radio"
                  name="doc-primary"
                  checked={items.primary === i}
                  onChange={() => setItems((s) => ({ ...s, primary: i }))}
                />{' '}
                Destino principal
              </label>
              <ToolFields
                section="doc_store"
                form={f}
                saved={savedList.find((s) => s.kind === f.kind)}
                errors={errs}
                idPrefix={`doc-${i}`}
                onChange={(nf) => setItems((s) => ({ ...s, forms: s.forms.map((x, j) => (j === i ? nf : x)) }))}
              />
              <Button variant="danger" onClick={() => setConfirmIdx(i)}>
                Quitar destino
              </Button>
            </fieldset>
          );
        })}
        <p>
          <Button onClick={() => setItems((s) => ({ ...s, forms: [...s.forms, emptyForm()] }))}>Agregar destino</Button>
        </p>
        <DiffView diff={diff} untouched={untouchedKeys('doc_store')} />
        <IssueList issues={rest} message={message} />
        <Actions>
          <Button variant="primary" type="submit" disabled={busy || (built.ok && !hasChanges(diff))}>
            Guardar documentos
          </Button>
          <Button onClick={() => { setItems(docItemsFrom(saved)); setLocal({}); setIssues([]); setMessage(''); }}>Descartar</Button>
        </Actions>
      </form>
      <ConfirmDialog
        open={confirmIdx !== null}
        danger
        title="¿Quitar este destino?"
        confirmLabel="Quitar"
        onConfirm={() => confirmIdx !== null && removeAt(confirmIdx)}
        onCancel={() => setConfirmIdx(null)}
      >
        <p>Se saca del formulario; el cambio se guarda cuando apretás "Guardar documentos".</p>
      </ConfirmDialog>
    </Card>
  );
}
