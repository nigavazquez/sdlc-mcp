import type { TaskItem, TenantCtx } from '@sdlc/adapters-contracts';
import type { Flow } from '@sdlc/core';
import type { TaskSystemProvider } from '../adapters/task-system-provider.js';
import { isRetryableTaskSystemError, type TicketSource } from '../adapters/ticket-source.js';
import { buildTicketDraft, type TicketDraft, type TicketProblem } from './ticket-draft.js';

/** ¿El error de lectura es de disponibilidad (red, timeout, 429, 5xx), y por lo tanto reintentable? */
export const isRetryable = isRetryableTaskSystemError;

export const problemLines = (problems: TicketProblem[]): string =>
  problems.map((p) => `- ${p.external_id}: ${p.problem}`).join('\n');

export type AnchorRead =
  | { ok: true; anchor: TaskItem; draft: TicketDraft }
  | { ok: false; error: string; data?: Record<string, unknown> };

/**
 * Lee el ancla y, en una segunda llamada, sus hijos o links; valida y arma el borrador. No
 * escribe nada. La comparten `start_flow` (arma el flow) y `sync_ticket_spec` (rearma el borrador
 * de un flow que ya existe).
 */
export async function readAnchorDraft(args: {
  key: string;
  /** El origen ticket del workspace: sus settings, su nombre para los mensajes y cómo leer links. */
  source: TicketSource;
  /** El flow contra el que se resuelve el adapter (en `start_flow`, uno provisorio). */
  flow: Flow;
  ctx: TenantCtx;
  taskSystemProvider: TaskSystemProvider;
  tool: 'start_flow' | 'sync_ticket_spec';
}): Promise<AnchorRead> {
  const { key, source, flow, ctx, tool } = args;
  const s = source.settings;
  const label = source.label;
  const nothing = tool === 'start_flow' ? 'No se creó nada' : 'No se cambió nada';
  let anchor: TaskItem | undefined;
  let others: TaskItem[] = [];
  let otherIds: string[] = [];
  try {
    const adapter = await args.taskSystemProvider.resolve(ctx, flow);
    [anchor] = await adapter.getItems([key], ctx);
    if (anchor) {
      // Hijos por subtarea o relación padre; sin hijos, en Jira los links son el trabajo. En
      // Notion los links son bloqueos (blocked_by): no se leen como hijos.
      otherIds = [
        ...new Set(
          (anchor.children?.length ?? 0) > 0
            ? anchor.children!
            : source.linksAreWork
              ? (anchor.links ?? []).map((l) => l.target)
              : [],
        ),
      ];
      if (otherIds.length > 0) others = await adapter.getItems(otherIds, ctx);
    }
  } catch (err) {
    // Sólo un fallo de disponibilidad (red, timeout, 5xx) es reintentable; una clave inválida o
    // un error de config/credenciales hay que corregirlo antes de volver a llamar.
    return {
      ok: false,
      error:
        `No se pudo leer ${label} (${(err as Error).message}). ${nothing}: ` +
        (isRetryable(err)
          ? `reintentá ${tool} en unos minutos.`
          : `corregí la config o la clave indicada (ticket, secret_ref o permisos de ${label}) antes de volver a llamar ${tool}.`),
    };
  }
  if (!anchor) {
    return { ok: false, error: `external_ref: ${key} no existe en ${label} o el token no lo ve. Revisá la clave.` };
  }

  const bySub = (anchor.children?.length ?? 0) > 0;
  const result = buildTicketDraft({
    anchor,
    subtasks: bySub ? others : [],
    linked: bySub ? [] : others,
    linksAreWork: source.linksAreWork,
    label,
    settings: {
      project_key: s.project_key,
      component_map: s.component_map,
      component_field: s.component_field,
      blocked_by_link: s.blocked_by_link,
      spec: s.spec,
    },
  });
  const missing = bySub ? otherIds.filter((id) => !others.some((o) => o.external_id === id)) : [];
  if (!result.ok || missing.length > 0) {
    const problems = [
      ...(result.ok ? [] : result.problems),
      ...missing.map((id) => ({
        external_id: id,
        problem: `no se pudo leer la subtarea de ${key}: revisá que exista y que el token de ${label} la vea`,
      })),
    ];
    return {
      ok: false,
      error:
        `${tool === 'start_flow' ? 'No se creó el flow' : 'No se actualizó el borrador'}: ${problems.length} problema(s) en los tickets. ` +
        `Corregilos en ${label} y volvé a llamar ${tool}.\n${problemLines(problems)}`,
      data: { problems },
    };
  }
  return { ok: true, anchor, draft: result.draft };
}
