/**
 * Sección "Proceso" y destinos de documentos de la pestaña Integración (RFC
 * jira-y-flujo-configurable, historia #263). Son las funciones que arman lo que el panel
 * muestra y lo que guarda. La validación de las reglas NO está acá: la hace el server con
 * `validateIntegrationConfig` al guardar y el panel sólo muestra sus errores junto al campo.
 */

import { FlowCreation, FlowOrigin as FlowOriginEnum, FunctionalQaMode } from '@sdlc/core';
import type { FlowOrigin } from '@sdlc/core';

export type { FlowOrigin };
export type FunctionalQa = FunctionalQaMode;
export type CreationDefault = FlowCreation;

export const FLOW_ORIGINS: readonly FlowOrigin[] = FlowOriginEnum.options;
export const FUNCTIONAL_QA_VALUES: readonly FunctionalQa[] = FunctionalQaMode.options;
export const CREATION_VALUES: readonly CreationDefault[] = FlowCreation.options;

export type CreationByRepo = NonNullable<ProcessValue['creation']['by_repo']>;
export type RepoMode = CreationByRepo[string]['mode'];
export const REPO_MODES: readonly RepoMode[] = ['managed', 'none'];

/** Una fila de `process.creation.by_repo` tal como la edita la persona. */
export interface RepoRow {
  repo: string;
  mode: RepoMode;
}

/** Lo que guarda la API en `process` (mismo contrato que `ProcessConfig` del server). */
export interface ProcessValue {
  flow_origins: FlowOrigin[];
  default_origin: FlowOrigin;
  creation: {
    default: CreationDefault;
    allow_override: boolean;
    /** Excepciones por repo. Sin ninguna, la clave no va. */
    by_repo?: Record<string, { mode: 'managed' | 'none' }>;
  };
  docs: { allow_override: boolean };
  functional_qa: FunctionalQa;
  /**
   * `process.review` lo escribe `integrations apply`; el panel no lo edita pero lo conserva al
   * guardar. Ausente en el default: el server lo completa.
   */
  review?: ReviewValue;
  /** Igual que `review`: lo escribe `integrations apply`, el panel lo conserva al guardar. */
  gate?: GateValue;
}

export interface GateValue {
  lock_repro_tests?: boolean;
  by_repo?: Record<
    string,
    {
      protected_paths?: Array<{ path: string; reason: string; exception?: string }>;
      release?: { tag_patterns: string[]; approver_roles?: string[]; self_signoff?: boolean };
    }
  >;
}

export interface ReviewValue {
  enabled?: boolean;
  inline?: boolean;
  level?: 'quick' | 'standard' | 'deep';
  by_repo?: Record<string, 'quick' | 'standard' | 'deep'>;
}

/** Los defaults de hoy: sin `process` el workspace se comporta como siempre. */
export function defaultProcess(): ProcessValue {
  return {
    flow_origins: ['standard'],
    default_origin: 'standard',
    creation: { default: 'managed', allow_override: false },
    docs: { allow_override: false },
    functional_qa: 'off',
  };
}

/** El formulario arranca de lo guardado; lo que falte vale el default. */
export function processFormFrom(saved: Partial<ProcessValue> | undefined | null): ProcessValue {
  const d = defaultProcess();
  return {
    flow_origins: saved?.flow_origins?.length ? [...saved.flow_origins] : d.flow_origins,
    default_origin: saved?.default_origin ?? d.default_origin,
    creation: { ...d.creation, ...saved?.creation },
    docs: { ...d.docs, ...saved?.docs },
    functional_qa: saved?.functional_qa ?? d.functional_qa,
    ...(saved?.review ? { review: structuredClone(saved.review) } : {}),
    ...(saved?.gate ? { gate: structuredClone(saved.gate) } : {}),
  };
}

/** Marca o desmarca un origen. No corrige el default: si queda fuera, el server lo reporta. */
export function toggleOrigin(form: ProcessValue, origin: FlowOrigin, on: boolean): ProcessValue {
  const has = form.flow_origins.includes(origin);
  if (on === has) return form;
  const next = on
    ? FLOW_ORIGINS.filter((o) => o === origin || form.flow_origins.includes(o))
    : form.flow_origins.filter((o) => o !== origin);
  return { ...form, flow_origins: next };
}

// --- creación por repo ---

export function repoRowsFrom(byRepo: CreationByRepo | undefined): RepoRow[] {
  return Object.entries(byRepo ?? {}).map(([repo, { mode }]) => ({ repo, mode }));
}

/** Las filas en la forma que se guarda. Las que no tienen repo no van (ver `repoRowErrors`). */
export function byRepoFrom(rows: RepoRow[]): CreationByRepo {
  return Object.fromEntries(rows.filter((r) => r.repo.trim()).map((r) => [r.repo.trim(), { mode: r.mode }]));
}

/**
 * Lo que el server no puede ver porque se pierde al armar el objeto: filas sin repo y claves
 * idénticas. El resto (dos formas del mismo repo, modo no admitido) lo valida el server.
 */
export function repoRowErrors(rows: RepoRow[]): Record<number, string> {
  const errors: Record<number, string> = {};
  const seen = new Set<string>();
  rows.forEach((r, i) => {
    const repo = r.repo.trim();
    if (!repo) errors[i] = 'Falta el repo';
    else if (seen.has(repo)) errors[i] = 'Este repo ya está en la lista';
    seen.add(repo);
  });
  return errors;
}

/** Issues del server que caen en la fila de `repo` (el server guarda las claves en minúsculas). */
export function repoIssues(issues: ServerIssue[], repo: string): ServerIssue[] {
  const base = `process.creation.by_repo.${repo.trim()}`.toLowerCase();
  return issues.filter((i) => {
    const p = i.path.toLowerCase();
    return p === base || p === `${base}.mode`;
  });
}

// --- destinos de documentos ---

export interface DocDraft {
  kind: string;
  secret_ref: string;
  /** JSON de `settings` tal como lo edita la persona. */
  settings: string;
}

export interface DocRef {
  kind: string;
  secret_ref?: string;
  settings: Record<string, unknown>;
}

export interface DocFormState {
  drafts: DocDraft[];
  /** Índice del destino principal dentro de `drafts`. */
  primary: number;
}

function draftOf(ref: DocRef): DocDraft {
  return { kind: ref.kind, secret_ref: ref.secret_ref ?? '', settings: JSON.stringify(ref.settings ?? {}, null, 2) };
}

/** `doc_store` guardado (objeto o lista, el principal primero) al estado del formulario. */
export function docFormFrom(saved: DocRef | DocRef[] | undefined | null): DocFormState {
  if (!saved) return { drafts: [], primary: 0 };
  const list = Array.isArray(saved) ? saved : [saved];
  return { drafts: list.map(draftOf), primary: 0 };
}

export function addDocDraft(state: DocFormState): DocFormState {
  return { ...state, drafts: [...state.drafts, { kind: '', secret_ref: '', settings: '{}' }] };
}

export function removeDocDraft(state: DocFormState, index: number): DocFormState {
  const drafts = state.drafts.filter((_, i) => i !== index);
  let primary = state.primary;
  if (index < primary) primary -= 1;
  else if (index === primary) primary = 0;
  return { drafts, primary: Math.min(primary, Math.max(drafts.length - 1, 0)) };
}

export function setPrimaryDoc(state: DocFormState, index: number): DocFormState {
  return { ...state, primary: index };
}

export type DocBuild = { ok: true; value: DocRef | DocRef[] | undefined } | { ok: false; errors: Record<string, string> };

/**
 * Arma el `doc_store` a guardar: sin destinos, nada; con uno, el objeto de siempre; con
 * varios, la lista con el principal primero (el resto conserva su orden). Sólo revisa lo que
 * el server no puede ver: que `settings` sea JSON de objeto y que cada destino tenga kind.
 * Las claves de `errors` son rutas como las del server (`doc_store[1].settings`).
 */
export function buildDocStore(state: DocFormState): DocBuild {
  const errors: Record<string, string> = {};
  const refs: DocRef[] = state.drafts.map((d, i) => {
    const kind = d.kind.trim();
    if (!kind) errors[`doc_store[${i}].kind`] = 'Falta el kind del destino';
    let settings: Record<string, unknown> = {};
    try {
      const parsed: unknown = d.settings.trim() ? JSON.parse(d.settings) : {};
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('no es un objeto');
      settings = parsed as Record<string, unknown>;
    } catch {
      errors[`doc_store[${i}].settings`] = 'settings tiene que ser un objeto JSON válido';
    }
    const secret = d.secret_ref.trim();
    return { kind, ...(secret ? { secret_ref: secret } : {}), settings };
  });
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  if (refs.length === 0) return { ok: true, value: undefined };
  const primaryIdx = Math.min(state.primary, refs.length - 1);
  const primary = refs[primaryIdx]!;
  if (refs.length === 1) return { ok: true, value: primary };
  return { ok: true, value: [primary, ...refs.filter((_, i) => i !== primaryIdx)] };
}

/**
 * El server numera `doc_store[i]` según la lista guardada (principal primero); el formulario
 * conserva el orden de carga. Reescribe las rutas del server al índice del formulario.
 */
export function remapDocIssues(issues: ServerIssue[], state: DocFormState): ServerIssue[] {
  const n = state.drafts.length;
  const primary = Math.min(state.primary, n - 1);
  const order = n > 1 ? [primary, ...state.drafts.map((_, i) => i).filter((i) => i !== primary)] : [0];
  const fix = (t: string) =>
    t.replace(/^doc_store\[(\d+)\]/, (m, d: string) => (order[Number(d)] === undefined ? m : `doc_store[${order[Number(d)]}]`));
  return issues.map((i) => ({ path: fix(i.path), message: fix(i.message) }));
}

/** La config completa a enviar: reemplaza `process` y `doc_store`, conserva lo demás. */
export function buildIntegrationConfig(
  current: Record<string, unknown> | undefined,
  process: ProcessValue,
  docStore: DocRef | DocRef[] | undefined,
): Record<string, unknown> {
  const { doc_store: _prev, process: _prevProcess, ...rest } = current ?? {};
  return { ...rest, ...(docStore ? { doc_store: docStore } : {}), process };
}

// --- errores del server ---

export interface ServerIssue {
  path: string;
  message: string;
}

/**
 * Normaliza los `issues` del server: los de `validateIntegrationConfig` traen `path` como
 * cadena; los de zod (cuerpo inválido) lo traen como arreglo.
 */
export function normalizeIssues(raw: unknown): ServerIssue[] {
  if (!Array.isArray(raw)) return [];
  const out: ServerIssue[] = [];
  for (const i of raw) {
    if (typeof i !== 'object' || i === null) continue;
    const { path, message } = i as { path?: unknown; message?: unknown };
    if (typeof message !== 'string') continue;
    const p = Array.isArray(path)
      ? path.reduce<string>((acc, seg) => (typeof seg === 'number' ? `${acc}[${seg}]` : acc ? `${acc}.${seg}` : String(seg)), '')
      : typeof path === 'string'
        ? path
        : '';
    out.push({ path: p, message });
  }
  return out;
}

function under(path: string, field: string): boolean {
  return path === field || path.startsWith(`${field}.`) || path.startsWith(`${field}[`);
}

/** Mensajes de un campo: los issues cuya ruta es la del campo o cuelga de ella. */
export function issuesAt(issues: ServerIssue[], path: string): string[] {
  return issues.filter((i) => under(i.path, path)).map((i) => i.message);
}

/** Issues que no caen en ningún campo mostrado: se muestran juntos, con su ruta. */
export function unplacedIssues(issues: ServerIssue[], knownPaths: string[]): ServerIssue[] {
  return issues.filter((i) => !knownPaths.some((p) => under(i.path, p)));
}

// --- lectura de lo guardado ---

export interface DocStoreBadge {
  kind: string;
  secret_ref?: string;
  primary: boolean;
}

/** Los destinos de documentos para mostrar, con el principal marcado. Objeto o lista. */
export function docStoreBadges(saved: DocRef | DocRef[] | undefined | null): DocStoreBadge[] {
  if (!saved) return [];
  const list = Array.isArray(saved) ? saved : [saved];
  return list.map((r, i) => ({ kind: r.kind, ...(r.secret_ref ? { secret_ref: r.secret_ref } : {}), primary: i === 0 }));
}

/** Textos de la sección con el nombre configurado de `flow` (no hay "flow" fijo). */
export function processCopy(flowSingular: string, flowPlural: string) {
  return {
    origins: `Desde dónde arranca un ${flowSingular}`,
    defaultOrigin: `Origen por defecto de un ${flowSingular} nuevo`,
    creationOverride: `Permitir elegir quién crea las tareas al abrir un ${flowSingular}`,
    docsOverride: `Permitir elegir los destinos de documentos al abrir un ${flowSingular}`,
    hint: `Esto se aplica a los ${flowPlural} nuevos; los abiertos no cambian.`,
  };
}
