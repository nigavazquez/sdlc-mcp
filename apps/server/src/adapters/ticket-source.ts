import { JIRA_KEY_RE, JiraSettings } from './jira-task-system.js';
import type { TicketSettings } from './ticket-settings.js';

export { ComponentTarget, TicketSettings } from './ticket-settings.js';

// ---------------------------------------------------------------------------
// TicketSource (RFC task-system-clickup-notion)
//
// El origen ticket (`start_flow` con external_ref, `sync_ticket_spec`, el registro de tickets
// externos y el claim) necesita tres cosas del task system: los settings comunes, cómo validar
// una clave y el nombre del sistema para los mensajes. `ticketSourceFor` las arma a partir de la
// config del workspace; los puntos del origen ticket no conocen el esquema de cada adapter.
// Hoy sólo Jira es origen ticket.
// ---------------------------------------------------------------------------

/** Lo que el borrador del ticket lee además de los settings comunes. */
export type TicketSourceSettings = TicketSettings & {
  project_key: string;
  component_field?: string | undefined;
};

export type NormalizedKey = { ok: true; key: string } | { ok: false; error: string };

interface TicketKind {
  kind: 'jira';
  /** Nombre del sistema para los mensajes al usuario ("Jira"). */
  label: string;
  /** Valida la clave del ticket y la devuelve en su forma canónica, o un error para el usuario. */
  normalizeKey(key: string): NormalizedKey;
}

export interface TicketSource extends TicketKind {
  settings: TicketSourceSettings;
}

export type TicketSourceResult =
  | { ok: true; source: TicketSource }
  /** El task_system no sirve de origen ticket (o no hay). */
  | { ok: false; reason: 'unsupported' }
  /** Sirve, pero sus settings no validan. La clave igual se puede validar. */
  | ({ ok: false; reason: 'invalid' } & TicketKind);

const JIRA: TicketKind = {
  kind: 'jira',
  label: 'Jira',
  normalizeKey: (key) =>
    JIRA_KEY_RE.test(key) ? { ok: true, key } : { ok: false, error: `"${key}" no es una clave de Jira (PRJ-101).` },
};

/** ¿Este task_system puede ser origen ticket? (No mira si sus settings validan.) */
export function isTicketSourceKind(kind: string | undefined): boolean {
  return kind === 'jira';
}

export function ticketSourceFor(
  cfg: { kind: string; settings?: Record<string, unknown> | undefined } | undefined,
): TicketSourceResult {
  if (!cfg || !isTicketSourceKind(cfg.kind)) return { ok: false, reason: 'unsupported' };
  const parsed = JiraSettings.safeParse(cfg.settings);
  if (!parsed.success) return { ok: false, reason: 'invalid', ...JIRA };
  return { ok: true, source: { ...JIRA, settings: parsed.data } };
}
