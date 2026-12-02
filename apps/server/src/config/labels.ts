import type { FileConfig } from './file-config.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface LabelPair {
  singular: string;
  plural: string;
}

export interface Labels {
  workspace: LabelPair;
  group: LabelPair;
  flow: LabelPair;
  story: LabelPair;
}

export type LabelKind = keyof Labels;

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

export const DEFAULT_LABELS: Labels = {
  workspace: { singular: 'workspace', plural: 'workspaces' },
  group: { singular: 'group', plural: 'groups' },
  flow: { singular: 'flow', plural: 'flows' },
  story: { singular: 'story', plural: 'stories' },
};

// ---------------------------------------------------------------------------
// Helper
// ---------------------------------------------------------------------------

/**
 * Resolve the labels from a FileConfig, falling back to defaults for any
 * missing values.
 */
export function resolveLabels(fileCfg: FileConfig | null): Labels {
  if (!fileCfg) return DEFAULT_LABELS;
  return {
    workspace: {
      singular: fileCfg.labels.workspace.singular,
      plural: fileCfg.labels.workspace.plural,
    },
    group: {
      singular: fileCfg.labels.group.singular,
      plural: fileCfg.labels.group.plural,
    },
    flow: {
      singular: fileCfg.labels.flow.singular,
      plural: fileCfg.labels.flow.plural,
    },
    story: {
      singular: fileCfg.labels.story.singular,
      plural: fileCfg.labels.story.plural,
    },
  };
}

/**
 * El nombre visible de un concepto: singular con `n === 1`, plural con cualquier
 * otro valor (sin `n`, singular). Sólo cambia texto que se muestra: los nombres de
 * tools, ids y estados no pasan por acá.
 */
/** Primera letra en mayúscula (para títulos y encabezados). */
export function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function label(labels: Labels, kind: LabelKind, n = 1): string {
  return n === 1 ? labels[kind].singular : labels[kind].plural;
}
