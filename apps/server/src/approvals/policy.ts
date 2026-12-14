import {
  OWNER_ROLE,
  ownerRolesFor,
  approvalRefsOf,
  currentApprovals,
  type ApprovalArtifact,
  type ApprovalInvalidationReason,
  type EpicInput,
  type Flow,
  type StoryInput,
} from '@sdlc/core';
import type { FlowStore } from '../state/index.js';
import { issueApprovalLink, replacementOf, type ApprovalLink } from './links.js';
import { otelApprovalMetrics, type ApprovalMetrics } from './metrics.js';
import { canonicalJson, canonicalStory } from '../shaping/backlog-draft.js';

/**
 * Qué workspaces exigen la aprobación humana de fases (RFC `aprobacion-de-fases`).
 *
 * Sale de `APPROVALS_REQUIRED`: una lista de workspace ids separada por comas, `*`
 * para todos, o vacía para nadie. Vacía es el comportamiento de antes y es el
 * interruptor del rollback: apagarla vuelve a dejar avanzar el flow sin aprobación,
 * y las aprobaciones ya registradas quedan guardadas.
 */
export interface ApprovalPolicy {
  required(workspaceId: string): boolean;
  /** Base de los links de aprobación (`PUBLIC_URL` del server). */
  publicUrl?: string;
  /** Dónde se cuentan los rechazos por falta de aprobación. Default: OTel. */
  metrics?: ApprovalMetrics;
  /**
   * ¿Exige este workspace que create_epic/create_stories creen sólo el borrador de
   * backlog con los criterios aprobados por el PM (RFC criterios-confirmados-por-pm)?
   * El server lo arma desde BACKLOG_APPROVAL_REQUIRED; sin esto, apagado.
   */
  backlogRequired?: (workspaceId: string) => boolean;
}

export function approvalPolicyFrom(
  workspaces: readonly string[],
  opts: {
    publicUrl?: string;
    metrics?: ApprovalMetrics;
    /** `true` = todos los workspaces; una lista = esos (`*` = todos). */
    backlogRequired?: boolean | readonly string[];
  } = {},
): ApprovalPolicy {
  const set = new Set(workspaces.map((w) => w.trim()).filter(Boolean));
  const all = set.has('*');
  return {
    required: (ws) => all || set.has(ws),
    ...(opts.publicUrl !== undefined ? { publicUrl: opts.publicUrl } : {}),
    ...(opts.metrics ? { metrics: opts.metrics } : {}),
    ...backlogOpt(opts.backlogRequired),
  };
}

/** Políticas de aprobación a partir de la config del server: HTTP y stdio las arman igual. */
export function approvalPolicyFromConfig(config: {
  approvalsRequired: readonly string[];
  backlogApprovalRequired: boolean | readonly string[];
  publicUrl?: string;
}): ApprovalPolicy {
  return approvalPolicyFrom(config.approvalsRequired, {
    ...(config.publicUrl !== undefined ? { publicUrl: config.publicUrl } : {}),
    backlogRequired: config.backlogApprovalRequired,
  });
}

function backlogOpt(v: boolean | readonly string[] | undefined): Pick<ApprovalPolicy, 'backlogRequired'> {
  if (v === undefined || v === false) return {};
  if (v === true) return { backlogRequired: () => true };
  const set = new Set(v.map((w) => w.trim()).filter(Boolean));
  if (set.size === 0) return {};
  const all = set.has('*');
  return { backlogRequired: (ws) => all || set.has(ws) };
}

/** Parseo de `APPROVALS_REQUIRED`. */
export function parseApprovalsRequired(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export const APPROVALS_OFF: ApprovalPolicy = { required: () => false };

const NOMBRE: Record<ApprovalArtifact, string> = {
  prd: 'el PRD',
  rfc: 'el RFC',
  acceptance_criteria: 'los criterios de aceptación',
};

/**
 * `null` si el artefacto tiene una aprobación vigente (del `sha256` que el flow
 * tiene ahora); si no, el motivo para devolverle al agente, con el rol que puede
 * aprobar.
 */
export async function missingApproval(
  store: FlowStore,
  flow: Flow,
  artifact: ApprovalArtifact,
  /** La tool que intenta la transición, para la métrica de rechazos. */
  tool: string,
  metrics: ApprovalMetrics = otelApprovalMetrics,
): Promise<string | null> {
  const vigentes = currentApprovals(await store.listApprovals(flow.flow_id), approvalRefsOf(flow));
  if (vigentes[artifact]) return null;
  metrics.rejectedMissingApproval({ tool, artifact, workspace: flow.project });
  return (
    `${NOMBRE[artifact][0]!.toUpperCase()}${NOMBRE[artifact].slice(1)} de este flow no tiene una aprobación vigente. ` +
    `Lo aprueba una persona con rol ${ownerRolesFor(flow, artifact).join(' o ')} en el workspace "${flow.project}", ` +
    'desde el link de aprobación (no desde una tool MCP). Si cambió el contenido, la aprobación anterior ya no vale.'
  );
}

/** ¿Tiene `artifact` una aprobación vigente para el `sha256` que va a quedar? */
export async function hasCurrentApproval(
  store: FlowStore,
  flow: Pick<Flow, 'flow_id' | 'prd_ref' | 'rfc_ref'>,
  artifact: ApprovalArtifact,
): Promise<boolean> {
  return currentApprovals(await store.listApprovals(flow.flow_id), approvalRefsOf(flow))[artifact] !== undefined;
}

/**
 * Invalida las aprobaciones y deja un evento `approval.invalidated` por cada una,
 * para que el historial diga qué versión había aprobado quién y por qué dejó de valer.
 */
export async function invalidateApprovalsWithEvents(
  store: FlowStore,
  flowId: string,
  actor: string,
  changes: ReadonlyArray<{ artifacts: ApprovalArtifact[]; reason: ApprovalInvalidationReason }>,
): Promise<number> {
  let total = 0;
  for (const { artifacts, reason } of changes) {
    const marcadas = await store.invalidateApprovals(flowId, artifacts, reason);
    for (const a of marcadas) {
      await store.appendEvent({
        flow_id: flowId,
        type: 'approval.invalidated',
        actor,
        payload: { artifact: a.artifact, sha256: a.sha256, reason, approved_by: a.approved_by },
      });
    }
    total += marcadas.length;
  }
  return total;
}

/** Qué aprobación espera el flow ahora, o `null`. */
export interface PendingApproval {
  artifact: ApprovalArtifact;
  owner_role: (typeof OWNER_ROLE)[ApprovalArtifact];
  /** Sólo en flows ticket. */
  replacement_role?: string;
}

/**
 * La aprobación que el flow está esperando. En revisión es la del artefacto en
 * revisión. Con la exigencia prendida, un flow que llegó a `prd_ready` o
 * `rfc_ready` sin aprobación (los de antes de la exigencia) también la espera:
 * es la que le va a pedir la próxima transición.
 */
export function pendingApprovalOf(
  flow: Flow,
  vigentes: Partial<Record<ApprovalArtifact, unknown>>,
  policy: ApprovalPolicy,
): PendingApproval | null {
  const of = (artifact: ApprovalArtifact): PendingApproval => ({
    artifact,
    owner_role: OWNER_ROLE[artifact],
    ...replacementOf(flow, artifact),
  });
  if (flow.status === 'prd_in_review') return of('prd');
  if (flow.status === 'rfc_in_review') return of('rfc');
  if (!policy.required(flow.project)) {
    return flow.status === 'rfc_ready' && flow.backlog_draft && !vigentes.acceptance_criteria ? of('acceptance_criteria') : null;
  }
  if (flow.status === 'prd_ready' && !vigentes.prd) return of('prd');
  if (flow.status === 'rfc_ready' && !vigentes.rfc) return of('rfc');
  // Con el RFC aprobado (o sin exigencia), lo que falta es confirmar los criterios.
  if (flow.status === 'rfc_ready' && flow.backlog_draft && !vigentes.acceptance_criteria) return of('acceptance_criteria');
  return null;
}

export interface CriteriaConfirmation {
  by: string;
  at: string;
  self_signed: boolean;
}

const REUSO_DEL_LINK_MS = 60 * 60 * 1000;

/** Vencimiento del último link emitido para esa versión, si se pidió hace menos de una hora y sigue vigente. */
async function pedidoReciente(store: FlowStore, flowId: string, sha256: string): Promise<string | undefined> {
  const ahora = Date.now();
  const ultimo = (await store.listEvents(flowId))
    .filter((e) => e.type === 'approval.requested' && e.payload.artifact === 'acceptance_criteria' && e.payload.sha256 === sha256)
    .at(-1);
  if (!ultimo) return undefined;
  // Un link ya usado (hay una aprobación de esa versión posterior al pedido, aunque después se
  // invalidara) no se reusa: hace falta uno nuevo.
  const usado = (await store.listApprovals(flowId)).some(
    (a) => a.artifact === 'acceptance_criteria' && a.sha256 === sha256 && a.approved_at >= ultimo.ts,
  );
  if (usado) return undefined;
  const vence = String(ultimo.payload.expires_at ?? '');
  return ahora - Date.parse(ultimo.ts) < REUSO_DEL_LINK_MS && Date.parse(vence) > ahora ? vence : undefined;
}

/**
 * Guarda de creación del backlog (historia B3): si el workspace del flow está en
 * `backlogRequired`, create_epic y
 * create_stories sólo crean lo que el PM aprobó. Corre antes de tocar el sistema de
 * tareas, que no tiene rollback.
 *
 * Devuelve el motivo del rechazo, o la confirmación con la que se crea (quién aprobó
 * los criterios, cuándo y si fue firma propia). Sin la exigencia, `{}`.
 */
export async function backlogGuard(
  store: FlowStore,
  flow: Flow,
  policy: ApprovalPolicy,
  tool: 'create_epic' | 'create_stories',
  input: { epic?: EpicInput; stories?: StoryInput[] },
  /** Quién intenta registrar: en un flow ticket, a quien se le devuelve un link de aprobación nuevo. */
  requestedBy?: string,
): Promise<{ error: string; approval?: ApprovalLink } | { confirmation?: CriteriaConfirmation }> {
  // En un flow con origen ticket la aprobación de los criterios es obligatoria en todo workspace.
  if (flow.origin !== 'ticket' && !policy.backlogRequired?.(flow.project)) return {};
  const draft = flow.backlog_draft;
  if (!draft) {
    return {
      error:
        'Primero enviá el borrador con submit_backlog_draft: el product-manager confirma los criterios ' +
        'antes de crear nada en el sistema de tareas.',
    };
  }
  const vigente = currentApprovals(await store.listApprovals(flow.flow_id), approvalRefsOf(flow)).acceptance_criteria;
  if (!vigente) {
    (policy.metrics ?? otelApprovalMetrics).rejectedMissingApproval({ tool, artifact: 'acceptance_criteria', workspace: flow.project });
    const owners = ownerRolesFor(flow, 'acceptance_criteria').join(' o ');
    // En un flow ticket el rechazo trae el link para confirmar el borrador (RFC: confirmación).
    // Un reintento no emite otro link de 7 días: si el borrador ya tiene un pedido vigente y reciente,
    // el rechazo remite a ese (el token no se guarda, sólo su hash), y si emitir el link falla el
    // error guiado sale igual, sin link.
    let approval: ApprovalLink | undefined;
    let linkNote = '';
    if (flow.origin === 'ticket') {
      const reciente = await pedidoReciente(store, flow.flow_id, draft.sha256);
      if (reciente) {
        linkNote = `Ya hay un link de aprobación vigente para esta versión (vence ${reciente}): es el que devolvió start_flow o el rechazo anterior. `;
      } else {
        try {
          approval = await issueApprovalLink({
            store,
            flow,
            artifact: 'acceptance_criteria',
            requestedBy: requestedBy ?? 'system',
            publicUrl: policy.publicUrl,
          });
        } catch {
          linkNote = 'No se pudo emitir el link de aprobación ahora: pedilo con request_approval (artifact acceptance_criteria). ';
        }
      }
    }
    return {
      error:
        `Los criterios del borrador de backlog (versión ${draft.sha256.slice(0, 12)}) no tienen una aprobación vigente. ` +
        `Los aprueba una persona con rol ${owners} en el workspace "${flow.project}" desde el link de aprobación ` +
        (approval
          ? `${approval.url} (vence ${approval.expires_at}); vos no abras el link. `
          : `(request_approval con artifact acceptance_criteria genera uno nuevo). ${linkNote}`) +
        'quien envió el borrador puede aprobarlo sólo si el workspace permite la firma propia.',
      ...(approval ? { approval } : {}),
    };
  }
  if (input.epic && canonicalJson(input.epic) !== canonicalJson(draft.epic)) {
    return { error: 'Esta épica no es la del borrador aprobado: reenviá el borrador con submit_backlog_draft y pedí la aprobación de nuevo.' };
  }
  if (input.stories) {
    // Con creation external las claves de Jira se conocen después de aprobar el borrador: el
    // contenido se compara sin external_ref (las claves las verifica el registro contra Jira).
    const sinClave = flow.creation === 'external' && flow.origin !== 'ticket';
    const canon = (s: StoryInput) => canonicalStory(sinClave ? { ...s, external_ref: undefined } : s);
    const aprobadas = new Set(draft.stories.map(canon));
    const distintas = input.stories.filter((s) => !aprobadas.has(canon(s)));
    if (distintas.length > 0) {
      return {
        error:
          `Estas historias no son las aprobadas: ${distintas.map((s) => `"${s.title}"`).join(', ')}. ` +
          'Reenviá el borrador con submit_backlog_draft y pedí la aprobación de nuevo.',
      };
    }
  }
  return { confirmation: { by: vigente.approved_by, at: vigente.approved_at, self_signed: vigente.self_signed } };
}
