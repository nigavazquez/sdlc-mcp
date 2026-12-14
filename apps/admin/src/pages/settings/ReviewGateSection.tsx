import { useState } from 'react';
import { reviewLevel } from '../../copy';
import type { GateValue, ReviewValue, ServerIssue } from '../../process';
import { buildReviewPatch, diffSection, mergeReviewFromServer, hasChanges, untouchedKeys } from '../../settings/patch';
import { Button, Card, Field, Notice } from '../../ui';
import { Actions, DiffView, IssueList, readFreshConfig, sendPatch, type SectionProps } from './shared';

export const REVIEW_LEVELS = ['quick', 'standard', 'deep'] as const;

export interface ReviewForm {
  enabled: boolean;
  level: (typeof REVIEW_LEVELS)[number];
  inline: boolean;
}

/** Los defaults del server (`ReviewConfig`): apagado, estándar, comentarios en línea. */
export function reviewFormFrom(saved: ReviewValue | undefined): ReviewForm {
  return { enabled: saved?.enabled ?? false, level: saved?.level ?? 'standard', inline: saved?.inline ?? true };
}

/** El `process.review` a guardar: lo del formulario y `by_repo` tal como está (sólo lectura). */
export function buildReview(form: ReviewForm, saved: ReviewValue | undefined): ReviewValue {
  return { ...form, ...(saved?.by_repo ? { by_repo: saved.by_repo } : {}) };
}

export function ReviewSection({ workspaceId, config, onSaved }: SectionProps) {
  const saved = (config.process as { review?: ReviewValue } | undefined)?.review;
  const [form, setForm] = useState<ReviewForm>(() => reviewFormFrom(saved));
  const [issues, setIssues] = useState<ServerIssue[]>([]);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const review = buildReview(form, saved);
  const diff = diffSection('review', config, review);
  const byRepo = Object.entries(saved?.by_repo ?? {});

  const save = async () => {
    setBusy(true);
    const fresh = await readFreshConfig(workspaceId);
    if (!fresh.ok) {
      setBusy(false);
      setIssues([]);
      setMessage(fresh.message);
      return;
    }
    const current = (fresh.config.process as { review?: ReviewValue } | undefined)?.review;
    const r = await sendPatch(workspaceId, buildReviewPatch(mergeReviewFromServer(current, form)));
    setBusy(false);
    if (r.ok) {
      setIssues([]);
      setMessage('');
      onSaved(r.res, 'Guardado: el review.');
    } else {
      setIssues(r.issues);
      setMessage(r.message);
    }
  };

  return (
    <Card title="Review automático">
      <p className="muted">
        Un agente independiente busca problemas en el código de cada historia antes del merge.
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <label className="check">
          <input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} /> Activar el review automático
        </label>
        <Field label="Nivel" help={reviewLevel(form.level).hint} id="review-level">
          {(p) => (
            <select {...p} value={form.level} onChange={(e) => setForm({ ...form, level: e.target.value as ReviewForm['level'] })}>
              {REVIEW_LEVELS.map((l) => (
                <option key={l} value={l}>
                  {reviewLevel(l).label}
                </option>
              ))}
            </select>
          )}
        </Field>
        <label className="check">
          <input type="checkbox" checked={form.inline} onChange={(e) => setForm({ ...form, inline: e.target.checked })} /> Comentarios en línea en el PR
        </label>
        <p className="muted">Si los apagás, el review se publica como un solo comentario.</p>
        <h3>Nivel por repo</h3>
        {byRepo.length === 0 ? (
          <p className="muted">Ningún repo tiene un nivel propio. Los niveles por repo se cambian por CLI (`sdlc server integrations apply`).</p>
        ) : (
          <>
            <ul className="settings-readonly">
              {byRepo.map(([repo, lvl]) => (
                <li key={repo}>
                  <code>{repo}</code>: {reviewLevel(lvl).label}
                </li>
              ))}
            </ul>
            <p className="muted">Sólo lectura. Se cambian por CLI (`sdlc server integrations apply`) y se conservan al guardar.</p>
          </>
        )}
        <DiffView diff={diff} untouched={[...untouchedKeys('review'), 'process (menos review)']} />
        <IssueList issues={issues} message={message} />
        <Actions>
          <Button variant="primary" type="submit" disabled={busy || !hasChanges(diff)}>
            Guardar review
          </Button>
          <Button onClick={() => { setForm(reviewFormFrom(saved)); setIssues([]); setMessage(''); }}>Descartar</Button>
        </Actions>
      </form>
    </Card>
  );
}

/** Gate: sólo lectura. Se cambia por CLI. */
export function GateSection({ config }: { config: Record<string, unknown> }) {
  const gate = (config.process as { gate?: GateValue } | undefined)?.gate;
  const repos = Object.entries(gate?.by_repo ?? {});
  return (
    <Card title="Gate">
      <Notice tone="info">
        Esta sección es sólo de lectura. Las rutas protegidas y el release se cambian por CLI: editá el archivo de integraciones y corré{' '}
        <code>sdlc server integrations apply</code>.
      </Notice>
      {gate?.lock_repro_tests !== undefined && (
        <p>Tests de reproducción bloqueados: {gate.lock_repro_tests ? 'sí' : 'no'}.</p>
      )}
      {repos.length === 0 ? (
        <p className="muted">Ningún repo tiene rutas protegidas ni release configurados.</p>
      ) : (
        repos.map(([repo, cfg]) => (
          <section key={repo} className="settings-repo">
            <h3>
              <code>{repo}</code>
            </h3>
            <h4>Rutas protegidas</h4>
            {(cfg.protected_paths ?? []).length === 0 ? (
              <p className="muted">Ninguna.</p>
            ) : (
              <div className="table-wrap">
                <table className="table table--stack">
                  <thead>
                    <tr>
                      <th>Patrón</th>
                      <th>Motivo</th>
                      <th>Excepción</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(cfg.protected_paths ?? []).map((p, i) => (
                      <tr key={i}>
                        <td data-label="Patrón">
                          <code>{p.path}</code>
                        </td>
                        <td data-label="Motivo">{p.reason}</td>
                        <td data-label="Excepción">{p.exception ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <h4>Release</h4>
            {cfg.release ? (
              <ul className="settings-readonly">
                <li>
                  Patrones de tag: {cfg.release.tag_patterns.map((t) => <code key={t}>{t} </code>)}
                </li>
                <li>Roles que aprueban: {(cfg.release.approver_roles ?? []).join(', ') || 'sin roles propios'}</li>
                {cfg.release.self_signoff !== undefined && (
                  <li>Quien pide el release puede aprobarlo: {cfg.release.self_signoff ? 'sí' : 'no'}</li>
                )}
              </ul>
            ) : (
              <p className="muted">Sin puerta de release.</p>
            )}
          </section>
        ))
      )}
    </Card>
  );
}
