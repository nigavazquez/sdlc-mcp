import { lazyCounter } from '../telemetry/meter.js';
import { z } from 'zod';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { StoryStatus } from '@sdlc/core';
import type { FlowStore } from '../state/store.js';
import { assertAccessOrMerged, mergedGateNextStep } from '../mcp/tools/workspace-merged.js';
import { hashLeaseId, STORY_LEASE_TTL_MS } from './lease.js';
import { sanitizeTrigger, textRuleOf } from './trigger.js';
import { GATE_EVENT_KINDS, type GateEventRow, type GateLease, type GateStore } from './types.js';

/**
 * Validación de leases y registro de eventos del gate (historia #8, RFC
 * sdlc-repo-onboarding). Las rutas HTTP de `routes.ts` son una capa fina sobre esto.
 *
 * El `lease_id` es un secreto: no se loguea, no va a métricas y no se persiste. Sólo
 * se usa para calcular su hash.
 */

/** Statuses en los que se trabaja sobre la story; fuera de estos el lease no vale. */
export const ACTIVE_STORY_STATUSES: ReadonlySet<StoryStatus> = new Set([
  'claimed',
  'in_progress',
  'in_review',
]);

/**
 * Kinds que el cliente puede mandar a `/events`. `ref.allowed`, `ref.blocked` y `audit.unrecorded` los
 * escribe sólo el server (la auditoría busca `ref.allowed`); `ref.unattended` lo manda el hook de git
 * en sesiones de persona, sin esperar al server.
 */
const SERVER_ONLY_KINDS: readonly string[] = ['ref.allowed', 'ref.blocked', 'audit.unrecorded'];
const CLIENT_EVENT_KINDS = GATE_EVENT_KINDS.filter((k) => !SERVER_ONLY_KINDS.includes(k)) as [
  (typeof GATE_EVENT_KINDS)[number],
  ...(typeof GATE_EVENT_KINDS)[number][],
];

export const MAX_EVENTS_PER_BATCH = 50;

const shortText = z.string().trim().min(1).max(300);

export const CheckRequest = z
  .object({
    workspace: shortText,
    lease_id: z.string().min(1).max(200),
    repo: shortText,
    branch: shortText,
    worktree: z.string().max(1000),
  })
  .strict();
export type CheckRequest = z.infer<typeof CheckRequest>;

export const EventsRequest = z
  .object({
    workspace: shortText,
    repo: shortText,
    events: z
      .array(
        z
          .object({
            kind: z.enum(CLIENT_EVENT_KINDS),
            branch: shortText.optional(),
            lease_id: z.string().min(1).max(200).optional(),
            reason: z.string().max(500).optional(),
            detail: z.record(z.unknown()).optional(),
            at: z.string().datetime({ offset: true }),
          })
          .strict(),
      )
      .min(1)
      .max(MAX_EVENTS_PER_BATCH),
  })
  .strict();
export type EventsRequest = z.infer<typeof EventsRequest>;

export type CheckReason =
  | 'expired'
  | 'revoked'
  | 'story_inactive'
  | 'branch_mismatch'
  | 'workspace_mismatch'
  | 'workspace_merged'
  | 'unknown';

export type CheckResult =
  | { valid: true; kind: 'story' | 'bypass'; story_id?: string; valid_until: string }
  | { valid: false; reason: CheckReason; next_step: string };

export const NEXT_STEP: Record<CheckReason, string> = {
  expired: 'el lease venció: volvé a reclamar la historia con claim_story',
  revoked: 'el lease fue reemplazado por otro claim: volvé a reclamar la historia con claim_story',
  story_inactive:
    'la historia ya no está activa (aprobada, descartada o el flow se abortó): reclamá otra con claim_story',
  branch_mismatch:
    'el lease está atado a otra branch o repo: trabajá en la branch donde reclamaste la historia, o reclamala de nuevo acá',
  workspace_mismatch:
    'el lease es de otro workspace: revisá `workspace` en .claude/sdlc/config.json',
  workspace_merged:
    'el workspace de este repo se unió a otro: corré `sdlc init` con el workspace destino',
  unknown: 'lease desconocido: reclamá una historia con claim_story',
};

export interface GateCheckDeps {
  gateStore: GateStore;
  flowStore: FlowStore;
  now?: () => Date;
}

const checkCounter = lazyCounter('gate.check', {
  description: 'Checks de lease del gate, por resultado',
});
const eventsCounter = lazyCounter('gate.events', {
  description: 'Eventos recibidos del gate, por tipo',
});
const gateTextBlocksTotal = lazyCounter('gate_text_blocks_total', {
  description: 'Bloqueos del gate por texto del comando, por regla (baseline de falsos positivos)',
});
const gateEventsTotal = lazyCounter('sdlc.gate.events_total', {
  description: 'Eventos del gate por workspace, tipo, motivo y regla',
});

/** `reason` llega como texto libre (hasta 500): sólo pasa un código corto, el resto es `other`. */
function reasonLabel(reason: string | null): string {
  if (!reason) return '';
  return /^[a-z0-9_.:-]{1,40}$/.test(reason) ? reason : 'other';
}

function deny(reason: CheckReason): CheckResult {
  return { valid: false, reason, next_step: NEXT_STEP[reason] };
}

/**
 * Valida un lease. Devuelve `{ error }` si el pedido no corresponde (sin membresía al
 * workspace): en ese caso no se leyó ni escribió nada.
 */
export async function checkLease(
  deps: GateCheckDeps,
  ctx: TenantCtx,
  req: CheckRequest,
): Promise<{ error: string } | { result: CheckResult }> {
  // Un workspace unido se responde como tal a quien es miembro del viejo o del destino (tras la unión el
  // token suele traer sólo el destino). Quien no es miembro de ninguno recibe la denegación de siempre.
  const access = await assertAccessOrMerged(deps.flowStore, ctx, req.workspace);
  if (access && 'denied' in access) return { error: access.denied };
  const result: CheckResult = access
    ? { valid: false, reason: 'workspace_merged', next_step: mergedGateNextStep(req.workspace, access.merged) }
    : await evaluate(deps, ctx, req);
  checkCounter.add(1, { valid: result.valid, reason: result.valid ? 'ok' : result.reason });
  return { result };
}

async function evaluate(
  deps: GateCheckDeps,
  ctx: TenantCtx,
  req: CheckRequest,
): Promise<CheckResult> {
  const now = (deps.now ?? (() => new Date()))();
  const hash = hashLeaseId(req.lease_id);
  const lease = await deps.gateStore.getLease(hash);

  // Un lease de otro tenant o de otra persona se trata como desconocido: no se revela que existe.
  if (!lease || lease.tenant_id !== ctx.tenantId || lease.user_id !== ctx.userId)
    return deny('unknown');
  if (lease.workspace_id !== req.workspace) return deny('workspace_mismatch');
  if (lease.revoked_at !== null) return deny('revoked');
  if (Date.parse(lease.expires_at) <= now.getTime()) return deny('expired');
  if (lease.kind === 'story' && !(await storyIsActive(deps.flowStore, lease)))
    return deny('story_inactive');

  // Un bypass no se renueva: su TTL corto es el límite que eligió quien lo pidió.
  const expiresAt =
    lease.kind === 'story'
      ? new Date(now.getTime() + STORY_LEASE_TTL_MS).toISOString()
      : lease.expires_at;
  const bound = await deps.gateStore.bindAndRenew(hash, {
    repo: req.repo,
    branch: req.branch,
    expires_at: expiresAt,
  });
  if (!bound) return deny('branch_mismatch');

  return {
    valid: true,
    kind: bound.kind,
    ...(bound.story_id ? { story_id: bound.story_id } : {}),
    valid_until: bound.expires_at,
  };
}

export async function storyIsActive(flowStore: FlowStore, lease: GateLease): Promise<boolean> {
  if (!lease.story_id) return false;
  const story = await flowStore.getStory(lease.story_id);
  if (!story || !ACTIVE_STORY_STATUSES.has(story.status)) return false;
  const flow = await flowStore.getFlow(story.flow_id);
  // Un flow archivado (historial de un workspace unido) ya no reparte trabajo.
  return !!flow && flow.status !== 'aborted' && !flow.merged_from;
}

/**
 * Guarda un batch de eventos. El `lease_id` de cada evento sólo sirve para completar
 * `lease_kind` y `story_id` desde el lease (si es de esta persona y este workspace); no
 * se guarda.
 */
export async function recordEvents(
  deps: GateCheckDeps,
  ctx: TenantCtx,
  req: EventsRequest,
): Promise<{ error: string } | { stored: number }> {
  // Los eventos de un repo con workspace unido se registran igual (el hook anota el bloqueo): sólo se
  // pide membresía del viejo o del destino.
  const access = await assertAccessOrMerged(deps.flowStore, ctx, req.workspace);
  if (access && 'denied' in access) return { error: access.denied };

  const now = (deps.now ?? (() => new Date()))().toISOString();
  const rows: GateEventRow[] = [];
  for (const e of req.events) {
    const lease = e.lease_id ? await deps.gateStore.getLease(hashLeaseId(e.lease_id)) : undefined;
    const own =
      lease &&
      lease.tenant_id === ctx.tenantId &&
      lease.user_id === ctx.userId &&
      lease.workspace_id === req.workspace;
    rows.push({
      tenant_id: ctx.tenantId,
      workspace_id: req.workspace,
      user_id: ctx.userId,
      repo: req.repo,
      branch: e.branch ?? null,
      kind: e.kind,
      lease_kind: own ? lease.kind : null,
      story_id: own ? lease.story_id : null,
      reason: e.reason ?? null,
      detail: { ...withSafeTrigger(withoutLeaseId(e.detail ?? {})), at: e.at },
      created_at: now,
    });
  }
  await deps.gateStore.insertEvents(rows);
  for (const r of rows) {
    eventsCounter.add(1, { kind: r.kind });
    const textRule = textRuleOf(r.kind, r.detail);
    if (textRule) gateTextBlocksTotal.add(1, { rule: textRule });
    const rule = r.detail?.rule;
    gateEventsTotal.add(1, {
      workspace: req.workspace,
      kind: r.kind,
      reason: reasonLabel(r.reason),
      rule: reasonLabel(typeof rule === 'string' ? rule : null),
    });
  }
  return { stored: rows.length };
}

/** `detail.trigger` es un pedazo del comando: se redacta y se trunca acá, no se confía en el cliente. */
function withSafeTrigger(detail: Record<string, unknown>): Record<string, unknown> {
  if (!('trigger' in detail)) return detail;
  const { trigger, ...rest } = detail;
  return typeof trigger === 'string' ? { ...rest, trigger: sanitizeTrigger(trigger) } : rest;
}

/** Por si el gate mandara el lease dentro de `detail`: el secreto no se persiste. */
function withoutLeaseId(detail: Record<string, unknown>): Record<string, unknown> {
  const { lease_id: _dropped, ...rest } = detail;
  return rest;
}
