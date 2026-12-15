import type { ReactNode } from 'react';
import { api, ApiError, type IntegrationRow } from '../../api';
import { issuesAt, normalizeIssues, type ServerIssue } from '../../process';
import { provider } from '../../copy';
import { Field, Notice } from '../../ui';
import type { Diff } from '../../settings/patch';
import {
  descriptorFor,
  PROVIDERS_BY_SECTION,
  switchTool,
  type FieldDescriptor,
  type SettingsSection,
  type ToolForm,
  type ToolRef,
} from '../../settings/providers';

export type Config = Record<string, unknown>;

/** Lo que cada sección le devuelve a la pantalla tras guardar. */
export interface Saved {
  integration: IntegrationRow;
  warnings: string[];
}

export interface SectionProps {
  workspaceId: string;
  /** Config guardada (vacía si el workspace no tiene integración). */
  config: Config;
  onSaved: (res: Saved, message: string) => void;
}

export type SendResult = { ok: true; res: Saved } | { ok: false; issues: ServerIssue[]; message: string };

/** Manda un PATCH y deja los `issues` del 400 listos para mostrarlos junto al campo. */
export async function sendPatch(workspaceId: string, body: unknown): Promise<SendResult> {
  try {
    const res = await api.patchIntegration(workspaceId, body);
    return { ok: true, res: { integration: res.integration, warnings: res.warnings ?? [] } };
  } catch (err) {
    if (err instanceof ApiError) {
      const issues = normalizeIssues(err.issues);
      return { ok: false, issues, message: issues.length ? '' : err.message };
    }
    return { ok: false, issues: [], message: 'No se pudo guardar. Revisá la conexión y probá de nuevo.' };
  }
}

export type FreshConfig = { ok: true; config: Config; hasRow: boolean } | { ok: false; message: string };

/** Relee la integración del server justo antes de guardar: lo que se manda parte de lo vigente, no de lo cargado con la página. */
export async function readFreshConfig(workspaceId: string): Promise<FreshConfig> {
  try {
    const r = await api.integration(workspaceId);
    return { ok: true, config: (r.integration?.config as Config | undefined) ?? {}, hasRow: r.integration !== null };
  } catch {
    return {
      ok: false,
      message:
        'No se pudo leer la configuración actual, así que no se guardó nada. Revisá la conexión y probá de nuevo; si sigue, recargá la página.',
    };
  }
}

/** Issues del server que caen en un campo del formulario de una herramienta. */
export function toolIssueMap(issues: ServerIssue[], base: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const i of issues) {
    const m = i.path.startsWith(`${base}.settings.`)
      ? i.path.slice(`${base}.settings.`.length).split(/[.[]/)[0]
      : i.path === `${base}.secret_ref`
        ? 'secret_ref'
        : i.path === `${base}.kind`
          ? 'kind'
          : i.path === `${base}.settings`
            ? 'settings'
            : null;
    if (m) out[m] = out[m] ? `${out[m]} ${i.message}` : i.message;
  }
  return out;
}

/** Issues que no caen en ninguno de los campos mostrados. */
export function leftover(issues: ServerIssue[], shownPaths: string[]): ServerIssue[] {
  return issues.filter((i) => !shownPaths.some((p) => i.path === p || i.path.startsWith(`${p}.`) || i.path.startsWith(`${p}[`)));
}

export function IssueList({ issues, message }: { issues: ServerIssue[]; message?: string }) {
  if (issues.length === 0 && !message) return null;
  return (
    <Notice tone="bad" title="El server no aceptó el cambio.">
      {message}
      {issues.length > 0 && (
        <ul className="settings-issues">
          {issues.map((i, k) => (
            <li key={k}>
              {i.path && <code>{i.path}</code>} {i.message}
            </li>
          ))}
        </ul>
      )}
    </Notice>
  );
}

export { issuesAt };

// --- vista de cambios ---

const showVal = (v?: string) => (v === undefined ? '' : v);

export function DiffView({ diff, untouched }: { diff: Diff; untouched?: string[] }) {
  const sameList = [...(untouched ?? []), ...diff.same];
  return (
    <div className="settings-diff" aria-label="Cambios antes de guardar">
      <h3>Cambios antes de guardar</h3>
      {diff.changes.length === 0 && <p className="muted">No hay cambios para guardar.</p>}
      <div className="diff">
        {diff.changes.map((c) => (
          <div key={c.path}>
            {c.kind !== 'added' && (
              <div className="d">
                - {c.path}: {showVal(c.before)}
              </div>
            )}
            {c.kind !== 'removed' && (
              <div className="a">
                + {c.path}: {showVal(c.after)}
              </div>
            )}
          </div>
        ))}
        {sameList.length > 0 && <div className="same">Queda igual: {sameList.join(', ')}</div>}
      </div>
    </div>
  );
}

// --- formulario de una herramienta ---

function FieldControl({
  f,
  value,
  error,
  id,
  onChange,
}: {
  f: FieldDescriptor;
  value: string | boolean | string[] | undefined;
  error?: string;
  id: string;
  onChange: (v: string | boolean | string[]) => void;
}) {
  if (f.type === 'bool') {
    return (
      <div className="field">
        <label className="check">
          <input type="checkbox" checked={value === true} onChange={(e) => onChange(e.target.checked)} /> {f.label}
        </label>
        <small>{f.help}</small>
        {error && (
          <small className="field-error" role="alert">
            {error}
          </small>
        )}
      </div>
    );
  }
  if (f.type === 'multi') {
    const list = Array.isArray(value) ? value : [];
    return (
      <fieldset className="field settings-fieldset">
        <legend>{f.label}</legend>
        {(f.options ?? []).map((o) => (
          <label key={o} className="check">
            <input
              type="checkbox"
              checked={list.includes(o)}
              onChange={(e) => onChange(e.target.checked ? [...list, o] : list.filter((x) => x !== o))}
            />{' '}
            {o}
          </label>
        ))}
        <small>{f.help}</small>
        {error && (
          <small className="field-error" role="alert">
            {error}
          </small>
        )}
      </fieldset>
    );
  }
  return (
    <Field label={f.required ? `${f.label} (obligatorio)` : f.label} help={f.help} error={error} id={id}>
      {(p) =>
        f.type === 'json' ? (
          <textarea
            {...p}
            className="json"
            rows={4}
            placeholder={f.placeholder}
            value={typeof value === 'string' ? value : ''}
            onChange={(e) => onChange(e.target.value)}
          />
        ) : (
          <input
            {...p}
            type="text"
            placeholder={f.placeholder}
            value={typeof value === 'string' ? value : ''}
            onChange={(e) => onChange(e.target.value)}
          />
        )
      }
    </Field>
  );
}

/**
 * Formulario de una herramienta: elige el kind, pide la referencia al secreto (texto con ejemplo,
 * nunca el valor) y los campos del descriptor. Un kind sin descriptor muestra el editor JSON de
 * sus settings.
 */
export function ToolFields({
  section,
  form,
  saved,
  errors,
  idPrefix,
  onChange,
}: {
  section: SettingsSection;
  form: ToolForm;
  saved: ToolRef | undefined | null;
  errors: Record<string, string>;
  idPrefix: string;
  onChange: (f: ToolForm) => void;
}) {
  const d = descriptorFor(section, form.kind);
  const known = PROVIDERS_BY_SECTION[section];
  const custom = form.other && !d;
  return (
    <div>
      <div className="settings-tools" role="group" aria-label="Herramienta">
        {known.map((k) => {
          const c = provider(k.kind);
          return (
            <button
              key={k.kind}
              type="button"
              className="settings-tool"
              aria-pressed={form.kind === k.kind}
              onClick={() => onChange(switchTool(section, saved, k.kind))}
            >
              {c.label}
              <small>{k.hint}</small>
            </button>
          );
        })}
        <button
          type="button"
          className="settings-tool"
          aria-pressed={custom}
          onClick={() => !custom && onChange({ kind: '', secret_ref: '', values: {}, json: '{}', other: true })}
        >
          Otra herramienta
          <small>Para una herramienta sin formulario: se cargan sus settings como JSON.</small>
        </button>
      </div>
      {errors.kind && (
        <p className="error" role="alert">
          {errors.kind}
        </p>
      )}
      {custom && (
        <Field label="Nombre de la herramienta (kind)" help="Por ejemplo notion o confluence." error={undefined} id={`${idPrefix}-kind`}>
          {(p) => (
            <input
              {...p}
              type="text"
              value={form.kind}
              onChange={(e) => onChange({ ...form, kind: e.target.value })}
            />
          )}
        </Field>
      )}
      {d && <p className="muted">{d.hint}</p>}
      {(d ? d.secret : custom && form.kind !== '') && (
        <Field
          label={d?.secretLabel || 'Referencia del secreto'}
          help={
            <>
              {d?.secretHelp || 'Dónde está guardado el secreto, nunca el secreto.'} Ejemplo:{' '}
              <code>{d?.secretExample || 'aws-sm://nombre'}</code> o <code>env://VAR</code>.
            </>
          }
          error={errors.secret_ref}
          id={`${idPrefix}-secret`}
        >
          {(p) => (
            <input
              {...p}
              type="text"
              className="mono"
              autoComplete="off"
              placeholder={d?.secretExample || 'aws-sm://nombre'}
              value={form.secret_ref}
              onChange={(e) => onChange({ ...form, secret_ref: e.target.value })}
            />
          )}
        </Field>
      )}
      {d?.fields.map((f) => (
        <FieldControl
          key={f.key}
          f={f}
          id={`${idPrefix}-${f.key}`}
          value={form.values[f.key]}
          error={errors[f.key]}
          onChange={(v) => onChange({ ...form, values: { ...form.values, [f.key]: v } })}
        />
      ))}
      {custom && form.kind !== '' && (
        <Field
          label="Settings (JSON)"
          help="Objeto JSON con los settings de esta herramienta. Sólo referencias a secretos, nunca valores."
          error={errors.settings}
          id={`${idPrefix}-json`}
        >
          {(p) => (
            <textarea {...p} className="json" rows={6} value={form.json} onChange={(e) => onChange({ ...form, json: e.target.value })} />
          )}
        </Field>
      )}
    </div>
  );
}

export function Actions({ children }: { children: ReactNode }) {
  return <div className="row settings-actions">{children}</div>;
}
