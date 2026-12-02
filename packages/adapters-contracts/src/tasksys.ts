import type { Annotation } from './annotation.js';
import type { TenantCtx } from './tenant-context.js';

export type TaskSystemKind = 'jira' | 'linear' | 'github' | 'azure-devops';

export interface ExternalRef {
  external_id: string;
  url: string;
}

export interface EpicInput {
  project_key: string;
  title: string;
  description: string;
  labels?: string[];
}

export interface StoryInput {
  project_key: string;
  epic_id: string;
  title: string;
  description: string;
  acceptance_criteria: string[];
  labels?: string[];
  estimate?: number;
}

export interface SubtaskInput {
  project_key: string;
  parent_story_id: string;
  title: string;
  description?: string;
}

export interface TaskItem {
  external_id: string;
  url: string;
  title: string;
  description: string;
  status: string;
  type: 'epic' | 'story' | 'subtask' | 'task';
  parent_id?: string;
  labels: string[];
  /** Tipo nativo del sistema (p. ej. el issue type de Jira), cuando difiere de `type`. */
  native_type?: string;
  /** Persona asignada, si el sistema la expone. */
  assignee?: string;
  /** Vínculos del item con otros (bloqueos, relaciones, padre/hijo). */
  links?: TaskLink[];
}

/** Vínculo entre dos work items. */
export interface TaskLink {
  /** Tipo de vínculo tal como lo llama el sistema ("blocks", "relates to", …). */
  type: string;
  direction: 'inward' | 'outward';
  external_id: string;
  url?: string;
}

export interface TaskQuery {
  project_key?: string;
  parent_id?: string;
  status?: string;
  text?: string;
  limit?: number;
}

/**
 * Lo que un adapter sabe hacer. Quien llama saltea las transiciones y las anotaciones
 * del issue cuando falta la capacidad, en vez de cortar la tool.
 */
export type TaskSystemCapability = 'read' | 'create' | 'transition' | 'comment';

export const ALL_TASK_SYSTEM_CAPABILITIES: readonly TaskSystemCapability[] = [
  'read',
  'create',
  'transition',
  'comment',
];

/** Un método de una capacidad que el adapter no declara. */
export class CapabilityNotSupportedError extends Error {
  constructor(
    readonly capability: TaskSystemCapability,
    readonly kind: string,
    readonly op: string,
  ) {
    super(`task system "${kind}" no soporta la capacidad "${capability}" (op: ${op})`);
    this.name = 'CapabilityNotSupportedError';
  }
}

export function hasCapability(
  adapter: Pick<TaskSystemAdapter, 'capabilities'>,
  capability: TaskSystemCapability,
): boolean {
  return adapter.capabilities.includes(capability);
}

/** Tira `CapabilityNotSupportedError` si el adapter no declara la capacidad. */
export function assertCapability(
  adapter: Pick<TaskSystemAdapter, 'capabilities' | 'kind'>,
  capability: TaskSystemCapability,
  op: string,
): void {
  if (!hasCapability(adapter, capability)) {
    throw new CapabilityNotSupportedError(capability, adapter.kind, op);
  }
}

export interface TaskSystemAdapter {
  readonly kind: TaskSystemKind;
  /** Capacidades que el adapter declara: `read`, `create`, `transition`, `comment`. */
  readonly capabilities: readonly TaskSystemCapability[];
  createEpic(input: EpicInput, ctx: TenantCtx): Promise<ExternalRef>;
  createStory(input: StoryInput, ctx: TenantCtx): Promise<ExternalRef>;
  createSubtask(input: SubtaskInput, ctx: TenantCtx): Promise<ExternalRef>;
  linkChildToParent(parentId: string, childId: string, ctx: TenantCtx): Promise<void>;
  getItem(id: string, ctx: TenantCtx): Promise<TaskItem>;
  /** Lee varios work items de una vez (capacidad `read`). Los ids que no existen se omiten. */
  getItems(ids: string[], ctx: TenantCtx): Promise<TaskItem[]>;
  transition(id: string, status: string, ctx: TenantCtx): Promise<void>;
  search(query: TaskQuery, ctx: TenantCtx): Promise<TaskItem[]>;
  /**
   * Etiqueta el work item y deja un comentario (ver `Annotation`). Idempotente por
   * el marcador del body. Tira un error explícito si el provider no sabe anotar.
   */
  annotate(id: string, annotation: Annotation, ctx: TenantCtx): Promise<void>;
}
