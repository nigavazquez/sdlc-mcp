import { z } from 'zod';

export const EpicInput = z.object({
  title: z.string().min(1),
  description: z.string(),
  labels: z.array(z.string()).optional(),
});
export type EpicInput = z.infer<typeof EpicInput>;

export const SubtaskInput = z.object({
  title: z.string().min(1),
  description: z.string().optional(),
});
export type SubtaskInput = z.infer<typeof SubtaskInput>;

export const StoryInput = z.object({
  title: z.string().min(1),
  description: z.string(),
  acceptance_criteria: z.array(z.string().min(1)).min(1),
  labels: z.array(z.string()).optional(),
  estimate: z.number().optional(),
  subtasks: z.array(SubtaskInput).optional(),
  // References a FlowComponent.name from the flow's registry. The breakdown
  // assigns each story to exactly one component (1 story = 1 repo = 1 PR).
  component: z.string().optional(),
  /** Clave del ticket externo del que sale la historia (flows con origen ticket). */
  external_ref: z.string().min(1).optional(),
  /** Claves de las que depende la historia ("is blocked by"). */
  blocked_by: z.array(z.string().min(1)).optional(),
  /** Los criterios son los del ancla, no los de la propia historia. */
  criteria_inherited: z.boolean().optional(),
});
export type StoryInput = z.infer<typeof StoryInput>;

export const Breakdown = z.object({
  epic: EpicInput,
  stories: z.array(StoryInput).min(1),
});
export type Breakdown = z.infer<typeof Breakdown>;

/**
 * Un criterio de aceptación en borrador, con de dónde salió (RFC
 * criterios-confirmados-por-pm). `edited` es el que el PMO o el PM reescribieron.
 */
export const DraftCriterion = z.object({
  text: z.string().min(1),
  source: z.enum(['goal', 'risk', 'contract', 'default', 'edited']),
});
export type DraftCriterion = z.infer<typeof DraftCriterion>;

export const ExternalRefZ = z.object({
  external_id: z.string(),
  url: z.string(),
});
export type ExternalRefZ = z.infer<typeof ExternalRefZ>;

/** Copia del documento en un destino secundario (RFC: documentos en varios destinos). */
export const ArtifactMirror = z.object({
  store_kind: z.string().min(1),
  url: z.string().optional(),
  external_id: z.string().optional(),
  status: z.enum(['published', 'failed']),
});
export type ArtifactMirror = z.infer<typeof ArtifactMirror>;

/** Documento "Backlog" publicado en el doc store (como el PRD y el RFC). */
export const BacklogDocRef = z.object({
  url: z.string().optional(),
  external_id: z.string().optional(),
  gdoc_id: z.string().optional(),
  mirrors: z.array(ArtifactMirror).optional(),
});
export type BacklogDocRef = z.infer<typeof BacklogDocRef>;

/**
 * Borrador de backlog que el PM confirma en bloque (RFC criterios-confirmados-por-pm).
 * `sha256` es el de la serialización canónica de épica e historias: la aprobación de
 * `acceptance_criteria` queda atada a él, y `create_*` sólo crea lo que coincide.
 */
export const BacklogDraft = z.object({
  epic: EpicInput,
  stories: z.array(StoryInput).min(1),
  sha256: z.string(),
  submitted_by: z.string(),
  submitted_at: z.string(),
  doc_ref: BacklogDocRef.optional(),
});
export type BacklogDraft = z.infer<typeof BacklogDraft>;
