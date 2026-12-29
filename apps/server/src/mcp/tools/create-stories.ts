import { z } from 'zod';
import { StoryInput } from '@sdlc/core';
import type { ExternalRef, TenantCtx } from '@sdlc/adapters-contracts';
import type { TaskSystemProvider } from '../../adapters/task-system-provider.js';
import type { FlowStore } from '../../state/index.js';
import { resolveFlowForCtx } from './flow-access.js';
import { assertRole } from './role-guard.js';
import { assertFlowNotAborted } from './abort-flow.js';
import { isLocalId } from '../../integrations/creation.js';
import { crearStories } from './backlog-core.js';
import { reopenPending } from './flow-closure.js';
import { APPROVALS_OFF, backlogGuard, missingApproval, type ApprovalPolicy } from '../../approvals/policy.js';
import { acceptanceCriteriaSinContenido } from '../../validation/acceptance-criteria.js';
// El texto de "declará el repo en el RFC" vive junto al gate que lo exige, para
// que las dos mitades del chequeo nombren la misma salida ejecutable.
import { DECLARA_EL_REPO } from './submit-review-outcome.js';
import type { IntegrationConfigStore } from '../../integrations/types.js';
import { approvedShaOf } from '../../shaping/ticket-draft.js';
import type { TicketCheck } from '../../shaping/ticket-verify.js';
import { readAndVerify, registrarStoriesExternas } from './external-registration.js';
import type { RoleId } from '@sdlc/core';

/**
 * `reopen_of` es la clave de un ticket de este flow que el último QA funcional falló y mandó
 * reabrir: la historia se vuelve a registrar con la misma clave y el sufijo `~2` (`~3`, ...).
 */
const StoryInputConReapertura = StoryInput.extend({
  reopen_of: z
    .string()
    .min(1)
    .optional()
    .describe('Clave del ticket que el QA funcional fallido mandó reabrir (re-registro con sufijo ~N).'),
});

export const CreateStoriesInput = z.object({
  flow_id: z.string().min(1),
  /** Por defecto, la épica del flow (con `creation: external`, la que se registró o el ancla). */
  epic_id: z.string().min(1).optional(),
  /** Con `creation: external`, cada historia trae `external_ref`: la clave del ticket que ya existe. */
  stories: z.array(StoryInputConReapertura).min(1).optional(),
  /** Flow ticket: registra las historias del borrador aprobado tal cual (sin pasar `stories`). */
  from_draft: z.boolean().optional(),
});
export type CreateStoriesInput = z.infer<typeof CreateStoriesInput>;

export function makeCreateStoriesTool(
  store: FlowStore,
  taskSystemProvider: TaskSystemProvider,
  approvals: ApprovalPolicy = APPROVALS_OFF,
  integrations?: IntegrationConfigStore,
) {
  return {
    name: 'create_stories',
    description:
      'Creates user stories under the epic in the external task system and links them to the epic (stories of a repo without tickets, process.creation `none`, get a `local-` id and are only stored). Requires create_epic to have run (flow.epic_external_id present) and, if the workspace requires phase approval, a current approval of the RFC. With `creation: external` the stories are not created: each carries `external_ref` (or the ticket flow passes `from_draft`), the tickets are read in one batch and verified all-or-nothing (project, parent or link, Component, approved content, key not taken) and nothing is written to the task system. With backlog approval on, only the stories of the approved backlog draft can be created (compared canonically: whitespace and key order do not count), and each story records who confirmed its criteria and when.',
    inputSchema: CreateStoriesInput,
    handler: async (input: CreateStoriesInput, ctx: TenantCtx) => {
      const resolved = await resolveFlowForCtx(store, ctx, input.flow_id);
      if (!resolved.ok) return { ok: false, error: resolved.error };
      const flow = resolved.flow;

      // Guarda de rol antes de cualquier side-effect, y el orden importa: el loop de
      // abajo llama `createStory` + `linkChildToParent` contra el sistema externo de
      // tareas, una story por vuelta y sin rollback. Un rechazo tardío dejaría un
      // backlog a medio crear.
      //
      // El catálogo le asigna `shaping` a `pmo`; `tech-lead` como break-glass. Es
      // además la mitad temprana del gate de repo: acá se copia el `target_repo` de
      // cada story desde el registro de componentes del RFC, así que el rol que
      // crea stories no debería ser el mismo que después abre el PR.
      // En un flow ticket también lo llama el product-manager: no escribe en Jira, sólo registra
      // lo que confirmó.
      const allowed: RoleId[] = flow.origin === 'ticket' ? ['pmo', 'tech-lead', 'product-manager'] : ['pmo', 'tech-lead'];
      const roleDenied = assertRole(ctx, allowed, 'create_stories', flow.project);
      if (roleDenied) {
        return {
          ok: false,
          error:
            `${roleDenied} Verificá tus roles con whoami y pedile a alguien con rol ${allowed.join(' o ')} en ` +
            'ese workspace que ejecute create_stories. No se creó ninguna story.',
        };
      }

      // Un flow abandonado no acepta backlog nuevo. `create_stories` sólo miraba
      // `epic_external_id`, así que sin esto seguía creando stories sobre un flow
      // abortado.
      const abortedDenied = assertFlowNotAborted(flow, 'create_stories');
      if (abortedDenied) return { ok: false, error: abortedDenied };

      // Un flow cerrado no acepta backlog nuevo: quedaría con trabajo pendiente después de darse
      // por terminado. Los re-registros `reopen_of` de un QA funcional fallido no chocan con esto:
      // ese veredicto devuelve el flow a `impl_in_review` antes de pedir la reapertura.
      if (flow.status === 'merged') {
        return {
          ok: false,
          error:
            `create_stories: el flow "${flow.flow_id}" ya cerró (status "merged") y no acepta historias nuevas. ` +
            'No se creó ninguna story. El trabajo nuevo va en un flow nuevo: abrilo con start_flow.',
          next_actions: ['start_flow'],
        };
      }

      if (!flow.epic_external_id) {
        return { ok: false, error: 'Cannot create stories: no epic exists yet. Call create_epic first.' };
      }
      // La épica pudo crearse antes de prender la exigencia: se vuelve a mirar acá,
      // antes del loop que escribe en el sistema de tareas.
      // Un flow del track liviano (armado con submit_change_note: tiene nota y no tiene RFC) no
      // tiene RFC ni borrador de backlog que aprobar: la nota es su único documento.
      const liviano = flow.change_note_ref !== undefined && flow.rfc_ref === undefined;
      if (approvals.required(flow.project) && flow.origin !== 'ticket' && !liviano) {
        const sinRfc = await missingApproval(store, flow, 'rfc', 'create_stories', approvals.metrics);
        if (sinRfc) {
          return { ok: false, error: `No se creó ninguna story. ${sinRfc}`, next_actions: ['get_flow_state'] };
        }
      }
      if (input.epic_id !== undefined && input.epic_id !== flow.epic_external_id) {
        return {
          ok: false,
          error: `epic_id "${input.epic_id}" does not match this flow's epic "${flow.epic_external_id}".`,
        };
      }

      const external = flow.creation === 'external';
      if (input.from_draft && flow.origin !== 'ticket') {
        return { ok: false, error: 'from_draft sólo vale en un flow con origen ticket: acá pasá "stories" con su external_ref. No se creó ninguna story.' };
      }
      if (input.from_draft && input.stories) {
        return { ok: false, error: 'Pasá "from_draft" o "stories", no los dos. No se creó ninguna story.' };
      }
      if (input.from_draft && !flow.backlog_draft) {
        return { ok: false, error: 'from_draft: el flow no tiene borrador de backlog. No se creó ninguna story.' };
      }
      const pedidas: Array<z.infer<typeof StoryInputConReapertura>> | undefined = input.from_draft ? flow.backlog_draft!.stories : input.stories;
      if (!pedidas) {
        return { ok: false, error: 'Pasá "stories" (o "from_draft" en un flow ticket). No se creó ninguna story.' };
      }
      const epicId = flow.epic_external_id;
      if (external) {
        const sinClave = pedidas.filter((st) => !st.external_ref);
        if (sinClave.length > 0) {
          return {
            ok: false,
            error:
              `creation: external: falta external_ref (la clave del ticket que ya existe) en ${sinClave.map((st) => `"${st.title}"`).join(', ')}. ` +
              'No se creó ninguna story.',
          };
        }
      } else if (input.from_draft || pedidas.some((st) => st.external_ref)) {
        return {
          ok: false,
          error: 'Este flow crea las tareas con sdlc-mcp (creation: managed): no admite external_ref ni from_draft. No se creó ninguna story.',
        };
      }
      // Resolve each story's target component from the flow's registry.
      // 1 story = 1 repo = 1 PR. When a flow has exactly one component (the
      // common single-repo case, incl. the one synthesized from existing_repo),
      // stories that omit `component` default to it.
      // Piso de los criterios de aceptación, antes de crear nada: un criterio vacío
      // entra igual en el denominador de la cobertura de QA.
      for (const story of pedidas) {
        const sinContenido = acceptanceCriteriaSinContenido(story.acceptance_criteria, story.title);
        if (sinContenido) return { ok: false, error: `${sinContenido} No se creó ninguna story.` };
      }

      const components = flow.components ?? [];
      const byName = new Map(components.map((c) => [c.name, c]));
      const soleComponent = components.length === 1 ? components[0] : undefined;
      for (const story of pedidas) {
        if (story.component && !byName.has(story.component)) {
          return {
            ok: false,
            error: `Story "${story.title}" references unknown component "${story.component}". Declared components: ${
              components.length > 0 ? components.map((c) => c.name).join(', ') : '(none)'
            }.`,
          };
        }
        if (!story.component && components.length > 1) {
          return {
            ok: false,
            error: `Story "${story.title}" must specify "component" — this flow declares ${components.length} components: ${components
              .map((c) => c.name)
              .join(', ')}.`,
          };
        }

        // Toda story tiene que nacer con un repo declarado.
        //
        // Es la mitad temprana del gate de code review: `submit_review_outcome`
        // exige que el PR pertenezca al repo de la story, y sin repo declarado
        // ese chequeo no tiene contra qué comparar. Un RFC con
        // `codebase_status: greenfield` es válido sin `components` ni
        // `existing_repo` —el frontmatter sólo exige repo cuando el codebase es
        // `existing`— así que hasta acá las stories salían sin `target_repo` y el
        // gate quedaba desactivado para el flow entero.
        //
        // Por qué acá y no en `report_progress` cuando se setea el `pr_url`: si
        // el repo lo declarara el mismo developer que declara el PR, el chequeo
        // sería tautológico (declaro mallory/scratch, abro el PR en
        // mallory/scratch, pasa) y el agujero volvería intacto. El repo tiene que
        // venir del RFC, que es el documento que alguien lee. Y `create_stories`
        // es el último momento en que eso es corregible: el flow todavía está en
        // `rfc_ready` (`create_epic` no lo mueve), o sea que `submit_rfc` sigue
        // aceptando una revisión. Un paso más adelante ya no.
        const target = story.component ? byName.get(story.component) : soleComponent;
        const declaredRepo = target?.repo ?? flow.existing_repo;
        if (!declaredRepo) {
          return {
            ok: false,
            error:
              `create_stories: la story "${story.title}" no declara ningún repo y este flow tampoco ` +
              '(sin components ni existing_repo). Sin repo declarado, el code review no tiene contra qué ' +
              'verificar el PR y terminaría firmando sobre cualquier repo. ' +
              `${DECLARA_EL_REPO} El flow está en status "${flow.status}", así que submit_rfc todavía lo acepta. ` +
              'Después volvé a llamar create_stories. No se creó ninguna story.',
          };
        }
      }

      // Sólo las historias del borrador aprobado, comparadas en forma canónica: un
      // espacio o el orden de las claves no cuentan, el contenido sí.
      // Los re-registros por QA funcional fallido no vienen del borrador: tienen su propia puerta.
      const reabiertas = pedidas.filter((st) => st.reopen_of !== undefined);
      const nuevas = pedidas.filter((st) => st.reopen_of === undefined);
      // Mezclar reabiertas con nuevas se rechaza antes de la guarda: no emite link ni evento de aprobación.
      if (external && nuevas.length > 0 && reabiertas.length > 0) {
        return { ok: false, error: 'Registrá las historias reabiertas (reopen_of) en una llamada aparte de las nuevas. No se creó ninguna story.' };
      }

      const existentes = await store.listStoriesByFlow(flow.flow_id);
      const pendientes = reabiertas.length > 0 ? await reopenPending(store, flow) : [];
      const vistas = new Set<string>();
      for (const st of reabiertas) {
        const key = st.reopen_of as string;
        if (flow.functional_qa?.verdict !== 'failed' || !(flow.functional_qa.reopen ?? []).includes(key)) {
          return {
            ok: false,
            error:
              `reopen_of "${key}": sólo se vuelve a registrar un ticket que el último QA funcional falló y nombró en reopen` +
              (flow.functional_qa?.verdict === 'failed'
                ? ` (nombró: ${(flow.functional_qa.reopen ?? []).join(', ') || 'ninguno'}).`
                : ' (este flow no tiene un QA funcional fallido).') +
              ' No se creó ninguna story.',
          };
        }
        if (!pendientes.includes(key) || vistas.has(key)) {
          return {
            ok: false,
            error: `reopen_of "${key}": ese ticket ya se volvió a registrar para este QA funcional. No se creó ninguna story.`,
          };
        }
        vistas.add(key);
      }

      // Con la aprobación del backlog prendida, la historia que reabre no puede traer otros criterios:
      // hereda los confirmados de la original (el borrador aprobado no la incluye como nueva).
      // Si el flow no tiene borrador (flow lite, o uno full cuya épica se creó antes de prender la
      // exigencia) no hay contra qué guardar: sólo vale la comparación con la historia vieja y la
      // confirmación que ésta tenga se copia a la nueva.
      const exigeAprobacion = approvals.backlogRequired?.(flow.project) === true;
      if (exigeAprobacion) {
        const criterios = (l: string[]) => JSON.stringify(l.map((c) => c.trim()));
        for (const st of reabiertas) {
          const vieja = existentes.filter((e) => e.external_id === st.reopen_of).at(-1);
          if (vieja && criterios(vieja.acceptance_criteria) !== criterios(st.acceptance_criteria)) {
            return {
              ok: false,
              error:
                `reopen_of "${st.reopen_of}": los criterios de aceptación difieren de los confirmados de la historia que reabre. ` +
                'La nueva hereda los mismos criterios; si cambian, reenviá el borrador con submit_backlog_draft y pedí la aprobación de nuevo. ' +
                'No se creó ninguna story.',
            };
          }
        }
      }

      const conBorrador = flow.backlog_draft !== undefined && flow.backlog_draft !== null;
      const guard = liviano
        ? {}
        : nuevas.length > 0 || (exigeAprobacion && conBorrador && reabiertas.length > 0)
          ? await backlogGuard(store, flow, approvals, 'create_stories', { stories: nuevas }, ctx.userId)
          : {};
      if ('error' in guard) return { ok: false, error: `No se creó ninguna story. ${guard.error}`, ...(guard.approval ? { data: { approval: guard.approval } } : {}), next_actions: ['get_flow_state'] };

      if (external && nuevas.length > 0) {
        // Reintento tras una falla a mitad de camino: las que ya quedaron registradas en este flow
        // no se vuelven a verificar (sus claves ya son del flow, no de otro) ni se duplican.
        const registradas = new Set(existentes.map((e) => e.external_id));
        const previas = nuevas.filter((st) => registradas.has(st.external_ref!));
        const porRegistrar = nuevas.filter((st) => !registradas.has(st.external_ref!));
        const previasRefs = previas.map((st) => {
          const e = existentes.find((x) => x.external_id === st.external_ref)!;
          return { external_id: e.external_id, url: e.external_url };
        });
        if (porRegistrar.length === 0) {
          return {
            ok: true,
            data: { story_refs: previasRefs, ...(guard.confirmation ? { criteria_confirmed: guard.confirmation } : {}) },
            next_actions: ['sync_backlog'],
          };
        }
        const draftStories = flow.backlog_draft?.stories ?? [];
        const checks: TicketCheck[] = porRegistrar.map((st) => {
          const target = st.component ? byName.get(st.component) : soleComponent;
          const base = { key: st.external_ref!, kind: 'story' as const, component: target?.name, repo: target?.repo ?? flow.existing_repo };
          if (flow.origin === 'ticket') {
            const sha = approvedShaOf(draftStories.find((d) => d.external_ref === st.external_ref) ?? { description: '' });
            return { ...base, approvedSha: sha, notInDraft: sha === undefined };
          }
          return { ...base, title: st.title, criteria: st.acceptance_criteria };
        });
        const verified = await readAndVerify({ store, taskSystemProvider, integrations }, flow, ctx, checks, epicId, 'ninguna story');
        if (!verified.ok) return { ok: false, error: verified.error, next_actions: ['get_flow_state'] };
        const refs = await registrarStoriesExternas(
          store,
          flow,
          epicId,
          porRegistrar.map(({ reopen_of: _r, ...story }) => ({
            story,
            component: story.component ? byName.get(story.component) : soleComponent,
          })),
          verified.items,
          ctx,
          guard.confirmation,
          previasRefs,
        );
        return {
          ok: true,
          data: { story_refs: refs, ...(guard.confirmation ? { criteria_confirmed: guard.confirmation } : {}) },
          next_actions: ['sync_backlog'],
        };
      }

      const tickets = {
        adapter: () => taskSystemProvider.resolve(ctx, flow),
        process: await integrations?.getProcessConfig(ctx.tenantId, flow.project),
      };
      const refs = await crearStories(
        store,
        tickets,
        flow,
        epicId,
        pedidas.map(({ reopen_of, ...story }) => {
          const vieja = reopen_of === undefined ? undefined : existentes.find((e) => e.external_id === reopen_of);
          const heredada =
            exigeAprobacion && !conBorrador && vieja?.criteria_confirmed_by && vieja.criteria_confirmed_at
              ? {
                  by: vieja.criteria_confirmed_by,
                  at: vieja.criteria_confirmed_at,
                  self_signed: vieja.criteria_self_signed ?? false,
                }
              : undefined;
          return {
            story,
            component: story.component ? byName.get(story.component) : soleComponent,
            ...(reopen_of !== undefined
              ? {
                  reopen: {
                    external_id: reopen_of,
                    external_url: vieja?.external_url ?? '',
                    rework: existentes.filter((e) => e.external_id === reopen_of).length + 1,
                    ...(heredada ? { confirmation: heredada } : {}),
                  },
                }
              : {}),
          };
        }),
        ctx,
        guard.confirmation,
      );

      return {
        ok: true,
        data: { story_refs: refs, ...(guard.confirmation ? { criteria_confirmed: guard.confirmation } : {}) },
        // link_subtasks no aplica a historias sin ticket.
        next_actions: refs.every((r) => isLocalId(r.external_id)) ? ['sync_backlog'] : ['link_subtasks', 'sync_backlog'],
      };
    },
  };
}
