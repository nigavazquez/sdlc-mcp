import { z } from 'zod';
import { approvalRefsOf, currentApprovals, type Flow } from '@sdlc/core';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { FlowStore } from '../../state/index.js';
import { resolveFlowForCtx } from './flow-access.js';
import { assertRole } from './role-guard.js';
import { assertFlowNotAborted } from './abort-flow.js';

export const ExportBacklogInput = z.object({
  flow_id: z.string().min(1),
  format: z.enum(['json', 'markdown']).default('json'),
});
export type ExportBacklogInput = z.input<typeof ExportBacklogInput>;

export const BACKLOG_EXPORT_SCHEMA = 'sdlc.backlog-export/v1';

/**
 * `export_backlog` (RFC jira-y-flujo-configurable, "Backlog aprobado exportable"): con
 * `creation: external` sdlc-mcp no crea los tickets, así que el backlog aprobado sale en un
 * formato que la persona (o la herramienta de la empresa) usa para crearlos. Sólo lee: no
 * escribe en el flow ni en el sistema de tareas.
 *
 * El JSON está versionado (`sdlc.backlog-export/v1`): sumar campos no rompe a quien lo lee.
 */
export function makeExportBacklogTool(store: FlowStore) {
  return {
    name: 'export_backlog',
    description:
      'Exports the approved backlog draft (epic + stories with acceptance criteria, component and repo) so the tickets can be created in another tool. Only for standard flows with `creation: external` and a current approval of the acceptance criteria; read-only. format=json returns `sdlc.backlog-export/v1` (with sha256 and approved_by); format=markdown returns the same as a readable list. Requires role pmo, tech-lead or product-manager.',
    inputSchema: ExportBacklogInput,
    handler: async (input: ExportBacklogInput, ctx: TenantCtx) => {
      const { flow_id } = input;
      const format = input.format ?? 'json';
      const resolved = await resolveFlowForCtx(store, ctx, flow_id, { archived: 'read' });
      if (!resolved.ok) return { ok: false, error: resolved.error };
      const flow = resolved.flow;

      const roleDenied = assertRole(ctx, ['pmo', 'tech-lead', 'product-manager'], 'export_backlog', flow.project);
      if (roleDenied) return { ok: false, error: roleDenied };
      const abortedDenied = assertFlowNotAborted(flow, 'export_backlog');
      if (abortedDenied) return { ok: false, error: abortedDenied };

      if (flow.creation !== 'external') {
        return {
          ok: false,
          error:
            'export_backlog es para flows con creation: external (las tareas las crea otra herramienta). ' +
            'Este flow crea las tareas con sdlc-mcp: usá create_epic y create_stories.',
        };
      }
      if (flow.origin === 'ticket') {
        return {
          ok: false,
          error:
            'export_backlog no aplica a un flow abierto desde un ticket: los tickets ya existen y están en el sistema de tareas. ' +
            'Es para flows estándar con creation: external.',
        };
      }
      const draft = flow.backlog_draft;
      if (!draft) {
        return {
          ok: false,
          error: 'Todavía no hay borrador de backlog: enviálo con submit_backlog_draft y pedí la aprobación de los criterios.',
          next_actions: ['get_flow_state'],
        };
      }
      const vigente = currentApprovals(await store.listApprovals(flow.flow_id), approvalRefsOf(flow)).acceptance_criteria;
      if (!vigente) {
        return {
          ok: false,
          error:
            `El borrador de backlog (versión ${draft.sha256.slice(0, 12)}) no tiene una aprobación vigente de los criterios: ` +
            'no se exporta algo que nadie confirmó. Pedí la aprobación (request_approval con artifact acceptance_criteria) y volvé a llamar.',
          next_actions: ['get_flow_state'],
        };
      }

      const doc = buildBacklogExport(flow, draft, vigente.approved_by);
      if (format === 'markdown') {
        return { ok: true, data: { format, sha256: doc.sha256, approved_by: doc.approved_by, markdown: renderExportMarkdown(doc) } };
      }
      return { ok: true, data: { format, export: doc } };
    },
  };
}

export interface BacklogExport {
  schema: typeof BACKLOG_EXPORT_SCHEMA;
  flow_id: string;
  sha256: string;
  approved_by: string;
  epic: { title: string; description: string };
  stories: Array<{
    key: string;
    title: string;
    description: string;
    acceptance_criteria: string[];
    component?: string;
    repo?: string;
  }>;
}

export function buildBacklogExport(
  flow: Pick<Flow, 'flow_id' | 'components'>,
  draft: NonNullable<Flow['backlog_draft']>,
  approvedBy: string,
): BacklogExport {
  const repos = new Map((flow.components ?? []).map((c) => [c.name, c.repo]));
  return {
    schema: BACKLOG_EXPORT_SCHEMA,
    flow_id: flow.flow_id,
    sha256: draft.sha256,
    approved_by: approvedBy,
    epic: { title: draft.epic.title, description: draft.epic.description },
    stories: draft.stories.map((s, i) => {
      const repo = s.component ? repos.get(s.component) : undefined;
      return {
        key: `s${i + 1}`,
        title: s.title,
        description: s.description,
        acceptance_criteria: s.acceptance_criteria,
        ...(s.component ? { component: s.component } : {}),
        ...(repo ? { repo } : {}),
      };
    }),
  };
}

export function renderExportMarkdown(doc: BacklogExport): string {
  const lines = [
    `# ${doc.epic.title}`,
    '',
    doc.epic.description.trim() || '_Sin descripción._',
    '',
    `Backlog aprobado por ${doc.approved_by} (versión ${doc.sha256.slice(0, 12)}, sha256 completo: ${doc.sha256}).`,
  ];
  for (const s of doc.stories) {
    lines.push('', `## ${s.key}. ${s.title}`, '');
    if (s.component) lines.push(`Componente: ${s.component}${s.repo ? ` (${s.repo})` : ''}`, '');
    lines.push(s.description.trim() || '_Sin descripción._', '', 'Criterios de aceptación:', '');
    for (const c of s.acceptance_criteria) lines.push(`- ${c}`);
  }
  lines.push('');
  return lines.join('\n');
}
