import { z } from 'zod';
import { lazyCounter } from '../../telemetry/meter.js';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { Flow, RoleId, Story } from '@sdlc/core';
import { QA_ENVELOPE_SCHEMA, QaRunEnvelopeInput, StoryQaResult } from '@sdlc/core';
import type { FlowStore } from '../../state/index.js';
import type { AdminStore } from '../../admin/store.js';
import { resolveFlowForCtx } from './flow-access.js';
import { assertRole } from './role-guard.js';
import { assertFlowNotAborted, updateFlowUnlessAborted } from './abort-flow.js';
import { selfSignoffPolicy, type SignoffLogger } from './self-signoff.js';
import { closeFlowIfSettled, countPending, reopenPending } from './flow-closure.js';
import { evidenceHostAllowlist, evidenceProblem, MAX_QA_PAYLOAD_BYTES } from './submit-qa-results.js';
import type { TaskSystemProvider } from '../../adapters/task-system-provider.js';
import { publishQaComment, qaCommentEnabled, renderQaComment } from '../../signoff/qa-comment.js';
import { QA_ENVELOPE_TEMPLATE, validateQaEnvelope } from '../../validation/qa-envelope.js';
import { taskSystemFor } from '../../adapters/task-system-provider.js';

/**
 * Entrada del QA funcional de la historia de usuario (RFC jira-y-flujo-configurable):
 * `{ flow_id, envelope, results, reopen? }`. No lleva `verdict`: el veredicto sale del envelope
 * y de los resultados, no de la prosa.
 */
export const SubmitFlowQaResultsInput = z.object({
  flow_id: z.string().min(1),
  /** Mismo sobre `sdlc.qa-result/v1` que el QA por ticket; lo valida el handler. */
  envelope: QaRunEnvelopeInput.optional(),
  results: z.array(StoryQaResult).min(1),
  /** Claves de los tickets a reabrir. Obligatorio si el QA falla; no va con un QA que pasa. */
  reopen: z.array(z.string().min(1)).optional(),
  /** Ambiente donde corrió la prueba. Va al comentario del ticket ancla y al evento. */
  environment: z.string().trim().min(1).max(200).optional(),
  /** Módulo probado. Va al comentario del ticket ancla y al evento. */
  module: z.string().trim().min(1).max(200).optional(),
});
export type SubmitFlowQaResultsInput = z.infer<typeof SubmitFlowQaResultsInput>;

const functionalQaCounter = lazyCounter('flow_functional_qa_total', {
  description: 'QA funcionales registrados, por veredicto',
});

/** Quién firma el QA funcional: el rol qa (RFC), como el QA por ticket pero sin el break-glass. */
const FLOW_QA_ROLES: readonly RoleId[] = ['qa'];

export interface SubmitFlowQaDeps {
  adminStore?: AdminStore;
  logger?: SignoffLogger;
  /** Para comentar el resultado en el ticket ancla (`qa_comment`). Sin él no se comenta. */
  taskSystemProvider?: TaskSystemProvider;
}

export function makeSubmitFlowQaResultsTool(store: FlowStore, deps: SubmitFlowQaDeps = {}) {
  return {
    name: 'submit_flow_qa_results',
    description:
      'Submits the functional QA of the whole user story (flow) once every live story is merged. Requires role qa. ' +
      'Same "' +
      QA_ENVELOPE_SCHEMA +
      '" envelope as submit_qa_results; the verdict is derived (passed only with every case passed, exit code 0 and ' +
      'full criteria coverage). Whoever implemented a story cannot sign unless self sign-off is enabled. ' +
      'passed closes the flow; failed needs reopen (at least one ticket key of the flow), leaves the flow in ' +
      'impl_in_review / phase qa, and each reopened key is registered again with create_stories ({reopen_of}) as ' +
      'a new story with suffix ~2. With functional_qa=required the flow does not close without a passed verdict.',
    inputSchema: SubmitFlowQaResultsInput,
    handler: async (input: SubmitFlowQaResultsInput, ctx: TenantCtx) => {
      const resolved = await resolveFlowForCtx(store, ctx, input.flow_id);
      if (!resolved.ok) return { ok: false, error: resolved.error };
      const flow = resolved.flow;

      const roleDenied = assertRole(ctx, FLOW_QA_ROLES, 'submit_flow_qa_results', flow.project);
      if (roleDenied) {
        return {
          ok: false,
          error: `${roleDenied} Pedile a alguien con rol qa en "${flow.project}" que firme el QA funcional.`,
        };
      }
      const abortedDenied = assertFlowNotAborted(flow, 'submit_flow_qa_results');
      if (abortedDenied) return { ok: false, error: abortedDenied };

      // Sin QA funcional configurado (off) o con el flow ya cerrado no hay nada que firmar:
      // se rechaza antes de tocar el estado.
      if (flow.functional_qa === undefined) {
        return {
          ok: false,
          error: 'Este flow tiene functional_qa en off: no hay QA funcional que enviar. No se cambió el estado del flow.',
        };
      }
      // Con `optional` el flow cierra al mergear la última historia y el QA funcional llega después
      // (un failed lo reabre): eso se mantiene. Lo que no se acepta es firmar otra vez un flow cerrado
      // con un QA funcional ya aprobado, que un failed reabriría sin motivo.
      if (flow.status === 'merged' && flow.current_phase === 'done' && flow.functional_qa.verdict === 'passed') {
        return {
          ok: false,
          error: 'El flow ya está cerrado con el QA funcional aprobado: no se acepta otro. No se cambió el estado del flow.',
        };
      }

      // Todas las historias vivas tienen que estar mergeadas: el QA funcional prueba lo integrado.
      const stories = await store.listStoriesByFlow(flow.flow_id);
      const vivas = stories.filter((s) => s.status !== 'discarded');
      const pending = countPending(stories);
      if (pending > 0 || vivas.length === 0) {
        const faltan = vivas.filter((s) => s.status !== 'merged').map((s) => `${s.external_id} (${s.status})`);
        return {
          ok: false,
          error:
            vivas.length === 0
              ? 'El flow no tiene historias: no hay nada que probar de punta a punta.'
              : `El QA funcional necesita todas las historias vivas mergeadas; faltan ${pending}: ${faltan.join(', ')}. ` +
                'Terminá QA y review de esas historias (o descartalas con discard_story) y reintentá.',
        };
      }

      // Separación de funciones: quien implementó una historia del flow no firma, salvo firma propia.
      let selfSigned = false;
      const implementada = vivas.find((s) => s.assignee !== undefined && s.assignee === ctx.userId);
      if (implementada) {
        const decision = await selfSignoffPolicy(
          { ...(deps.adminStore ? { adminStore: deps.adminStore } : {}), ...(deps.logger ? { logger: deps.logger } : {}) },
          ctx,
          flow,
          implementada,
          'submit_flow_qa_results',
        );
        if (decision.self && !decision.allowed) return { ok: false, error: decision.error };
        selfSigned = decision.self;
      }

      // Casos: ids únicos, y evidencia verificable en todos, pasen o fallen.
      const seen = new Set<string>();
      for (const r of input.results) {
        if (seen.has(r.case_id)) return { ok: false, error: `Duplicate result for case_id "${r.case_id}".` };
        seen.add(r.case_id);
      }
      const allowlist = evidenceHostAllowlist();
      const problems: string[] = [];
      for (const r of input.results) {
        const raw = r.evidence_url?.trim();
        if (!raw) {
          problems.push(`${r.case_id}: falta evidence_url`);
          continue;
        }
        const p = evidenceProblem(raw, allowlist);
        if (p) problems.push(`${r.case_id}: ${p}`);
        for (const shot of r.screenshots ?? []) {
          const sp = shot.trim().startsWith('https://') ? evidenceProblem(shot.trim(), allowlist) : 'tiene que ser https';
          if (sp) problems.push(`${r.case_id}: ${shot}: ${sp}`);
        }
      }
      if (problems.length > 0) {
        return {
          ok: false,
          error:
            `Evidencia inválida — ${problems.join('; ')}. Todo caso necesita una evidence_url http(s) que apunte a un ` +
            'sistema real donde se pueda ver la corrida. Corregilo y reintentá submit_flow_qa_results.',
        };
      }

      // El denominador de criterios sale de las historias vivas del flow, no del agente.
      const total = vivas.reduce((n, s) => n + s.acceptance_criteria.length, 0);
      const anyFailed = input.results.some((r) => r.status === 'failed');
      const structural = validateQaEnvelope(input.envelope ?? null, { verdict: 'blocked', acceptance_criteria_total: total });
      if (!structural.ok) {
        return {
          ok: false,
          error:
            `El envelope de la corrida no es válido (${structural.issues.length} problema(s)): ` +
            `${structural.issues.map((i) => i.message).join('; ')}. No se escribió nada. ` +
            `Corregí el bloque y reintentá submit_flow_qa_results con ${QA_ENVELOPE_TEMPLATE}; ` +
            `el denominador es la suma de criterios de las historias vivas del flow (${total}).`,
          data: { envelope_issues: structural.issues },
          next_actions: ['submit_flow_qa_results'],
        };
      }
      const envelope = structural.envelope;
      const verdict: 'passed' | 'failed' =
        !anyFailed && envelope.test_exit_code === 0 && envelope.acceptance_criteria.covered === envelope.acceptance_criteria.total
          ? 'passed'
          : 'failed';

      // reopen: sólo con failed, con al menos una clave que sea de una historia del flow.
      const reopen = [...new Set((input.reopen ?? []).map((k) => k.trim()).filter((k) => k.length > 0))];
      if (verdict === 'passed' && reopen.length > 0) {
        return {
          ok: false,
          error: 'reopen sólo va con un QA funcional fallido; este pasó. Sacá reopen y reintentá submit_flow_qa_results.',
        };
      }
      if (verdict === 'failed') {
        const claves = [...new Set(vivas.map((s) => s.external_id))];
        if (reopen.length === 0) {
          return {
            ok: false,
            error:
              'Un QA funcional fallido tiene que nombrar al menos un ticket a reabrir en reopen ' +
              `(claves de este flow: ${claves.join(', ')}). No se escribió nada; reintentá submit_flow_qa_results con reopen.`,
          };
        }
        const ajenas = reopen.filter((k) => !claves.includes(k));
        if (ajenas.length > 0) {
          return {
            ok: false,
            error:
              `reopen nombra claves que no son de este flow: ${ajenas.join(', ')}. ` +
              `Claves del flow: ${claves.join(', ')}. No se escribió nada.`,
          };
        }
      }

      if (verdict === 'passed') {
        const sinRegistrar = await reopenPending(store, flow);
        if (sinRegistrar.length > 0) {
          return {
            ok: false,
            error:
              `El QA funcional anterior mandó reabrir ${sinRegistrar.join(', ')} y todavía no se volvió a registrar. ` +
              'Registralo con create_stories ({reopen_of}), terminá su QA y review, y recién ahí enviá el QA funcional.',
          };
        }
      }

      const at = new Date().toISOString();
      const eventPayload = {
        flow_id: flow.flow_id,
        verdict,
        case_count: input.results.length,
        failed_count: input.results.filter((r) => r.status === 'failed').length,
        results: input.results,
        envelope,
        ...(reopen.length > 0 ? { reopen } : {}),
        ...(selfSigned ? { self_signed: true } : {}),
        ...(input.environment ? { environment: input.environment } : {}),
        ...(input.module ? { module: input.module } : {}),
      };
      const bytes = Buffer.byteLength(JSON.stringify(eventPayload), 'utf8');
      if (bytes > MAX_QA_PAYLOAD_BYTES) {
        return {
          ok: false,
          error:
            `El payload del resultado pesa ${bytes} bytes y el máximo es ${MAX_QA_PAYLOAD_BYTES}. Acortá las "notes": ` +
            'apuntan a la evidencia, no la transcriben.',
        };
      }

      // --- Escrituras. La admisión ya pasó. ---
      const functional_qa = {
        required: flow.functional_qa?.required ?? false,
        verdict,
        envelope,
        ...(verdict === 'failed' ? { reopen } : {}),
        submitted_by: ctx.userId,
        at,
      };
      let current = await store.updateFlow(flow.flow_id, { functional_qa });
      await store.appendEvent({ flow_id: flow.flow_id, type: 'flow.qa.submitted', actor: ctx.userId, payload: eventPayload });
      functionalQaCounter.add(1, { verdict });

      // Comentario en el ticket ancla. El QA ya quedó registrado: un fallo no lo deshace.
      const qaComment = await commentFlowQa(deps, store, ctx, flow, {
        verdict,
        envelope,
        input,
        reopen,
        at,
        vivas,
      });

      if (verdict === 'failed') {
        const moved = await updateFlowUnlessAborted(
          store,
          current,
          { status: 'impl_in_review', current_phase: 'qa' },
          'submit_flow_qa_results',
        );
        if (!moved.ok) return { ok: false, error: moved.error };
        current = moved.flow;
        return {
          ok: true,
          data: { flow: current, verdict, reopen, envelope, qa_comment: qaComment },
          next_actions: reopen.map((k) => `create_stories({stories:[{reopen_of:"${k}", ...}]})`),
        };
      }

      const closure = await closeFlowIfSettled(store, current);
      return {
        ok: true,
        data: { flow: closure.flow, verdict, closed: closure.closed, envelope, qa_comment: qaComment },
        next_actions: closure.closed ? [] : ['get_flow_state'],
      };
    },
  };
}

async function commentFlowQa(
  deps: SubmitFlowQaDeps,
  store: FlowStore,
  ctx: TenantCtx,
  flow: Flow,
  p: {
    verdict: 'passed' | 'failed';
    envelope: { test_command: string; test_exit_code: number; acceptance_criteria: { covered: number; total: number } };
    input: SubmitFlowQaResultsInput;
    reopen: string[];
    at: string;
    vivas: Story[];
  },
): Promise<'posted' | 'retrying' | 'superseded' | 'skipped'> {
  const anchor = flow.spec_ref?.external_id;
  if (!deps.taskSystemProvider || !anchor) return 'skipped';
  const provider = deps.taskSystemProvider;
  try {
    const adapter = await taskSystemFor(provider, ctx, flow, anchor);
    if (!qaCommentEnabled(adapter)) return 'skipped';
    const annotation = renderQaComment({
      scope: 'flow',
      key: flow.flow_id,
      title: `${anchor} ${flow.title}`,
      verdict: p.verdict,
      environment: p.input.environment,
      module: p.input.module,
      envelope: p.envelope,
      signer: ctx.userId,
      at: p.at,
      reopen: p.reopen,
      results: p.input.results.map((r) => ({
        case_id: r.case_id,
        status: r.status,
        ...(r.evidence_url ? { evidence_url: r.evidence_url } : {}),
        ...(r.notes ? { notes: r.notes } : {}),
      })),
    });
    return await publishQaComment(
      { store, flowId: flow.flow_id, ctx, log: deps.logger },
      async () => adapter,
      { scope: 'flow', external_id: anchor, annotation },
    );
  } catch (err) {
    // No poder ni armar el adapter tampoco deshace el QA: se deja el evento y listo.
    await store.appendEvent({
      flow_id: flow.flow_id,
      type: 'qa.comment.failed',
      actor: 'sdlc-server',
      payload: { target: 'flow', external_id: anchor, attempts: 1, error: (err instanceof Error ? err.message : String(err)).slice(0, 300) },
    });
    return 'skipped';
  }
}
