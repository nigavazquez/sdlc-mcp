import type { Flow } from '@sdlc/core';
import type { FlowStore } from '../../state/index.js';
import { updateFlowUnlessAborted } from './abort-flow.js';

/** Qué pasó al re-evaluar el cierre del flow. */
export interface FlowClosure {
  /** El flow, cerrado o tal como estaba. */
  flow: Flow;
  /** `true` sólo si esta llamada lo movió a merged/done. */
  closed: boolean;
  /** Stories vivas que todavía no están merged. */
  pending: number;
  /** Stories merged del flow. */
  merged: number;
}

/** Stories vivas que todavía no están merged (ver la condición 1 de closeFlowIfSettled). */
export function countPending(stories: ReadonlyArray<{ status: string }>): number {
  return stories.filter((s) => s.status !== 'merged' && s.status !== 'discarded').length;
}

/**
 * Claves que el último QA funcional fallido mandó reabrir y que todavía no se volvieron a
 * registrar (con `create_stories` y `reopen_of`). Mientras queda alguna, el flow no cierra
 * y esa clave no se puede registrar dos veces por el mismo QA.
 *
 * Sale del log y no de `created_at` de las historias: el orden de `seq` no depende de que el
 * reloj del server y el de la base coincidan.
 */
export async function reopenPending(store: FlowStore, flow: Pick<Flow, 'flow_id' | 'functional_qa'>): Promise<string[]> {
  const fq = flow.functional_qa;
  if (!fq || fq.verdict !== 'failed' || !fq.reopen || fq.reopen.length === 0) return [];
  const events = await store.listEvents(flow.flow_id);
  let lastQa = -1;
  events.forEach((e, i) => {
    if (e.type === 'flow.qa.submitted') lastQa = i;
  });
  const done = new Set<string>();
  for (const e of events.slice(lastQa + 1)) {
    if (e.type !== 'stories.created') continue;
    const reopened = e.payload.reopened;
    if (Array.isArray(reopened)) for (const k of reopened) done.add(String(k));
  }
  return fq.reopen.filter((key) => !done.has(key));
}

/**
 * Re-evalúa el cierre del flow y lo cierra si ya no queda trabajo vivo.
 *
 * Vive acá y no dentro de `submit_review_outcome` porque el conteo de pendientes
 * lo cambian **dos** tools, no una: aprobar la última story (una pendiente menos
 * porque se mergeó) y descartar la última pendiente (una menos porque no se va a
 * hacer). Con la decisión escrita sólo en el camino del approve, el orden natural
 * de trabajo —mergear lo real primero y recién al final descartar lo sobrante—
 * dejaba el flow en `impl_in_review` sin ninguna tool capaz de volver a mirarlo:
 * `submit_review_outcome` rechaza una story ya `merged`, `discard_story` rechaza
 * una story ya `merged`, y la única salida era rebobinar el flow con
 * `sync_backlog` y entregar de punta a punta una story que nadie quería. Es
 * exactamente el absurdo que `discard_story` vino a eliminar, reaparecido un paso
 * más adelante.
 *
 * Las dos condiciones para cerrar:
 *
 *  1. **Cero pendientes.** "Vivas" excluye `discarded`, el único terminal de
 *     descarte, al que sólo se llega con `discard_story` (rol tech-lead + evento
 *     `story.discarded` con motivo). Sin esa exclusión una story creada de más
 *     dejaba el flow abierto para siempre.
 *  2. **Al menos una `merged`.** Un flow donde se descartaron *todas* las stories
 *     no entregó nada: cerrarlo como `merged/done` escribiría en el log que el
 *     epic se completó cuando lo que pasó es que se abandonó. `merged` es una
 *     afirmación sobre trabajo integrado, no un sinónimo de "no queda nada por
 *     hacer". Preferimos dejar el flow donde está —el backlog sigue siendo
 *     corregible con `create_stories` + `sync_backlog`— antes que inventar un
 *     cierre. Tampoco lo mandamos a `aborted` por nuestra cuenta: hoy nada en el
 *     server produce ese estado y abandonar un epic es una decisión de producto,
 *     no un efecto lateral de descartar la última story.
 *
 *  3. **QA funcional.** Si el flow lo exige (`functional_qa.required`), el último QA
 *     funcional tiene que ser `passed`. Y si el último falló, los tickets que mandó
 *     reabrir tienen que haberse vuelto a registrar (aunque el QA funcional sea opcional).
 *     El QA por ticket no cambia: sigue frenando el merge de su PR.
 *
 * Un flow ya cerrado no se vuelve a escribir (idempotente), y uno `aborted` no se
 * resucita.
 */
export async function closeFlowIfSettled(store: FlowStore, flow: Flow): Promise<FlowClosure> {
  const stories = await store.listStoriesByFlow(flow.flow_id);
  const pending = countPending(stories);
  const merged = stories.filter((s) => s.status === 'merged').length;

  const qaFuncionalOk =
    (!flow.functional_qa?.required || flow.functional_qa.verdict === 'passed') &&
    (await reopenPending(store, flow)).length === 0;

  const cierra =
    pending === 0 &&
    merged > 0 &&
    qaFuncionalOk &&
    flow.status !== 'aborted' &&
    !(flow.status === 'merged' && flow.current_phase === 'done');

  if (!cierra) return { flow, closed: false, pending, merged };

  // El chequeo de `aborted` de arriba usa el flow que trajo el caller, leído antes
  // de sus side-effects; el chokepoint escribe condicionalmente y decide sobre el
  // status del momento de la escritura, no sobre el del snapshot ni sobre el de una
  // re-lectura previa. Si no escribió, el flow no cerró: es exactamente el
  // `closed: false` de siempre.
  const written = await updateFlowUnlessAborted(
    store,
    flow,
    { status: 'merged', current_phase: 'done' },
    'closeFlowIfSettled',
  );
  if (!written.ok) return { flow, closed: false, pending, merged };
  return { flow: written.flow, closed: true, pending, merged };
}
