import { z } from 'zod';
import { annotationMarker, type TenantCtx } from '@sdlc/adapters-contracts';
import type { FlowStore } from '../../state/index.js';
import { resolveStoryForCtx } from './flow-access.js';
import type { PullRequestProvider } from '../../adapters/pull-request-provider.js';
import { isNoOpPullRequestAdapter } from '../../adapters/pull-request-provider.js';
import { resolveStoryComponent } from './story-component.js';
import { assertRole } from './role-guard.js';
import { assertFlowNotAborted, updateFlowUnlessAborted } from './abort-flow.js';
// Los helpers viven en submit-review-outcome.ts, que es el gate principal que
// protegen; acá se reusan para que las dos mitades del review exijan lo mismo.
import { assertPrTargetsStoryRepo, declaredRepoForStory, recordedHeadSha } from './submit-review-outcome.js';
import { qaBinding, qaHeadMismatch } from './qa-head.js';
import { selfSignoffPolicy, type SelfSignoffDeps } from './self-signoff.js';
import type { IntegrationConfigStore } from '../../integrations/types.js';
import {
  AUDIT_MAX_COMMITS,
  auditPrCommits,
  formatBypassed,
  formatIgnored,
  formatUnrecorded,
  recordAuditUnrecorded,
  type AuditMode,
  type BypassedCommit,
  type IgnoredCommit,
  type UnrecordedCommit,
} from '../../gate/audit.js';
import type { GateStore } from '../../gate/types.js';
import {
  readInstructionFiles,
  resolveReviewLevel,
  reviewConfigOf,
  sha256Hex,
  type ReviewLogger,
} from '../../review/plan.js';

export const RequestCodeReviewInput = z.object({
  story_id: z.string().min(1),
  reviewer_ids: z.array(z.string().min(1)).min(1),
  message: z.string().optional(),
});
export type RequestCodeReviewInput = z.infer<typeof RequestCodeReviewInput>;

/**
 * Detecta si alguno de los `reviewer_ids` es el autor de la story.
 *
 * Limitación conocida y deliberada: `reviewer_ids` son logins de GitHub o GUIDs
 * de identidad de ADO, mientras que `story.assignee` y `ctx.userId` son ids
 * internos del server. No existe hoy un directorio que mapee un espacio de
 * nombres al otro, así que lo único que podemos afirmar con certeza es la
 * coincidencia literal (normalizada a minúsculas y sin espacios). Eso cubre el
 * caso real —el autor se agrega a sí mismo usando el id con el que opera— sin
 * fingir una verificación más fuerte de la que tenemos.
 *
 * Cuando exista el directorio de identidades, hay que resolver cada
 * `reviewer_id` a un user id interno antes de comparar y este helper pasa a ser
 * una comparación sólida en lugar de una defensiva.
 */
export function findAuthorAmongReviewers(
  reviewerIds: readonly string[],
  authorIds: readonly (string | undefined)[],
): string | undefined {
  const authors = new Set(
    authorIds.filter((id): id is string => !!id).map((id) => id.trim().toLowerCase()),
  );
  return reviewerIds.find((r) => authors.has(r.trim().toLowerCase()));
}

export function makeRequestCodeReviewTool(
  store: FlowStore,
  pullRequestProvider: PullRequestProvider,
  signoff: SelfSignoffDeps = {},
  integrations?: Pick<IntegrationConfigStore, 'getProcessConfig'>,
  logger?: ReviewLogger,
  /** Opcional: sin esto la auditoría de commits (`process.gate.audit`) no puede leer `gate_events`. */
  gate?: { store: GateStore },
) {
  return {
    name: 'request_code_review',
    description:
      'Requests a code review for a QA-passed story. Requires role qa or tech-lead and a configured ' +
      "pr_provider. Adds the specified reviewers to the PR identified by the story's pr_url, advances " +
      'the flow to the review phase, and emits review.requested. If the story assignee is among ' +
      'reviewer_ids and the workspace allows self sign-off, the assignee is not requested on the provider ' +
      'and the event records self_review:true; otherwise including the assignee is rejected.',
    inputSchema: RequestCodeReviewInput,
    handler: async (input: RequestCodeReviewInput, ctx: TenantCtx) => {
      const resolvedStory = await resolveStoryForCtx(store, ctx, input.story_id);
      if (!resolvedStory.ok) return { ok: false, error: resolvedStory.error };
      const { story, flow } = resolvedStory;

      // request_code_review es el paso que sigue a que QA apruebe, así que lo
      // pide quien firmó la QA (o el tech-lead). Los roles se evalúan contra el
      // workspace del flow. Guarda aplicada antes de cualquier side-effect.
      const roleDenied = assertRole(ctx, ['qa', 'tech-lead'], 'request_code_review', flow.project);
      if (roleDenied) {
        return {
          ok: false,
          error:
            `${roleDenied} Verificá tus roles con whoami y pedile a alguien con rol qa o tech-lead ` +
            'en ese workspace que ejecute request_code_review.',
        };
      }

      // Un flow abandonado no pide reviews. Ésta era **la** puerta de la
      // resurrección: la escritura de `status: impl_in_review` de más abajo no
      // miraba el status previo, así que un flow `aborted` con una story en
      // `qa_passed` volvía a `impl_in_review` en una llamada, y desde ahí
      // `submit_review_outcome` lo cerraba como `merged/done`. `closeFlowIfSettled`
      // sí chequeaba `aborted`, pero corría un paso después: la defensa estaba
      // puesta después del daño.
      const abortedDenied = assertFlowNotAborted(flow, 'request_code_review');
      if (abortedDenied) return { ok: false, error: abortedDenied };

      if (story.status !== 'qa_passed') {
        return {
          ok: false,
          error:
            `Can only request review for a qa_passed story (current status=${story.status}). ` +
            'Cerrá la QA con submit_qa_results({verdict:"passed"}) antes de pedir el review.',
        };
      }
      if (!story.pr_url) {
        return {
          ok: false,
          error:
            'story has no pr_url; call report_progress({status:"in_review", pr_url}) first',
        };
      }

      // ¿El autor está entre los reviewers? Antes era un rechazo fijo; ahora lo
      // decide la política de firma propia del workspace (épica #20).
      //
      // Dos casos, porque `findAuthorAmongReviewers` compara contra dos ids:
      //  - Un reviewer coincide con el assignee: es un review propio. La política
      //    se evalúa **por el autor** (no por quien llama), porque lo que se decide
      //    es si el autor va a poder firmar su propio review: si después
      //    submit_review_outcome lo va a aceptar, rechazarlo acá sería incoherente,
      //    y si lo va a rechazar, conviene cortar ahora antes de mover el flow.
      //  - Un reviewer coincide sólo con quien llama, que no es el assignee: no es
      //    el autor, así que no es firma propia y queda el rechazo de siempre.
      const authorAsReviewer = story.assignee
        ? findAuthorAmongReviewers(input.reviewer_ids, [story.assignee])
        : undefined;
      let selfReview = false;
      if (authorAsReviewer && story.assignee) {
        const decision = await selfSignoffPolicy(
          signoff,
          { ...ctx, userId: story.assignee },
          flow,
          story,
          'request_code_review',
        );
        if (decision.self && !decision.allowed) {
          return {
            ok: false,
            error:
              `request_code_review: reviewer_ids incluye a "${authorAsReviewer}", el autor de la story. ` +
              `${decision.error} Volvé a llamar request_code_review con reviewer_ids de otras personas.`,
          };
        }
        selfReview = true;
      } else {
        const callerAsReviewer = findAuthorAmongReviewers(input.reviewer_ids, [ctx.userId]);
        if (callerAsReviewer) {
          return {
            ok: false,
            error:
              `reviewer_ids incluye a "${callerAsReviewer}", que es quien pide el review de la story ` +
              `${story.story_id}: nadie puede revisar su propio cambio. Volvé a llamar request_code_review ` +
              'con reviewer_ids de otras personas.',
          };
        }
      }

      // For multi-repo flows, resolve the PR provider for the integration
      // project of the story's target component (falls back to flow.project).
      const resolved = resolveStoryComponent(flow, story);
      if (!resolved.ok) return { ok: false, error: resolved.error };
      const repoProject = resolved.component?.repo_project;
      const integrationProject = repoProject ?? flow.project;

      let prAdapter;
      try {
        prAdapter = await pullRequestProvider.resolve(ctx, flow, repoProject ? { project: repoProject } : undefined);
      } catch (err) {
        return {
          ok: false,
          error:
            `Failed to resolve PR provider: ${err instanceof Error ? err.message : String(err)}. ` +
            `Configurá pr_provider (github | azure-devops-repos) en tenant_integrations para el proyecto "${integrationProject}" ` +
            'y volvé a llamar request_code_review.',
        };
      }

      // Mismo criterio que submit_adr con el doc store: el no-op acepta
      // cualquier URL y no crea ni valida nada, así que dejaría la story en
      // review contra un PR fantasma.
      if (isNoOpPullRequestAdapter(prAdapter)) {
        return {
          ok: false,
          error:
            `No hay pr_provider configurado para el proyecto "${integrationProject}": el adapter no-op acepta ` +
            'cualquier pr_url y pondría el flow en review sobre un PR inexistente. Configurá pr_provider ' +
            '(github | azure-devops-repos) en tenant_integrations para ese proyecto y volvé a llamar request_code_review.',
        };
      }

      let prRef;
      try {
        prRef = prAdapter.parsePrUrl(story.pr_url);
      } catch (err) {
        return {
          ok: false,
          error:
            `Invalid PR URL: ${err instanceof Error ? err.message : String(err)}. ` +
            'Corregí el pr_url con report_progress({status:"in_review", pr_url}) y volvé a llamar request_code_review.',
        };
      }

      // Mismo chequeo que submit_review_outcome, un paso antes: pedir el review
      // ya es un side-effect sobre el repo del PR (agrega reviewers, y con
      // `message` postea un comentario), así que el PR de un repo ajeno se
      // rechaza acá y no llega a emitir el `review.requested` que habilita la firma.
      const repoDenied = assertPrTargetsStoryRepo(
        prAdapter.kind,
        prRef,
        declaredRepoForStory(flow, story, resolved.component),
        'request_code_review',
      );
      if (repoDenied) return { ok: false, error: repoDenied };

      // El PR se pide una sola vez: de acá salen el sha que QA aprobó y la base de las instrucciones.
      // Sin sha no se firma después del merge (#242) y sin base no hay instrucciones: best-effort.
      const previousEvents = await store.listEvents(flow.flow_id);
      let headSha: string | undefined;
      let baseSha: string | undefined;
      let baseRef: string | undefined;
      let pr: Awaited<ReturnType<typeof prAdapter.getPullRequest>> | undefined;
      try {
        pr = await prAdapter.getPullRequest(prRef, ctx);
        headSha = pr.head_sha;
        baseSha = pr.base_sha;
        baseRef = pr.base_ref;
      } catch (err) {
        // se avisa abajo si hacía falta la base
        logger?.warn?.(
          { story_id: story.story_id, pr_url: story.pr_url, err: err instanceof Error ? err.message : String(err) },
          'request_code_review: no se pudo leer el PR; se sigue sin head_sha ni base',
        );
      }

      // Un PR mergeado con head_sha ya registrado no se vuelve a pedir: pisaría el sha que
      // QA aprobó (#475). Sin head_sha registrado sigue aceptándose: es el camino de destrabe
      // de las historias anteriores a #242 (docs/runbook-review.md).
      const recorded = recordedHeadSha(previousEvents, story.story_id, story.pr_url);
      // Si no se pudo leer el PR no se sabe si está mergeado: con un sha registrado no se emite
      // un review.requested nuevo (perdería el sha que aprobó QA o pisaría el registrado).
      if (!pr && recorded) {
        return {
          ok: false,
          error:
            `No se pudo leer el PR ${story.pr_url} y la historia ya tiene registrado el head_sha ${recorded}: ` +
            'no se puede confirmar que el PR siga abierto, y un pedido nuevo podría pisar ese sha. ' +
            'Reintentá request_code_review en unos minutos.',
        };
      }
      if (pr?.merged === true && recorded) {
        return {
          ok: false,
          error:
            `El PR ${story.pr_url} ya está mergeado y la historia tiene registrado el head_sha ${recorded} ` +
            'de un review.requested anterior: pedir el review de nuevo lo pisaría. No hace falta pedirlo otra vez: ' +
            'llamá submit_review_outcome({outcome:"approved"}), que acepta el PR mergeado si su head es el registrado.',
        };
      }

      // El QA quedó atado al head que probó (#518): si el PR cambió después, hace falta un QA nuevo.
      // Un QA sin head_sha no ata nada: sigue como antes (camino de destrabe del runbook).
      const qaSha = qaBinding(previousEvents, story.story_id);
      if (qaSha) {
        if (!pr) {
          return {
            ok: false,
            error:
              `No se pudo leer el PR ${story.pr_url} y el QA registró el head ${qaSha.head_sha}: no se puede confirmar ` +
              'que el código siga siendo el que probó QA. Reintentá request_code_review en unos minutos.',
          };
        }
        const mismatch = qaHeadMismatch(qaSha, headSha, story.pr_url, 'review');
        if (mismatch) return { ok: false, error: mismatch };
      }

      // Nivel, ronda e instrucciones de la base: los resuelve el server, el agente no los elige.
      // Con review.enabled en false no se lee nada del repo y el review sigue como siempre.
      const processConfig = await integrations?.getProcessConfig(ctx.tenantId, flow.project);
      const reviewConfig = reviewConfigOf(processConfig);
      const level = resolveReviewLevel(reviewConfig, prAdapter.kind, prRef);
      const round =
        previousEvents.filter((e) => e.type === 'review.requested' && e.payload['story_id'] === story.story_id)
          .length + 1;
      const warnings: string[] = [];
      let instructionsRef: string | undefined;
      let instructions: { path: string; sha256: string }[] = [];
      if (reviewConfig.enabled) {
        const gitRef = baseSha ?? baseRef;
        if (!gitRef) {
          warnings.push('el provider no informó base_sha ni base_ref: no se leyeron las instrucciones del review');
        } else {
          if (!baseSha) {
            instructionsRef = `branch:${gitRef}`;
            warnings.push(
              `el provider no informó base_sha: las instrucciones se leyeron de la branch ${gitRef} y pueden no ser las de la base del PR`,
            );
          } else {
            instructionsRef = baseSha;
          }
          const read = await readInstructionFiles(prAdapter, prRef, gitRef, ctx, {
            logger,
            storyId: story.story_id,
          });
          warnings.push(...read.warnings);
          instructions = read.files.map((f) => ({ path: f.path, sha256: sha256Hex(f.content) }));
        }
      }

      // Auditoría de commits (RFC gate-valida-desde-git, capa 3): antes de tocar el PR, así un rechazo
      // en enforce no deja reviewers pedidos. En `off` no se llama al provider.
      const auditMode: 'off' | AuditMode = processConfig?.gate?.audit ?? 'off';
      let audit:
        | {
            mode: AuditMode;
            unrecorded: UnrecordedCommit[];
            ignored: IgnoredCommit[];
            bypassed: BypassedCommit[];
            truncated: boolean;
            checked: number;
          }
        | undefined;
      // Ronda ok tras una ronda con avisos: el comentario viejo del PR se actualiza.
      let auditOkIgnored: IgnoredCommit[] | undefined;
      let auditPartial = false;
      // Lista del último aviso: una ronda parcial no la pierde.
      let previousUnrecorded: UnrecordedCommit[] = [];
      let roundBypassed: BypassedCommit[] = [];
      if (auditMode !== 'off') {
        const failAudit = (why: string) => ({
          ok: false as const,
          error:
            `Auditoría de commits (process.gate.audit=enforce): ${why} No se puede dar el review por bueno sin ` +
            'auditar todos los commits del PR. Resolvelo y volvé a llamar request_code_review; si hace falta ' +
            'seguir sin auditar, pedile a una persona que ponga process.gate.audit en warn u off para el workspace.',
        });
        let result: Awaited<ReturnType<typeof auditPrCommits>> | undefined;
        if (!gate?.store) {
          // Sin gate_events no hay contra qué comparar: en enforce no se da el ok a ciegas.
          if (auditMode === 'enforce')
            return failAudit('el server no tiene el gate habilitado (GATE_API_ENABLED), así que no hay commits registrados contra los cuales comparar.');
          warnings.push('la auditoría de commits no corrió: el server no tiene el gate habilitado');
        } else {
          try {
            result = await auditPrCommits(
              { gateStore: gate.store, adapter: prAdapter },
              ctx,
              { workspace: flow.project, story_id: story.story_id },
              prRef,
              processConfig?.gate?.audit_ignore_committers ?? [],
            );
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            logger?.warn?.(
              { evt: 'gate.audit', story_id: story.story_id, pr_url: story.pr_url, mode: auditMode, err: detail },
              'gate.audit: no se pudo auditar',
            );
            // Falla cerrado en enforce: un error del provider no puede convertirse en un ok.
            if (auditMode === 'enforce') return failAudit(`falló la lectura de los commits del PR (${detail}).`);
            warnings.push(`la auditoría de commits no corrió: ${detail}`);
          }
        }
        if (result) {
          const unrecorded = result.unrecorded;
          logger?.info(
            {
              evt: 'gate.audit',
              story_id: story.story_id,
              pr_url: story.pr_url,
              unrecorded_count: unrecorded.length,
              mode: auditMode,
              truncated: result.truncated,
            },
            'gate.audit',
          );
          if (unrecorded.length > 0) {
            try {
              await recordAuditUnrecorded(gate!.store, ctx, {
                workspace: flow.project,
                repo: declaredRepoForStory(flow, story, resolved.component) ?? story.pr_url,
                story_id: story.story_id,
                pr_url: story.pr_url,
                mode: auditMode,
                unrecorded,
              });
            } catch (err) {
              const detail = err instanceof Error ? err.message : String(err);
              if (auditMode === 'enforce') return failAudit(`no se pudo registrar el resultado (${detail}).`);
              warnings.push(`no se pudo registrar audit.unrecorded: ${detail}`);
            }
          }
          if (auditMode === 'enforce' && unrecorded.length > 0) {
            return {
              ok: false,
              error:
                `Auditoría de commits (process.gate.audit=enforce): ${unrecorded.length} commit(s) del PR no pasaron ` +
                `por el hook de git del gate (sin ref.allowed de la historia ${story.story_id}):\n` +
                `${formatUnrecorded(unrecorded)}\n` +
                'Próximo paso: rehacé esos cambios desde una sesión con lease (claim_story y el hook de git instalado en el worktree), ' +
                'o pedile a una persona el bypass desde su terminal; después volvé a llamar request_code_review.',
            };
          }
          if (result.truncated) {
            if (auditMode === 'enforce') {
              return failAudit(
                `el PR tiene más de ${AUDIT_MAX_COMMITS} commits y la auditoría sólo cubriría los primeros ${AUDIT_MAX_COMMITS}.`,
              );
            }
            warnings.push(
              `el PR tiene más de ${AUDIT_MAX_COMMITS} commits: la auditoría sólo cubrió los primeros ${AUDIT_MAX_COMMITS}`,
            );
          }
          if (unrecorded.length > 0 || result.truncated || result.bypassed.length > 0) {
            audit = {
              mode: auditMode,
              unrecorded,
              ignored: result.ignored,
              bypassed: result.bypassed,
              truncated: result.truncated,
              checked: result.checked,
            };
          }
          const noticed = previousEvents.filter(
            (e) =>
              e.type === 'review.requested' &&
              e.payload['story_id'] === story.story_id &&
              e.payload['pr_url'] === story.pr_url &&
              ((e.payload['audit'] as { unrecorded?: unknown[] } | undefined)?.unrecorded?.length ?? 0) > 0,
          );
          const hadNotice = noticed.length > 0;
          if (hadNotice) {
            previousUnrecorded =
              (noticed[noticed.length - 1]!.payload['audit'] as { unrecorded: UnrecordedCommit[] }).unrecorded;
          }
          if (unrecorded.length === 0 && hadNotice) {
            // Con más commits que el tope sólo se auditaron los primeros: no se puede decir que ya no hay sin registrar.
            if (result.truncated) auditPartial = true;
            else auditOkIgnored = result.ignored;
          }
          roundBypassed = result.bypassed;
        }
        if (audit && audit.unrecorded.length > 0) {
          warnings.push(`auditoría (warn): ${audit.unrecorded.length} commit(s) del PR sin ref.allowed`);
        }
        if (audit && audit.bypassed.length > 0) {
          warnings.push(`auditoría: ${audit.bypassed.length} commit(s) del PR registrados sólo bajo bypass`);
        }
      }

      // Al autor no se le pide review en el provider: GitHub responde 422 si le
      // pedís review al autor del PR. A los demás reviewers sí. Si el autor es el
      // único, no hay nada que pedir y el pedido queda sólo en el evento.
      const reviewersToRequest = selfReview
        ? input.reviewer_ids.filter((r) => !findAuthorAmongReviewers([r], [story.assignee]))
        : input.reviewer_ids;
      try {
        if (reviewersToRequest.length > 0) {
          await prAdapter.requestReview(
            {
              pr_ref: prRef,
              reviewer_ids: reviewersToRequest,
              ...(input.message !== undefined ? { message: input.message } : {}),
            },
            ctx,
          );
        }
      } catch (err) {
        return {
          ok: false,
          error:
            `PR provider error during requestReview: ${err instanceof Error ? err.message : String(err)}. ` +
            'El flow no avanzó: resolvé el error del proveedor y volvé a llamar request_code_review.',
        };
      }

      // Auditoría: la lista (o, si una ronda anterior avisó y esta da ok, el "ya no hay") queda también en el
      // PR, idempotente por marcador. Best-effort: el review ya se pidió y el evento lleva la misma lista.
      const noticeBody = (text: string, ignored: readonly IgnoredCommit[]) =>
        `${annotationMarker(`audit:${story.story_id}`)}\n${text}` +
        (roundBypassed.length > 0
          ? `\n\nCommits registrados sólo bajo bypass (cuentan como registrados; los pidió una persona, conviene revisarlos):\n${formatBypassed(roundBypassed)}`
          : '') +
        (ignored.length > 0 ? `\n\nCommits ignorados por audit_ignore_committers:\n${formatIgnored(ignored)}` : '');
      let noticeText: string | undefined;
      if (audit && audit.unrecorded.length > 0) {
        noticeText = noticeBody(
          `**Auditoría de commits (aviso)**: ${audit.unrecorded.length} commit(s) de este PR no pasaron por el ` +
            `hook de git del gate (sin \`ref.allowed\` de la historia ${story.story_id}):\n\n` +
            `${formatUnrecorded(audit.unrecorded)}\n\n` +
            'El review sigue, pero conviene revisar esos commits con cuidado.',
          audit.ignored,
        );
      } else if (auditPartial) {
        noticeText = noticeBody(
          `**Auditoría de commits (parcial)**: el PR tiene más de ${AUDIT_MAX_COMMITS} commits y esta ronda sólo ` +
            'auditó los primeros; no se puede dar por resuelto el aviso anterior.' +
            (previousUnrecorded.length > 0
              ? `\n\nCommits sin registrar del aviso anterior:\n${formatUnrecorded(previousUnrecorded)}`
              : ''),
          [],
        );
      } else if (auditOkIgnored) {
        noticeText = noticeBody(
          '**Auditoría de commits (resuelto)**: en esta ronda ya no hay commits del PR sin registrar.',
          auditOkIgnored,
        );
      } else if (roundBypassed.length > 0) {
        noticeText = noticeBody('**Auditoría de commits (informativo)**: hay commits registrados sólo bajo bypass.', []);
      }
      if (noticeText) {
        try {
          await prAdapter.annotate(prRef, { labels: [], body: noticeText }, ctx);
        } catch (err) {
          warnings.push(
            `no se pudo dejar el comentario de la auditoría en el PR: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      // Por el chokepoint: la guarda de arriba corrió antes de tocar el PR, pero
      // entre ella y esta línea se agregaron los reviewers, y el flow pudo haberse
      // abortado en esa ventana. Un status que no se pisa sin mirarlo es lo que
      // hace que `aborted` sea terminal de verdad.
      const written = await updateFlowUnlessAborted(
        store,
        flow,
        { current_phase: 'review', status: 'impl_in_review' },
        'request_code_review',
      );
      if (!written.ok) return { ok: false, error: written.error };
      const updatedFlow = written.flow;

      await store.appendEvent({
        flow_id: flow.flow_id,
        type: 'review.requested',
        actor: ctx.userId,
        payload: {
          story_id: story.story_id,
          pr_url: story.pr_url,
          reviewer_ids: input.reviewer_ids,
          // El autor está entre los reviewers y la política lo permitió: no se le
          // pidió review en el provider y la firma va a ser propia.
          self_review: selfReview,
          ...((headSha ?? recorded) ? { head_sha: headSha ?? recorded } : {}),
          round,
          level,
          ...(baseSha ? { base_sha: baseSha } : {}),
          ...(instructionsRef ? { instructions_ref: instructionsRef } : {}),
          instructions,
          ...(audit ? { audit } : {}),
        },
      });

      return {
        ok: true,
        data: {
          story,
          flow: updatedFlow,
          round,
          level,
          ...(audit ? { audit } : {}),
          ...(warnings.length > 0 ? { warnings } : {}),
        },
        next_actions: ['submit_review_outcome'],
      };
    },
  };
}
