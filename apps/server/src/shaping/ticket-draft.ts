import type { TaskItem } from '@sdlc/adapters-contracts';
import type { EpicInput, FlowComponent, StoryInput } from '@sdlc/core';
import {
  DEFAULT_CRITERIA_HEADINGS,
  criteriaOf,
  pendingOf,
  validateExternalSpec,
} from '../validation/external-spec.js';

/**
 * Arma el borrador de backlog de un flow con origen ticket (RFC jira-y-flujo-configurable,
 * "Flow desde un ticket ancla", pasos 4 a 7). Es una función pura sobre lo que ya se leyó de
 * Jira: separa trabajo de contexto, resuelve el repo de cada ticket por su Component y junta
 * **todos** los problemas antes de devolver, para que el error lista cada ticket con qué
 * corregir en Jira y no uno por vez.
 */

export interface TicketDraftSettings {
  /** Sólo Jira tiene proyecto: sin valor no se chequea. */
  project_key?: string | undefined;
  component_map?: Record<string, { repo: string; base_branch: string; kind?: 'app' | 'infra' | undefined }> | undefined;
  component_field?: string | undefined;
  blocked_by_link: { type: string; label: string };
  spec?: { scope_headings?: string[] | undefined; criteria_headings?: string[] | undefined; pending_marker?: string | undefined } | undefined;
}

export interface TicketProblem {
  external_id: string;
  problem: string;
}

export interface TicketDraft {
  epic: EpicInput;
  stories: StoryInput[];
  components: FlowComponent[];
  context: { external_id: string; url: string; title: string }[];
  /** Los puntos pendientes del ancla (líneas con el marcador). */
  pending: string[];
  anchor_sha256: string;
}

export type TicketDraftResult = { ok: true; draft: TicketDraft } | { ok: false; problems: TicketProblem[] };

export interface TicketDraftInput {
  anchor: TaskItem;
  /** Las subtareas del ancla, ya leídas. Vacío si no tiene (o si no se leyeron). */
  subtasks: TaskItem[];
  /** Los tickets enlazados al ancla (sólo se usan si no tiene subtareas). */
  linked: TaskItem[];
  settings: TicketDraftSettings;
  /** ¿Los links del ancla sin subtareas son el trabajo (Jira) o sólo bloqueos (Notion)? Default: sí. */
  linksAreWork?: boolean;
  /** Nombre del task system para los mensajes ("Jira"). Default: Jira. */
  label?: string;
}

const md = (t: TaskItem): string => t.description_markdown ?? t.description ?? '';

/**
 * Lo que queda guardado de un ticket en el server: la referencia y el sha256 de su descripción,
 * nunca el cuerpo (el cuerpo vive en Jira y se relee al tomar la historia).
 */
const refText = (t: TaskItem): string =>
  `Ticket ${t.external_id}: ${t.url}${t.description_sha256 ? ` (description_sha256 ${t.description_sha256})` : ''}`;

/** El description_sha256 que quedó en la historia del borrador (ver `refText`), o `undefined`. */
export function approvedShaOf(story: Pick<StoryInput, 'description'>): string | undefined {
  return /\(description_sha256 ([^)\s]+)\)/.exec(story.description)?.[1];
}

export function buildTicketDraft(input: TicketDraftInput): TicketDraftResult {
  const { anchor, settings } = input;
  const label = input.label ?? 'Jira';
  const problems: TicketProblem[] = [];
  const fail = (external_id: string, problem: string): void => {
    problems.push({ external_id, problem });
  };

  if (settings.project_key !== undefined && anchor.project_key !== settings.project_key) {
    fail(
      anchor.external_id,
      `es del proyecto ${anchor.project_key ?? '(desconocido)'} y el workspace usa ${settings.project_key}: elegí un ancla de ${settings.project_key}`,
    );
  }
  const spec = validateExternalSpec(md(anchor), settings.spec);
  for (const p of spec.problems) fail(anchor.external_id, p);

  const criteriaHeadings = settings.spec?.criteria_headings ?? DEFAULT_CRITERIA_HEADINGS;
  const bySub = input.subtasks.length > 0 || (anchor.children?.length ?? 0) > 0;

  // Trabajo y contexto.
  const work: TaskItem[] = [];
  const context: TicketDraft['context'] = [];
  if (bySub) {
    work.push(...input.subtasks);
  } else {
    work.push(anchor);
    const byKey = new Map(input.linked.map((t) => [t.external_id, t]));
    for (const link of input.linksAreWork === false ? [] : (anchor.links ?? [])) {
      const t = byKey.get(link.target);
      if (!t) {
        fail(link.target, `no se pudo leer el ticket enlazado a ${anchor.external_id}: revisá que exista y que el token de ${label} lo vea`);
        continue;
      }
      // Sólo lo ya terminado (categoría done) es contexto; lo que bloquea al ancla y sigue abierto es trabajo.
      if (link.target_status_category === 'done') {
        if (!context.some((c) => c.external_id === t.external_id)) {
          context.push({ external_id: t.external_id, url: t.url, title: t.title });
        }
        continue;
      }
      if (!work.some((w) => w.external_id === t.external_id)) work.push(t);
    }
  }

  // Componentes y criterios de cada ticket de trabajo.
  const components = new Map<string, FlowComponent>();
  const stories: StoryInput[] = [];
  for (const item of work) {
    const id = item.external_id;
    if (settings.project_key !== undefined && item.project_key !== undefined && item.project_key !== settings.project_key) {
      fail(id, `es del proyecto ${item.project_key} y el workspace usa ${settings.project_key}: sacalo del ancla o movelo de proyecto`);
      continue;
    }
    const comps = item.components ?? [];
    let target: { repo: string; base_branch: string; kind?: 'app' | 'infra' | undefined } | undefined;
    const name = comps[0];
    if (comps.length === 0) {
      fail(id, noComponentMessage(settings.component_field, label));
    } else if (comps.length > 1) {
      fail(id, `tiene ${comps.length} Components (${comps.join(', ')}): dejá uno solo, una historia es un repo y un PR`);
    } else {
      target = settings.component_map?.[name!];
      if (!target) {
        const known = Object.keys(settings.component_map ?? {});
        fail(
          id,
          `el Component "${name}" no está en component_map (conocidos: ${known.join(', ') || 'ninguno'}): cambiá el Component en ${label} o pedile a un admin que lo agregue a la config`,
        );
      }
    }
    if (target && name) {
      if (!components.has(name)) {
        components.set(name, {
          name,
          kind: target.kind ?? 'app',
          repo: target.repo,
          base_branch: target.base_branch,
        });
      }
    }

    const own = item === anchor ? spec.criteria : (criteriaOf(md(item), criteriaHeadings) ?? []);
    const inherited = own.length === 0;
    const criteria = inherited ? spec.criteria : own;
    const blocked_by = (item.links ?? [])
      .filter((l) => l.type === settings.blocked_by_link.type && l.label === settings.blocked_by_link.label)
      .map((l) => l.target)
      .filter((k) => k !== id);
    if (target && name) {
      stories.push({
        title: item.title,
        description: refText(item),
        acceptance_criteria: criteria,
        component: name,
        external_ref: id,
        ...(blocked_by.length > 0 ? { blocked_by } : {}),
        ...(inherited && item !== anchor ? { criteria_inherited: true } : {}),
      });
    }
  }
  if (work.length === 0) fail(anchor.external_id, 'no tiene trabajo: agregale subtareas o enlazá los tickets de trabajo');

  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    draft: {
      epic: { title: anchor.title, description: refText(anchor) },
      stories,
      components: [...components.values()],
      context,
      pending: pendingOf(md(anchor), settings.spec?.pending_marker),
      anchor_sha256: anchor.description_sha256 ?? '',
    },
  };
}

function noComponentMessage(field: string | undefined, label: string): string {
  const campo = field !== undefined && field !== 'components' ? ` (campo ${field})` : '';
  return `no tiene Component${campo}: asignale en ${label} el Component del repo donde se implementa`;
}
