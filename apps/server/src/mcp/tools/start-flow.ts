import { z } from 'zod';
import { metrics } from '@opentelemetry/api';
import { FlowCreation, InitiativeType, trackForInitiative, type Flow, type RoleId } from '@sdlc/core';
import type { TaskItem, TenantCtx } from '@sdlc/adapters-contracts';
import { AnchorTakenError, slugify, type FlowStore } from '../../state/index.js';
import { assertWorkspaceAccess } from './workspace-access.js';
import { assertRole } from './role-guard.js';
import type { IntegrationConfigStore } from '../../integrations/types.js';
import type { TaskSystemProvider } from '../../adapters/task-system-provider.js';
import type { DocStoreProvider } from '../../adapters/doc-store-provider.js';
import { abortFlowAsCompensation } from './abort-flow.js';
import { JIRA_KEY_RE, JiraSettings } from '../../adapters/task-system-provider.js';
import type { AdminStore } from '../../admin/store.js';
import type { Labels } from '../../config/labels.js';
import { APPROVALS_OFF, type ApprovalPolicy } from '../../approvals/policy.js';
import { buildTicketDraft } from '../../shaping/ticket-draft.js';
import { storeBacklogDraft } from '../../shaping/store-draft.js';

const flowsStarted = metrics.getMeter('sdlc-mcp').createCounter('flows_started_total', {
  description: 'Flows abiertos, por origen (standard | ticket)',
});

/** Dependencias del origen ticket: leer Jira, publicar el borrador y emitir el link de aprobación. */
export interface StartFlowTicketDeps {
  taskSystemProvider: TaskSystemProvider;
  docStoreProvider: DocStoreProvider;
  adminStore?: AdminStore | undefined;
  approvals?: ApprovalPolicy | undefined;
  labels?: Labels | undefined;
}

export const StartFlowInput = z.object({
  project: z.string().min(1),
  title: z.string().min(3),
  /** Tipo de iniciativa del proyecto: improvement | feature | refactor | fix. Obligatorio salvo con `external_ref`. */
  initiative_type: InitiativeType.optional(),
  description: z.string().optional(),
  slug: z.string().optional(),
  /**
   * Quién crea las tareas de este flow. Sólo vale si el workspace tiene
   * `process.creation.allow_override`; queda fijo en el flow.
   */
  creation: FlowCreation.optional(),
  /**
   * Destinos de documentos de este flow: un subconjunto de los `kind` configurados en el
   * workspace. Sólo vale con `process.docs.allow_override`; queda fijo en el flow.
   */
  doc_stores: z.array(z.string().min(1)).min(1).optional(),
  /**
   * Clave del ticket ancla (PRJ-101): elige el origen `ticket`. El flow se arma leyendo el
   * ticket y sus hijos o links, sin PRD ni RFC. Exige `ticket` en `process.flow_origins`.
   */
  external_ref: z.string().min(1).optional(),
});
export type StartFlowInput = z.infer<typeof StartFlowInput>;

export function makeStartFlowTool(store: FlowStore, integrations?: IntegrationConfigStore, ticket?: StartFlowTicketDeps) {
  return {
    name: 'start_flow',
    description:
      'Starts a new SDLC flow for the tenant. `project` is the workspace_id and `initiative_type` (improvement|feature|refactor|fix) is required. Returns the flow_id used by every subsequent tool call. Always call this first; the flow goes through PRD → RFC → shaping → implementation → QA → review. With `external_ref` (a Jira anchor ticket, workspaces with ticket origin) the flow is built from the ticket instead: it reads the anchor and its subtasks or links, validates the spec, resolves each ticket\'s repo by Component and returns status spec_ready with the Backlog approval link.',
    inputSchema: StartFlowInput,
    handler: async (input: StartFlowInput, ctx: TenantCtx) => {
      // El project es el workspace_id: exigir membresía si el ctx trae el claim `workspaces`.
      const denied = assertWorkspaceAccess(ctx, input.project);
      if (denied) return { ok: false, error: denied };

      // Guarda de rol antes de cualquier side-effect: abrir la iniciativa es el
      // primer eslabón, y sin esto un solo `developer` recorría PRD → RFC →
      // shaping → claim → in_review sin que nada lo detuviera.
      //
      // Ojo con el `workspaceId`: acá el flow todavía no existe, así que el
      // workspace contra el que se evalúan los roles es `input.project` —el mismo
      // que después queda como `flow.project`— y no el de un flow que buscar.
      //
      // Los tres roles que abren iniciativas: `product-manager` porque el flow
      // arranca en `prd-discovery`, que el catálogo le asigna; `pmo` porque dueñea
      // el backlog y la planificación; `tech-lead` como el break-glass que ya usan
      // el resto de las guardas.
      //
      // Y `developer` cuando la iniciativa va por el track liviano, que es el punto
      // del track: un fix arranca donde aparece el bug, y hasta acá quien lo
      // encontraba no podía ni abrir el flow. No afloja nada aguas abajo —la nota de
      // cambio se valida igual y las gates de QA y review no se tocan— y el tipo de
      // iniciativa queda en el evento `flow.started`, así que declarar una feature
      // como fix para colarse es visible.
      const isTicket = input.external_ref !== undefined;
      if (!isTicket && input.initiative_type === undefined) {
        return {
          ok: false,
          error: 'initiative_type es obligatorio (improvement | feature | refactor | fix), salvo que el flow arranque de un ticket con external_ref.',
        };
      }
      // Un flow desde un ticket nunca es liviano: lo abre quien dueñea el alcance.
      const lite = !isTicket && trackForInitiative(input.initiative_type) === 'lite';
      const abrenIniciativa: RoleId[] = lite
        ? ['product-manager', 'tech-lead', 'pmo', 'developer']
        : ['product-manager', 'tech-lead', 'pmo'];
      const roleDenied = assertRole(ctx, abrenIniciativa, 'start_flow', input.project);
      if (roleDenied) {
        return {
          ok: false,
          error:
            `${roleDenied} Verificá tus roles con whoami y pedile a alguien con rol ` +
            `${abrenIniciativa.join(', ')} en ese workspace que ejecute start_flow.` +
            // Un developer rebotado en una feature merece saber que existe la otra
            // puerta, sin que eso suene a "declarala fix y pasás".
            (lite || isTicket
              ? ''
              : ' Si el cambio es chico de verdad, un fix o improvement lo puede abrir un developer.'),
        };
      }

      const slug = input.slug?.trim() ? slugify(input.slug) : slugify(input.title);
      const existing = await store.getFlow(`${ctx.tenantId}:${input.project}:${slug}`);
      if (existing) {
        return {
          ok: false,
          error: `A flow with this slug already exists for project "${input.project}". Pick a different title or pass an explicit "slug".`,
          data: { flow_id: existing.flow_id },
        };
      }

      // Config de los tres ejes del workspace. Lo que se elige acá queda fijo en el flow: cambiar
      // después la config del workspace no cambia los flows abiertos.
      const process = await integrations?.getProcessConfig(ctx.tenantId, input.project);
      // Origen: `external_ref` elige `ticket`; sólo vale si el workspace lo permite, y un
      // workspace que no permite el estándar exige el ancla.
      const origins = process?.flow_origins ?? ['standard'];
      if (isTicket && !origins.includes('ticket')) {
        return {
          ok: false,
          error:
            `external_ref: este workspace no permite abrir flows desde un ticket (process.flow_origins = ${origins.join(', ')}). ` +
            'Quitá "external_ref" o pedile a un admin que agregue "ticket" a process.flow_origins.',
        };
      }
      if (!isTicket && !origins.includes('standard')) {
        return {
          ok: false,
          error: `Este workspace sólo abre flows desde un ticket (process.flow_origins = ${origins.join(', ')}): pasá "external_ref" con la clave del ticket ancla.`,
        };
      }
      // Con Jira (sólo lectura) las tareas las crea otra herramienta: `managed` no existe ahí.
      const taskCfg = integrations ? await integrations.getTaskSystemConfig(ctx.tenantId, input.project) : undefined;
      if (input.creation === 'managed' && (isTicket || taskCfg?.kind === 'jira')) {
        return {
          ok: false,
          error:
            'creation: "managed" no se admite con Jira en esta entrega: las tareas las crea otra herramienta y sdlc-mcp sólo las lee. Valor permitido: external.',
        };
      }
      if (input.creation !== undefined && !(isTicket && input.creation === 'external') && !process?.creation.allow_override) {
        return {
          ok: false,
          error:
            `creation: este workspace no permite elegir quién crea las tareas por flow ` +
            `(process.creation.allow_override = false). Quitá "creation" o pedile a un admin que lo habilite.`,
        };
      }
      if (input.doc_stores !== undefined) {
        if (!process?.docs.allow_override) {
          return {
            ok: false,
            error:
              `doc_stores: este workspace no permite elegir los destinos de documentos por flow ` +
              `(process.docs.allow_override = false). Quitá "doc_stores" o pedile a un admin que lo habilite.`,
          };
        }
        const configured = (await integrations?.getDocStoreConfigs(ctx.tenantId, input.project))?.map((d) => d.kind) ?? [];
        const unknown = input.doc_stores.filter((k) => !configured.includes(k));
        if (unknown.length > 0) {
          return {
            ok: false,
            error:
              `doc_stores: ${unknown.map((k) => `"${k}"`).join(', ')} no está configurado en el workspace. ` +
              `Valores permitidos: ${configured.join(', ') || '(ninguno configurado)'}.`,
          };
        }
      }
      const creation = isTicket ? 'external' : (input.creation ?? process?.creation.default);

      let ticketSpec: TicketSpec | undefined;
      if (isTicket) {
        const read = await readTicketSpec(input.external_ref!, taskCfg, input.project, slug, ctx, store, ticket);
        if (!read.ok) return { ok: false, error: read.error, ...(read.data ? { data: read.data } : {}) };
        ticketSpec = read.spec;
      }

      let flow: Flow;
      try {
        flow = await store.createFlow({
          tenant_id: ctx.tenantId,
          project: input.project,
          slug,
          title: input.title,
          ...(input.initiative_type !== undefined ? { initiative_type: input.initiative_type } : {}),
          ...(isTicket ? { origin: 'ticket' as const } : {}),
          ...(ticketSpec ? { spec: ticketSpec.flowSpec } : {}),
          ...(creation !== undefined ? { creation } : {}),
          ...(input.doc_stores !== undefined ? { doc_stores: [...new Set(input.doc_stores)] } : {}),
        });
      } catch (err) {
        // Carrera entre dos start_flow con la misma ancla: gana el que inserta primero.
        if (err instanceof AnchorTakenError) {
          return {
            ok: false,
            error: `external_ref: ${err.anchor} ya es el ancla de otro flow, que sigue abierto. Abortalo con abort_flow o elegí otro ancla.`,
          };
        }
        throw err;
      }
      // El QA funcional también queda fijo al abrir el flow: `off` no deja nada (como hoy).
      const functionalQa = process?.functional_qa;
      let fixed = flow;
      if (functionalQa !== undefined && functionalQa !== 'off') {
        try {
          fixed = await store.updateFlow(flow.flow_id, { functional_qa: { required: functionalQa === 'required' } });
        } catch (err) {
          // Como el borrador: si no se puede fijar, el flow no queda a medias ni el ancla tomada.
          if (!isTicket) throw err;
          await abortFlowAsCompensation(store, flow, ctx.userId, `start_flow no pudo fijar el QA funcional: ${(err as Error).message}`);
          return {
            ok: false,
            error:
              `No se pudo fijar el QA funcional del flow (${(err as Error).message}). Se abortó el flow "${flow.flow_id}" y el ancla ${input.external_ref} quedó libre: ` +
              `volvé a llamar start_flow con otro "slug" (el de "${input.title}" quedó usado por el flow abortado).`,
          };
        }
      }
      await store.appendEvent({
        flow_id: flow.flow_id,
        type: 'flow.started',
        actor: ctx.userId,
        payload: {
          title: input.title,
          description: input.description ?? null,
          ...(isTicket ? { origin: 'ticket', external_ref: input.external_ref } : {}),
        },
      });
      if (ticketSpec) {
        const res = await ticketFlowResponse(fixed, ticketSpec, ctx, store, ticket, input.title);
        // Un flow compensado (abortado) no cuenta como iniciado.
        if (res.ok) flowsStarted.add(1, { origin: 'ticket' });
        return res;
      }
      flowsStarted.add(1, { origin: 'standard' });
      return {
        ok: true,
        data: fixed,
        next_actions: ['get_role_prompt({role:"product-manager", phase:"prd-draft"})', 'submit_prd'],
      };
    },
  };
}

interface TicketSpec {
  flowSpec: NonNullable<Parameters<FlowStore['createFlow']>[0]['spec']>;
  draft: Extract<ReturnType<typeof buildTicketDraft>, { ok: true }>['draft'];
  anchor: TaskItem;
}

type ReadResult =
  | { ok: true; spec: TicketSpec }
  | { ok: false; error: string; data?: Record<string, unknown> };

const problemLines = (problems: { external_id: string; problem: string }[]): string =>
  problems.map((p) => `- ${p.external_id}: ${p.problem}`).join('\n');

/**
 * Pasos 2 a 7 de "Flow desde un ticket ancla": lee el ancla y, en una segunda llamada, sus
 * hijos o links; valida; arma el borrador. No escribe nada: si algo falla, no hay flow.
 */
async function readTicketSpec(
  key: string,
  taskCfg: { kind: string; settings: Record<string, unknown> } | undefined,
  project: string,
  slug: string,
  ctx: TenantCtx,
  store: FlowStore,
  deps: StartFlowTicketDeps | undefined,
): Promise<ReadResult> {
  if (!deps || taskCfg?.kind !== 'jira') {
    return {
      ok: false,
      error: 'external_ref: el workspace no tiene Jira como task_system, así que no hay de dónde leer el ticket ancla.',
    };
  }
  if (!JIRA_KEY_RE.test(key)) {
    return { ok: false, error: `external_ref: "${key}" no es una clave de Jira (PRJ-101).` };
  }
  const settings = JiraSettings.safeParse(taskCfg.settings);
  if (!settings.success) {
    return { ok: false, error: 'external_ref: la config de Jira del workspace es inválida; corregila con sdlc server integrations validate.' };
  }
  const s = settings.data;

  // Un ancla es de un solo flow vivo. (El índice único de Postgres cierra la carrera.)
  const flows = await store.listFlows(ctx.tenantId, project);
  const taken = flows.find((f) => f.origin === 'ticket' && f.status !== 'aborted' && f.spec_ref?.external_id === key);
  if (taken) {
    return {
      ok: false,
      error: `external_ref: ${key} ya es el ancla del flow "${taken.flow_id}", que sigue abierto. Abortalo con abort_flow o elegí otro ancla.`,
      data: { flow_id: taken.flow_id },
    };
  }

  const now = new Date().toISOString();
  const provisional = {
    flow_id: `${ctx.tenantId}:${project}:${slug}`,
    tenant_id: ctx.tenantId,
    project,
    slug,
    title: key,
    status: 'draft',
    current_phase: 'prd',
    created_at: now,
    updated_at: now,
  } satisfies Flow;

  let anchor: TaskItem | undefined;
  let others: TaskItem[] = [];
  let otherIds: string[] = [];
  try {
    const adapter = await deps.taskSystemProvider.resolve(ctx, provisional);
    [anchor] = await adapter.getItems([key], ctx);
    if (anchor) {
      otherIds = [
        ...new Set((anchor.children?.length ?? 0) > 0 ? anchor.children! : (anchor.links ?? []).map((l) => l.target)),
      ];
      if (otherIds.length > 0) others = await adapter.getItems(otherIds, ctx);
    }
  } catch (err) {
    // Sólo un fallo de disponibilidad (red, timeout, 5xx) es reintentable; una clave inválida o
    // un error de config/credenciales hay que corregirlo antes de volver a llamar.
    const status = (err as { status?: unknown }).status;
    const retryable =
      (err as Error).name === 'JiraUnavailableError' &&
      (typeof status !== 'number' || status >= 500 || status === 429);
    return {
      ok: false,
      error:
        `No se pudo leer Jira (${(err as Error).message}). No se creó nada: ` +
        (retryable
          ? 'reintentá start_flow en unos minutos.'
          : 'corregí la config o la clave indicada (ticket, secret_ref o permisos de Jira) antes de volver a llamar start_flow.'),
    };
  }
  if (!anchor) {
    return { ok: false, error: `external_ref: ${key} no existe en Jira o el token no lo ve. Revisá la clave.` };
  }

  const bySub = (anchor.children?.length ?? 0) > 0;
  const result = buildTicketDraft({
    anchor,
    subtasks: bySub ? others : [],
    linked: bySub ? [] : others,
    settings: {
      project_key: s.project_key,
      component_map: s.component_map,
      blocked_by_link: s.blocked_by_link,
      spec: s.spec,
    },
  });
  const missing = bySub ? otherIds.filter((id) => !others.some((o) => o.external_id === id)) : [];
  if (!result.ok || missing.length > 0) {
    const problems = [
      ...(result.ok ? [] : result.problems),
      ...missing.map((id) => ({
        external_id: id,
        problem: `no se pudo leer la subtarea de ${key}: revisá que exista y que el token de Jira la vea`,
      })),
    ];
    return {
      ok: false,
      error: `No se creó el flow: ${problems.length} problema(s) en los tickets. Corregilos en Jira y volvé a llamar start_flow.\n${problemLines(problems)}`,
      data: { problems },
    };
  }
  const { draft } = result;
  return {
    ok: true,
    spec: {
      anchor,
      draft,
      flowSpec: {
        spec_ref: {
          external_id: anchor.external_id,
          url: anchor.url,
          sha256: draft.anchor_sha256,
          pending_count: draft.pending.length,
        },
        spec_context: draft.context,
        components: draft.components,
        epic_external_id: anchor.external_id,
      },
    },
  };
}

/** Guarda y publica el borrador, y arma la respuesta con el link de aprobación del Backlog. */
async function ticketFlowResponse(
  flow: Flow,
  spec: TicketSpec,
  ctx: TenantCtx,
  store: FlowStore,
  deps: StartFlowTicketDeps | undefined,
  title: string,
) {
  const { draft, anchor } = spec;
  // createFlow y el borrador no son una sola transacción: si el borrador falla, se compensa
  // abortando el flow (el índice único ignora los abortados), así el ancla no queda tomada sin borrador.
  const compensate = async (reason: string) => {
    await abortFlowAsCompensation(store, flow, ctx.userId, `start_flow no pudo guardar el borrador: ${reason}`);
    return {
      ok: false as const,
      error:
        `No se pudo guardar el borrador del Backlog (${reason}). Se abortó el flow "${flow.flow_id}" y el ancla ${anchor.external_id} quedó libre: ` +
        `volvé a llamar start_flow con otro "slug" (el de "${title}" quedó usado por el flow abortado).`,
    };
  };
  try {
    return await registerAndStore();
  } catch (err) {
    return compensate((err as Error).message);
  }

  async function registerAndStore() {
  await store.appendEvent({
    flow_id: flow.flow_id,
    type: 'spec.registered',
    actor: ctx.userId,
    payload: {
      external_id: anchor.external_id,
      sha256: draft.anchor_sha256,
      pending_count: draft.pending.length,
      work: draft.stories.map((st) => st.external_ref),
      context: draft.context.map((c) => c.external_id),
    },
  });
  const stored = await storeBacklogDraft(
    {
      store,
      docStoreProvider: deps!.docStoreProvider,
      adminStore: deps!.adminStore,
      approvals: deps!.approvals ?? APPROVALS_OFF,
      labels: deps!.labels,
    },
    { flow, ctx, epic: draft.epic, stories: draft.stories, strictPrimary: false },
  );
  if (!stored.ok) return compensate(stored.error);
  const current = (await store.getFlow(flow.flow_id)) ?? flow;
  const docUrl = stored.doc_ref?.url;
  return {
    ok: true as const,
    data: {
      ...current,
      backlog: {
        sha256: stored.sha256,
        doc_url: docUrl ?? null,
        story_count: draft.stories.length,
        criteria_count: stored.criteria_count,
        approval: stored.approval,
        ...(stored.publish_error ? { publish_error: stored.publish_error } : {}),
      },
      work: draft.stories.map((st) => ({
        external_ref: st.external_ref,
        component: st.component,
        criteria_inherited: st.criteria_inherited === true,
        blocked_by: st.blocked_by ?? [],
      })),
      ...(draft.pending.length > 0 ? { pending_points: draft.pending } : {}),
    },
    next_actions: [
      `Pedile a una persona con rol product-manager (o tech-lead) que revise el Backlog${docUrl ? ` (${docUrl})` : ''} y apruebe los criterios en ${stored.approval.url} (vence ${stored.approval.expires_at}). Vos no abras el link.`,
      ...(draft.pending.length > 0
        ? [`El ancla tiene ${draft.pending.length} punto(s) PROPUESTO sin resolver: hay que cerrarlos en Jira antes de tomar historias.`]
        : []),
      'get_flow_state',
    ],
  };
  }
}
