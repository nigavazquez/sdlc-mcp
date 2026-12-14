import { useState } from 'react';
import { api, ApiError } from '../../api';
import { normalizeIssues, type ServerIssue } from '../../process';
import { diffConfig, hasChanges } from '../../settings/patch';
import { Button, Card, ConfirmDialog, Field, Notice } from '../../ui';
import { Actions, DiffView, IssueList, readFreshConfig, type Config } from './shared';

export type ParsedJson = { ok: true; value: Record<string, unknown> } | { ok: false; error: string };

export function parseConfigJson(text: string): ParsedJson {
  try {
    const v: unknown = JSON.parse(text);
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return { ok: false, error: 'La configuración tiene que ser un objeto JSON.' };
    return { ok: true, value: v as Record<string, unknown> };
  } catch {
    return { ok: false, error: 'JSON inválido.' };
  }
}

export function AdvancedSection({
  workspaceId,
  config,
  hasRow,
  onChanged,
}: {
  workspaceId: string;
  config: Config;
  hasRow: boolean;
  /** Tras un PUT o DELETE: la pantalla vuelve a leer la integración y muestra el aviso. */
  onChanged: (message: string) => void;
}) {
  const [text, setText] = useState(() => (hasRow ? JSON.stringify(config, null, 2) : ''));
  const [issues, setIssues] = useState<ServerIssue[]>([]);
  const [message, setMessage] = useState('');
  const [confirmPut, setConfirmPut] = useState(false);
  // La config vigente releída al pedir el reemplazo: el diff del diálogo es contra esta, no contra la de la carga.
  const [fresh, setFresh] = useState<{ config: Config; hasRow: boolean } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);

  const parsed = text.trim() ? parseConfigJson(text) : null;
  const diff = parsed?.ok ? diffConfig(hasRow ? config : {}, parsed.value) : null;
  const confirmDiff = parsed?.ok && fresh ? diffConfig(fresh.hasRow ? fresh.config : {}, parsed.value) : null;

  const askPut = async () => {
    if (!parsed?.ok) return;
    setBusy(true);
    const r = await readFreshConfig(workspaceId);
    setBusy(false);
    if (!r.ok) {
      setIssues([]);
      setMessage(r.message);
      return;
    }
    setMessage('');
    setIssues([]);
    setFresh({ config: r.config, hasRow: r.hasRow });
    setConfirmPut(true);
  };

  const fail = (err: unknown) => {
    if (err instanceof ApiError) {
      const found = normalizeIssues(err.issues);
      setIssues(found);
      setMessage(found.length ? '' : err.message);
    } else setMessage('No se pudo guardar. Revisá la conexión y probá de nuevo.');
  };

  const put = async () => {
    setConfirmPut(false);
    if (!parsed?.ok) return;
    setBusy(true);
    try {
      await api.putIntegration(workspaceId, parsed.value);
      setIssues([]);
      setMessage('');
      onChanged('Guardado: la configuración completa.');
    } catch (err) {
      fail(err);
    }
    setBusy(false);
  };

  const del = async () => {
    setConfirmDelete(false);
    setBusy(true);
    try {
      await api.deleteIntegration(workspaceId);
      setText('');
      onChanged('Se borró la integración del workspace.');
    } catch (err) {
      fail(err);
    }
    setBusy(false);
  };

  return (
    <Card title="Avanzado (JSON)">
      <Notice tone="warn" title="Esto reemplaza toda la configuración.">
        Lo que guardes acá pisa herramientas, proceso, review y gate de una vez. Si alcanza con una sección, usá su formulario. Sólo
        referencias a secretos (<code>aws-sm://...</code>), nunca el valor.
      </Notice>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void askPut();
        }}
      >
        <Field
          label="Configuración completa"
          help="task_system, doc_store, pr_provider y process, tal como los guarda el server."
          error={parsed && !parsed.ok ? parsed.error : undefined}
          id="adv-json"
        >
          {(p) => <textarea {...p} className="json" rows={16} value={text} onChange={(e) => setText(e.target.value)} />}
        </Field>
        {diff && <DiffView diff={diff} />}
        <IssueList issues={issues} message={message} />
        <Actions>
          <Button variant="primary" type="submit" disabled={busy || !parsed?.ok || (diff !== null && !hasChanges(diff))}>
            Reemplazar configuración
          </Button>
          <Button onClick={() => { setText(hasRow ? JSON.stringify(config, null, 2) : ''); setIssues([]); setMessage(''); }}>Descartar</Button>
          {hasRow && (
            <Button variant="danger" onClick={() => setConfirmDelete(true)}>
              Borrar integración
            </Button>
          )}
        </Actions>
      </form>
      <ConfirmDialog
        open={confirmPut}
        danger
        title="¿Reemplazar toda la configuración?"
        confirmLabel="Reemplazar"
        onConfirm={() => void put()}
        onCancel={() => setConfirmPut(false)}
      >
        <p>
          El PUT reemplaza lo guardado por este JSON: {confirmDiff?.changes.length ?? 0} cambios contra lo que hay guardado ahora. Lo que no esté en el JSON se pierde.
        </p>
        {confirmDiff && <DiffView diff={confirmDiff} />}
      </ConfirmDialog>
      <ConfirmDialog
        open={confirmDelete}
        danger
        title="¿Borrar la integración?"
        confirmLabel="Borrar"
        onConfirm={() => void del()}
        onCancel={() => setConfirmDelete(false)}
      >
        <p>
          El workspace vuelve a un backlog en memoria y deja de publicar documentos y de tocar PRs hasta que cargues otra configuración.
        </p>
      </ConfirmDialog>
    </Card>
  );
}
