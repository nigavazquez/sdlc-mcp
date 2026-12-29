/**
 * Proyector de respuestas del borde MCP (RFC optimizer-tokens, ADR-0001).
 *
 * Corre en `mcp/server.ts` **después** del handler: las guardas de rol y de workspace ya
 * decidieron, y acá sólo se quitan campos. Reglas:
 *
 *  - Compacto por defecto en las tools de la tabla del RFC (`COMPACT`); el resto sale con
 *    su shape de siempre.
 *  - `verbose: true` en la llamada, o el workspace en `VERBOSE_RESPONSES`, devuelve el
 *    shape completo actual.
 *  - Un rechazo (`ok: false`) sale sin tocar en los dos modos.
 *  - `next_actions` se conserva siempre; la respuesta compacta agrega `detail`, la tool
 *    donde está el resto.
 *
 * La debug surface REST (`POST /mcp/tools/:name`) no pasa por acá: devuelve el resultado
 * crudo del handler.
 */

export {
  withCommonInput,
  splitCommonInput,
  CommonInputShape,
  CatalogDeclarationSchema,
  MAX_CATALOG_HAVE,
  MAX_CATALOG_DIGEST_LENGTH,
  MAX_CATALOG_HAVE_ITEM_LENGTH,
  type CommonInput,
} from './common-input.js';
export {
  InMemoryCatalogClaims,
  CATALOG_CLAIM_TTL_MS,
  type CatalogClaims,
  type CatalogClaimOwner,
  type CatalogDeclaration,
} from './catalog-claims.js';
export { PostgresCatalogClaims } from './catalog-claims-postgres.js';
export { createCatalogClaims, type CatalogClaimsHandle } from './catalog-claims-factory.js';
export { SkillsHaveInput, applySkillsHave, countSkills, skillsHaveApplies, type SkillsStats } from './skills-have.js';
export {
  applyCatalogRefs,
  catalogRefSourceFrom,
  countCatalogInline,
  hasCatalogContent,
  LOCAL_CATALOG_ROOT,
  localPathOf,
  type CatalogRef,
  type CatalogRefSource,
  type CatalogRefStats,
  type RolePromptIndex,
} from './catalog-refs.js';

type Data = Record<string, unknown>;

interface ToolProjection {
  /** Los campos de `data` que quedan en la respuesta compacta. */
  project: (data: Data, input: Data) => Data;
  /** Dónde está el resto de la información; con función, `undefined` omite el `detail`. */
  detail: string | ((input: Data) => string | undefined);
  /** Pisa los `next_actions` del handler en compacto (con función, `undefined` los deja). */
  nextActions?: (input: Data) => string[] | undefined;
}

const COMPACT_EVENTS = 5;

/** Sólo las claves con valor: un `undefined` no se serializa, pero así el shape es explícito. */
function pick(entries: Record<string, unknown>): Data {
  return Object.fromEntries(Object.entries(entries).filter(([, v]) => v !== undefined));
}

function asRecord(v: unknown): Data | undefined {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Data) : undefined;
}

function story(data: Data): Data {
  return asRecord(data.story) ?? {};
}

const storyIdAndStatus = (data: Data): Data => {
  const s = story(data);
  return pick({ story_id: s.story_id, status: s.status });
};

/**
 * El flow sin `backlog_draft` (historia #155). El borrador del backlog pesa decenas de KB y
 * las tools de historia no lo necesitan: quien lo quiera lo lee en `get_flow_state`, que no
 * pasa por acá. No muta el flow que recibe.
 */
export function projectFlowForStory<T>(flow: T): T {
  const f = asRecord(flow);
  if (!f || !('backlog_draft' in f)) return flow;
  const { backlog_draft: _draft, ...rest } = f;
  return rest as T;
}

/**
 * El flow con `backlog_draft` resumido a `{sha256, story_count, criteria_count, submitted_at}`
 * (historia #172). Es lo que alcanza para saber qué borrador hay y si cambió; el borrador
 * entero se lee con `get_flow_state({verbose:true})`. No muta el flow que recibe.
 */
export function summarizeBacklogDraft<T>(flow: T): T {
  const f = asRecord(flow);
  const draft = asRecord(f?.backlog_draft);
  if (!f || !draft) return flow;
  const stories = Array.isArray(draft.stories) ? draft.stories : [];
  const criteria = stories.reduce<number>((n, st) => {
    const c = asRecord(st)?.acceptance_criteria;
    return n + (Array.isArray(c) ? c.length : 0);
  }, 0);
  return {
    ...f,
    backlog_draft: pick({
      sha256: draft.sha256,
      story_count: stories.length,
      criteria_count: criteria,
      submitted_at: draft.submitted_at,
    }),
  } as T;
}

/** Las tools de historia: su respuesta no lleva `backlog_draft`, ni verbose ni compacta. */
const STORY_TOOLS: ReadonlySet<string> = new Set([
  'claim_story', 'report_progress', 'generate_qa_plan', 'submit_qa_results',
  'request_code_review', 'submit_review_outcome', 'block_story', 'discard_story',
]);

/** `{external_id, url}` de una ref de task system, sin lo demás. */
function refOf(v: unknown): Data | undefined {
  const r = asRecord(v);
  return r ? pick({ external_id: r.external_id, url: r.url }) : undefined;
}

function refsOf(v: unknown): Data[] {
  return Array.isArray(v) ? v.map((x) => refOf(x) ?? {}) : [];
}

/**
 * Un caso del plan de QA en compacto. Un caso de criterio lleva `ac_ref`: su descripción es
 * el texto del criterio, que el agente ya tiene en get_implementation_context, y no viaja.
 * `ac_ref` sólo viaja si no es el mismo `case_id` (hoy `AC-n` en los dos). Los demás (EDGE-*)
 * no repiten nada y conservan la descripción. Lo usan generate_qa_plan y get_implementation_context.
 */
function compactQaCase(c: unknown): Data {
  const qaCase = asRecord(c) ?? {};
  if (qaCase.ac_ref === undefined) return pick({ case_id: qaCase.case_id, description: qaCase.description });
  return pick({ case_id: qaCase.case_id, ac_ref: qaCase.ac_ref === qaCase.case_id ? undefined : qaCase.ac_ref });
}

/**
 * `get_implementation_context` compacto (historias #577 y #616). Con `for:"review_plan"` sale tal
 * cual (sólo el bloque `review`). Con `for:"review"` el bloque `review` lo arma el handler y ya
 * tiene su tope propio: queda como está, la story recibe esta misma proyección y se van `skills`
 * y `base_path` (el bundle de QA, que el reviewer no lee). Sin `for`: la story sin los datos
 * de destino que están en la raíz ni lo que el envelope de QA ya resume, `qa_summary` en
 * lugar de `qa_results` (que sólo vuelve con la historia en `qa_passed`), `review_envelope`
 * sólo donde se lo necesita (`in_progress` y `qa_passed`) y `rfc_ref` como `{url, repo_path}`.
 */
function compactImplementationContext(data: Data, input: Data): Data {
  if (input.for === 'review_plan') return data;
  const s = asRecord(data.story);
  if (!s) return data;
  const {
    target_repo: _t, component: _c, component_kind: _k, pr_url: _p,
    created_at: _ca, updated_at: _ua, qa_envelope: env, qa_results: results, review_envelope: reviewEnv,
    qa_plan: plan, ...rest
  } = s;
  const status = s.status;
  const results_ = Array.isArray(results) ? results : undefined;
  const envelope = asRecord(env);
  const hasQa = results_ !== undefined || envelope !== undefined;
  const planRec = asRecord(plan);
  const rfc = asRecord(data.rfc_ref);
  // Un null no dice nada: sin PR todavía o sin extracto de RFC el campo no viaja.
  const root = Object.fromEntries(
    Object.entries(data).filter(([k, v]) => v !== null && !(input.for === 'review' && (k === 'skills' || k === 'base_path'))),
  );
  return {
    ...root,
    story: {
      ...rest,
      ...(planRec ? { qa_plan: { ...planRec, cases: Array.isArray(planRec.cases) ? planRec.cases.map(compactQaCase) : planRec.cases } } : {}),
      ...(hasQa
        ? {
            qa_summary: pick({
              verdict: s.qa_verdict,
              acceptance_criteria: envelope?.acceptance_criteria,
              failed: (results_ ?? [])
                .map((r) => asRecord(r))
                .filter((r) => r?.status === 'failed')
                .map((r) => r!.case_id),
            }),
          }
        : {}),
      ...(status === 'qa_passed' && results_ ? { qa_results: results_ } : {}),
      ...((status === 'in_progress' || status === 'qa_passed') && reviewEnv !== undefined ? { review_envelope: reviewEnv } : {}),
    },
    ...(rfc ? { rfc_ref: pick({ url: rfc.url, repo_path: rfc.repo_path }) } : {}),
  };
}

/** Sin claves null ni arrays u objetos vacíos, a cualquier profundidad. No muta el valor. */
function dropEmpty(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(dropEmpty);
  const r = asRecord(v);
  if (!r) return v;
  const out: Data = {};
  for (const [k, x] of Object.entries(r)) {
    if (x === null || x === undefined) continue;
    const c = dropEmpty(x);
    if (Array.isArray(c) ? c.length === 0 : asRecord(c) !== undefined && Object.keys(c as Data).length === 0) continue;
    out[k] = c;
  }
  return out;
}

/** `{url, repo_path}` de una ref de documento (la forma del `rfc_ref` de get_implementation_context). */
function docRefOf(v: unknown): Data | undefined {
  const r = asRecord(v);
  return r ? pick({ url: r.url, repo_path: r.repo_path }) : undefined;
}

/**
 * `get_flow_state` compacto (historia #609). Del flow salen lo que se deriva del flow_id
 * (`tenant_id`, `project`, `slug`, y `flow_id`, que es el input salvo que se haya consultado con el slug solo) y lo que no guía ninguna decisión (`doc_folder_path`,
 * `adr_count`, `created_at`, `updated_at`); las refs de documento quedan como `{url, repo_path}`; los
 * `approvals` sin `doc_status` salvo que su `status` no sea `updated`; y no viajan los null ni los arrays u objetos vacíos.
 * `workspace` queda: `workspaceOf` lee `flow.project` del resultado antes de proyectar.
 */
function compactFlowState(data: Data, input: Data = {}): Data {
  const events = Array.isArray(data.recent_events) ? data.recent_events : [];
  const flow = asRecord(data.flow);
  let compactFlow: Data | undefined;
  if (flow) {
    const {
      tenant_id: _t, project: _p, slug: _s, doc_folder_path: _d, adr_count: _a, created_at: _c,
      flow_id: _f, updated_at: _u,
      ...rest
    } = asRecord(summarizeBacklogDraft(flow)) ?? {};
    // El flow_id sólo se omite cuando es el input. Con el slug solo la persona no lo tiene: se devuelve (#649).
    if (typeof flow.flow_id === 'string' && input.flow_id !== flow.flow_id) rest.flow_id = flow.flow_id;
    for (const k of ['prd_ref', 'rfc_ref', 'change_note_ref'] as const) {
      if (rest[k] !== undefined && rest[k] !== null) rest[k] = docRefOf(rest[k]);
    }
    if (Array.isArray(rest.adr_refs)) rest.adr_refs = rest.adr_refs.map(docRefOf).filter((r): r is Data => r !== undefined && Object.keys(r).length > 0);
    compactFlow = rest;
  }
  const approvals = asRecord(data.approvals);
  const compactApprovals = approvals
    ? Object.fromEntries(
        Object.entries(approvals).map(([k, a]) => {
          // `doc_status` sólo viaja si el documento NO quedó marcado como aprobado (`failed`,
          // `pending`): el aviso a la persona no puede depender de verbose. Con `updated` sobra.
          const { doc_status: ds, ...rest } = asRecord(a) ?? {};
          return [k, asRecord(ds)?.status === 'updated' || ds == null ? rest : { ...rest, doc_status: ds }];
        }),
      )
    : undefined;
  return dropEmpty({
    ...data,
    ...(compactFlow ? { flow: compactFlow } : {}),
    ...(compactApprovals ? { approvals: compactApprovals } : {}),
    recent_events: events.slice(-COMPACT_EVENTS).map((e) => {
      const ev = asRecord(e) ?? {};
      return pick({ type: ev.type, ts: ev.ts, actor: ev.actor });
    }),
  }) as Data;
}

/** Tabla "Respuesta compacta por tool" del RFC. */
const COMPACT: Record<string, ToolProjection> = {
  claim_story: {
    project: (data) => {
      const s = story(data);
      return pick({
        story_id: s.story_id,
        status: s.status,
        target_repo: data.target_repo,
        component_kind: data.component_kind,
        // Sólo en historias sin ticket: sin tablero, es el detalle del plan que tiene el agente.
        description: s.description,
        idempotent: data.idempotent,
        // El hook PostToolUse del CLI lee el lease de acá: el compacto lo conserva siempre.
        gate_lease: data.gate_lease,
        // Tests del repro (flow fix con la puerta prendida): el mismo hook los guarda en lease.json.
        repro_files: data.repro_files,
        // Ya resueltas a refs por catalog-refs (server.ts) si el cliente declaró el catálogo;
        // el archivo de cada ref es `base_path` + `skills/{id}.md`. Va sólo si hay refs.
        skills: data.skills,
        base_path: data.base_path,
      });
    },
    detail: 'get_implementation_context',
  },
  report_progress: {
    project: (data) => {
      const s = story(data);
      return pick({ story_id: s.story_id, status: s.status, pr_url: s.pr_url ?? undefined });
    },
    detail: 'get_implementation_context',
  },
  generate_qa_plan: {
    project: (data) => {
      const plan = asRecord(data.qa_plan);
      const cases = Array.isArray(plan?.cases) ? plan.cases : [];
      return pick({
        story_id: story(data).story_id,
        qa_plan: {
          cases: cases.map(compactQaCase),
        },
      });
    },
    detail: 'get_implementation_context',
  },
  get_implementation_context: {
    project: compactImplementationContext,
    // `for:"review_plan"` ya es la completa: `verbose:true` no agrega nada y no se sugiere.
    detail: (input) =>
      input.for === undefined
        ? 'get_implementation_context({verbose:true})'
        : input.for === 'review'
          ? 'get_implementation_context({for:"review",verbose:true})'
          : undefined,
    // El reviewer no genera un plan de QA: su próximo paso es el outcome.
    nextActions: (input) => (input.for === 'review' ? ['submit_review_outcome'] : undefined),
  },
  submit_qa_results: {
    project: (data) => ({ ...storyIdAndStatus(data), ...pick({ verdict: data.verdict }) }),
    detail: 'get_implementation_context',
  },
  request_code_review: {
    project: (data, input) => {
      const s = story(data);
      return pick({
        story_id: s.story_id,
        status: s.status,
        pr_url: s.pr_url ?? undefined,
        reviewer_ids: input.reviewer_ids,
        round: data.round,
        level: data.level,
        warnings: data.warnings,
      });
    },
    detail: 'get_flow_state',
  },
  submit_review_outcome: {
    project: (data) => {
      const flow = asRecord(data.flow) ?? {};
      return { ...storyIdAndStatus(data), ...pick({ flow_status: flow.status, stories_pending: data.stories_pending }) };
    },
    detail: 'get_flow_state',
  },
  block_story: { project: storyIdAndStatus, detail: 'get_implementation_context' },
  discard_story: { project: storyIdAndStatus, detail: 'get_flow_state' },
  // Planificación (#172): sólo ids y urls creados, conteos y el status del flow.
  create_epic: {
    project: (data) => {
      const flow = asRecord(data.flow) ?? {};
      return pick({ flow_id: flow.flow_id, status: flow.status, epic_ref: refOf(data.epic_ref) });
    },
    detail: 'get_flow_state',
  },
  create_stories: {
    project: (data) => {
      const refs = refsOf(data.story_refs);
      return pick({
        story_count: refs.length,
        story_refs: refs,
        criteria_confirmed: data.criteria_confirmed,
      });
    },
    detail: 'get_flow_state',
  },
  sync_backlog: {
    project: (data) => {
      const flow = asRecord(data.flow) ?? {};
      const backlog = asRecord(data.backlog) ?? {};
      const stories = refsOf(backlog.stories);
      return pick({
        flow_id: flow.flow_id,
        status: flow.status,
        epic_ref: refOf(backlog.epic),
        story_count: stories.length,
        subtask_count: Array.isArray(backlog.subtasks) ? backlog.subtasks.length : 0,
      });
    },
    detail: 'get_flow_state',
  },
  // Nota de cambio (#214): `validation.body` es la nota entera devuelta al autor, que la
  // acaba de mandar. El resto de la respuesta queda igual; con verbose:true vuelve el body.
  submit_change_note: {
    project: (data) => {
      const { body: _body, ...validation } = asRecord(data.validation) ?? {};
      return data.validation === undefined ? data : { ...data, validation };
    },
    detail: 'submit_change_note({verbose:true})',
  },
  get_flow_state: {
    project: compactFlowState,
    // Es la propia tool: el `detail` repetiría el nombre y `verbose` ya está en su input y en la skill.
    detail: () => undefined,
  },
};

/** Las tools que tienen respuesta compacta. */
export const COMPACT_TOOLS: readonly string[] = Object.keys(COMPACT);

/** Workspace del flow id `tenant:workspace:slug` (o de un story id, que lo lleva adelante). */
function workspaceOfId(id: unknown): string | undefined {
  if (typeof id !== 'string') return undefined;
  const ws = id.split(':')[1];
  return ws ? ws : undefined;
}

/**
 * El workspace de la llamada, para `VERBOSE_RESPONSES`. Primero lo que devolvió el
 * handler (ya pasó las guardas: es el workspace real del flow), después el input.
 */
export function workspaceOf(result: unknown, input: unknown): string | undefined {
  const data = asRecord(asRecord(result)?.data) ?? {};
  const flow = asRecord(data.flow);
  const ws = asRecord(data.workspace);
  const fromResult =
    (typeof flow?.project === 'string' ? flow.project : undefined) ??
    (typeof ws?.workspace_id === 'string' ? ws.workspace_id : undefined) ??
    workspaceOfId(story(data).flow_id);
  if (fromResult) return fromResult;
  const fields = asRecord(input) ?? {};
  return (
    workspaceOfId(fields.flow_id) ??
    workspaceOfId(fields.story_id) ??
    (typeof fields.project === 'string' ? fields.project : undefined)
  );
}

/**
 * `flow_id` y `story_id` de la llamada, para el log `evt:"response"`: primero el input
 * (lo que pidió el cliente), después lo que devolvió el handler. Sólo ids, nunca contenido.
 */
export function responseIds(result: unknown, input: unknown): { flow_id?: string; story_id?: string } {
  const fields = asRecord(input) ?? {};
  const data = asRecord(asRecord(result)?.data) ?? {};
  const s = story(data);
  const str = (...vs: unknown[]) => vs.find((v): v is string => typeof v === 'string' && v.length > 0);
  const story_id = str(fields.story_id, s.story_id, data.story_id);
  // Con el slug solo como input se prefiere el id completo que resolvió el handler (#649).
  const inputFlow = typeof fields.flow_id === 'string' && fields.flow_id.includes(':') ? fields.flow_id : undefined;
  const flow_id = str(inputFlow, s.flow_id, asRecord(data.flow)?.flow_id, data.flow_id, fields.flow_id);
  return pick({ flow_id, story_id }) as { flow_id?: string; story_id?: string };
}

/** Lista de `VERBOSE_RESPONSES` (`*`, ids separados por comas, vacío = nadie) como predicado. */
export function verbosePolicyFrom(workspaces: readonly string[]): (workspaceId: string | undefined) => boolean {
  const set = new Set(workspaces.map((w) => w.trim()).filter(Boolean));
  const all = set.has('*');
  return (ws) => all || (ws !== undefined && set.has(ws));
}

export interface ShapeOptions {
  /** `verbose` del input de la llamada. */
  verbose?: boolean | undefined;
  /** Input de la tool (sin el común), para los campos que el contrato toma de ahí. */
  input?: unknown;
  /** ¿El workspace pidió el shape completo? (`VERBOSE_RESPONSES`). */
  workspaceVerbose?: (workspaceId: string | undefined) => boolean;
}

export type ResponseMode = 'compact' | 'verbose';

/**
 * Devuelve la respuesta que viaja por MCP y en qué modo salió. Nunca modifica `result`.
 * `mode` es `verbose` cuando se pidió el shape completo, aunque la tool no tenga compacto.
 */
export function shapeResponse(
  toolName: string,
  result: unknown,
  opts: ShapeOptions = {},
): { response: unknown; mode: ResponseMode } {
  const verbose = opts.verbose === true || (opts.workspaceVerbose?.(workspaceOf(result, opts.input)) ?? false);
  const mode: ResponseMode = verbose ? 'verbose' : 'compact';
  const projection = COMPACT[toolName];
  const r = asRecord(result);
  // Rechazos, resultados sin el envelope `{ ok: true, data }` y tools sin compacto: tal cual.
  if (!r || r.ok !== true) return { response: result, mode };
  const data = asRecord(r.data);
  if (!data) return { response: result, mode };
  if (verbose || !projection) {
    // Shape completo, salvo el borrador del backlog en las tools de historia (#155).
    // La forma y el `detail` no dependen de si el flow trae borrador (#214).
    if (!STORY_TOOLS.has(toolName) || !data.flow) return { response: result, mode };
    const flow = projectFlowForStory(data.flow);
    return { response: { ...r, data: { ...data, flow }, detail: 'get_flow_state' }, mode };
  }

  const { ok: _ok, data: _data, next_actions, ...rest } = r;
  const input = asRecord(opts.input) ?? {};
  const detail = typeof projection.detail === 'function' ? projection.detail(input) : projection.detail;
  const nextOverride = projection.nextActions?.(input);
  return {
    response: {
      ...rest,
      ok: true,
      data: projection.project(data, input),
      next_actions: nextOverride ?? (Array.isArray(next_actions) ? next_actions : []),
      ...(detail === undefined ? {} : { detail }),
    },
    mode,
  };
}

/** Texto del bloque MCP: JSON sin indentación, en los dos modos. */
export function serializeResponse(response: unknown): string {
  return JSON.stringify(response);
}
