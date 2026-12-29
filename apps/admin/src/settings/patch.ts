/**
 * Lo que arma el body del PATCH por sección y la vista de cambios (RFC admin-ux-redesign).
 * Guardar una sección manda sólo su clave: las demás quedan como están en el server.
 */

import type { ProcessValue, ReviewValue } from '../process';
import type { SettingsSection, ToolRef } from './providers';

export type PatchSection = SettingsSection | 'process' | 'review';

/** Subclaves de `process` que guarda la sección Proceso (review y gate tienen la suya). */
export const PROCESS_KEYS = ['flow_origins', 'default_origin', 'creation', 'docs', 'functional_qa'] as const;

/** `{ [section]: value }`; `null` borra la herramienta. */
export function buildToolPatch(section: SettingsSection, value: ToolRef | ToolRef[] | null): Record<string, unknown> {
  return { [section]: value };
}

export function buildProcessPatch(form: ProcessValue): { process: Record<string, unknown> } {
  const process: Record<string, unknown> = {};
  for (const k of PROCESS_KEYS) process[k] = form[k];
  return { process };
}

export function buildReviewPatch(review: ReviewValue): { process: { review: ReviewValue } } {
  return { process: { review } };
}

/**
 * El `process.review` a guardar: del server vigente (releído justo antes del PATCH) se parte entero,
 * incluido `by_repo`, y se pisan sólo los campos que el formulario edita. Nunca usa lo cargado con la página.
 */
export function mergeReviewFromServer(
  current: ReviewValue | undefined,
  edited: Pick<ReviewValue, 'enabled' | 'level' | 'inline'>,
): ReviewValue {
  return { ...current, enabled: edited.enabled, level: edited.level, inline: edited.inline };
}

type Creation = ProcessValue['creation'];

/**
 * El `process.creation` a guardar (tres vías): parte del server vigente, releído justo antes del
 * PATCH, y aplica sólo lo que la persona cambió respecto de lo cargado con la página. Así lo que
 * escribió `integrations apply` mientras tanto no se pisa.
 */
export function mergeCreationFromServer(current: Creation, loaded: Creation, edited: Creation): Creation {
  const byRepo = { ...current.by_repo };
  for (const k of Object.keys(loaded.by_repo ?? {})) if (!edited.by_repo?.[k]) delete byRepo[k];
  for (const [k, v] of Object.entries(edited.by_repo ?? {})) {
    if (loaded.by_repo?.[k]?.mode !== v.mode) byRepo[k] = v;
  }
  // Un `by_repo: {}` que ya estaba guardado se deja; si no, sin excepciones la clave no va.
  const keep = Object.keys(byRepo).length > 0 || (current.by_repo !== undefined && Object.keys(current.by_repo).length === 0);
  return {
    default: edited.default !== loaded.default ? edited.default : current.default,
    allow_override: edited.allow_override !== loaded.allow_override ? edited.allow_override : current.allow_override,
    ...(keep ? { by_repo: byRepo } : {}),
  };
}

/** Lo guardado de una sección, en la misma forma que el body que se va a mandar. */
export function currentOf(section: PatchSection, config: Record<string, unknown> | undefined): unknown {
  const c = config ?? {};
  if (section === 'process') {
    const p = (c.process ?? {}) as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of PROCESS_KEYS) if (p[k] !== undefined) out[k] = p[k];
    return out;
  }
  if (section === 'review') return ((c.process ?? {}) as Record<string, unknown>).review;
  return c[section];
}

// --- vista de cambios ---

export interface DiffEntry {
  path: string;
  kind: 'added' | 'removed' | 'changed';
  before?: string;
  after?: string;
}

export interface Diff {
  changes: DiffEntry[];
  /** Rutas que no cambian ("queda igual"). */
  same: string[];
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function flatten(value: unknown, prefix: string, out: Map<string, string>): void {
  if (isObj(value) && Object.keys(value).length > 0) {
    for (const k of Object.keys(value).sort()) flatten(value[k], prefix ? `${prefix}.${k}` : k, out);
  } else if (value !== undefined) {
    out.set(prefix, JSON.stringify(value));
  }
}

/** Diff por clave entre lo guardado y lo que se va a guardar, con `prefix` como raíz de las rutas. */
export function diffValues(prefix: string, before: unknown, after: unknown): Diff {
  const a = new Map<string, string>();
  const b = new Map<string, string>();
  flatten(before, prefix, a);
  flatten(after, prefix, b);
  const paths = [...new Set([...a.keys(), ...b.keys()])].sort();
  const changes: DiffEntry[] = [];
  const same: string[] = [];
  for (const p of paths) {
    const x = a.get(p);
    const y = b.get(p);
    if (x === y) same.push(p);
    else if (x === undefined) changes.push({ path: p, kind: 'added', after: y });
    else if (y === undefined) changes.push({ path: p, kind: 'removed', before: x });
    else changes.push({ path: p, kind: 'changed', before: x, after: y });
  }
  return { changes, same };
}

/** Diff de una sección; `null` en `after` es borrarla. */
export function diffSection(section: PatchSection, config: Record<string, unknown> | undefined, after: unknown): Diff {
  const prefix = section === 'review' ? 'process.review' : section;
  return diffValues(prefix, currentOf(section, config), after === null ? undefined : after);
}

const TOP_KEYS = ['task_system', 'doc_store', 'pr_provider', 'process'] as const;

/** Claves de primer nivel que el guardado no toca ("queda igual"). */
export function untouchedKeys(section: PatchSection): string[] {
  const own = section === 'review' ? 'process' : section;
  return TOP_KEYS.filter((k) => k !== own);
}

/** Vista de cambios del JSON completo (Avanzado). */
export function diffConfig(before: unknown, after: unknown): Diff {
  return diffValues('', before, after);
}

export function hasChanges(d: Diff): boolean {
  return d.changes.length > 0;
}
