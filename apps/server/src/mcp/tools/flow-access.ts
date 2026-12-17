import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { Flow, Story } from '@sdlc/core';
import type { FlowStore } from '../../state/index.js';
import { assertFlowAccess, assertWorkspaceAccess } from './workspace-access.js';
import { noteCallScope } from '../call-scope.js';
import { allowsUnscopedCtx } from '../../config.js';

/**
 * Resultado de leer el workspace de un id de recurso.
 *
 * Los tres casos se distinguen porque el caller responde distinto a cada uno, y la
 * diferencia entre los dos de error es deliberada: un id ajeno se nombra como tal,
 * un id que no tiene forma de id es un typo y se responde "no existe".
 */
export type ResourceIdParse =
  | { kind: 'ok'; workspaceId: string }
  | { kind: 'other-tenant' }
  | { kind: 'unaddressable' };

/**
 * Saca el `workspace_id` de un `flow_id` (`tenant:project:slug`) o de un `story_id`
 * (`flow_id::external_id`), **sin tocar el store**. `flow.project` *es* el
 * `workspace_id`, así que el id ya dice a qué workspace pertenece el recurso.
 *
 * No es un `split(':')[1]`: se saca el prefijo `${ctx.tenantId}:`, que es un valor
 * conocido, y recién ahí se lee hasta el próximo `:`. `tenantId` sale de `TENANT_ID`
 * como `z.string().default('default')`, sin restricción de charset, así que un
 * `TENANT_ID=a:b` haría que un split ingenuo devolviera el segmento equivocado.
 */
export function workspaceFromResourceId(ctx: TenantCtx, id: string): ResourceIdParse {
  const prefix = `${ctx.tenantId}:`;
  if (!id.startsWith(prefix)) {
    // Con separador y otro prefijo tiene forma de id de otro tenant; sin separador
    // no es direccionable y lo tratamos como inexistente.
    return id.includes(':') ? { kind: 'other-tenant' } : { kind: 'unaddressable' };
  }
  const rest = id.slice(prefix.length);
  const end = rest.indexOf(':');
  const workspaceId = end === -1 ? rest : rest.slice(0, end);
  if (!workspaceId) return { kind: 'unaddressable' };
  return { kind: 'ok', workspaceId };
}

export type FlowResolution =
  | { ok: true; flow: Flow }
  | { ok: false; error: string };

/**
 * Resuelve un flow y autoriza el acceso, en ese orden y en un solo lugar.
 *
 * Los cuatro primeros pasos **no leen el store**, y eso es el diseño y no una
 * optimización: como el id nombra el workspace, se puede denegar antes de saber si el
 * recurso existe. Para un no-miembro la respuesta es entonces idéntica exista o no el
 * flow, que es lo que cierra el oráculo. Para un miembro el paso 5 sigue diciendo "no
 * existe": quien pasó el paso 4 podría ver ese flow si existiera, así que decírselo no
 * filtra nada y mantiene debuggeable un typo.
 *
 * Devuelve una unión discriminada, no `Flow | null` más un mensaje aparte, para que el
 * caller no pueda usar el flow sin haber mirado el `ok`.
 */
export async function resolveFlowForCtx(
  store: FlowStore,
  ctx: TenantCtx,
  flowId: string,
  opts: ResolveOpts = {},
): Promise<FlowResolution> {
  const parsed = workspaceFromResourceId(ctx, flowId);
  if (parsed.kind === 'other-tenant') {
    return { ok: false, error: 'Flow belongs to a different tenant' };
  }
  if (parsed.kind === 'unaddressable') {
    // Un slug suelto (sin ':') sólo se busca si la tool lo pidió; las demás lo rechazan sin leer el store.
    if (opts.bySlug === 'read' && !flowId.includes(':')) return resolveBySlug(store, ctx, flowId, opts);
    return { ok: false, error: bareFlowIdError(flowId, opts.bySlug === 'read') };
  }

  const deniedByClaim = await assertWorkspaceAccessWithAlias(store, ctx, parsed.workspaceId);
  if (deniedByClaim) return { ok: false, error: deniedByClaim };

  const flow = await store.getFlow(flowId);
  if (!flow) return { ok: false, error: `Unknown flow: ${flowId}. ${FIND_FLOWS_HINT}` };

  // Backstop contra el record cargado: el parseo es una heurística sobre un string
  // del caller, la autoridad es el record.
  const denied = assertFlowAccess(ctx, flow);
  if (denied) return { ok: false, error: denied };

  // Pasó las guardas de acceso: recién ahora se anota el workspace del flow para trazas y logs.
  noteCallScope({ workspaceId: flow.project });

  // Historial de un workspace unido: sólo lo leen las tools que lo piden en forma explícita.
  if (flow.merged_from && opts.archived !== 'read') {
    noteCallScope({ archivedWriteRejected: flow.flow_id });
    return { ok: false, error: archivedFlowError(flow, opts.taskUrl) };
  }

  return { ok: true, flow };
}

/** Qué hace una tool con un flow archivado (de un workspace unido): por defecto se rechaza. */
export interface ResolveOpts {
  /** `'read'`: la tool sólo lee, así que puede ver el historial. Cualquier otra, incluida una futura, falla cerrada. */
  archived?: 'read';
  /**
   * `'read'`: la tool acepta el slug solo (sin `tenant:workspace:`) y lo busca entre los workspaces
   * del token. Sólo las dos tools de lectura lo piden; cualquier otra, incluida una futura, falla cerrada.
   */
  bySlug?: 'read' | undefined;
  /** Link a la tarea original, para el mensaje de rechazo (lo pone `resolveStoryForCtx`). */
  taskUrl?: string;
}

/**
 * Membresía con alias: si el workspace del id se unió a otro (`merged_into`), la membresía
 * se evalúa contra el destino, **siempre** que haya alias, aunque el token todavía liste el
 * workspace viejo (un access token vive hasta una hora). El alias es un dato del workspace
 * y no del flow, así que la respuesta a quien no es miembro es idéntica exista o no el flow.
 * Si no hay acceso, el mensaje es el de siempre con el nombre que vino en el id. No se
 * encadenan alias (la unión lo impide).
 */
export async function assertWorkspaceAccessWithAlias(
  store: FlowStore,
  ctx: TenantCtx,
  workspaceId: string,
): Promise<string | null> {
  return (await workspaceAccessWithAlias(store, ctx, workspaceId)).denied;
}

/** Igual que `assertWorkspaceAccessWithAlias`, y además devuelve el destino de la unión (una sola consulta al alias). */
export async function workspaceAccessWithAlias(
  store: FlowStore,
  ctx: TenantCtx,
  workspaceId: string,
  /** El destino ya consultado de este workspace (`into` puede ser undefined si no se unió): evita repetir la consulta. */
  known?: { into: string | undefined },
): Promise<{ denied: string | null; into: string | undefined }> {
  const direct = assertWorkspaceAccess(ctx, workspaceId);
  // Sin claim `workspaces` el alias no ayuda y no se consulta: el mensaje es el de falta de claim (o pasa
  // en dev) y `into` queda sin resolver. Quien lo necesite en dev, lo consulta aparte.
  if (!ctx.workspaces) return { denied: direct, into: undefined };
  const into = known ? known.into : await store.getWorkspaceMergedInto(workspaceId);
  if (!into) return { denied: direct, into };
  if (assertWorkspaceAccess(ctx, into) === null) return { denied: null, into };
  // El token puede traer el workspace viejo: se arma el denegado sin él, con el mismo texto de siempre.
  const { [workspaceId]: _viejo, ...resto } = ctx.workspaces;
  return { denied: direct ?? assertWorkspaceAccess({ ...ctx, workspaces: resto }, workspaceId), into };
}

/**
 * La regla de visibilidad de un flow, en un solo lugar: la usan la consulta por slug y `find_flows`.
 * Un flow cuenta sólo si el ctx tiene acceso al workspace actual del flow (`flow.project`) y al del
 * id (con alias: en un archivado, el del id es el viejo). Lo que no se puede ver no se cuenta ni se
 * nombra: quien llama filtra con esto ANTES de comparar, contar u ordenar. Sin el claim `workspaces`
 * falla cerrado (salvo `SDLC_ALLOW_UNSCOPED_CTX`). El alias de cada workspace se consulta una vez.
 */
export async function filterVisibleFlows<T extends { flow_id: string; project: string; tenant_id: string }>(
  store: FlowStore,
  ctx: TenantCtx,
  items: readonly T[],
  /** El alias de un workspace que quien llama ya consultó, para no repetirlo. */
  known?: { workspaceId: string; into: string | undefined },
): Promise<T[]> {
  const byWorkspace = new Map<string, boolean>();
  const idWorkspaceVisible = async (workspaceId: string): Promise<boolean> => {
    let ok = byWorkspace.get(workspaceId);
    if (ok === undefined) {
      const alias = known && known.workspaceId === workspaceId ? { into: known.into } : undefined;
      ok = (await workspaceAccessWithAlias(store, ctx, workspaceId, alias)).denied === null;
      byWorkspace.set(workspaceId, ok);
    }
    return ok;
  };
  const visible: T[] = [];
  for (const f of items) {
    const idWs = workspaceFromResourceId(ctx, f.flow_id);
    if (idWs.kind !== 'ok') continue;
    if (assertFlowAccess(ctx, { tenant_id: f.tenant_id, project: f.project })) continue;
    if (!(await idWorkspaceVisible(idWs.workspaceId))) continue;
    visible.push(f);
  }
  return visible;
}

const FLOW_ID_FORMAT = 'tenant:workspace:slug';

/** Qué hacer cuando no se tiene el id: es la misma frase para un flow ajeno y para uno que no existe. */
const FIND_FLOWS_HINT =
  'Si no tenés el id, buscalo con find_flows (palabras del título, el slug o la clave del ticket).';

/** Error para un id sin ':' que no se pudo resolver: empieza igual que siempre y dice cómo se escribe. */
function bareFlowIdError(id: string, searched: boolean): string {
  return searched
    ? `Unknown flow: ${id}. No hay un flow con ese slug en tus workspaces. Formato del id completo: ${FLOW_ID_FORMAT}. ${FIND_FLOWS_HINT}`
    : `Unknown flow: ${id}. Esta tool necesita el id completo (${FLOW_ID_FORMAT}), no el slug solo. ` +
        `get_flow_state devuelve el id completo si le pasás el slug. ${FIND_FLOWS_HINT}`;
}

/**
 * Busca un flow por slug entre los workspaces del token y lo resuelve con su id completo, por el
 * camino de siempre (así la autorización es la misma). Un candidato cuenta sólo si el ctx tiene acceso
 * al workspace actual del flow (`flow.project`) y al del id (con alias): lo que no se puede ver no
 * se cuenta ni se nombra, y da la misma respuesta que un slug que no existe.
 */
async function resolveBySlug(
  store: FlowStore,
  ctx: TenantCtx,
  slug: string,
  opts: ResolveOpts,
): Promise<FlowResolution> {
  const notFound: FlowResolution = { ok: false, error: bareFlowIdError(slug, true) };
  // Sin el claim `workspaces` no hay con qué acotar la búsqueda: sólo se abre en dev/tests.
  // El mensaje no depende de si el flow existe, y no dice que no existe ni ofrece el id completo
  // (también se rechaza sin el claim): sólo dice cómo volver a tener el claim.
  if (!ctx.workspaces && !allowsUnscopedCtx()) {
    return {
      ok: false,
      error:
        `Tu token no trae el claim "workspaces", así que no se puede consultar un flow por slug ni buscarlo con find_flows ` +
        `(tampoco sirve el id completo). Volvé a autenticarte contra el MCP: borrá el token cacheado del cliente y repetí el login OAuth.`,
    };
  }
  const found = await store.listFlowsBySlug(ctx.tenantId, slug, ctx.workspaces ? Object.keys(ctx.workspaces) : undefined);
  const visible = await filterVisibleFlows(store, ctx, found);
  if (visible.length === 0) return notFound;
  if (visible.length > 1) {
    return {
      ok: false,
      error:
        `En tus workspaces hay ${visible.length} flows con el slug "${slug}": ` +
        `${visible.map((f) => (f.merged_from ? `${f.flow_id} (archivado, historial del workspace "${f.merged_from}")` : f.flow_id)).join(', ')}. ` +
        `Usá el id completo (${FLOW_ID_FORMAT}).`,
    };
  }
  return resolveFlowForCtx(store, ctx, visible[0]!.flow_id, { ...opts, bySlug: undefined });
}

function archivedFlowError(flow: Flow, taskUrl?: string): string {
  return (
    `El flow "${flow.flow_id}" es historial de "${flow.merged_from}", que se unió a "${flow.project}": ` +
    `se puede leer, no modificar.${taskUrl ? ` Su tarea está en ${taskUrl}.` : ''} ` +
    `Para retomar el trabajo, abrí un flow nuevo en "${flow.project}".`
  );
}

/** Formato del id de historia, para que un `Unknown story` diga cómo se escribe (#380). */
export const STORY_ID_FORMAT = 'flow_id::external_id';

/** `Unknown story: X`, con el formato esperado y cómo conseguir los ids. */
export function unknownStory(storyId: string): string {
  return `Unknown story: ${storyId}. Formato del id: ${STORY_ID_FORMAT}; los ids están en get_flow_state (stories).`;
}

export type BareKeyResolution = { ok: true; storyId: string } | { ok: false; error: string };

const norm = (k: string) => k.trim().replace(/^#/, '');

/**
 * Resuelve una clave sola (`KAN-5`, `380`, `#380`) al `story_id` completo, si hay una única
 * historia viva con ese `external_id` en los workspaces del usuario. Sólo mira workspaces a
 * los que el ctx tiene acceso: una clave ajena no se distingue de una inexistente.
 */
export async function resolveBareStoryKey(
  store: FlowStore,
  ctx: TenantCtx,
  key: string,
): Promise<BareKeyResolution> {
  const wanted = norm(key);
  const projects = ctx.workspaces ? Object.keys(ctx.workspaces) : undefined;
  const found = await store.listLiveStoriesByExternalId(ctx.tenantId, wanted, projects);
  const matches = found.map((st) => st.story_id);
  if (matches.length === 1) return { ok: true, storyId: matches[0]! };
  if (matches.length === 0) return { ok: false, error: unknownStory(key) };
  return {
    ok: false,
    error:
      `La clave "${key}" es ambigua: coincide con ${matches.length} historias. ` +
      `Usá el id completo (${STORY_ID_FORMAT}): ${matches.join(', ')}.`,
  };
}

export type StoryResolution =
  | { ok: true; story: Story; flow: Flow }
  | { ok: false; error: string };

/**
 * Igual que `resolveFlowForCtx` pero entrando por `story_id`, que es
 * `flow_id::external_id` — así que el mismo parseo da el workspace y el gate temprano
 * corre idéntico, sin leer el store.
 *
 * Devuelve las dos entidades porque los nueve callers usan las dos.
 */
export async function resolveStoryForCtx(
  store: FlowStore,
  ctx: TenantCtx,
  storyId: string,
  opts: ResolveOpts = {},
): Promise<StoryResolution> {
  const parsed = workspaceFromResourceId(ctx, storyId);
  if (parsed.kind === 'other-tenant') {
    return { ok: false, error: 'Flow belongs to a different tenant' };
  }
  if (parsed.kind === 'unaddressable') {
    // El sustantivo es el del recurso que pidió el caller: decir "Unknown flow" sobre
    // un story_id lo manda a buscar el recurso equivocado.
    return { ok: false, error: unknownStory(storyId) };
  }

  const deniedByClaim = await assertWorkspaceAccessWithAlias(store, ctx, parsed.workspaceId);
  if (deniedByClaim) return { ok: false, error: deniedByClaim };

  const story = await store.getStory(storyId);
  if (!story) return { ok: false, error: unknownStory(storyId) };

  // El flow se resuelve por el camino completo: vuelve a pasar por el gate y por el
  // backstop, que es lo que cubre una story cuyo flow_id apunta a otro workspace.
  const resolvedFlow = await resolveFlowForCtx(store, ctx, story.flow_id, { ...opts, taskUrl: story.external_url });
  if (!resolvedFlow.ok) return { ok: false, error: resolvedFlow.error };

  return { ok: true, story, flow: resolvedFlow.flow };
}
