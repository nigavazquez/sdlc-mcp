import { z } from 'zod';

// ---------------------------------------------------------------------------
// Settings comunes del origen ticket (RFC task-system-clickup-notion)
//
// Lo que necesita el origen ticket de cualquier task system: cómo leer hijos y bloqueos, a qué
// repo va cada componente, dónde están alcance y criterios en la descripción, y si QA comenta.
// Cada adapter que sirve de origen ticket extiende este esquema con lo suyo (Jira: site,
// project_key, component_field...). Vive aparte de `ticket-source.ts` para que los adapters lo
// importen sin ciclo.
// ---------------------------------------------------------------------------

export const ComponentTarget = z.object({
  repo: z.string().min(1),
  base_branch: z.string().min(1),
  kind: z.enum(['app', 'infra']).optional(),
});

export const TicketSettings = z.object({
  children: z
    .object({
      subtasks: z.boolean().default(true),
      link_types: z.array(z.string().min(1)).default(['Relates', 'Blocks']),
    })
    .default({}),
  blocked_by_link: z
    .object({ type: z.string().min(1), label: z.string().min(1) })
    .default({ type: 'Blocks', label: 'is blocked by' }),
  component_map: z.record(ComponentTarget).optional(),
  spec: z
    .object({
      scope_headings: z.array(z.string()).optional(),
      criteria_headings: z.array(z.string()).optional(),
      pending_marker: z.string().optional(),
    })
    .optional(),
  qa_comment: z.boolean().default(false),
});
export type TicketSettings = z.infer<typeof TicketSettings>;
