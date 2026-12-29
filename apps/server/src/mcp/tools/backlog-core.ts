import type { EpicInput, Flow, FlowComponent, StoryInput } from '@sdlc/core';
import type { ExternalRef, TaskSystemAdapter, TenantCtx } from '@sdlc/adapters-contracts';
import type { FlowStore } from '../../state/index.js';
import {
  epicHasTicket,
  isLocalId,
  localEpicId,
  localStoryId,
  localUrl,
  resolveCreation,
} from '../../integrations/creation.js';
import type { ProcessConfig } from '../../integrations/types.js';

/**
 * El núcleo de shaping: crear el epic y crear las stories contra el sistema externo,
 * persistirlos y dejar el evento.
 *
 * Vive acá y no dentro de las tools porque **tres** caminos lo necesitan: los dos del
 * track completo (`create_epic`, `create_stories`) y el del liviano
 * (`submit_change_note`, que hace en una llamada lo que allá son seis).
 *
 * Lo que este módulo **no** hace es autorizar: las guardas de rol, de status y de
 * flow abortado se quedan en cada tool, porque no son las mismas. Acá se crea; quién
 * puede crear lo decide quien llama.
 */

/**
 * El tablero, resuelto sólo si hace falta: lo que va sin ticket no pide el adapter ni su secreto.
 */
export interface Tickets {
  adapter: () => Promise<TaskSystemAdapter>;
  /** El proceso del workspace (`creation.by_repo`); sin él manda el valor fijado en el flow. */
  process?: ProcessConfig | undefined;
}

/** Una story ya resuelta contra el registro de componentes del flow. */
export interface StoryConComponente {
  story: StoryInput;
  /** El componente destino, si el flow declara alguno. Define el `target_repo`. */
  component?: FlowComponent | undefined;
  /**
   * Re-registro de un ticket que el QA funcional mandó reabrir: el ticket ya existe, así que no
   * se crea nada en el sistema externo; la historia nueva lleva la misma clave y el sufijo `~N`.
   */
  reopen?: { external_id: string; external_url: string; rework: number; confirmation?: { by: string; at: string; self_signed: boolean } } | undefined;
}

/**
 * Crea el epic en el sistema externo (o con id local si ningún componente usa tickets), lo
 * persiste en el flow y deja el evento.
 *
 * Devuelve el flow actualizado: quien llama lo necesita para seguir escribiendo sobre
 * la versión que ya tiene `epic_external_id`.
 */
export async function crearEpic(
  store: FlowStore,
  tickets: Tickets,
  flow: Flow,
  epic: EpicInput,
  ctx: TenantCtx,
): Promise<{ ref: ExternalRef; flow: Flow }> {
  const local = !epicHasTicket(tickets.process, flow);
  const localId = localEpicId(flow.slug);
  const ref: ExternalRef = local
    ? { external_id: localId, url: localUrl(localId) }
    : await (await tickets.adapter()).createEpic(
        {
          project_key: flow.project,
          title: epic.title,
          description: epic.description,
          ...(epic.labels ? { labels: epic.labels } : {}),
        },
        ctx,
      );

  const updated = await store.updateFlow(flow.flow_id, { epic_external_id: ref.external_id });
  await store.appendEvent({
    flow_id: flow.flow_id,
    type: 'epic.created',
    actor: ctx.userId,
    payload: { external_id: ref.external_id, url: ref.url, ...(local ? { ticketless: [ref.external_id] } : {}) },
  });

  return { ref, flow: updated };
}

/**
 * Crea las stories bajo el epic, las cuelga de él y las persiste con su repo destino. Las de
 * un repo sin tickets (todas, si el epic es local) sólo se persisten, con id local y descripción.
 *
 * El `target_repo` sale del componente y no de quien abre el PR: si lo declarara el
 * mismo developer que después declara el `pr_url`, el gate de code review sería
 * tautológico.
 */
export async function crearStories(
  store: FlowStore,
  tickets: Tickets,
  flow: Flow,
  epicId: string,
  stories: StoryConComponente[],
  ctx: TenantCtx,
  /** Quién confirmó los criterios (B3): queda en la story y en el issue. */
  confirmation?: { by: string; at: string; self_signed: boolean },
): Promise<ExternalRef[]> {
  const refs: ExternalRef[] = [];
  const reopened = stories.flatMap((s) => (s.reopen ? [s.reopen.external_id] : []));

  const planned = stories.map((s) => ({
    ...s,
    // Una reabierta conserva el id, y con él la forma que tenía.
    local: s.reopen
      ? isLocalId(s.reopen.external_id)
      : isLocalId(epicId) ||
        resolveCreation(tickets.process, flow, s.component?.repo ?? flow.existing_repo) === 'none',
  }));
  // Antes de guardar nada: si el tablero no se puede resolver, no queda un backlog a medias.
  const taskSystem = planned.some((s) => !s.local && !s.reopen) ? await tickets.adapter() : undefined;
  // Las historias no se borran (las descartadas quedan), así que contar no reusa un número.
  let locales = planned.some((s) => s.local && !s.reopen)
    ? (await store.listStoriesByFlow(flow.flow_id)).filter((s) => isLocalId(s.external_id)).length
    : 0;
  const ticketless: string[] = [];

  for (const { story, component, reopen, local } of planned) {
    if (reopen) {
      const ref: ExternalRef = { external_id: reopen.external_id, url: reopen.external_url };
      await store.createStory({
        flow_id: flow.flow_id,
        external_id: reopen.external_id,
        external_url: reopen.external_url,
        title: story.title,
        ...(local ? { description: story.description } : {}),
        acceptance_criteria: story.acceptance_criteria,
        rework: reopen.rework,
        // Hereda la confirmación de la historia que reabre (mismos criterios, ver create_stories):
        // la del borrador vigente o, sin borrador, la que ya tenía la historia vieja.
        ...((reopen.confirmation ?? confirmation) ? { criteria_confirmation: (reopen.confirmation ?? confirmation)! } : {}),
        ...(component
          ? { target_repo: component.repo, component: component.name, component_kind: component.kind }
          : {}),
      });
      if (local) ticketless.push(ref.external_id);
      refs.push(ref);
      continue;
    }
    let ref: ExternalRef;
    if (local) {
      const id = localStoryId(flow.slug, ++locales);
      ref = { external_id: id, url: localUrl(id) };
      ticketless.push(id);
    } else {
      ref = await taskSystem!.createStory(
        {
          project_key: flow.project,
          epic_id: epicId,
          title: story.title,
          description: confirmation ? `${story.description}\n\n${confirmationLine(confirmation)}` : story.description,
          acceptance_criteria: story.acceptance_criteria,
          ...(story.labels ? { labels: story.labels } : {}),
          ...(story.estimate !== undefined ? { estimate: story.estimate } : {}),
          ...(component ? { component: { name: component.name, repo: component.repo } } : {}),
        },
        ctx,
      );
      await taskSystem!.linkChildToParent(epicId, ref.external_id, ctx);
    }
    await store.createStory({
      flow_id: flow.flow_id,
      external_id: ref.external_id,
      external_url: ref.url,
      title: story.title,
      // La confirmación de los criterios ya queda en sus columnas: no se repite en la descripción.
      ...(local ? { description: story.description } : {}),
      acceptance_criteria: story.acceptance_criteria,
      ...(component
        ? { target_repo: component.repo, component: component.name, component_kind: component.kind }
        : {}),
      ...(confirmation ? { criteria_confirmation: confirmation } : {}),
    });
    refs.push(ref);
  }

  await store.appendEvent({
    flow_id: flow.flow_id,
    type: 'stories.created',
    actor: ctx.userId,
    payload: {
      epic_id: epicId,
      refs,
      ...(reopened.length > 0 ? { reopened } : {}),
      ...(ticketless.length > 0 ? { ticketless } : {}),
    },
  });

  return refs;
}

/** La línea que el issue muestra con la confirmación de los criterios. */
export function confirmationLine(c: { by: string; at: string; self_signed: boolean }): string {
  return `Criterios de aceptación confirmados por ${c.by} el ${c.at.slice(0, 10)}${c.self_signed ? ' (firma propia)' : ''}.`;
}
