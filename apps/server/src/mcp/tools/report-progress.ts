import { z } from 'zod';
import { canonicalPrUrl } from './qa-head.js';
import { transitionIfSupported, type CapabilityLogger } from './task-system-capabilities.js';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { TaskSystemProvider } from '../../adapters/task-system-provider.js';
import type { Flow, Story, StoryStatus } from '@sdlc/core';
import type { PullRequestProvider } from '../../adapters/pull-request-provider.js';
import { isNoOpPullRequestAdapter } from '../../adapters/pull-request-provider.js';
import { resolveStoryComponent } from './story-component.js';
import type { FlowStore } from '../../state/index.js';
import { resolveStoryForCtx } from './flow-access.js';
import { assertRole } from './role-guard.js';
import { assertFlowNotAborted } from './abort-flow.js';
import { canTransition } from '../../stories/index.js';
import { taskSystemFor } from '../../adapters/task-system-provider.js';

export const ReportProgressInput = z.object({
  story_id: z.string().min(1),
  status: z.enum(['in_progress', 'in_review']),
  pr_url: z.string().url().optional(),
  notes: z.string().optional(),
});
export type ReportProgressInput = z.infer<typeof ReportProgressInput>;

/** ¿El workspace tiene un pr_provider real (no el no-op) para el repo de la story? Sin provider, o si no resuelve, no. */
async function hasRealPrProvider(
  provider: PullRequestProvider | undefined,
  ctx: TenantCtx,
  flow: Flow,
  story: Story,
): Promise<boolean> {
  if (!provider) return false;
  try {
    const component = resolveStoryComponent(flow, story);
    const repoProject = component.ok ? component.component?.repo_project : undefined;
    const adapter = await provider.resolve(ctx, flow, repoProject ? { project: repoProject } : undefined);
    return !isNoOpPullRequestAdapter(adapter);
  } catch {
    return false;
  }
}

export function makeReportProgressTool(
  store: FlowStore,
  taskSystemProvider: TaskSystemProvider,
  logger?: CapabilityLogger,
  pullRequestProvider?: PullRequestProvider,
) {
  return {
    name: 'report_progress',
    description:
      'Reports developer progress on a claimed story. status="in_progress" while coding; status="in_review" when the PR is open (pr_url required). Transitions the work item accordingly.',
    inputSchema: ReportProgressInput,
    handler: async (input: ReportProgressInput, ctx: TenantCtx) => {
      const resolved = await resolveStoryForCtx(store, ctx, input.story_id);
      if (!resolved.ok) return { ok: false, error: resolved.error };
      const { story, flow } = resolved;

      // Guarda de rol antes de cualquier side-effect. Igual que en `claim_story`, el
      // chequeo de identidad de abajo ata al actor a la story pero no verifica que
      // tenga el rol que implementa. `developer` solo, por el mismo motivo: acá se
      // setea el `pr_url`, y quien declara el PR no puede ser el mismo rol que
      // después firma la QA o el review.
      // Mismo criterio que `claim_story`: la salida es el rol, y el mensaje nombra
      // dónde se asigna y que hace falta re-loguearse, igual que
      // `assertWorkspaceAccess` con la membresía.
      const roleDenied = assertRole(ctx, ['developer'], 'report_progress', flow.project);
      if (roleDenied) {
        return {
          ok: false,
          error:
            `${roleDenied} Verificá tus roles con whoami. El progreso de una story lo reporta quien la ` +
            `implementa, así que necesitás el rol developer en el workspace "${flow.project}" — incluso si ` +
            'sos tech-lead: acá se declara el pr_url, y quien declara el PR no puede ser el mismo rol que ' +
            'después firma la QA o el review. Pedí a un admin que te asigne el rol developer en ese ' +
            'workspace desde el panel admin (Workspaces → miembros) y volvé a loguearte para que el token ' +
            'traiga el rol nuevo.',
        };
      }

      // Un flow abandonado no avanza stories.
      const abortedDenied = assertFlowNotAborted(flow, 'report_progress');
      if (abortedDenied) return { ok: false, error: abortedDenied };

      if (story.assignee !== ctx.userId) {
        return {
          ok: false,
          error: `Only the assignee can report progress (assignee=${story.assignee ?? 'unset'})`,
        };
      }
      if (input.status === 'in_review' && !input.pr_url) {
        return { ok: false, error: 'pr_url is required when status=in_review' };
      }
      // El pr_url se guarda en forma canónica (sin /files, query ni fragmento): el QA se ata al PR y
      // la comparación no puede depender de cómo se escribió la URL (#518).
      // Si no se puede parsear sólo se rechaza con un pr_provider real configurado (el único caso en
      // que el vínculo importa); sin provider se guarda tal cual, como antes.
      let prUrl = input.pr_url;
      if (prUrl) {
        const canonical = canonicalPrUrl(prUrl);
        if (canonical) prUrl = canonical;
        else if (await hasRealPrProvider(pullRequestProvider, ctx, flow, story)) {
          return {
            ok: false,
            error:
              `pr_url no se reconoce como un PR de GitHub (https://github.com/<owner>/<repo>/pull/<n>) ni de ` +
              `Azure DevOps (https://dev.azure.com/<org>/<project>/_git/<repo>/pullrequest/<id>): ${input.pr_url}. ` +
              'Corregilo y volvé a llamar report_progress.',
          };
        }
      }
      const target: StoryStatus = input.status;
      // in_review → in_progress existe en la tabla sólo para el re-claim (claim_story, con lease nuevo).
      if (!canTransition(story.status, target) || (story.status === 'in_review' && target === 'in_progress')) {
        return { ok: false, error: `invalid transition ${story.status}→${target}` };
      }

      const adoStatus = target === 'in_review' ? 'Resolved' : 'Active';
      const taskSystem = await taskSystemFor(taskSystemProvider, ctx, flow, story.external_id);
      await transitionIfSupported(taskSystem, story.external_id, adoStatus, ctx, 'report_progress', flow, logger);

      const updated = await store.updateStory(story.story_id, {
        status: target,
        ...(prUrl ? { pr_url: prUrl } : {}),
      });
      await store.appendEvent({
        flow_id: flow.flow_id,
        type: 'progress.reported',
        actor: ctx.userId,
        payload: {
          story_id: story.story_id,
          status: target,
          pr_url: prUrl ?? null,
          notes: input.notes ?? null,
        },
      });

      return {
        ok: true,
        data: { story: updated },
        next_actions:
          target === 'in_review'
            ? ['get_implementation_context (QA side)', 'generate_qa_plan']
            : ['report_progress({status:"in_review", pr_url})'],
      };
    },
  };
}
