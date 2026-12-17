import { z } from 'zod';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { FlowStore, FlowSummary } from '../../state/index.js';
import { MAX_FLOW_RESULTS, matchFlows, parseQuery } from '../../state/flow-search.js';
import { allowsUnscopedCtx } from '../../config.js';
import { filterVisibleFlows } from './flow-access.js';

export const FindFlowsInput = z.object({
  query: z.string().describe('Palabras del título o del slug, o la clave de un ticket (PRJ-12, 649, #649). De 2 a 200 caracteres.'),
});
export type FindFlowsInput = z.infer<typeof FindFlowsInput>;

export const FIND_FLOWS_NOTE = 'El acceso a cada documento se pide en el sistema donde está publicado.';
const NO_RESULTS_NOTE = 'No hay flows que coincidan con todas las palabras. Probá con menos palabras o con la clave del ticket.';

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
export function makeFindFlowsTool(store: FlowStore) {
  return {
    name: 'find_flows',
    description:
      'Finds flows by words of the title or slug, or by a ticket key, among the workspaces of your token, without knowing the flow id. ' +
      'Examples: "notificaciones correo", "checkout", "PRJ-12", "#649". All words must match, in any order, ignoring case and accents. ' +
      'Returns up to 10 flows with the full flow_id (use it with get_flow_state), workspace, phase, status, last update and links to the PRD, RFC or change note.',
    inputSchema: FindFlowsInput,
    handler: async (input: FindFlowsInput, ctx: TenantCtx) => {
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
      const projects = ctx.workspaces ? Object.keys(ctx.workspaces) : undefined;
      const summaries = await store.listFlowSummaries(ctx.tenantId, projects);
      const visible = await filterVisibleFlows(store, ctx, summaries);
      const matches = matchFlows(visible, parsed.words, parsed.whole);
      const shown = matches.slice(0, MAX_FLOW_RESULTS).map(resultOf);
      const searched = projects ? [...projects].sort() : [...new Set(visible.map((f) => f.project))].sort();
      const hasDocs = shown.some((f) => f.docs);
      const note = matches.length === 0 ? NO_RESULTS_NOTE : hasDocs ? FIND_FLOWS_NOTE : undefined;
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
