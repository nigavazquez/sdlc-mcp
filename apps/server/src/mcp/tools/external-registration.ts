import type { ExternalRef, TaskItem, TenantCtx } from '@sdlc/adapters-contracts';
import type { Flow, StoryInput } from '@sdlc/core';
import type { TaskSystemProvider } from '../../adapters/task-system-provider.js';
import { JiraSettings } from '../../adapters/task-system-provider.js';
import type { IntegrationConfigStore } from '../../integrations/types.js';
import type { FlowStore } from '../../state/index.js';
import {
  countRejection,
  problemLines,
  takenKeys,
  verifyTickets,
  type TicketCheck,
} from '../../shaping/ticket-verify.js';
import type { StoryConComponente } from './backlog-core.js';

/**
 * Registro de tickets que ya existen en el sistema de tareas (`creation: external`). Una sola
 * lectura en lote, ninguna escritura al sistema de tareas, todo o nada: si algún ticket no
 * verifica, no se registra nada y cada rechazo deja el evento `ticket.rejected` y la métrica.
 */

export interface ExternalDeps {
  store: FlowStore;
  taskSystemProvider: TaskSystemProvider;
  integrations?: IntegrationConfigStore | undefined;
}

type Verified = { ok: true; items: Map<string, TaskItem> } | { ok: false; error: string };

export async function readAndVerify(
  deps: ExternalDeps,
  flow: Flow,
  ctx: TenantCtx,
  checks: TicketCheck[],
  /** De dónde tienen que colgar las historias: la épica o el ancla. */
  parent: string,
  /** Qué se estaba registrando, para el texto del error. */
  what: string,
): Promise<Verified> {
  const keys = [...new Set(checks.map((c) => c.key))];
  const cfg = await deps.integrations?.getTaskSystemConfig(ctx.tenantId, flow.project);
  const jira = cfg?.kind === 'jira' ? JiraSettings.safeParse(cfg.settings) : undefined;
  if (jira && !jira.success) {
    return {
      ok: false,
      error: `No se registró nada: la config de Jira del workspace es inválida; corregila con sdlc server integrations validate.`,
    };
  }
  const settings = jira?.success ? jira.data : undefined;

  let found: TaskItem[];
  try {
    const adapter = await deps.taskSystemProvider.resolve(ctx, flow);
    found = await adapter.getItems(keys, ctx);
  } catch (err) {
    const status = (err as { status?: unknown }).status;
    const retryable =
      (err as Error).name === 'JiraUnavailableError' && (typeof status !== 'number' || status >= 500 || status === 429);
    return {
      ok: false,
      error:
        `No se pudo leer el sistema de tareas (${(err as Error).message}). No se registró nada: ` +
        (retryable ? 'reintentá en unos minutos.' : 'corregí la config o las claves indicadas antes de volver a llamar.'),
    };
  }
  const items = new Map(found.map((i) => [i.external_id, i]));
  const missing = keys.filter((k) => !items.has(k));
  if (missing.length > 0) {
    return {
      ok: false,
      error:
        `No se registró nada: no se pudo leer ${missing.join(', ')} (no existe o el token no lo ve). ` +
        'Revisá las claves en external_ref.',
    };
  }

  const problems = verifyTickets(checks, items, {
    project_key: settings?.project_key,
    parent,
    link_types: settings?.children.link_types ?? [],
    component_map: settings?.component_map,
    component_field: settings?.component_field,
    criteria_headings: settings?.spec?.criteria_headings,
    taken: await takenKeys(deps.store, flow),
  });
  if (problems.length === 0) return { ok: true, items };

  for (const p of problems) {
    countRejection(p.reason);
    await deps.store.appendEvent({
      flow_id: flow.flow_id,
      type: 'ticket.rejected',
      actor: ctx.userId,
      payload: { external_id: p.external_id, reason: p.reason },
    });
  }
  const tickets = new Set(problems.map((p) => p.external_id)).size;
  return {
    ok: false,
    error:
      `No se registró ${what}: ${tickets} ticket(s) no coinciden con lo aprobado. Corregilos en el sistema de tareas y volvé a llamar.\n` +
      problemLines(problems),
  };
}

/** Registra la épica que ya existe: no escribe en el sistema de tareas. */
export async function registrarEpicExterna(
  store: FlowStore,
  flow: Flow,
  item: TaskItem,
  ctx: TenantCtx,
): Promise<{ ref: ExternalRef; flow: Flow }> {
  const updated = await store.updateFlow(flow.flow_id, { epic_external_id: item.external_id });
  await store.appendEvent({
    flow_id: flow.flow_id,
    type: 'epic.created',
    actor: ctx.userId,
    payload: { external_id: item.external_id, url: item.url, registered: true },
  });
  await store.appendEvent({
    flow_id: flow.flow_id,
    type: 'ticket.registered',
    actor: ctx.userId,
    payload: { external_id: item.external_id, kind: 'epic' },
  });
  return { ref: { external_id: item.external_id, url: item.url }, flow: updated };
}

/** Registra las historias que ya existen con su repo destino: no escribe en el sistema de tareas. */
export async function registrarStoriesExternas(
  store: FlowStore,
  flow: Flow,
  epicId: string,
  stories: Array<StoryConComponente & { story: StoryInput }>,
  items: Map<string, TaskItem>,
  ctx: TenantCtx,
  confirmation?: { by: string; at: string; self_signed: boolean },
  /** Las que un intento anterior ya dejó registradas: van en el evento final, no se reescriben. */
  previas: ExternalRef[] = [],
): Promise<ExternalRef[]> {
  const refs: ExternalRef[] = [...previas];
  for (const { story, component } of stories) {
    const item = items.get(story.external_ref!)!;
    await store.createStory({
      flow_id: flow.flow_id,
      external_id: item.external_id,
      external_url: item.url,
      title: story.title,
      acceptance_criteria: story.acceptance_criteria,
      ...(component ? { target_repo: component.repo, component: component.name, component_kind: component.kind } : {}),
      ...(confirmation ? { criteria_confirmation: confirmation } : {}),
      ...(story.blocked_by?.length ? { blocked_by: story.blocked_by } : {}),
    });
    refs.push({ external_id: item.external_id, url: item.url });
    await store.appendEvent({
      flow_id: flow.flow_id,
      type: 'ticket.registered',
      actor: ctx.userId,
      payload: { external_id: item.external_id, kind: 'story' },
    });
  }
  await store.appendEvent({
    flow_id: flow.flow_id,
    type: 'stories.created',
    actor: ctx.userId,
    payload: { epic_id: epicId, refs, registered: true },
  });
  return refs;
}
