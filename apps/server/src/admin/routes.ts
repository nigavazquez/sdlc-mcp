import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { RoleId } from '@sdlc/core';
import type { FlowStore } from '../state/index.js';
import type { AdminStore } from './store.js';
import type { IntegrationConfigAdmin, IntegrationConfigStore, IntegrationRef } from '../integrations/types.js';
import { DocStoreSchema, IntegrationRefSchema } from '../integrations/seed.js';
import { ProcessConfig, type DocStoreConfig, type IntegrationConfig } from '../integrations/types.js';
import { integrationConfigWarnings, validateIntegrationConfig } from '../integrations/validate.js';
import type { DirectoryStore } from '../oauth/directory-store.js';
import { SESSION_COOKIE, clearSessionCookie, parseCookies, readSession } from './auth.js';
import type { Labels } from '../config/labels.js';
import type { GateStore } from '../gate/types.js';
import {
  buildWorkspaceMetrics,
  parseMetricsQuery,
  type EvalSummary,
  type MetricsRange,
} from '../metrics/workspace.js';

export interface AdminRoutesDeps {
  adminStore: AdminStore;
  flowStore: FlowStore;
  integrations: IntegrationConfigStore & IntegrationConfigAdmin;
  directory: DirectoryStore;
  /** Tenant fijo del deploy; las integraciones/flows de un workspace viven en (tenantId, workspace_id). */
  tenantId: string;
  sessionSecret: string;
  labels: Labels;
  /** Agregados del gate para las métricas; sin esto la parte `gate` sale vacía. */
  gateStore?: GateStore;
  /** `ADMIN_METRICS_ENABLED`; default true. En false el endpoint de métricas responde 404. */
  metricsEnabled?: boolean;
  /** Corridas de evals del workspace por versión del catálogo y destino (`EvalStore.summarize`). */
  evalsSummary?: (tenantId: string, workspaceId: string, range: MetricsRange) => Promise<EvalSummary[]>;
  now?: () => Date;
}

const CreateWorkspaceBody = z.object({
  workspace_id: z.string().min(1).regex(/^[a-z0-9_-]+$/),
  name: z.string().min(1),
  group_id: z.string().min(1).optional(),
});
const MemberBody = z.object({ roles: z.array(RoleId).min(1) });
const SettingsBody = z.object({ self_signoff: z.boolean() }).strict();
const IntegrationBody = z
  .object({
    task_system: IntegrationRefSchema.optional(),
    doc_store: DocStoreSchema.optional(),
    pr_provider: IntegrationRefSchema.optional(),
    process: ProcessConfig.optional(),
  })
  .refine((c) => c.task_system ?? c.doc_store ?? c.pr_provider, {
    message: 'at least one of task_system, doc_store, pr_provider is required',
  });

const PROCESS_KEYS = [
  'flow_origins',
  'default_origin',
  'creation',
  'docs',
  'functional_qa',
  'review',
  'gate',
] as const;
// Forma del PATCH: las claves permitidas y nada más; el contenido lo valida el body combinado.
const IntegrationPatchBody = z
  .object({
    task_system: z.unknown().optional(),
    doc_store: z.unknown().optional(),
    pr_provider: z.unknown().optional(),
    process: z
      .union([z.null(), z.object(Object.fromEntries(PROCESS_KEYS.map((k) => [k, z.unknown().optional()]))).strict()])
      .optional(),
  })
  .strict();

/**
 * API del panel admin. El login vive en el Authorization Server
 * (/oauth/authorize?mode=admin → cookie de sesión); acá solo se verifica la sesión.
 *
 * Modelo: workspaces de primera clase sobre un tenant fijo. Un workspace tiene miembros (N:M),
 * una config de integración (fila (tenantId, workspace_id)) y sus flows (project = workspace_id).
 */
export function registerAdminRoutes(app: FastifyInstance, deps: AdminRoutesDeps): void {
  const { tenantId } = deps;

  const session = (req: FastifyRequest): Record<string, unknown> | null => {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    return token ? readSession(deps.sessionSecret, token) : null;
  };

  const guard = (req: FastifyRequest, reply: FastifyReply): boolean => {
    if (!session(req)) {
      void reply.code(401).send({ error: 'not authenticated' });
      return false;
    }
    return true;
  };

  /** 409 si el workspace se unió a otro: no recibe miembros ni cambios de integración. El panel es de admins: se nombra el destino. */
  const rejectIfMerged = async (id: string, reply: FastifyReply): Promise<boolean> => {
    const ws = await deps.adminStore.getWorkspace(id);
    if (!ws?.merged_into) return false;
    await reply.code(409).send({
      error: `el workspace "${id}" se unió a "${ws.merged_into}" y no admite cambios: hacelos en "${ws.merged_into}"`,
    });
    return true;
  };

  // Public metadata endpoint — no session guard needed (used by SPA before login).
  app.get('/admin/api/meta', async () => ({ labels: deps.labels }));

  app.get('/admin/api/me', async (req, reply) => {
    const s = session(req);
    if (!s) return reply.code(401).send({ error: 'not authenticated' });
    return { email: s.email ?? null };
  });

  app.post('/admin/api/logout', async (_req, reply) =>
    reply.header('set-cookie', clearSessionCookie()).send({ ok: true }),
  );

  app.get('/admin/api/groups', async (req, reply) => {
    if (!guard(req, reply)) return;
    const groupList = await deps.adminStore.listGroups();
    return { groups: groupList };
  });

  app.get('/admin/api/workspaces', async (req, reply) => {
    if (!guard(req, reply)) return;
    const all = await deps.adminStore.listWorkspaces();
    // Los unidos son historial: no entran en la lista; `?merged=only` devuelve sólo ellos.
    if ((req.query as { merged?: string }).merged === 'only') {
      return {
        workspaces: all
          .filter((ws) => ws.merged_into)
          .map((ws) => ({
            workspace_id: ws.workspace_id,
            name: ws.name,
            created_at: ws.created_at,
            merged_into: ws.merged_into,
            merged_at: ws.merged_at ?? null,
          })),
      };
    }
    const wsList = all.filter((ws) => !ws.merged_into);
    const rows = await deps.integrations.listIntegrations(tenantId);
    const configByWs = new Map(rows.map((r) => [r.project, r.config]));
    const activeFlows = await deps.flowStore.countActiveFlowsByProject(tenantId);
    const enriched = await Promise.all(
      wsList.map(async (ws) => ({
        workspace_id: ws.workspace_id,
        name: ws.name,
        self_signoff: ws.self_signoff,
        created_at: ws.created_at,
        members: (await deps.directory.listMembers(ws.workspace_id)).length,
        integrations: configByWs.has(ws.workspace_id) ? 1 : 0,
        active_flows: activeFlows.get(ws.workspace_id) ?? 0,
        missing_config: (['task_system', 'doc_store', 'pr_provider'] as const).filter(
          (k) => !configByWs.get(ws.workspace_id)?.[k],
        ),
      })),
    );
    return { workspaces: enriched };
  });

  app.post('/admin/api/workspaces', async (req, reply) => {
    if (!guard(req, reply)) return;
    const parsed = CreateWorkspaceBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'invalid body', issues: parsed.error.issues });
    if (await deps.adminStore.getWorkspace(parsed.data.workspace_id)) {
      return reply.code(409).send({ error: `workspace "${parsed.data.workspace_id}" already exists` });
    }
    const workspace = await deps.adminStore.createWorkspace({
      workspace_id: parsed.data.workspace_id,
      name: parsed.data.name,
      ...(parsed.data.group_id ? { group_id: parsed.data.group_id } : {}),
    });
    return reply.code(201).send({ workspace });
  });

  // Configuración del workspace. Sólo `self_signoff` por ahora: si quien implementa una
  // historia puede firmar su propio QA y review. El actor sale de la sesión de admin y
  // el store audita el cambio en la misma operación.
  app.put('/admin/api/workspaces/:id/settings', async (req, reply) => {
    if (!guard(req, reply)) return;
    const { id } = req.params as { id: string };
    const parsed = SettingsBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'invalid body', issues: parsed.error.issues });
    if (await rejectIfMerged(id, reply)) return;
    const actor = String(session(req)?.email ?? 'unknown');
    const updated = await deps.adminStore.setSelfSignoff(id, parsed.data.self_signoff, actor);
    if (!updated) return reply.code(404).send({ error: `workspace "${id}" not found` });
    req.log.info(
      { evt: 'workspace.settings', workspace_id: id, self_signoff: updated.self_signoff, actor },
      'workspace settings updated',
    );
    return { workspace_id: updated.workspace_id, self_signoff: updated.self_signoff };
  });

  app.get('/admin/api/workspaces/:id/members', async (req, reply) => {
    if (!guard(req, reply)) return;
    const { id } = req.params as { id: string };
    return { members: await deps.directory.listMembers(id) };
  });

  // PUT agrega/actualiza la membresía puntual (workspace, email); no "muda" a la persona.
  app.put('/admin/api/workspaces/:id/members/:email', async (req, reply) => {
    if (!guard(req, reply)) return;
    const { id, email } = req.params as { id: string; email: string };
    if (!(await deps.adminStore.getWorkspace(id))) {
      return reply.code(404).send({ error: `unknown workspace: ${id}` });
    }
    if (await rejectIfMerged(id, reply)) return;
    const parsed = MemberBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'invalid body', issues: parsed.error.issues });
    const member = await deps.directory.upsertMember({
      email: decodeURIComponent(email),
      workspace_id: id,
      roles: parsed.data.roles,
    });
    return { member };
  });

  app.delete('/admin/api/workspaces/:id/members/:email', async (req, reply) => {
    if (!guard(req, reply)) return;
    const { id, email } = req.params as { id: string; email: string };
    const removed = await deps.directory.removeMember(decodeURIComponent(email), id);
    if (!removed) {
      return reply.code(404).send({ error: 'member not found in this workspace' });
    }
    return { ok: true };
  });

  // Una config de integración por workspace: la fila (tenantId, workspace_id).
  app.get('/admin/api/workspaces/:id/integration', async (req, reply) => {
    if (!guard(req, reply)) return;
    const { id } = req.params as { id: string };
    const rows = await deps.integrations.listIntegrations(tenantId);
    const row = rows.find((r) => r.project === id);
    return { integration: row ?? null };
  });

  app.put('/admin/api/workspaces/:id/integration', async (req, reply) => {
    if (!guard(req, reply)) return;
    const { id } = req.params as { id: string };
    if (await rejectIfMerged(id, reply)) return;
    const parsed = IntegrationBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'invalid body', issues: parsed.error.issues });
    // Mismo cast que seedIntegrations: el schema zod valida la forma exacta de IntegrationRef.
    const config = {
      ...(parsed.data.task_system ? { task_system: parsed.data.task_system as IntegrationRef } : {}),
      ...(parsed.data.doc_store ? { doc_store: parsed.data.doc_store as DocStoreConfig } : {}),
      ...(parsed.data.pr_provider ? { pr_provider: parsed.data.pr_provider as IntegrationRef } : {}),
      ...(parsed.data.process ? { process: parsed.data.process } : {}),
    };
    const errors = validateIntegrationConfig(config);
    if (errors.length > 0) return reply.code(400).send({ error: 'invalid integration config', issues: errors });
    await deps.integrations.upsertIntegration({ tenant_id: tenantId, project: id, config });
    const warnings = integrationConfigWarnings(config);
    return { ok: true, ...(warnings.length > 0 ? { warnings } : {}) };
  });

  // Guardado parcial: el merge se hace en el server, en la misma operación que la escritura,
  // para no pisar cambios hechos por CLI u otra pestaña entre la lectura y el guardado.
  app.patch('/admin/api/workspaces/:id/integration', async (req, reply) => {
    if (!guard(req, reply)) return;
    const { id } = req.params as { id: string };
    const patch = IntegrationPatchBody.safeParse(req.body ?? {});
    if (!patch.success) return reply.code(400).send({ error: 'invalid body', issues: patch.error.issues });
    const keys = Object.keys(patch.data);
    if (keys.length === 0) return reply.code(400).send({ error: 'invalid body', issues: [{ message: 'empty patch' }] });
    if (!(await deps.adminStore.getWorkspace(id))) return reply.code(404).send({ error: 'workspace not found' });
    if (await rejectIfMerged(id, reply)) return;

    let failure: { error: string; issues: unknown } | undefined;
    const row = await deps.integrations.mergeIntegration(tenantId, id, (current) => {
      const merged: Record<string, unknown> = { ...current };
      for (const [k, v] of Object.entries(patch.data)) {
        if (v === null) delete merged[k];
        else if (k === 'process') merged.process = { ...(current.process ?? {}), ...v };
        else merged[k] = v;
      }
      const parsed = IntegrationBody.safeParse(merged);
      if (!parsed.success) {
        failure = { error: 'invalid body', issues: parsed.error.issues };
        return null;
      }
      const config = {
        ...(parsed.data.task_system ? { task_system: parsed.data.task_system as IntegrationRef } : {}),
        ...(parsed.data.doc_store ? { doc_store: parsed.data.doc_store as DocStoreConfig } : {}),
        ...(parsed.data.pr_provider ? { pr_provider: parsed.data.pr_provider as IntegrationRef } : {}),
        ...(parsed.data.process ? { process: parsed.data.process } : {}),
      };
      const errors = validateIntegrationConfig(config);
      if (errors.length > 0) {
        failure = { error: 'invalid integration config', issues: errors };
        return null;
      }
      return config;
    });
    if (!row) return reply.code(400).send(failure ?? { error: 'invalid body', issues: [] });
    // Sólo nombres de claves: nunca settings ni secret_ref.
    req.log.info(
      { evt: 'workspace.integration.patch', workspace_id: id, keys, actor: String(session(req)?.email ?? 'unknown') },
      'integration patched',
    );
    return { ok: true, integration: row, warnings: integrationConfigWarnings(row.config) };
  });

  app.delete('/admin/api/workspaces/:id/integration', async (req, reply) => {
    if (!guard(req, reply)) return;
    const { id } = req.params as { id: string };
    const deleted = await deps.integrations.deleteIntegration(tenantId, id);
    if (!deleted) return reply.code(404).send({ error: 'integration not found' });
    return { ok: true };
  });

  app.get('/admin/api/workspaces/:id/flows', async (req, reply) => {
    if (!guard(req, reply)) return;
    const { id } = req.params as { id: string };
    const flows = await deps.flowStore.listFlows(tenantId, id);
    return {
      flows: flows.map((f) => ({
        flow_id: f.flow_id,
        project: f.project,
        merged_from: f.merged_from ?? null,
        title: f.title,
        initiative_type: f.initiative_type ?? null,
        status: f.status,
        current_phase: f.current_phase,
        updated_at: f.updated_at,
      })),
    };
  });

  // Métricas del ciclo de un workspace (RFC playbook-metricas-evals-puertas). Apagable con
  // ADMIN_METRICS_ENABLED=false: ahí la ruta no existe (404) y el resto del panel sigue igual.
  if (deps.metricsEnabled !== false) {
    app.get('/admin/api/workspaces/:id/metrics', async (req, reply) => {
      if (!guard(req, reply)) return;
      const { id } = req.params as { id: string };
      const parsed = parseMetricsQuery(req.query as Record<string, unknown>, (deps.now ?? (() => new Date()))());
      if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
      const started = performance.now();
      const result = await buildWorkspaceMetrics({
        flowStore: deps.flowStore,
        gateStore: deps.gateStore,
        evalsSummary: deps.evalsSummary,
        tenantId,
        workspaceId: id,
        query: parsed.query,
      });
      req.log.info(
        {
          workspace: id,
          from: parsed.query.from,
          to: parsed.query.to,
          events: result.events,
          duration_ms: Math.round(performance.now() - started),
        },
        'metrics.cycle',
      );
      return result.metrics;
    });
  }

  app.get('/admin/api/flows/:flowId', async (req, reply) => {
    if (!guard(req, reply)) return;
    const { flowId } = req.params as { flowId: string };
    const flow = await deps.flowStore.getFlow(flowId);
    // Un flow de otro tenant responde igual que uno inexistente: no filtra su existencia.
    if (!flow || flow.tenant_id !== tenantId) return reply.code(404).send({ error: `unknown flow: ${flowId}` });
    const [stories, events] = await Promise.all([
      deps.flowStore.listStoriesByFlow(flowId),
      deps.flowStore.listEvents(flowId),
    ]);
    return { flow, stories, events };
  });
}
