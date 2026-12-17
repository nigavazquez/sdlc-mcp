import { z } from 'zod';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { FlowStore, FlowSummary } from '../../state/index.js';
import { MAX_FLOW_RESULTS, MAX_QUERY_LENGTH, matchFlows, parseQuery } from '../../state/flow-search.js';
import { allowsUnscopedCtx } from '../../config.js';
import { filterVisibleFlows, workspaceAccessWithAlias } from './flow-access.js';

/** Tope del nombre de workspace: sobra para un id y corta lo absurdo antes del store. */
const MAX_WORKSPACE_LENGTH = 100;

export const FindFlowsInput = z.object({
  query: z
    .string()
    .trim()
    .max(MAX_QUERY_LENGTH)
    .describe('Palabras del título o del slug, o la clave de un ticket (PRJ-12, 649, #649). De 2 a 200 caracteres.'),
  workspace: z
    .string()
    .max(MAX_WORKSPACE_LENGTH)
    .optional()
    .describe('Opcional: busca sólo en este workspace de tu token. Si se unió a otro, busca en su historial.'),
});
export type FindFlowsInput = z.infer<typeof FindFlowsInput>;

export const FIND_FLOWS_NOTE = 'El acceso a cada documento se pide en el sistema donde está publicado.';
const NO_RESULTS_NOTE = 'No hay flows que coincidan con todas las palabras. Probá con menos palabras o con la clave del ticket.';

/** Destino del log `flow.search` (pino). */
export interface FindFlowsLogger {
  info(obj: Record<string, unknown>, msg?: string): void;
}

function resultOf(f: FlowSummary) {
  const docs = {
    ...(f.prd_url ? { prd: f.prd_url } : {}),
    ...(f.rfc_url ? { rfc: f.rfc_url } : {}),
    ...(f.change_note_url ? { change_note: f.change_note_url } : {}),
  };
  return {
    flow_id: f.flow_id,
    title: f.title,
    workspace: f.project,
    phase: f.current_phase,
    status: f.status,
    updated_at: f.updated_at,
    ...(f.merged_from ? { merged_from: f.merged_from } : {}),
    ...(Object.keys(docs).length ? { docs } : {}),
  };
}

/**
 * Busca flows por palabras del título o del slug, o por la clave de un ticket, entre los que el
 * token puede ver. Lo que no ve no se cuenta ni se nombra: el filtro de visibilidad corre ANTES de
 * comparar, contar y ordenar, así que `total`, `has_more` y las notas salen sólo de lo visible.
 */
export function makeFindFlowsTool(store: FlowStore, deps: { logger?: FindFlowsLogger } = {}) {
  return {
    name: 'find_flows',
    description:
      'Finds flows by words of the title or slug, or by a ticket key, among the workspaces of your token, without knowing the flow id. ' +
      'Examples: "notificaciones correo", "checkout", "PRJ-12", "#649". All words must match, in any order, ignoring case and accents. ' +
      'Returns up to 10 flows with the full flow_id (use it with get_flow_state), workspace, phase, status, last update and links to the PRD, RFC or change note.',
    inputSchema: FindFlowsInput,
    handler: async (input: FindFlowsInput, ctx: TenantCtx) => {
      const started = Date.now();
      const parsed = parseQuery(input.query);
      if (!parsed.ok) return { ok: false, error: parsed.error };
      // Sin el claim `workspaces` no hay con qué acotar la búsqueda: sólo se abre en dev/tests.
      if (!ctx.workspaces && !allowsUnscopedCtx()) {
        return {
          ok: false,
          error:
            'Tu token no trae el claim "workspaces", así que no se puede buscar: volvé a autenticarte contra el MCP ' +
            '(borrá el token cacheado del cliente y repetí el login OAuth).',
        };
      }
      // `workspace` acota a uno del token, con la misma regla de membresía (y alias) de siempre: sin
      // membresía responde igual exista o no, y si se unió a otro, sólo se ve su historial en el destino.
      let projects = ctx.workspaces ? Object.keys(ctx.workspaces) : undefined;
      let historyOf: string | undefined;
      let known: { workspaceId: string; into: string | undefined } | undefined;
      const requested = input.workspace?.trim();
      if (requested) {
        const access = await workspaceAccessWithAlias(store, ctx, requested);
        if (access.denied) return { ok: false, error: access.denied };
        // Sin claim (sólo dev) el helper no consulta el alias; se consulta acá, ya autorizado.
        const into = ctx.workspaces ? access.into : await store.getWorkspaceMergedInto(requested);
        known = { workspaceId: requested, into };
        projects = [into ?? requested];
        if (into) historyOf = requested;
      }
      const summaries = await store.listFlowSummaries(ctx.tenantId, projects);
      const inScope = historyOf ? summaries.filter((f) => f.merged_from === historyOf) : summaries;
      const visible = await filterVisibleFlows(store, ctx, inScope, known);
      const matches = matchFlows(visible, parsed.words, parsed.whole);
      const shown = matches.slice(0, MAX_FLOW_RESULTS).map(resultOf);
      // Con el claim, los workspaces del token (o el pedido). Sin claim (sólo dev/tests con
      // SDLC_ALLOW_UNSCOPED_CTX) no hay lista del token: salen los workspaces de los flows visibles del
      // tenant, que no dependen del texto buscado ni de qué flows coinciden.
      const searched = requested ? [requested] : projects ? [...projects].sort() : [...new Set(visible.map((f) => f.project))].sort();
      const hasDocs = shown.some((f) => f.docs);
      const note = matches.length === 0 ? NO_RESULTS_NOTE : hasDocs ? FIND_FLOWS_NOTE : undefined;
      deps.logger?.info(
        // Sólo números: nada del texto buscado, de los títulos ni de los ids.
        { evt: 'flow.search', results: shown.length, has_more: matches.length > shown.length, workspaces_count: searched.length, duration_ms: Date.now() - started },
        'flow.search',
      );
      return {
        ok: true,
        data: {
          query: input.query.trim(),
          searched_workspaces: searched,
          total: matches.length,
          has_more: matches.length > shown.length,
          flows: shown,
          ...(note ? { note } : {}),
        },
        next_actions: shown.length === 1 ? [`get_flow_state({flow_id:${JSON.stringify(shown[0]!.flow_id)}})`] : [],
      };
    },
  };
}
