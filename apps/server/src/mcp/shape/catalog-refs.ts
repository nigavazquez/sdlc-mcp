import type { Catalog, CatalogManifest, CatalogManifestEntry } from '@sdlc/catalog';
import type { CommonInput } from './common-input.js';

/**
 * Referencias al catálogo local (RFC optimizer-tokens, § API / Contracts, REQ-10).
 *
 * El hook del CLI declara en cada llamada el digest de su catálogo local y los sha256 de
 * los archivos que verificó (`catalog: {digest, have}`). Cuando el digest es el vigente
 * del server, lo que el cliente ya tiene viaja como referencia y no como contenido:
 *
 *  - `claim_story` y `get_implementation_context`: cada skill con su sha en `have` sale
 *    como `{id, version, summary}`, y `base_path` va una sola vez en `data`; las que
 *    faltan, inline como hoy.
 *  - `get_role_prompt`: si el cliente tiene todos los archivos del bundle (rol, fase,
 *    skills y templates), sale el índice `{role, phase, version, read_first, on_demand,
 *    base_path}` sin markdown. Si le falta alguno, el bundle de siempre con refs (y su
 *    `base_path`) para las skills y templates que sí tiene; el system prompt va inline.
 *
 * Las refs no llevan sha256 ni path (#112). El sha ya lo verificó el hook antes de
 * declararlo en `have`. El path se deduce del lugar de la ref: una skill es
 * `base_path` + `skills/{id}.md` y un template `base_path` + `templates/{id}.md` (ver
 * `localPathOf`); las refs van en `skills` o `templates` y las entradas de `on_demand`
 * llevan `kind`, así que no hay ambigüedad. `read_first` lleva paths explícitos.
 *
 * Nunca da error: sin `catalog`, con otro digest, con sha desconocidos o si el snapshot
 * no se pudo armar, sale el contenido completo de lo que el cliente no tiene verificado.
 *
 * Es independiente de `verbose`: `verbose` decide qué campos viajan y `catalog` cómo
 * viaja el contenido del catálogo. Una ref no le quita información al agente (lleva el
 * path del archivo que el hook verificó por sha), y el rollback de las refs es apagar el
 * hook (RFC § Rollback, paso 2), no `VERBOSE_RESPONSES`.
 *
 * Las refs sólo salen del manifest que el server calcula sobre su propio catálogo: un
 * `have` falso sólo le niega contenido a quien lo declara.
 */

/** Donde el CLI guarda el catálogo local: una carpeta por digest (hex sin `sha256:`). */
export const LOCAL_CATALOG_ROOT = '~/.@nigav-sdlc-mcp/catalog';

/** Cuándo leer un template del índice: los templates no tienen frontmatter que lo diga. */
export const TEMPLATE_WHEN = 'al redactar el artefacto de la fase';

/** Una skill o template que el cliente tiene: el archivo es `base_path` + `localPathOf`. */
export interface CatalogRef {
  id: string;
  version: string;
  summary: string;
}

/**
 * Dónde está una skill o un template dentro del catálogo local, relativo a `base_path`.
 * Es la regla que el agente aplica para leer una ref (skill-catalogo-local); el manifest
 * del CLI usa los mismos paths.
 */
export function localPathOf(kind: 'skill' | 'template', id: string): string {
  return `${kind === 'skill' ? 'skills' : 'templates'}/${id}.md`;
}

export interface CatalogIndexEntry {
  id: string;
  /** Con el id da el archivo: `localPathOf(kind, id)`, relativo a `base_path`. */
  kind: 'skill' | 'template';
  /** Cuándo leerla: la primera oración de la `description` de la skill, recortada. */
  when: string;
}

/** Tope de `when` en el índice (#112): una línea que alcanza para decidir si leer. */
export const WHEN_MAX_CHARS = 100;

/** La primera oración de `text`, cortada a `WHEN_MAX_CHARS` (con `…` si se cortó). */
export function shortWhen(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const m = /^(.+?[.!?])(\s|$)/.exec(flat);
  const first = m ? m[1]! : flat;
  if (first.length <= WHEN_MAX_CHARS) return first;
  const cut = first.slice(0, WHEN_MAX_CHARS - 1);
  const atWord = cut.lastIndexOf(' ');
  return `${(atWord > WHEN_MAX_CHARS / 2 ? cut.slice(0, atWord) : cut).replace(/[\s,;:]+$/, '')}…`;
}

export interface RolePromptIndex {
  role: string;
  phase: string;
  version: string;
  /** Relativas a `base_path`: el prompt del rol y el de la fase. Se leen siempre. */
  read_first: string[];
  /** Skills y templates de la fase: se leen cuando la fase lo pide. */
  on_demand: CatalogIndexEntry[];
  base_path: string;
  /** Recomendaciones de la fase, sólo si las declara. */
  model_hint?: unknown;
  effort_hint?: unknown;
  delegate?: unknown;
}

/** Lo que el server sabe de su catálogo para resolver refs: el manifest y los `when`. */
export interface CatalogRefSource {
  manifest: CatalogManifest;
  /** `description` del frontmatter de cada skill, por id. */
  skillWhen: Record<string, string>;
}

export interface CatalogRefStats {
  /** ¿El cliente declaró el digest vigente? */
  hit: boolean;
  refs: number;
  inline: number;
}

/**
 * La fuente de refs de un `Catalog`, armada una vez por proceso (el catálogo no cambia
 * mientras el server corre). Si falla, el próximo pedido reintenta.
 */
export function catalogRefSourceFrom(catalog: Catalog): () => Promise<CatalogRefSource> {
  let pending: Promise<CatalogRefSource> | undefined;
  const build = async (): Promise<CatalogRefSource> => {
    const { manifest } = await catalog.snapshot();
    const skillWhen: Record<string, string> = {};
    for (const e of manifest.entries) {
      if (e.kind === 'skill') skillWhen[e.id] = await catalog.getSkillDescription(e.id);
    }
    return { manifest, skillWhen };
  };
  return () => {
    pending ??= build().catch((err: unknown) => {
      pending = undefined;
      throw err;
    });
    return pending;
  };
}

type Data = Record<string, unknown>;

function asRecord(v: unknown): Data | undefined {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Data) : undefined;
}

/** `sha256:abc…` y `abc…` son el mismo digest; el hex se compara en minúsculas. */
function hex(value: string): string {
  return value.trim().toLowerCase().replace(/^sha256:/, '');
}

const TOOLS_WITH_SKILLS = new Set(['claim_story', 'get_implementation_context']);

/** ¿Esta tool devuelve contenido de catálogo que se pueda pasar a refs? */
export function hasCatalogContent(toolName: string): boolean {
  return TOOLS_WITH_SKILLS.has(toolName) || toolName === 'get_role_prompt';
}

interface Resolver {
  base: string;
  /** La entrada si el cliente la tiene verificada; si no, `undefined`. */
  had: (kind: CatalogManifestEntry['kind'], id: string) => CatalogManifestEntry | undefined;
  ref: (e: CatalogManifestEntry) => CatalogRef;
}

function resolverFor(declared: NonNullable<CommonInput['catalog']>, manifest: CatalogManifest): Resolver | undefined {
  const digest = hex(manifest.digest);
  if (hex(declared.digest) !== digest) return undefined;
  const have = new Set(declared.have.map(hex));
  const byKey = new Map(manifest.entries.map((e) => [`${e.kind}:${e.id}`, e]));
  const base = `${LOCAL_CATALOG_ROOT}/${digest}/`;
  return {
    base,
    had: (kind, id) => {
      const e = byKey.get(`${kind}:${id}`);
      return e && have.has(e.sha256) ? e : undefined;
    },
    ref: (e) => ({ id: e.id, version: e.version, summary: e.summary }),
  };
}

/**
 * Las skills/templates de `items` que el cliente tiene, como refs; el resto tal cual.
 * Un item sin `id` (o que no está en el manifest) queda inline.
 */
function refItems(items: unknown, kind: 'skill' | 'template', r: Resolver, stats: CatalogRefStats): unknown {
  if (!Array.isArray(items)) return items;
  return items.map((item) => {
    const id = asRecord(item)?.id;
    const e = typeof id === 'string' ? r.had(kind, id) : undefined;
    if (e) {
      stats.refs += 1;
      return r.ref(e);
    }
    stats.inline += 1;
    return item;
  });
}

function ids(items: unknown): string[] | undefined {
  if (!Array.isArray(items)) return undefined;
  const out: string[] = [];
  for (const item of items) {
    const id = asRecord(item)?.id;
    if (typeof id !== 'string') return undefined;
    out.push(id);
  }
  return out;
}

/** El índice de `get_role_prompt`, o `undefined` si al cliente le falta algún archivo. */
function rolePromptIndex(data: Data, r: Resolver, source: CatalogRefSource): RolePromptIndex | undefined {
  const { role, phase, version } = data;
  const skillIds = ids(data.skills);
  const templateIds = ids(data.templates);
  if (typeof role !== 'string' || typeof phase !== 'string' || typeof version !== 'string') return undefined;
  if (!skillIds || !templateIds) return undefined;

  const roleEntry = r.had('role', role);
  const phaseEntry = r.had('phase', `${role}.${phase}`);
  if (!roleEntry || !phaseEntry) return undefined;

  const onDemand: CatalogIndexEntry[] = [];
  for (const [kind, list] of [
    ['skill', skillIds],
    ['template', templateIds],
  ] as const) {
    for (const id of list) {
      const e = r.had(kind, id);
      if (!e) return undefined;
      onDemand.push({
        id,
        kind,
        when: shortWhen(kind === 'skill' ? source.skillWhen[id] || e.summary : TEMPLATE_WHEN),
      });
    }
  }
  return {
    role,
    phase,
    version,
    read_first: [roleEntry.path, phaseEntry.path],
    on_demand: onDemand,
    base_path: r.base,
    ...(data.model_hint !== undefined ? { model_hint: data.model_hint } : {}),
    ...(data.effort_hint !== undefined ? { effort_hint: data.effort_hint } : {}),
    ...(data.delegate !== undefined ? { delegate: data.delegate } : {}),
  };
}

/**
 * Cuántas piezas de catálogo viajan inline cuando no hay refs: las skills de
 * `claim_story` / `get_implementation_context`, y en `get_role_prompt` las skills, los
 * templates y el system prompt (rol + fase, una pieza). Para `sdlc.catalog.inline`.
 */
export function countCatalogInline(toolName: string, result: unknown): number {
  const r0 = asRecord(result);
  const data = asRecord(r0?.data);
  if (!r0 || r0.ok !== true || !data || !hasCatalogContent(toolName)) return 0;
  const len = (v: unknown) => (Array.isArray(v) ? v.length : 0);
  if (TOOLS_WITH_SKILLS.has(toolName)) return len(data.skills);
  return len(data.skills) + len(data.templates) + 1;
}

/**
 * Pasa a refs el contenido de catálogo que el cliente declaró tener. Nunca modifica
 * `result`; un rechazo, una tool sin contenido de catálogo o un `catalog` que no aplica
 * devuelven `result` tal cual.
 */
export function applyCatalogRefs(
  toolName: string,
  result: unknown,
  declared: CommonInput['catalog'],
  source: CatalogRefSource,
): { result: unknown; stats: CatalogRefStats } {
  const r0 = asRecord(result);
  const data = asRecord(r0?.data);
  const miss = () => ({ result, stats: { hit: false, refs: 0, inline: countCatalogInline(toolName, result) } });
  if (!declared || !r0 || r0.ok !== true || !data || !hasCatalogContent(toolName)) return miss();
  const r = resolverFor(declared, source.manifest);
  if (!r) return miss();
  const stats: CatalogRefStats = { hit: true, refs: 0, inline: 0 };

  if (TOOLS_WITH_SKILLS.has(toolName)) {
    const skills = refItems(data.skills, 'skill', r, stats);
    return { result: { ...r0, data: withBase({ ...data, skills }, r, stats) }, stats };
  }

  // get_role_prompt
  const index = rolePromptIndex(data, r, source);
  if (index) {
    stats.refs = index.read_first.length + index.on_demand.length;
    return { result: { ...r0, data: index }, stats };
  }
  const skills = refItems(data.skills, 'skill', r, stats);
  const templates = refItems(data.templates, 'template', r, stats);
  // El system prompt (rol + fase) va inline: al cliente le falta al menos uno de los dos
  // o alguna pieza del índice, y el bundle de siempre es lo que sabe leer.
  stats.inline += 1;
  return { result: { ...r0, data: withBase({ ...data, skills, templates }, r, stats) }, stats };
}

/** `base_path` una vez por respuesta, sólo si salió alguna ref (sus paths son relativos). */
function withBase(data: Data, r: Resolver, stats: CatalogRefStats): Data {
  return stats.refs > 0 ? { ...data, base_path: r.base } : data;
}
