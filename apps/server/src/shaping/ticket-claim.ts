import type { TaskItem, TenantCtx } from '@sdlc/adapters-contracts';
import { approvalRefsOf, currentApprovals, type Flow, type Story } from '@sdlc/core';
import type { TaskSystemProvider } from '../adapters/task-system-provider.js';
import { ticketSourceFor, type TicketSourceSettings } from '../adapters/ticket-source.js';
import type { IntegrationConfigStore } from '../integrations/types.js';
import type { FlowStore } from '../state/index.js';
import { invalidateApprovalsWithEvents, missingApproval } from '../approvals/policy.js';
import { pendingOf } from '../validation/external-spec.js';
import { approvedShaOf } from './ticket-draft.js';
import { isRetryable } from './ticket-read.js';
import { countClaimRejection } from './claim-metrics.js';

/**
 * Chequeos de `claim_story` en un flow con origen ticket (RFC jira-y-flujo-configurable,
 * "Bloqueos y cambios del ticket al tomar"): una sola lectura en lote del ancla y del ticket de
 * la historia, y tres rechazos con su motivo. Si Jira no responde, **falla cerrado**: se rechaza
 * sin cambiar nada. Una historia ya tomada no vuelve a pasar por acá (report_progress, QA y
 * review no leen Jira).
 */

export interface TicketClaimDeps {
  store: FlowStore;
  taskSystemProvider: TaskSystemProvider;
  integrations?: IntegrationConfigStore | undefined;
}

/** Lo que devuelven `claim_story` y `get_implementation_context` en lugar del extracto del RFC. El cuerpo no se guarda. */
export interface TicketSpecBundle {
  anchor: TicketBody;
  /** Ausente cuando el ticket de la historia es el propio ancla. */
  ticket?: TicketBody;
}
export interface TicketBody {
  external_id: string;
  url: string;
  title: string;
  description_markdown: string;
}

const md = (t: TaskItem): string => t.description_markdown ?? t.description ?? '';
const body = (t: TaskItem): TicketBody => ({
  external_id: t.external_id,
  url: t.url,
  title: t.title,
  description_markdown: md(t),
});

type Read =
  | { ok: true; anchor: TaskItem; ticket: TaskItem; settings: TicketSourceSettings; label: string; linksAreWork: boolean }
  | { ok: false; error: string };

/** Una sola llamada getItems con el ancla y el ticket de la historia. */
async function readAnchorAndTicket(deps: TicketClaimDeps, flow: Flow, story: Story, ctx: TenantCtx): Promise<Read> {
  const anchorKey = flow.spec_ref?.external_id;
  if (!anchorKey) return { ok: false, error: 'el flow no tiene ticket ancla registrado' };
  const cfg = await deps.integrations?.getTaskSystemConfig(ctx.tenantId, flow.project);
  const source = ticketSourceFor(cfg);
  if (!source.ok) {
    const system = source.reason === 'invalid' ? source.label : 'Jira o Notion';
    return { ok: false, error: `la config de ${system} del workspace falta o es inválida; corregila con sdlc server integrations validate` };
  }
  const label = source.source.label;
  const keys = [...new Set([anchorKey, story.external_id])];
  let items: TaskItem[];
  try {
    const adapter = await deps.taskSystemProvider.resolve(ctx, flow);
    items = await adapter.getItems(keys, ctx);
  } catch (err) {
    return {
      ok: false,
      error: `no se pudo leer ${label} (${(err as Error).message}); ${isRetryable(err) ? 'reintentá en unos minutos' : 'revisá la config o las claves'}`,
    };
  }
  const byKey = new Map(items.map((i) => [i.external_id, i]));
  const missing = keys.filter((k) => !byKey.has(k));
  if (missing.length > 0) return { ok: false, error: `no se pudo leer ${missing.join(', ')} en ${label} (no existe o el token no lo ve)` };
  return { ok: true, anchor: byKey.get(anchorKey)!, ticket: byKey.get(story.external_id)!, settings: source.source.settings, label, linksAreWork: source.source.linksAreWork };
}

const bundleOf = (anchor: TaskItem, ticket: TaskItem): TicketSpecBundle => ({
  anchor: body(anchor),
  ...(ticket.external_id !== anchor.external_id ? { ticket: body(ticket) } : {}),
});

export type TicketClaimResult =
  | { ok: true; spec: TicketSpecBundle }
  | { ok: false; error: string; next_actions?: string[] };

/** Los chequeos del claim de una historia `created` de un flow ticket. No cambia nada salvo `spec.changed` y la aprobación invalidada. */
export async function checkTicketClaim(
  deps: TicketClaimDeps,
  flow: Flow,
  story: Story,
  ctx: TenantCtx,
): Promise<TicketClaimResult> {
  const read = await readAnchorAndTicket(deps, flow, story, ctx);
  if (!read.ok) {
    return {
      ok: false,
      error: `No se tomó la historia ${story.external_id}: ${read.error}. No se cambió nada.`,
    };
  }
  const { anchor, ticket, settings, label, linksAreWork } = read;

  // 0. ¿La historia sigue en el ticket? El ancla lista sus hijos (o sus links, si no tiene hijos).
  if (ticket.external_id !== anchor.external_id) {
    // Igual que ticket-read: sin hijos, los links son trabajo sólo si el origen lo dice (Jira sí, Notion no).
    const listed =
      (anchor.children?.length ?? 0) > 0 ? anchor.children! : linksAreWork ? (anchor.links ?? []).map((l) => l.target) : [];
    if (!listed.includes(story.external_id)) {
      return {
        ok: false,
        error:
          `No se tomó la historia ${story.external_id}: ya no está en el ticket ${anchor.external_id}. ` +
          `Si no se va a hacer, descartala con discard_story({story_id:"${story.story_id}"}); si se movió, corré sync_ticket_spec({flow_id}). No se cambió nada.`,
        next_actions: [`discard_story({story_id:"${story.story_id}"})`],
      };
    }
  }

  // 1. ¿Cambió la descripción del ancla o del ticket desde la confirmación?
  const changed: Array<{ item: TaskItem; was: string }> = [];
  const anchorWas = flow.spec_ref?.sha256 ?? '';
  if ((anchor.description_sha256 ?? '') !== anchorWas) changed.push({ item: anchor, was: anchorWas });
  if (ticket.external_id !== anchor.external_id) {
    const draftStory = flow.backlog_draft?.stories.find((s) => s.external_ref === story.external_id);
    const ticketWas = draftStory ? approvedShaOf(draftStory) : undefined;
    if (ticketWas !== undefined && (ticket.description_sha256 ?? '') !== ticketWas) changed.push({ item: ticket, was: ticketWas });
  }
  if (changed.length > 0) {
    await invalidateApprovalsWithEvents(deps.store, flow.flow_id, ctx.userId, [
      { artifacts: ['acceptance_criteria'], reason: 'content_changed' },
    ]);
    // Un reintento sin sync sobre el mismo cambio no vuelve a contar: una vez por (ticket, sha anterior, sha nuevo).
    const seen = new Set(
      (await deps.store.listEvents(flow.flow_id))
        .filter((e) => e.type === 'spec.changed')
        .map((e) => `${e.payload['external_id']}|${e.payload['previous_sha256']}|${e.payload['sha256']}`),
    );
    let fresh = false;
    for (const { item, was } of changed) {
      const sha = item.description_sha256 ?? '';
      if (seen.has(`${item.external_id}|${was}|${sha}`)) continue;
      fresh = true;
      await deps.store.appendEvent({
        flow_id: flow.flow_id,
        type: 'spec.changed',
        actor: ctx.userId,
        payload: { external_id: item.external_id, sha256: sha, previous_sha256: was, story_id: story.story_id },
      });
    }
    if (fresh) countClaimRejection('spec_changed');
    return {
      ok: false,
      error:
        `No se tomó la historia ${story.external_id}: la descripción de ${changed.map((c) => c.item.external_id).join(', ')} cambió en ${label} desde que se confirmó el borrador. ` +
        'Se invalidó la aprobación de los criterios. Corré sync_ticket_spec({flow_id}) para rearmar el borrador y pedile a un product-manager (o tech-lead) que confirme de nuevo con el link nuevo.',
      next_actions: [`sync_ticket_spec({flow_id:"${flow.flow_id}"})`],
    };
  }

  // 2. Puntos PROPUESTO sin resolver en el ancla.
  const pending = pendingOf(md(anchor), settings.spec?.pending_marker);
  if (pending.length > 0) {
    countClaimRejection('pending_marker');
    return {
      ok: false,
      error:
        `No se tomó la historia ${story.external_id}: el ancla ${anchor.external_id} tiene ${pending.length} punto(s) ${settings.spec?.pending_marker ?? 'PROPUESTO'} sin resolver. ` +
        `Cerralos en ${label} y volvé a llamar claim_story:\n${pending.map((p) => `- ${p}`).join('\n')}`,
    };
  }

  // 3. "is blocked by" hacia un ticket que no está done.
  const open = [
    ...new Set(
      (ticket.links ?? [])
        .filter((l) => l.type === settings.blocked_by_link.type && l.label === settings.blocked_by_link.label)
        .filter((l) => l.target_status_category !== 'done')
        .map((l) => l.target),
    ),
  ];
  if (open.length > 0) {
    countClaimRejection('blocked_by');
    return {
      ok: false,
      error:
        `No se tomó la historia ${story.external_id}: está bloqueada por ${open.join(', ')} (${settings.blocked_by_link.label}), que no está done. ` +
        'Esperá a que el ticket que bloquea se cierre y volvé a llamar claim_story.',
    };
  }

  // La aprobación de los criterios tiene que seguir vigente (si no, tras sync_ticket_spec nadie confirmó lo que cambió).
  const sinAprobacion = await missingApproval(deps.store, flow, 'acceptance_criteria', 'claim_story');
  if (sinAprobacion) {
    return { ok: false, error: `No se tomó la historia ${story.external_id}. ${sinAprobacion}`, next_actions: ['get_flow_state'] };
  }
  return { ok: true, spec: bundleOf(anchor, ticket) };
}

/** Si la historia perdió su confirmación (la limpió `sync_ticket_spec`), la retoma de la aprobación vigente. */
export async function restampConfirmation(store: FlowStore, flow: Flow, story: Story): Promise<Story> {
  if (story.criteria_confirmed_by) return story;
  const approval = currentApprovals(await store.listApprovals(flow.flow_id), approvalRefsOf(flow)).acceptance_criteria;
  if (!approval) return story;
  return store.updateStory(story.story_id, {
    criteria_confirmation: { by: approval.approved_by, at: approval.approved_at, self_signed: approval.self_signed },
  });
}

/**
 * Para `get_implementation_context` y el re-claim: la descripción del ancla y del ticket, a
 * mejor esfuerzo. Si Jira no responde no rechaza (la historia ya está tomada): devuelve el motivo.
 */
export async function readTicketSpecBundle(
  deps: TicketClaimDeps,
  flow: Flow,
  story: Story,
  ctx: TenantCtx,
): Promise<{ ticket_spec: TicketSpecBundle } | { ticket_spec_error: string }> {
  const read = await readAnchorAndTicket(deps, flow, story, ctx);
  if (!read.ok) return { ticket_spec_error: `No se pudo leer la descripción del ticket: ${read.error}.` };
  return { ticket_spec: bundleOf(read.anchor, read.ticket) };
}
