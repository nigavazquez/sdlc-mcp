import type { Annotation } from './annotation.js';
import type { TenantCtx } from './tenant-context.js';

export type TaskSystemKind = 'jira' | 'linear' | 'github' | 'azure-devops' | 'notion' | 'local';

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
  /** Componente (repo) de la historia. Los adapters que no lo soportan lo ignoran. */
  component?: { name: string; repo: string };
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
  project_key?: string;
  status_category?: 'todo' | 'in_progress' | 'done';
  components?: string[];
  /** Vínculos del item con otros tickets (bloqueos, relaciones). */
  links?: TaskLink[];
  /** Claves de los hijos directos. */
  children?: string[];
  /** Descripción en markdown, para validar y para el contexto de implementación. */
  description_markdown?: string;
  /** sha256 de la descripción canónica del sistema de origen. */
  description_sha256?: string;
}

/** Vínculo entre dos work items. */
export interface TaskLink {
  /** Nombre del tipo de link, por ejemplo "Blocks". */
  type: string;
  /** Descripción desde este ticket, por ejemplo "is blocked by". */
  label: string;
  direction: 'inward' | 'outward';
  /** Clave del otro ticket. */
  target: string;
  target_status_category: 'todo' | 'in_progress' | 'done';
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

export const ALL_TASK_SYSTEM_CAPABILITIES: ReadonlySet<TaskSystemCapability> =
  new Set<TaskSystemCapability>(['read', 'create', 'transition', 'comment']);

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
  return adapter.capabilities.has(capability);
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
  readonly capabilities: ReadonlySet<TaskSystemCapability>;
  createEpic(input: EpicInput, ctx: TenantCtx): Promise<ExternalRef>;
  createStory(input: StoryInput, ctx: TenantCtx): Promise<ExternalRef>;
  createSubtask(input: SubtaskInput, ctx: TenantCtx): Promise<ExternalRef>;
  linkChildToParent(parentId: string, childId: string, ctx: TenantCtx): Promise<void>;
  getItem(id: string, ctx: TenantCtx): Promise<TaskItem>;
  /** Lee varios work items de una vez (capacidad `read`). Quien llama no debe asumir que vuelven todos: compará por `external_id`. Un adapter que lee de a uno (ver `getItemsOneByOne`) falla si algún id no existe; uno que consulta en lote puede omitir los inexistentes. */
  getItems(ids: string[], ctx: TenantCtx): Promise<TaskItem[]>;
  transition(id: string, status: string, ctx: TenantCtx): Promise<void>;
  search(query: TaskQuery, ctx: TenantCtx): Promise<TaskItem[]>;
  /**
   * Etiqueta el work item y deja un comentario (ver `Annotation`). Idempotente por
   * el marcador del body. Tira un error explícito si el provider no sabe anotar.
   */
  annotate(id: string, annotation: Annotation, ctx: TenantCtx): Promise<void>;
}
