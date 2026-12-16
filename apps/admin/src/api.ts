import { RoleId } from '@sdlc/core';
import type { WorkspaceMetrics } from './metrics';
import type { ProcessValue } from './process';

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    /** Errores por campo (`issues` del server), sin normalizar. */
    public readonly issues?: unknown,
  ) {
    super(message);
  }
}

export interface WorkspaceSummary {
  workspace_id: string;
  name: string;
  /** Si quien implementa puede firmar su propio QA y review (#21). Ausente = permitido. */
  self_signoff?: boolean;
  created_at: string;
  members: number;
  integrations: number;
  /** Flows con status distinto de merged y aborted. */
  active_flows: number;
  /** Subconjunto ordenado de task_system, doc_store, pr_provider sin configurar. */
  missing_config: Array<'task_system' | 'doc_store' | 'pr_provider'>;
}

/** Workspace unido a otro: queda sólo como historial. */
export interface MergedWorkspace {
  workspace_id: string;
  name: string;
  created_at: string;
  merged_into: string;
  merged_at: string | null;
}

export interface MemberRecord {
  email: string;
  workspace_id: string;
  roles: string[];
  created_at: string;
}

export const ROLE_IDS = RoleId.options;

export interface IntegrationRef {
  kind: string;
  secret_ref?: string;
  settings: Record<string, unknown>;
}

export interface IntegrationRow {
  tenant_id: string;
  project: string;
  config: {
    task_system?: IntegrationRef;
    /** Un destino (objeto) o varios (lista, el principal primero). */
    doc_store?: IntegrationRef | IntegrationRef[];
    pr_provider?: IntegrationRef;
    process?: Partial<ProcessValue>;
  };
}

export interface FlowSummary {
  flow_id: string;
  project: string;
  /** Workspace de origen si el flow es historial de una unión. */
  merged_from?: string | null;
  title: string;
  initiative_type: string | null;
  status: string;
  current_phase: string;
  updated_at: string;
}

export interface FlowDetail {
  flow: Record<string, unknown> & { flow_id: string; title: string; status: string; current_phase: string };
  stories: Array<
    Record<string, unknown> & {
      story_id: string;
      title: string;
      status: string;
      component: string | null;
      pr_url: string | null;
      /** Link al issue original (GitHub, Notion...). */
      external_url?: string | null;
    }
  >;
  events: Array<{ type: string; actor: string; ts: string; payload: Record<string, unknown> }>;
}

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

/** Primera letra en mayúscula (para títulos y encabezados). */
export function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export const DEFAULT_LABELS: Labels = {
  workspace: { singular: 'workspace', plural: 'workspaces' },
  group: { singular: 'group', plural: 'groups' },
  flow: { singular: 'flow', plural: 'flows' },
  story: { singular: 'story', plural: 'stories' },
};

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    credentials: 'same-origin',
    ...(init?.body ? { headers: { 'content-type': 'application/json' } } : {}),
    ...init,
  });
  if (res.status === 401 && !path.endsWith('/login')) {
    window.location.hash = '#/login';
    throw new ApiError('not authenticated', 401);
  }
  const body = (await res.json().catch(() => ({}))) as { error?: string; issues?: unknown };
  if (!res.ok) throw new ApiError(body.error ?? res.statusText, res.status, body.issues);
  return body as T;
}

export const api = {
  meta: () => request<{ labels: Labels }>('/admin/api/meta'),
  me: () => request<{ email: string | null }>('/admin/api/me'),
  logout: () => request<{ ok: true }>('/admin/api/logout', { method: 'POST' }),
  workspaces: () => request<{ workspaces: WorkspaceSummary[] }>('/admin/api/workspaces'),
  mergedWorkspaces: () =>
    request<{ workspaces: MergedWorkspace[] }>('/admin/api/workspaces?merged=only'),
  putSettings: (s: string, settings: { self_signoff: boolean }) =>
    request<{ workspace_id: string; self_signoff: boolean }>(`/admin/api/workspaces/${s}/settings`, {
      method: 'PUT',
      body: JSON.stringify(settings),
    }),
  createWorkspace: (workspace_id: string, name: string) =>
    request('/admin/api/workspaces', { method: 'POST', body: JSON.stringify({ workspace_id, name }) }),
  members: (s: string) => request<{ members: MemberRecord[] }>(`/admin/api/workspaces/${s}/members`),
  putMember: (s: string, email: string, roles: string[]) =>
    request<{ member: MemberRecord }>(`/admin/api/workspaces/${s}/members/${encodeURIComponent(email)}`, {
      method: 'PUT',
      body: JSON.stringify({ roles }),
    }),
  removeMember: (s: string, email: string) =>
    request(`/admin/api/workspaces/${s}/members/${encodeURIComponent(email)}`, { method: 'DELETE' }),
  integration: (s: string) => request<{ integration: IntegrationRow | null }>(`/admin/api/workspaces/${s}/integration`),
  putIntegration: (s: string, config: unknown) =>
    request(`/admin/api/workspaces/${s}/integration`, { method: 'PUT', body: JSON.stringify(config) }),
  /** Guardado parcial: el server mezcla las claves presentes; `null` borra una clave de primer nivel. */
  patchIntegration: (s: string, partial: unknown) =>
    request<{ ok: true; integration: IntegrationRow; warnings: string[] }>(`/admin/api/workspaces/${s}/integration`, {
      method: 'PATCH',
      body: JSON.stringify(partial),
    }),
  deleteIntegration: (s: string) => request(`/admin/api/workspaces/${s}/integration`, { method: 'DELETE' }),
  flows: (s: string) => request<{ flows: FlowSummary[] }>(`/admin/api/workspaces/${s}/flows`),
  metrics: (path: string) => request<WorkspaceMetrics>(path),
  flow: (id: string) => request<FlowDetail>(`/admin/api/flows/${encodeURIComponent(id)}`),
};
