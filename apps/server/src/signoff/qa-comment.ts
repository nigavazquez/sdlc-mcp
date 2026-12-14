import { annotationMarker, findAnnotationMarker, hasCapability, type Annotation, type TaskSystemAdapter, type TenantCtx } from '@sdlc/adapters-contracts';
import { DOC_STATUS_ATTEMPTS, DOC_STATUS_BACKOFF_MS } from '../approvals/doc-status.js';
import type { FlowStore } from '../state/index.js';
import { cell, inline, safeUrl } from './self-signoff-comment.js';

// ---------------------------------------------------------------------------
// QA publicado como comentario en el ticket (RFC jira-y-flujo-configurable,
// "QA publicado en Jira").
//
// Con la capacidad `comment` y `settings.qa_comment: true`, `submit_qa_results` y
// `submit_flow_qa_results` dejan un comentario en el ticket de la historia o en el
// ancla. El comentario es idempotente por un marcador oculto (el mismo mecanismo que
// `annotate`): reenviar el QA lo actualiza. Un fallo al comentar no deshace el QA:
// queda `qa.comment.retrying` y, si se agotan los reintentos, `qa.comment.failed`; se reintenta con el backoff de doc-status.ts.
// ---------------------------------------------------------------------------

export interface QaCommentCase {
  case_id: string;
  /** Texto del criterio o del caso, si se conoce. */
  criterion?: string;
  status: string;
  evidence_url?: string;
  notes?: string;
}

export interface QaCommentInput {
  /** `story`: QA por ticket. `flow`: QA funcional (ticket ancla). */
  scope: 'story' | 'flow';
  /** story_id o flow_id: la clave del marcador, estable entre reenvíos. */
  key: string;
  title: string;
  verdict: string;
  environment?: string | undefined;
  module?: string | undefined;
  envelope: { test_command: string; test_exit_code: number; acceptance_criteria: { covered: number; total: number } };
  results: QaCommentCase[];
  signer: string;
  at: string;
  block_reason?: string | undefined;
  reopen?: string[] | undefined;
}

const TITLE: Record<QaCommentInput['scope'], string> = { story: 'QA', flow: 'QA funcional' };

export function qaCommentMarkerKey(scope: QaCommentInput['scope'], key: string): string {
  return `qa-comment:${scope}:${key}`;
}

export function renderQaComment(input: QaCommentInput): Annotation {
  const e = input.envelope;
  const lines: string[] = [
    annotationMarker(qaCommentMarkerKey(input.scope, input.key)),
    `### ${TITLE[input.scope]}: ${inline(input.verdict)} (${inline(input.title)})`,
    '',
    `Ambiente: ${input.environment ? inline(input.environment) : 'sin informar'}`,
    `Módulo: ${input.module ? inline(input.module) : 'sin informar'}`,
    `Resultado: ${inline(input.verdict)} · criterios cubiertos ${e.acceptance_criteria.covered}/${e.acceptance_criteria.total} · ` +
      `exit ${e.test_exit_code} · firmado por ${inline(input.signer)} · ${inline(input.at)}`,
  ];
  if (input.block_reason) lines.push(`Motivo: ${inline(input.block_reason)}`);
  if (input.reopen && input.reopen.length > 0) lines.push(`Tickets a reabrir: ${input.reopen.map(inline).join(', ')}`);
  lines.push('', '| Caso | Resultado | Evidencia |', '|---|---|---|');
  for (const r of input.results) {
    const label = r.criterion ? `${r.case_id}: ${r.criterion}` : r.case_id;
    const status = r.notes ? `${r.status}: ${r.notes}` : r.status;
    const evidence = r.evidence_url ? `[evidencia](${safeUrl(r.evidence_url)})` : 'sin evidencia';
    lines.push(`| ${cell(label)} | ${cell(status)} | ${evidence} |`);
  }
  return { labels: [], body: lines.join('\n') + '\n' };
}

/**
 * ¿Hay que comentar? Hace falta la capacidad `comment` y `qa_comment: true`. Sólo el adapter
 * de Jira expone `qaComment`: cualquier otro sistema de tareas queda afuera, sin ninguna llamada.
 */
export function qaCommentEnabled(adapter: TaskSystemAdapter): boolean {
  return hasCapability(adapter, 'comment') && (adapter as { qaComment?: boolean }).qaComment === true;
}

// -- Entrega con reintentos --------------------------------------------------

const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
let sleepImpl: (ms: number) => Promise<void> = realSleep;
/** Cuánto espera la tool por el primer intento antes de responder y dejarlo en segundo plano. */
export const QA_COMMENT_FIRST_ATTEMPT_MS = 5_000;
let firstAttemptMs = QA_COMMENT_FIRST_ATTEMPT_MS;
const inflight = new Set<Promise<void>>();
/** Último envío por ticket+marcador: un reintento viejo no pisa el comentario de un QA más nuevo. */
const generation = new Map<string, number>();
/** Token de entrega que sólo crece: liberar un slot no puede reutilizar la generación de un envío viejo. */
let nextGeneration = 0;
/** Último intento en curso por slot: los intentos del mismo ticket+marcador se serializan. */
const tails = new Map<string, Promise<unknown>>();

/** Sólo para tests: reemplaza la espera del backoff. Sin argumentos restaura. */
export function setQaCommentTestHooks(hooks: { sleep?: (ms: number) => Promise<void>; firstAttemptMs?: number } = {}): void {
  sleepImpl = hooks.sleep ?? realSleep;
  firstAttemptMs = hooks.firstAttemptMs ?? QA_COMMENT_FIRST_ATTEMPT_MS;
}

/** Sólo para tests: cuántos slots de generación hay vivos. */
export function qaCommentGenerationSize(): number {
  return generation.size;
}

/** Sólo para tests: espera a que terminen todos los reintentos en curso. */
export async function settleQaComments(): Promise<void> {
  while (inflight.size > 0) await Promise.allSettled([...inflight]);
}

export interface PublishQaCommentDeps {
  store: FlowStore;
  flowId: string;
  ctx: TenantCtx;
  log?: { info(o: Record<string, unknown>, msg?: string): void; warn?(o: Record<string, unknown>, msg?: string): void } | undefined;
}

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err)).slice(0, 300);

/**
 * Deja el comentario. El primer intento se espera hasta 5 s; si falla, el QA ya está registrado: queda
 * `qa.comment.retrying` y los reintentos corren en segundo plano con el backoff de doc-status.ts.
 * Sólo si se agotan queda `qa.comment.failed` (una única vez por entrega).
 * Nunca tira.
 */
export async function publishQaComment(
  deps: PublishQaCommentDeps,
  resolveAdapter: () => Promise<TaskSystemAdapter>,
  target: { scope: QaCommentInput['scope']; external_id: string; annotation: Annotation },
): Promise<'posted' | 'retrying' | 'superseded'> {
  // El slot es ticket+marcador (estable entre veredictos): un prefijo del cuerpo cambiaba con el veredicto.
  const slot = `${target.external_id}|${findAnnotationMarker(target.annotation.body) ?? target.annotation.body.slice(0, 200)}`;
  const gen = ++nextGeneration;
  generation.set(slot, gen);

  // Serializado por slot: un QA nuevo espera a que termine el intento anterior (que ya puede estar
  // escribiendo) y recién entonces busca el comentario por marcador, así no duplica ni pisa. Un intento
  // que todavía no escribió y ve un QA más nuevo se descarta.
  const attempt = async (): Promise<'written' | 'superseded'> => {
    const prev = tails.get(slot);
    const mine = (async () => {
      await prev?.catch(() => undefined);
      if (generation.get(slot) !== gen) return 'superseded' as const;
      const adapter = await resolveAdapter();
      if (generation.get(slot) !== gen) return 'superseded' as const;
      await adapter.annotate(target.external_id, target.annotation, deps.ctx);
      return 'written' as const;
    })();
    const tail = mine.catch(() => undefined);
    tails.set(slot, tail);
    try {
      return await mine;
    } finally {
      if (tails.get(slot) === tail) tails.delete(slot);
    }
  };
  // `qa.comment.retrying`: falló y se reintenta (no es una alerta). `qa.comment.failed`: una sola vez, al agotar.
  const emitCommentEvent = async (type: 'qa.comment.retrying' | 'qa.comment.failed', attempts: number, error: string): Promise<void> => {
    try {
      await deps.store.appendEvent({
        flow_id: deps.flowId,
        type,
        actor: 'sdlc-server',
        payload: { target: target.scope, external_id: target.external_id, attempts, error },
      });
    } catch (err) {
      deps.log?.warn?.({ evt: 'qa.comment.event_failed', flow_id: deps.flowId, error: errMsg(err) }, 'qa comment event failed');
    }
  };

  let settle!: (r: 'posted' | 'retrying' | 'superseded') => void;
  const first = new Promise<'posted' | 'retrying' | 'superseded'>((r) => (settle = r));

  const run = (async () => {
    try {
      const res = await attempt();
      // Descartado por un QA más nuevo: no escribió nada, no es `posted`.
      settle(res === 'written' ? 'posted' : 'superseded');
      return;
    } catch (err) {
      deps.log?.warn?.({ evt: 'qa.comment', flow_id: deps.flowId, external_id: target.external_id, attempt: 1, error: errMsg(err) }, 'qa comment failed');
      settle('retrying');
      await emitCommentEvent('qa.comment.retrying', 1, errMsg(err));
    }
    let last = '';
    for (let n = 2; n <= DOC_STATUS_ATTEMPTS; n++) {
      await sleepImpl(DOC_STATUS_BACKOFF_MS[n - 2]!);
      if (generation.get(slot) !== gen) return; // llegó un QA más nuevo para el mismo ticket
      try {
        const res = await attempt();
        if (res === 'written') {
          deps.log?.info({ evt: 'qa.comment', flow_id: deps.flowId, external_id: target.external_id, attempts: n }, 'qa comment posted');
        } else {
          deps.log?.info({ evt: 'qa.comment.superseded', flow_id: deps.flowId, external_id: target.external_id, attempts: n }, 'qa comment superseded by a newer QA');
        }
        return;
      } catch (err) {
        last = errMsg(err);
        deps.log?.warn?.({ evt: 'qa.comment', flow_id: deps.flowId, external_id: target.external_id, attempt: n, error: last }, 'qa comment failed');
      }
    }
    // Igual que en los reintentos: si llegó un QA más nuevo, este envío ya no cuenta como fallido.
    if (generation.get(slot) !== gen) return;
    await emitCommentEvent('qa.comment.failed', DOC_STATUS_ATTEMPTS, last);
  })()
    .catch(() => undefined)
    .finally(() => {
      settle('retrying');
      // Sin crecer sin límite: el slot se libera al terminar, salvo que ya lo tenga un envío más nuevo.
      if (generation.get(slot) === gen) generation.delete(slot);
      inflight.delete(run);
    });
  inflight.add(run);

  // Jira lento: la tool no espera más de `firstAttemptMs`; el intento sigue en segundo plano.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'retrying'>((r) => {
    timer = setTimeout(() => r('retrying'), firstAttemptMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([first, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
