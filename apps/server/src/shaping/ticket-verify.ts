import { lazyCounter } from '../telemetry/meter.js';
import type { TaskItem } from '@sdlc/adapters-contracts';
import type { Flow } from '@sdlc/core';
import type { FlowStore } from '../state/index.js';
import { canonicalJson } from './backlog-draft.js';
import { DEFAULT_CRITERIA_HEADINGS, criteriaOf } from '../validation/external-spec.js';

/**
 * Verificación de los tickets que se registran con `creation: external` (RFC
 * jira-y-flujo-configurable, "Registro y verificación de tickets externos"). Es pura sobre lo que
 * ya se leyó de Jira (una sola llamada getItems): junta **todos** los problemas de **todos** los
 * tickets antes de devolver, para que el error liste ticket por ticket qué no coincide.
 */

/** Los motivos exactos del RFC (etiqueta de `ticket_registration_rejected_total`). */
export const REJECT_REASONS = [
  'no_component',
  'unknown_component',
  'multiple_components',
  'wrong_project',
  'wrong_parent',
  'content_mismatch',
  'taken',
] as const;
export type RejectReason = (typeof REJECT_REASONS)[number];

const rejected = lazyCounter('ticket_registration_rejected_total', {
  description: 'Rechazos del registro de tickets externos, por motivo',
});
export const countRejection = (reason: RejectReason): void => rejected.add(1, { reason });

export interface TicketCheck {
  key: string;
  kind: 'epic' | 'story';
  /** Título aprobado (flows estándar). */
  title?: string;
  /** Criterios aprobados (flows estándar, sólo historias). */
  criteria?: string[];
  /** Flow ticket: el description_sha256 que tenía el ticket al armar el borrador aprobado. */
  approvedSha?: string | undefined;
  /** Flow ticket: la clave no está en el borrador aprobado (no hay sha contra qué comparar). */
  notInDraft?: boolean;
  /** Historias: el componente del flow al que va y el repo que declara. */
  component?: string | undefined;
  repo?: string | undefined;
}

export interface VerifySettings {
  /** Cómo se llama el sistema de tareas en los mensajes (default: Jira). */
  label?: string | undefined;
  /** Sin valor (task system que no es Jira) no se mira el proyecto. */
  project_key?: string | undefined;
  /** Clave de la que tiene que colgar cada historia: la épica o el ancla. */
  parent: string;
  link_types: string[];
  component_map?: Record<string, { repo: string }> | undefined;
  /** Campo configurado del Component; sólo cambia el mensaje cuando no es el estándar. */
  component_field?: string | undefined;
  criteria_headings?: string[] | undefined;
  /** Claves tomadas por historias o épicas de otro flow vivo (o ya registradas en éste). */
  taken: ReadonlySet<string>;
}

export interface TicketProblem {
  external_id: string;
  reason: RejectReason;
  message: string;
}

export function verifyTickets(checks: TicketCheck[], items: Map<string, TaskItem>, s: VerifySettings): TicketProblem[] {
  const out: TicketProblem[] = [];
  const sys = s.label ?? 'Jira';
  const seen = new Set<string>();
  for (const c of checks) {
    const it = items.get(c.key);
    if (!it) continue;
    const bad = (reason: RejectReason, message: string): void => {
      out.push({ external_id: c.key, reason, message });
    };
    if (s.project_key !== undefined && it.project_key !== s.project_key) {
      bad('wrong_project', `es del proyecto ${it.project_key ?? '(desconocido)'} y el workspace usa ${s.project_key}`);
    }
    if (c.kind === 'story') {
      const linked = (it.links ?? []).some((l) => l.target === s.parent && s.link_types.includes(l.type));
      if (it.external_id !== s.parent && it.parent_id !== s.parent && !linked) {
        bad('wrong_parent', `no cuelga de ${s.parent} (ni como subtarea ni con un link ${s.link_types.join(' / ')}): colgalo en ${sys} o sacalo del registro`);
      }
      const comps = it.components ?? [];
      if (comps.length === 0) {
        bad('no_component', `no tiene Component${s.component_field && s.component_field !== 'components' ? ` (campo ${s.component_field})` : ''}: asignale en ${sys} el Component del repo donde se implementa`);
      } else if (comps.length > 1) {
        bad('multiple_components', `tiene ${comps.length} Components (${comps.join(', ')}): dejá uno solo, una historia es un repo y un PR`);
      } else {
        const name = comps[0]!;
        if (s.component_map) {
          const target = s.component_map[name];
          if (!target) {
            bad('unknown_component', `el Component "${name}" no está en component_map (conocidos: ${Object.keys(s.component_map).join(', ') || 'ninguno'})`);
          } else if (c.repo !== undefined && target.repo !== c.repo) {
            bad('unknown_component', `el Component "${name}" resuelve a ${target.repo}, no al repo de la historia (${c.repo})`);
          }
        } else if (c.component !== undefined && name !== c.component) {
          bad('unknown_component', `el Component "${name}" no es el de la historia (${c.component})`);
        }
      }
    }
    // Contenido contra lo aprobado.
    if (c.notInDraft) {
      bad('content_mismatch', 'no está en el borrador aprobado: sólo se registran los tickets que confirmó el product-manager');
    } else if (c.approvedSha !== undefined) {
      if (it.description_sha256 !== c.approvedSha) {
        bad('content_mismatch', `la descripción cambió en ${sys} desde que se aprobó el borrador: reabrí el flow para volver a armar el borrador`);
      }
    } else if (c.title !== undefined) {
      const md = it.description_markdown ?? it.description ?? '';
      const ticket =
        c.kind === 'story'
          ? { title: it.title, criteria: criteriaOf(md, s.criteria_headings ?? DEFAULT_CRITERIA_HEADINGS) ?? [] }
          : { title: it.title };
      const aprobado = c.kind === 'story' ? { title: c.title, criteria: c.criteria ?? [] } : { title: c.title };
      if (canonicalJson(ticket) !== canonicalJson(aprobado)) {
        bad(
          'content_mismatch',
          c.kind === 'story'
            ? 'el título o los criterios del ticket no coinciden con los del borrador aprobado'
            : 'el título del ticket no coincide con el de la épica aprobada',
        );
      }
    }
    if (s.taken.has(c.key) || seen.has(c.key)) {
      bad(
        'taken',
        seen.has(c.key)
          ? 'aparece más de una vez en el registro'
          : 'ya es de una historia o una épica de otro flow vivo (o ya está registrada en éste)',
      );
    }
    seen.add(c.key);
  }
  return out;
}

/** Claves ocupadas por otros flows vivos (épica, ancla, historias) y por las historias de este flow. */
export async function takenKeys(store: FlowStore, flow: Flow): Promise<Set<string>> {
  const taken = new Set<string>();
  for (const f of await store.listFlows(flow.tenant_id, flow.project)) {
    if (f.flow_id === flow.flow_id) continue;
    if (f.status === 'aborted') continue;
    if (f.epic_external_id) taken.add(f.epic_external_id);
    if (f.spec_ref) taken.add(f.spec_ref.external_id);
    for (const st of await store.listStoriesByFlow(f.flow_id)) taken.add(st.external_id);
  }
  for (const st of await store.listStoriesByFlow(flow.flow_id)) taken.add(st.external_id);
  return taken;
}

export const problemLines = (problems: TicketProblem[]): string =>
  problems.map((p) => `- ${p.external_id} [${p.reason}]: ${p.message}`).join('\n');
