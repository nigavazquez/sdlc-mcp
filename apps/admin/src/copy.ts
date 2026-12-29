/**
 * Textos legibles para los valores internos (RFC admin-ux-redesign, "Textos legibles").
 *
 * Única fuente de `label` (nombre corto) y `hint` (una línea que explica) para status, fases,
 * roles, eventos, etc. Las pantallas no muestran ids crudos: pasan el valor por acá.
 *
 * API:
 *  - `flowStatus(v)`, `phase(v)`, `storyStatus(v)`, `initiative(v)`, `role(v)`, `origin(v)`,
 *    `creation(v)`, `functionalQa(v)`, `eventType(v)`, `cyclePhase(v)`, `gateEvent(v)`,
 *    `provider(v)`, `reviewLevel(v)`: devuelven `{ label, hint }`.
 *  - Un valor que el panel no conoce devuelve `{ label: 'Otro (valor)', hint }`; nunca tira ni
 *    devuelve el id solo.
 *  - `nextStep(flow, stories)`: frase con lo que falta para avanzar el flow.
 *  - `describeEvent(event, people?)`: frase de la línea de tiempo con el actor.
 *
 * Los enums de flow, historia, rol, origen, creación y nivel de review vienen de `@sdlc/core`:
 * el tipo `Record<Enum, Copy>` hace que agregar un valor sin texto no compile. Los que no
 * están en core se listan acá con su fuente.
 */
import type {
  CurrentPhase,
  FlowCreation,
  FlowEventType,
  FlowOrigin,
  FlowStatus,
  FunctionalQaMode,
  InitiativeType,
  ReviewLevel,
  RoleId,
  StoryStatus,
} from '@sdlc/core';

export interface Copy {
  label: string;
  hint: string;
}

const UNKNOWN_HINT = 'Un valor nuevo que este panel todavía no conoce.';

function pick(table: Record<string, Copy>, value: string | null | undefined): Copy {
  const hit = value == null ? undefined : table[value];
  if (hit) return hit;
  return { label: `Otro (${value ?? 'sin valor'})`, hint: UNKNOWN_HINT };
}

const FLOW_STATUS: Record<FlowStatus, Copy> = {
  draft: { label: 'Borrador', hint: 'Recién creado: falta escribir el PRD.' },
  prd_in_review: { label: 'PRD en revisión', hint: 'Esperando que producto apruebe el PRD.' },
  prd_ready: { label: 'PRD aprobado', hint: 'El PRD está aprobado: sigue el RFC.' },
  rfc_in_review: { label: 'RFC en revisión', hint: 'Esperando que el tech lead apruebe el RFC.' },
  rfc_ready: { label: 'RFC aprobado', hint: 'El RFC está aprobado: sigue armar el backlog.' },
  backlog_ready: { label: 'Backlog listo', hint: 'Las historias están creadas y listas para desarrollar.' },
  spec_ready: { label: 'Especificación lista', hint: 'Se leyó el ticket y el borrador espera confirmación.' },
  impl_in_review: { label: 'En desarrollo', hint: 'Las historias se están desarrollando, probando y revisando.' },
  merged: { label: 'Terminado', hint: 'Todas las historias están mergeadas.' },
  aborted: { label: 'Cancelado', hint: 'El flow se abandonó y no sigue.' },
};

const PHASE: Record<CurrentPhase, Copy> = {
  prd: { label: 'PRD', hint: 'Qué se quiere lograr y para quién.' },
  rfc: { label: 'RFC', hint: 'Cómo se va a construir.' },
  shaping: { label: 'Backlog', hint: 'Se parte el trabajo en historias con criterios.' },
  implementation: { label: 'Implementación', hint: 'Se escribe el código de cada historia.' },
  qa: { label: 'QA', hint: 'Se prueba cada historia contra sus criterios.' },
  review: { label: 'Review', hint: 'Otra persona revisa el código antes del merge.' },
  done: { label: 'Terminado', hint: 'No queda nada por hacer.' },
};

const STORY_STATUS: Record<StoryStatus, Copy> = {
  created: { label: 'Sin empezar', hint: 'Nadie la tomó todavía.' },
  claimed: { label: 'Tomada', hint: 'Alguien la reclamó y está por empezar.' },
  in_progress: { label: 'En desarrollo', hint: 'Se está escribiendo el código.' },
  in_review: { label: 'En revisión', hint: 'El PR está abierto y espera QA.' },
  qa_passed: { label: 'QA aprobado', hint: 'Pasó QA y espera el review de código.' },
  blocked: { label: 'Bloqueada', hint: 'Frenada: hay que resolver algo para seguir.' },
  merged: { label: 'Mergeada', hint: 'El código ya está en la rama principal.' },
  discarded: { label: 'Descartada', hint: 'Se decidió no hacerla.' },
};

const INITIATIVE: Record<InitiativeType, Copy> = {
  improvement: { label: 'Mejora', hint: 'Algo que ya existe pasa a funcionar mejor.' },
  feature: { label: 'Funcionalidad', hint: 'Algo nuevo para quien usa el producto.' },
  refactor: { label: 'Refactor', hint: 'Se ordena el código sin cambiar lo que hace.' },
  fix: { label: 'Arreglo', hint: 'Se corrige algo que anda mal.' },
};

const ROLE: Record<RoleId, Copy> = {
  'product-manager': { label: 'Producto', hint: 'Define qué se hace y aprueba el PRD.' },
  'tech-lead': { label: 'Tech lead', hint: 'Define cómo se hace y aprueba el RFC.' },
  pmo: { label: 'PMO', hint: 'Sigue el avance y los plazos.' },
  developer: { label: 'Desarrollo', hint: 'Escribe el código de las historias.' },
  qa: { label: 'QA', hint: 'Prueba cada historia contra sus criterios.' },
  reviewer: { label: 'Review', hint: 'Revisa el código antes del merge.' },
  'release-manager': { label: 'Release', hint: 'Aprueba los releases (opcional).' },
};

const ORIGIN: Record<FlowOrigin, Copy> = {
  standard: { label: 'Estándar', hint: 'Arranca con un PRD escrito en el flow.' },
  ticket: { label: 'Desde un ticket', hint: 'Arranca desde un ticket que ya existe en la herramienta de tareas.' },
};

const CREATION: Record<FlowCreation, Copy> = {
  managed: { label: 'Las crea sdlc-mcp', hint: 'El flow crea las tareas en tu herramienta.' },
  external: { label: 'Las crea tu equipo', hint: 'Las tareas ya existen o las crea tu equipo en su herramienta (por ejemplo Jira).' },
  none: { label: 'Sin tareas en el tablero', hint: 'Las historias quedan sólo en sdlc-mcp.' },
};

// Fuente: `process.functional_qa` en apps/server/src/integrations/types.ts (core: FunctionalQaMode).
const FUNCTIONAL_QA: Record<FunctionalQaMode, Copy> = {
  off: { label: 'No se hace', hint: 'El flow cierra sin una prueba funcional general.' },
  optional: { label: 'Opcional', hint: 'Se puede cargar una prueba funcional, pero no frena el cierre.' },
  required: { label: 'Obligatoria', hint: 'El flow no cierra sin una prueba funcional aprobada.' },
};

// Fuente: ReviewLevel en packages/core/src/story.ts.
const REVIEW_LEVEL: Record<ReviewLevel, Copy> = {
  quick: { label: 'Rápido', hint: 'Una pasada corta, sólo lo más evidente.' },
  standard: { label: 'Estándar', hint: 'Revisa estándares, criterios y corrección.' },
  deep: { label: 'Profundo', hint: 'Revisa a fondo y más de una vez; tarda más.' },
};

/** Fases de métricas. Fuente: `CyclePhase` en apps/server/src/metrics/cycle.ts. */
export const CYCLE_PHASES = ['prd', 'rfc', 'shaping', 'change_note', 'spec', 'implementation', 'qa', 'review', 'total'] as const;
export type CyclePhaseId = (typeof CYCLE_PHASES)[number];
const CYCLE_PHASE: Record<CyclePhaseId, Copy> = {
  prd: { label: 'PRD', hint: 'Desde que arranca el flow hasta que se aprueba el PRD.' },
  rfc: { label: 'RFC', hint: 'Desde el PRD aprobado hasta el RFC aprobado.' },
  shaping: { label: 'Backlog', hint: 'Desde el RFC aprobado hasta tener las historias.' },
  change_note: { label: 'Nota de cambio', hint: 'Lo que tarda la nota de cambio de un flow liviano.' },
  spec: { label: 'Especificación', hint: 'Lo que tarda armar y confirmar la especificación desde un ticket.' },
  implementation: { label: 'Implementación', hint: 'Desde que se toma la historia hasta que abre el PR.' },
  qa: { label: 'QA', hint: 'Lo que tarda probar una historia.' },
  review: { label: 'Review', hint: 'Lo que tarda la revisión de código hasta el merge.' },
  total: { label: 'Total', hint: 'Desde que arranca el flow hasta que termina.' },
};

/** Eventos del gate. Fuente: `GATE_EVENT_KINDS` en apps/server/src/gate/types.ts. */
export const GATE_EVENTS = [
  'commit.allowed',
  'commit.blocked',
  'edit.blocked',
  'bypass.created',
  'protected.blocked',
  'release.allowed',
  'release.blocked',
  'ref.allowed',
  'ref.blocked',
  'ref.unattended',
  'audit.unrecorded',
] as const;
export type GateEventId = (typeof GATE_EVENTS)[number];
const GATE_EVENT: Record<GateEventId, Copy> = {
  'commit.allowed': { label: 'Commit permitido', hint: 'El commit pertenecía a una historia reclamada.' },
  'commit.blocked': { label: 'Commit frenado por el gate', hint: 'El commit no tenía historia reclamada.' },
  'edit.blocked': { label: 'Edición frenada', hint: 'Se quiso editar un archivo sin historia reclamada.' },
  'bypass.created': { label: 'Salteo del gate', hint: 'Una persona saltó el gate a propósito y dejó el motivo.' },
  'protected.blocked': { label: 'Ruta protegida frenada', hint: 'Se tocó una ruta que sólo se cambia por un camino especial, o un comando nombró un archivo del SDLC.' },
  'release.allowed': { label: 'Release permitido', hint: 'El tag de release tenía la aprobación necesaria.' },
  'release.blocked': { label: 'Release frenado', hint: 'Al tag de release le faltaba aprobación, o el gate no pudo leer el comando que lo creaba.' },
  'ref.allowed': { label: 'Ref de git permitida', hint: 'Un agente actualizó una rama o un tag de git con un lease válido (hook de git).' },
  'ref.blocked': { label: 'Ref de git frenada', hint: 'El hook de git frenó a un agente sin lease válido o en una rama no permitida. En la fase observe cuenta lo que se habría frenado, sin frenarlo.' },
  'ref.unattended': { label: 'Ref de git sin marca de agente', hint: 'Una sesión sin marca de agente (una persona, o un agente que se sacó la marca) actualizó una ref. Se registra sin frenar.' },
  'audit.unrecorded': { label: 'Commits sin registrar', hint: 'Commits de un PR que no pasaron por el hook de git: hooks desactivados, escritura directa o un agente sin marca.' },
};

/**
 * Proveedores. Fuente: `TaskSystemKind` (tasksys.ts), `DocStoreKind` (docs.ts) y
 * `PrProviderKind` (pullrequest.ts) en packages/adapters-contracts/src, más `in-memory`
 * (apps/server/src/integrations/types.ts).
 */
export const PROVIDER_KINDS = [
  'jira',
  'linear',
  'github',
  'azure-devops',
  'notion',
  'confluence',
  'repo',
  'google-drive',
  'github-repo',
  'azure-devops-repos',
  'in-memory',
] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];
const PROVIDER: Record<ProviderKind, Copy> = {
  jira: { label: 'Jira', hint: 'Tareas en Jira.' },
  linear: { label: 'Linear', hint: 'Tareas en Linear.' },
  github: { label: 'GitHub', hint: 'Tareas (issues) o pull requests en GitHub.' },
  'azure-devops': { label: 'Azure DevOps', hint: 'Tareas en Azure DevOps.' },
  notion: { label: 'Notion', hint: 'Tareas o documentos en Notion.' },
  confluence: { label: 'Confluence', hint: 'Documentos en Confluence.' },
  repo: { label: 'Repositorio', hint: 'Documentos como archivos en el repo local.' },
  'google-drive': { label: 'Google Drive', hint: 'Documentos en Google Drive.' },
  'github-repo': { label: 'Repo de GitHub', hint: 'Documentos como archivos en un repo de GitHub.' },
  'azure-devops-repos': { label: 'Azure DevOps Repos', hint: 'Pull requests en Azure DevOps.' },
  'in-memory': { label: 'En memoria (pruebas)', hint: 'Guarda todo en memoria y se pierde al reiniciar; sólo sirve para probar.' },
};

type Phrase = (actor: string, p: Record<string, unknown>) => string;
interface EventCopy extends Copy {
  /** Frase para la línea de tiempo; sin ella, `describeEvent` usa el label. */
  phrase?: Phrase;
}

const ARTIFACT_NAMES: Record<string, string> = { prd: 'PRD', rfc: 'RFC', acceptance_criteria: 'backlog' };
const artifactName = (v: unknown): string => (typeof v === 'string' ? (ARTIFACT_NAMES[v] ?? 'documento') : 'documento');

const PROGRESS: Record<string, string> = {
  in_progress: 'empezó una historia',
  in_review: 'abrió el PR de una historia',
  claimed: 'tomó una historia',
};

const EVENT_TYPE: Record<FlowEventType, EventCopy> = {
  'flow.started': { label: 'Flow iniciado', hint: 'Se creó el flow.', phrase: (a) => `${a} inició el flow` },
  'prd.submitted': { label: 'PRD enviado', hint: 'Se cargó una versión del PRD.', phrase: (a) => `${a} envió el PRD` },
  'prd.validated': { label: 'PRD validado', hint: 'El PRD pasó la validación automática.', phrase: (a) => `${a} validó el PRD` },
  'rfc.submitted': { label: 'RFC enviado', hint: 'Se cargó una versión del RFC.', phrase: (a) => `${a} envió el RFC` },
  'change_note.submitted': { label: 'Nota de cambio enviada', hint: 'Se cargó la nota de cambio del flow liviano.', phrase: (a) => `${a} envió la nota de cambio` },
  'rfc.validated': { label: 'RFC validado', hint: 'El RFC pasó la validación automática.', phrase: (a) => `${a} validó el RFC` },
  'breakdown.proposed': { label: 'Desglose propuesto', hint: 'Se propuso cómo partir el trabajo.', phrase: (a) => `${a} propuso cómo partir el trabajo` },
  'epic.created': { label: 'Épica creada', hint: 'Se creó la épica en la herramienta de tareas.', phrase: (a) => `${a} creó la épica` },
  'stories.created': { label: 'Historias creadas', hint: 'Se crearon las historias del backlog.', phrase: (a) => `${a} creó las historias` },
  'subtasks.linked': { label: 'Subtareas vinculadas', hint: 'Se vincularon subtareas a una historia.', phrase: (a) => `${a} vinculó subtareas` },
  'backlog.synced': { label: 'Backlog sincronizado', hint: 'Se actualizó el backlog contra la herramienta de tareas.', phrase: (a) => `${a} sincronizó el backlog` },
  'story.claimed': { label: 'Historia tomada', hint: 'Alguien reclamó una historia.', phrase: (a) => `${a} tomó una historia` },
  'progress.reported': {
    label: 'Avance reportado',
    hint: 'Quien desarrolla informó cómo va una historia.',
    phrase: (a, p) => `${a} ${typeof p.status === 'string' && PROGRESS[p.status] ? PROGRESS[p.status] : 'reportó avance en una historia'}`,
  },
  'qa.plan.generated': { label: 'Plan de QA generado', hint: 'Se armó el plan de pruebas de una historia.', phrase: (a) => `${a} generó el plan de QA de una historia` },
  'qa.results.submitted': {
    label: 'Resultado de QA',
    hint: 'QA cargó el resultado de probar una historia.',
    phrase: (a, p) =>
      p.verdict === 'blocked' ? `${a} bloqueó una historia en QA` : p.verdict === 'passed' ? `${a} aprobó una historia en QA` : `${a} cargó el resultado de QA de una historia`,
  },
  'flow.qa.submitted': {
    label: 'QA funcional',
    hint: 'Se cargó la prueba funcional de todo el flow.',
    phrase: (a, p) =>
      p.verdict === 'failed' ? `${a} reportó fallas en el QA funcional` : p.verdict === 'passed' ? `${a} aprobó el QA funcional` : `${a} cargó el QA funcional`,
  },
  'story.blocked': { label: 'Historia bloqueada', hint: 'Una historia quedó frenada.', phrase: (a) => `${a} bloqueó una historia` },
  'story.discarded': { label: 'Historia descartada', hint: 'Se decidió no hacer una historia.', phrase: (a) => `${a} descartó una historia` },
  'review.requested': { label: 'Review pedido', hint: 'Se pidió la revisión de código de una historia.', phrase: (a) => `${a} pidió el review de una historia` },
  'review.candidates.submitted': { label: 'Hallazgos del review', hint: 'Se cargaron posibles problemas encontrados en el código.', phrase: (a) => `${a} cargó hallazgos del review` },
  'review.outcome.submitted': {
    label: 'Resultado del review',
    hint: 'Quien revisa decidió sobre una historia.',
    phrase: (a, p) =>
      p.outcome === 'approved'
        ? `${a} aprobó el review de una historia`
        : p.outcome === 'changes_requested'
          ? `${a} pidió cambios en el review de una historia`
          : `${a} cargó el resultado del review`,
  },
  'review.publish_failed': { label: 'Falló publicar el review', hint: 'No se pudo publicar el review en el PR.' },
  'review.resolve_failed': { label: 'Falló cerrar comentarios del review', hint: 'No se pudieron resolver los comentarios del PR.' },
  'flow.aborted': { label: 'Flow cancelado', hint: 'Se abandonó el flow.', phrase: (a) => `${a} canceló el flow` },
  'prd.published': { label: 'PRD publicado', hint: 'El PRD quedó publicado como borrador para revisar.', phrase: (a) => `${a} publicó el PRD para revisión` },
  'rfc.published': { label: 'RFC publicado', hint: 'El RFC quedó publicado como borrador para revisar.', phrase: (a) => `${a} publicó el RFC para revisión` },
  'adr.submitted': { label: 'ADR enviado', hint: 'Se cargó una decisión de arquitectura.', phrase: (a) => `${a} envió una decisión de arquitectura` },
  'approval.invalidated': {
    label: 'Aprobación anulada',
    hint: 'Una aprobación dejó de valer porque el documento cambió.',
    phrase: (_a, p) => `Se anuló la aprobación del ${artifactName(p.artifact)}`,
  },
  'approval.requested': {
    label: 'Aprobación pedida',
    hint: 'Se pidió que alguien apruebe un documento.',
    phrase: (a, p) => `${a} pidió aprobar el ${artifactName(p.artifact)}`,
  },
  'approval.granted': {
    label: 'Aprobación dada',
    hint: 'Alguien aprobó un documento.',
    phrase: (a, p) => `${a} aprobó el ${artifactName(p.artifact)}`,
  },
  'doc.status.updated': { label: 'Estado del documento actualizado', hint: 'Se marcó la aprobación en el documento publicado.' },
  'doc.mirror.published': { label: 'Copia del documento publicada', hint: 'El documento llegó a un destino secundario.' },
  'doc.mirror.failed': { label: 'Falló la copia del documento', hint: 'No se pudo publicar en un destino secundario.' },
  'spec.registered': { label: 'Ticket leído', hint: 'Se leyó el ticket y se armó el borrador.', phrase: (a) => `${a} leyó el ticket y armó el borrador` },
  'spec.changed': { label: 'El ticket cambió', hint: 'El ticket cambió después de la confirmación.' },
  'ticket.registered': { label: 'Ticket registrado', hint: 'Se asoció una historia a su ticket.' },
  'ticket.rejected': { label: 'Ticket rechazado', hint: 'No se pudo asociar un ticket a una historia.' },
  'qa.comment.retrying': { label: 'Reintentando comentario de QA', hint: 'No se pudo comentar el ticket y se reintenta.' },
  'qa.comment.failed': { label: 'Falló el comentario de QA', hint: 'Se agotaron los reintentos de comentar el ticket.' },
  'backlog.draft.submitted': { label: 'Borrador de backlog enviado', hint: 'Se cargó el borrador de historias y criterios.', phrase: (a) => `${a} envió el borrador del backlog` },
  'backlog.criteria.confirmed': { label: 'Criterios confirmados', hint: 'Producto confirmó los criterios del backlog.', phrase: (a) => `${a} confirmó los criterios del backlog` },
};

export const flowStatus = (v: string | null | undefined): Copy => pick(FLOW_STATUS, v);
export const phase = (v: string | null | undefined): Copy => pick(PHASE, v);
export const storyStatus = (v: string | null | undefined): Copy => pick(STORY_STATUS, v);
export const initiative = (v: string | null | undefined): Copy => pick(INITIATIVE, v);

/** Artefactos con aprobación. Fuente: `ApprovalArtifact` en packages/core/src/approval.ts. */
const APPROVAL_ARTIFACT: Record<string, Copy> = {
  prd: { label: 'PRD', hint: 'Qué se quiere lograr y para quién.' },
  rfc: { label: 'RFC', hint: 'Cómo se va a construir.' },
  acceptance_criteria: { label: 'Criterios del backlog', hint: 'Los criterios de aceptación de las historias.' },
};
export const approvalArtifact = (v: string | null | undefined): Copy => pick(APPROVAL_ARTIFACT, v);

/**
 * Tipo de iniciativa tal como lo agrupa el server en métricas: además de los tipos reales,
 * `ticket` (flow nacido de un ticket) y `unknown` (sin tipo). Fuente: `initiativeLabel` en
 * apps/server/src/metrics/cycle.ts.
 */
export const metricsInitiative = (v: string | null | undefined): Copy => {
  if (v === 'ticket') return { label: 'Desde un ticket', hint: 'El flow arrancó desde un ticket ya existente.' };
  if (v === 'unknown') return { label: 'Sin tipo', hint: 'El flow no tiene tipo de iniciativa.' };
  return initiative(v);
};
export const role = (v: string | null | undefined): Copy => pick(ROLE, v);
export const origin = (v: string | null | undefined): Copy => pick(ORIGIN, v);
export const creation = (v: string | null | undefined): Copy => pick(CREATION, v);
export const functionalQa = (v: string | null | undefined): Copy => pick(FUNCTIONAL_QA, v);
export const reviewLevel = (v: string | null | undefined): Copy => pick(REVIEW_LEVEL, v);
export const cyclePhase = (v: string | null | undefined): Copy => pick(CYCLE_PHASE, v);
export const gateEvent = (v: string | null | undefined): Copy => pick(GATE_EVENT, v);
export const provider = (v: string | null | undefined): Copy => pick(PROVIDER, v);
export const eventType = (v: string | null | undefined): Copy => pick(EVENT_TYPE, v);

export interface EventLike {
  type: string;
  actor?: string;
  payload?: Record<string, unknown>;
}

/** `people` mapea email a nombre; sin entrada se usa el actor tal cual. */
export function describeEvent(event: EventLike, people: Record<string, string> = {}): string {
  const actor = event.actor ? (people[event.actor] ?? event.actor) : 'Alguien';
  const entry = (EVENT_TYPE as Record<string, EventCopy>)[event.type];
  if (entry?.phrase) return entry.phrase(actor, event.payload ?? {});
  return eventType(event.type).label;
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** Cuenta las historias pendientes por estado: "1 en desarrollo, 1 esperando QA". */
function pendingBreakdown(stories: Array<{ status: string }>): { total: number; text: string } {
  const groups: Array<[string[], (n: number) => string]> = [
    [['created'], (n) => `${n} sin empezar`],
    [['claimed', 'in_progress'], (n) => `${n} en desarrollo`],
    [['in_review'], (n) => `${n} esperando QA`],
    [['qa_passed'], (n) => `${n} esperando review`],
    [['blocked'], (n) => `${n} ${n === 1 ? 'bloqueada' : 'bloqueadas'}`],
  ];
  const parts: string[] = [];
  let total = 0;
  for (const [statuses, text] of groups) {
    const n = stories.filter((s) => statuses.includes(s.status)).length;
    if (n > 0) {
      parts.push(text(n));
      total += n;
    }
  }
  return { total, text: parts.join(', ') };
}

/** Frase de qué falta para que el flow avance. */
export function nextStep(flow: { status: string }, stories: Array<{ status: string }> = []): string {
  switch (flow.status) {
    case 'draft':
      return 'Falta escribir y enviar el PRD.';
    case 'prd_in_review':
      return 'Falta que producto apruebe el PRD.';
    case 'prd_ready':
      return 'Falta escribir y enviar el RFC.';
    case 'rfc_in_review':
      return 'Falta que el tech lead apruebe el RFC.';
    case 'rfc_ready':
      return 'Falta armar el backlog de historias.';
    case 'spec_ready':
      return 'Falta confirmar los criterios del borrador.';
    case 'backlog_ready':
      return 'Falta que alguien tome la primera historia.';
    case 'impl_in_review': {
      const { total, text } = pendingBreakdown(stories);
      if (total === 0) return 'Falta cerrar el flow.';
      return `${total === 1 ? 'Falta' : 'Faltan'} ${plural(total, 'historia', 'historias')}: ${text}.`;
    }
    case 'merged':
      return 'No falta nada: el flow terminó.';
    case 'aborted':
      return 'El flow se canceló: no sigue.';
    default:
      return `Otro (${flow.status}): este panel no sabe qué falta.`;
  }
}
