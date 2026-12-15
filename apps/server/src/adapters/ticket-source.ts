import { JIRA_KEY_RE, JiraSettings } from './jira-task-system.js';
import { NOTION_ID_RE, NotionSettings } from './notion-settings.js';
import type { TicketSettings } from './ticket-settings.js';

export { ComponentTarget, TicketSettings } from './ticket-settings.js';

// ---------------------------------------------------------------------------
// TicketSource (RFC task-system-clickup-notion)
//
// El origen ticket (`start_flow` con external_ref, `sync_ticket_spec`, el registro de tickets
// externos y el claim) necesita tres cosas del task system: los settings comunes, cómo validar
// una clave y el nombre del sistema para los mensajes. `ticketSourceFor` las arma a partir de la
// config del workspace; los puntos del origen ticket no conocen el esquema de cada adapter.
// Hoy son origen ticket Jira y Notion.
// ---------------------------------------------------------------------------

/** Lo que el borrador del ticket lee además de los settings comunes. */
export type TicketSourceSettings = TicketSettings & {
  /** Sólo Jira tiene proyecto: sin valor, el borrador y la verificación no miran el proyecto. */
  project_key?: string | undefined;
  component_field?: string | undefined;
};

export type NormalizedKey = { ok: true; key: string } | { ok: false; error: string };

interface TicketKind {
  kind: 'jira' | 'notion';
  /** Nombre del sistema para los mensajes al usuario ("Jira"). */
  label: string;
  /**
   * ¿Los links del ancla son trabajo? Jira: sí (un ancla sin subtareas arma el trabajo con los
   * tickets enlazados). Notion: no; el trabajo son los hijos por la relación padre, y los links
   * (Bloqueado por) sólo alimentan blocked_by.
   */
  linksAreWork: boolean;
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
  linksAreWork: true,
  normalizeKey: (key) =>
    JIRA_KEY_RE.test(key) ? { ok: true, key } : { ok: false, error: `"${key}" no es una clave de Jira (PRJ-101).` },
};

const NOTION_HOSTS = /^(?:(?:www\.)?notion\.so|[a-z0-9-]+\.notion\.site)$/i;
const TRAILING_ID_RE = /(?:^|[-/])([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/**
 * Id (32 hex en minúscula) de una página de Notion a partir de un id, un UUID o una URL
 * (notion.so / *.notion.site, con o sin título delante del id). Valida con regex antes de que
 * nada llegue a la red.
 */
export function notionPageId(key: string): string | undefined {
  const raw = key.trim();
  if (NOTION_ID_RE.test(raw)) return raw.replace(/-/g, '').toLowerCase();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' || !NOTION_HOSTS.test(url.hostname)) return undefined;
  const last = url.pathname.split('/').filter(Boolean).pop() ?? '';
  const id = TRAILING_ID_RE.exec(last)?.[1] ?? url.searchParams.get('p') ?? undefined;
  return id !== undefined && NOTION_ID_RE.test(id) ? id.replace(/-/g, '').toLowerCase() : undefined;
}

const NOTION: TicketKind = {
  kind: 'notion',
  label: 'Notion',
  linksAreWork: false,
  normalizeKey: (key) => {
    const id = notionPageId(key);
    return id
      ? { ok: true, key: id }
      : { ok: false, error: `"${key}" no es una página de Notion (id o URL). No se hizo ningún request.` };
  },
};

/** ¿Este task_system puede ser origen ticket? (No mira si sus settings validan.) */
export function isTicketSourceKind(kind: string | undefined): boolean {
  return kind === 'jira' || kind === 'notion';
}

export function ticketSourceFor(
  cfg: { kind: string; settings?: Record<string, unknown> | undefined } | undefined,
): TicketSourceResult {
  if (!cfg || !isTicketSourceKind(cfg.kind)) return { ok: false, reason: 'unsupported' };
  const kind = cfg.kind === 'notion' ? NOTION : JIRA;
  const parsed = (cfg.kind === 'notion' ? NotionSettings : JiraSettings).safeParse(cfg.settings);
  if (!parsed.success) return { ok: false, reason: 'invalid', ...kind };
  return { ok: true, source: { ...kind, settings: parsed.data } };
}

/**
 * ¿El error de lectura del task system es de disponibilidad (red, timeout, 429, 5xx), y por lo
 * tanto reintentable? Jira y Notion tienen su propio error de disponibilidad; cualquier otro
 * (clave inválida, config, credenciales) hay que corregirlo antes de volver a llamar.
 */
export function isRetryableTaskSystemError(err: unknown): boolean {
  const e = err as { name?: unknown; status?: unknown; retryable?: unknown };
  if (e.name === 'NotionUnavailableError') return e.retryable === true;
  if (e.name !== 'JiraUnavailableError') return false;
  return typeof e.status !== 'number' || e.status >= 500 || e.status === 429;
}
