import type { EpicInput, Flow, FlowComponent, StoryInput } from '@sdlc/core';
import type { ExternalRef, TaskSystemAdapter, TenantCtx } from '@sdlc/adapters-contracts';
import type { FlowStore } from '../../state/index.js';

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
 * Crea el epic en el sistema externo, lo persiste en el flow y deja el evento.
 *
 * Devuelve el flow actualizado: quien llama lo necesita para seguir escribiendo sobre
 * la versión que ya tiene `epic_external_id`.
 */
export async function crearEpic(
  store: FlowStore,
  taskSystem: TaskSystemAdapter,
  flow: Flow,
  epic: EpicInput,
  ctx: TenantCtx,
): Promise<{ ref: ExternalRef; flow: Flow }> {
  const ref = await taskSystem.createEpic(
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
    payload: { external_id: ref.external_id, url: ref.url },
  });

  return { ref, flow: updated };
}

/**
 * Crea las stories bajo el epic, las cuelga de él y las persiste con su repo destino.
 *
 * El `target_repo` sale del componente y no de quien abre el PR: si lo declarara el
 * mismo developer que después declara el `pr_url`, el gate de code review sería
 * tautológico.
 */
export async function crearStories(
  store: FlowStore,
  taskSystem: TaskSystemAdapter,
  flow: Flow,
  epicId: string,
  stories: StoryConComponente[],
  ctx: TenantCtx,
  /** Quién confirmó los criterios (B3): queda en la story y en el issue. */
  confirmation?: { by: string; at: string; self_signed: boolean },
): Promise<ExternalRef[]> {
  const refs: ExternalRef[] = [];
  const reopened = stories.flatMap((s) => (s.reopen ? [s.reopen.external_id] : []));

  for (const { story, component, reopen } of stories) {
    if (reopen) {
      const ref: ExternalRef = { external_id: reopen.external_id, url: reopen.external_url };
      await store.createStory({
        flow_id: flow.flow_id,
        external_id: reopen.external_id,
        external_url: reopen.external_url,
        title: story.title,
        acceptance_criteria: story.acceptance_criteria,
        rework: reopen.rework,
        // Hereda la confirmación de la historia que reabre (mismos criterios, ver create_stories):
        // la del borrador vigente o, sin borrador, la que ya tenía la historia vieja.
        ...((reopen.confirmation ?? confirmation) ? { criteria_confirmation: (reopen.confirmation ?? confirmation)! } : {}),
        ...(component
          ? { target_repo: component.repo, component: component.name, component_kind: component.kind }
          : {}),
      });
      refs.push(ref);
      continue;
    }
    const ref = await taskSystem.createStory(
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
    await taskSystem.linkChildToParent(epicId, ref.external_id, ctx);
    await store.createStory({
      flow_id: flow.flow_id,
      external_id: ref.external_id,
      external_url: ref.url,
      title: story.title,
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
    },
  });

  return refs;
}

/** La línea que el issue muestra con la confirmación de los criterios. */
export function confirmationLine(c: { by: string; at: string; self_signed: boolean }): string {
  return `Criterios de aceptación confirmados por ${c.by} el ${c.at.slice(0, 10)}${c.self_signed ? ' (firma propia)' : ''}.`;
}
