import type { Flow, FlowEvent, FlowStatus } from '@sdlc/core';
import type {
  AppendEventInput,
  FlowStatusTransition,
  FlowStatusWriteResult,
  FlowStore,
} from '../state/store.js';
import { lazyCounter, lazyHistogram } from '../telemetry/meter.js';
import { phasesClosedBy } from './cycle.js';

/**
 * Histogramas y contadores OTel del ciclo (RFC playbook-metricas-evals-puertas, Observability).
 *
 * Se enganchan envolviendo `FlowStore.appendEvent` (el único punto por el que pasan todos
 * los eventos, así que ninguna tool se olvida) y `FlowStore.updateFlowStatus` (para `total`). El registro corre **después** de que
 * el evento se guardó, fuera del camino de la respuesta (fire-and-forget): si falla,
 * queda en el log y la tool responde igual. `listEvents` se lee sólo ante los eventos que
 * cierran una fase, una firma de aprobación o un veredicto de QA/review.
 *
 * Atributos: sólo `workspace`, enums del ciclo y el tipo de artefacto. Nunca emails,
 * títulos ni ids de historia.
 */

const phaseDuration = lazyHistogram('sdlc.phase.duration_seconds', {
  description: 'Duración de cada fase del ciclo, en segundos',
  unit: 's',
});
const approvalWait = lazyHistogram('sdlc.approval.wait_seconds', {
  description: 'Espera entre el pedido de aprobación y la firma, en segundos',
  unit: 's',
});
const firstPass = lazyCounter('sdlc.story.first_pass_total', {
  description: 'Historias aprobadas en QA o review, a la primera o con reintento',
});

export type CycleOtelLog = (fields: Record<string, unknown>, msg: string) => void;

const PHASE_CLOSERS = new Set([
  'prd.submitted',
  'rfc.submitted',
  'stories.created',
  'change_note.submitted',
  'backlog.criteria.confirmed',
  'progress.reported',
  'qa.results.submitted',
  'review.outcome.submitted',
  'approval.granted',
]);

/** Los eventos no tienen id: se reconocen por tipo, ts e historia (igual que `phasesClosedBy`). */
const sameEvent = (a: FlowEvent, b: FlowEvent) =>
  a.type === b.type && a.ts === b.ts && a.payload.story_id === b.payload.story_id;

async function record(store: FlowStore, event: FlowEvent): Promise<void> {
  const flow = await store.getFlow(event.flow_id);
  if (!flow) return;
  const workspace = flow.project;
  const events = await store.listEvents(event.flow_id);
  const flowInput = (evs: FlowEvent[]) => ({
    flow_id: flow.flow_id,
    initiative_type: flow.initiative_type,
    origin: flow.origin,
    status: flow.status,
    events: evs,
  });

  // `total` no se registra acá: depende de que el flow pase a `merged`, y en el momento del
  // evento todavía no pasó (ver `recordTotal`).
  const closed = phasesClosedBy(flowInput(events), event).filter((p) => p.phase !== 'total');
  for (const p of closed) {
    phaseDuration.record(p.seconds, { workspace, phase: p.phase, initiative_type: p.initiative_type });
  }

  if (event.type === 'approval.granted') {
    const artifact = event.payload.artifact;
    if (typeof artifact !== 'string') return;
    const same = (e: FlowEvent) =>
      e.payload.artifact === artifact && e.payload.sha256 === event.payload.sha256;
    // Sólo la primera firma de cada pedido cuenta (igual que computeCycleMetrics).
    const firstGrant = events.find((e) => e.type === 'approval.granted' && same(e));
    if (firstGrant?.ts !== event.ts) return;
    const req = events.find((e) => e.type === 'approval.requested' && same(e));
    const wait = req ? (Date.parse(event.ts) - Date.parse(req.ts)) / 1000 : Number.NaN;
    if (Number.isNaN(wait) || wait < 0) return;
    approvalWait.record(wait, { workspace, artifact });
    return;
  }

  const stage =
    event.type === 'qa.results.submitted' && event.payload.verdict === 'passed'
      ? 'qa'
      : event.type === 'review.outcome.submitted' && event.payload.outcome === 'approved'
        ? 'review'
        : undefined;
  if (stage) {
    const verdicts = events.filter(
      (e) => e.type === event.type && e.payload.story_id === event.payload.story_id,
    );
    const isApproved = (e: FlowEvent) =>
      stage === 'qa' ? e.payload.verdict === 'passed' : e.payload.outcome === 'approved';
    // Se cuenta una sola vez por historia y etapa, al primer veredicto aprobado: `first` si fue
    // el primer veredicto de la historia, `retry` si hubo uno no aprobado antes.
    const firstApproved = verdicts.find(isApproved);
    if (!firstApproved || !sameEvent(firstApproved, event)) return;
    firstPass.add(1, { workspace, stage, result: verdicts[0] && sameEvent(verdicts[0], event) ? 'first' : 'retry' });
  }
}

/**
 * Registra `phase=total` cuando el flow pasa a `merged`. `total` termina en el último review
 * aprobado, que ya pasó; lo que lo dispara (último review aprobado o descarte de la última
 * historia pendiente) es la transición de status, no el evento.
 */
async function recordTotal(store: FlowStore, flow: Flow): Promise<void> {
  const events = await store.listEvents(flow.flow_id);
  const lastApproved = [...events]
    .reverse()
    .find((e) => e.type === 'review.outcome.submitted' && e.payload.outcome === 'approved');
  if (!lastApproved) return;
  const closed = phasesClosedBy(
    {
      flow_id: flow.flow_id,
      initiative_type: flow.initiative_type,
      origin: flow.origin,
      status: flow.status,
      events,
    },
    lastApproved,
  ).filter((p) => p.phase === 'total');
  for (const p of closed) {
    phaseDuration.record(p.seconds, {
      workspace: flow.project,
      phase: p.phase,
      initiative_type: p.initiative_type,
    });
  }
}

/**
 * Escribe la transición y, si fue la real a `merged`, dispara `recordTotal`. El estado previo
 * se lee sólo para eso: si `getFlow` falla, la transición se escribe igual, el error no se
 * propaga y `total` se omite (queda en el log).
 */
async function transitionAndRecord(
  target: FlowStore,
  log: CycleOtelLog,
  flowId: string,
  transition: FlowStatusTransition,
  blockedFrom: readonly FlowStatus[],
): Promise<FlowStatusWriteResult> {
  let before: Flow | undefined;
  if (transition.status === 'merged') {
    try {
      before = await target.getFlow(flowId);
    } catch (err) {
      log(
        {
          event: 'otel.cycle_metrics.failed',
          type: 'flow.merged',
          error: err instanceof Error ? err.message : String(err),
        },
        'no se pudo leer el estado previo del flow: se omite la métrica total',
      );
    }
  }
  const out = await target.updateFlowStatus(flowId, transition, blockedFrom);
  // Una sola vez por flow: sólo en la transición real a `merged`.
  if (out.applied && out.flow.status === 'merged' && before && before.status !== 'merged') {
    void recordTotal(target, out.flow).catch((err: unknown) =>
      log(
        {
          event: 'otel.cycle_metrics.failed',
          type: 'flow.merged',
          error: err instanceof Error ? err.message : String(err),
        },
        'no se pudo registrar la métrica del ciclo',
      ),
    );
  }
  return out;
}

/**
 * Devuelve un store que registra las métricas del ciclo. El Proxy intercepta dos métodos:
 * `appendEvent` (fases, firmas y veredictos, tras guardar el evento) y `updateFlowStatus`
 * (`phase=total`, sólo en la transición real a `merged`; las llamadas del mismo flow se
 * serializan). El resto de los métodos van directo al store original.
 */
export function instrumentCycleMetrics(store: FlowStore, log: CycleOtelLog): FlowStore {
  const pending = new Map<string, Promise<void>>();
  return new Proxy(store, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop, target);
      if (prop === 'updateFlowStatus') {
        return (
          flowId: string,
          transition: FlowStatusTransition,
          blockedFrom: readonly FlowStatus[],
        ): Promise<FlowStatusWriteResult> => {
          // Dos transiciones a `merged` en paralelo leerían las dos el estado previo antes de
          // que se escriba alguna y registrarían `total` dos veces: se encolan por flow.
          const prev = pending.get(flowId) ?? Promise.resolve();
          const run = prev.then(() => transitionAndRecord(target, log, flowId, transition, blockedFrom));
          const tail = run.then(
            () => undefined,
            () => undefined,
          );
          pending.set(flowId, tail);
          void tail.then(() => {
            if (pending.get(flowId) === tail) pending.delete(flowId);
          });
          return run;
        };
      }
      if (prop !== 'appendEvent') return typeof value === 'function' ? value.bind(target) : value;
      return async (input: AppendEventInput): Promise<FlowEvent> => {
        const event = await target.appendEvent(input);
        // `progress.reported` sólo cierra fase (implementación) al pasar a in_review.
        const closes =
          PHASE_CLOSERS.has(event.type) &&
          (event.type !== 'progress.reported' || event.payload.status === 'in_review');
        if (closes) {
          void record(target, event).catch((err: unknown) =>
            log(
              {
                event: 'otel.cycle_metrics.failed',
                type: event.type,
                error: err instanceof Error ? err.message : String(err),
              },
              'no se pudo registrar la métrica del ciclo',
            ),
          );
        }
        return event;
      };
    },
  });
}
