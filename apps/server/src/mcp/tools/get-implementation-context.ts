import { z } from 'zod';
import type { Flow, Story } from '@sdlc/core';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { Catalog } from '@sdlc/catalog';
import type { FlowStore } from '../../state/index.js';
import { extractSections } from '../../validation/markdown-sections.js';
import { scenarioForStory, storyTargetFields } from './story-component.js';
import { SkillsHaveInput } from '../shape/skills-have.js';
import { resolveStoryForCtx } from './flow-access.js';
import type { TaskSystemProvider } from '../../adapters/task-system-provider.js';
import type { IntegrationConfigStore } from '../../integrations/types.js';
import { readTicketSpecBundle } from '../../shaping/ticket-claim.js';
import type { PullRequestProvider } from '../../adapters/pull-request-provider.js';
import {
  INSTRUCTIONS_TOTAL_MAX_BYTES,
  INSTRUCTION_MAX_BYTES,
  REVIEW_INSTRUCTION_PATHS,
  readInstructionFiles,
  reviewConfigOf,
  reviewPlanOf,
  type ReviewLogger,
  type ReviewPass,
  sha256Hex,
  truncateBytes,
} from '../../review/plan.js';
import type { ReviewLevel } from '../../integrations/types.js';
import { resolveStoryComponent } from './story-component.js';
import { currentCandidates } from './submit-review-candidates.js';
import type { CandidateFinding } from '../../review/candidates.js';

/** Tope de la respuesta de `for:"review"` (RFC reviewer-busca-bugs): los candidatos se recortan para entrar. */
export const REVIEW_RESPONSE_MAX_BYTES = 40 * 1024;
/** Aunque las instrucciones ocupen casi todo, los candidatos nunca quedan por debajo de esto. */
const CANDIDATES_MIN_BYTES = 8 * 1024;
const WARNING_RESERVE_BYTES = 768;
const PASS_OVERHEAD_BYTES = 200;

type PassCandidates = { axis: string; pass: string; findings: CandidateFinding[] };

/**
 * Recorta los candidatos a `max` bytes de JSON. Se conservan primero los `important` y, entre
 * iguales, el orden del plan; los nits y pre_existing son lo primero que se omite.
 */
export function capCandidates(
  passes: PassCandidates[],
  max: number,
): { candidates: PassCandidates[]; omitted: number; total: number } {
  const sizeOf = (f: CandidateFinding) => Buffer.byteLength(JSON.stringify(f), 'utf8') + 1;
  const all = passes.flatMap((p, pi) => p.findings.map((f, fi) => ({ pi, fi, f, size: sizeOf(f) })));
  let budget = max - passes.length * PASS_OVERHEAD_BYTES - 2;
  const keep = new Set<(typeof all)[number]>();
  const ranked = [...all].sort((a, b) => Number(a.f.severity !== 'important') - Number(b.f.severity !== 'important'));
  for (const e of ranked) {
    if (e.size > budget) continue;
    budget -= e.size;
    keep.add(e);
  }
  if (keep.size === all.length) return { candidates: passes, omitted: 0, total: all.length };
  const candidates = passes.map((p, pi) => ({
    ...p,
    findings: all.filter((e) => e.pi === pi && keep.has(e)).map((e) => e.f),
  }));
  return { candidates, omitted: all.length - keep.size, total: all.length };
}

export const GetImplementationContextInput = z.object({
  story_id: z.string().min(1),
  rfc_markdown: z.string().optional(),
  /** `review_plan`: sólo envelope, ronda, nivel y plan. `review`: además las instrucciones de la base. */
  for: z.enum(['review_plan', 'review']).optional(),
  ...SkillsHaveInput,
});
export type GetImplementationContextInput = z.infer<typeof GetImplementationContextInput>;

const EXCERPT_HEADINGS = ['design', 'risks'];

function buildExcerpt(rfcMarkdown: string): string | null {
  const sections = extractSections(rfcMarkdown);
  const picked = sections.filter((s) =>
    EXCERPT_HEADINGS.some((h) => s.heading.trim().toLowerCase() === h),
  );
  if (picked.length === 0) return null;
  return picked
    .map((s) => `## ${s.heading}\n${s.body.trim()}`)
    .join('\n\n')
    .trim();
}

/** Lo que hace falta para leer la descripción del ticket en un flow con origen ticket. */
export interface ImplementationContextTicketDeps {
  taskSystemProvider: TaskSystemProvider;
  integrations?: IntegrationConfigStore | undefined;
  /** Para leer las instrucciones de la base con `for: "review"`. */
  pullRequestProvider?: PullRequestProvider | undefined;
  /** Para el log `review.instructions_unavailable`. */
  logger?: ReviewLogger | undefined;
}

interface ReviewContext {
  envelope: 'v1' | 'v2';
  round: number;
  level: ReviewLevel;
  plan: readonly ReviewPass[];
  /** Auditoría de commits en warn (RFC gate-valida-desde-git): los que no pasaron por el hook de git; el reviewer los mira con cuidado. */
  audit?: {
    mode: 'warn' | 'enforce';
    unrecorded: { sha: string; author: string; committer: string; unattended: boolean }[];
    /** Commits registrados sólo bajo bypass: cuentan como registrados, el reviewer los mira aparte. */
    bypassed: { sha: string; author: string; committer: string }[];
    truncated: boolean;
  };
  reviewed_sha?: string;
  base_sha?: string;
  instructions_ref?: string;
  instructions?: { path: string; sha256: string; content: string; truncated: boolean }[];
  instructions_changed_in_pr?: string[];
  candidates?: { axis: string; pass: string; findings: CandidateFinding[] }[];
  warnings?: string[];
}

/**
 * Bloque de review de `get_implementation_context({for})`. El nivel y la ronda salen del último
 * `review.requested` de la historia (los resolvió request_code_review); el envelope, de la config
 * vigente del workspace: sin `review.enabled` es `v1` y el plan queda vacío.
 */
async function buildReviewContext(
  mode: 'review_plan' | 'review',
  catalog: Catalog,
  store: FlowStore,
  deps: ImplementationContextTicketDeps | undefined,
  ctx: TenantCtx,
  flow: Flow,
  story: Story,
): Promise<{ ok: true; review: ReviewContext } | { ok: false; error: string }> {
  const events = await store.listEvents(flow.flow_id);
  const requested = [...events]
    .reverse()
    .find((e) => e.type === 'review.requested' && e.payload['story_id'] === story.story_id);
  if (!requested) {
    return {
      ok: false,
      error:
        `get_implementation_context({for:"${mode}"}): no hay review pedido para la historia ${story.story_id}. ` +
        'Pedilo con request_code_review (rol qa o tech-lead) y volvé a llamar.',
    };
  }
  const p = requested.payload as {
    round?: number;
    level?: ReviewLevel;
    head_sha?: string;
    base_sha?: string;
    instructions_ref?: string;
    instructions?: { path: string; sha256: string }[];
    audit?: NonNullable<ReviewContext['audit']>;
  };
  const config = reviewConfigOf(await deps?.integrations?.getProcessConfig(ctx.tenantId, flow.project));
  const level: ReviewLevel = p.level ?? config.level;
  const enabled = config.enabled;
  const base: ReviewContext = {
    envelope: enabled ? 'v2' : 'v1',
    round: p.round ?? 1,
    level,
    plan: enabled ? reviewPlanOf(catalog, level) : [],
    ...(p.audit && (p.audit.unrecorded.length > 0 || p.audit.truncated || (p.audit.bypassed?.length ?? 0) > 0)
      ? {
          audit: {
            mode: p.audit.mode,
            unrecorded: p.audit.unrecorded,
            bypassed: p.audit.bypassed ?? [],
            truncated: p.audit.truncated,
          },
        }
      : {}),
  };
  if (mode === 'review_plan') return { ok: true, review: base };

  const review: ReviewContext = {
    ...base,
    ...(p.head_sha ? { reviewed_sha: p.head_sha } : {}),
    ...(p.base_sha ? { base_sha: p.base_sha } : {}),
    ...(p.instructions_ref ? { instructions_ref: p.instructions_ref } : {}),
    instructions: [],
    instructions_changed_in_pr: [],
    candidates: [],
  };
  if (!enabled) return { ok: true, review };
  // El recorte a 40 KB lo aplica el handler sobre la respuesta completa (ver `fitReviewResponse`).
  review.candidates = currentCandidates(events, story.story_id, base.round, base.plan);

  const warnings: string[] = [];
  const gitRef = p.instructions_ref?.replace(/^branch:/, '');
  const recorded = p.instructions ?? [];
  const resolvedComponent = resolveStoryComponent(flow, story);
  if (!deps?.pullRequestProvider || !story.pr_url || !resolvedComponent.ok) {
    warnings.push('no se pudo resolver el PR provider: las instrucciones de la base no se incluyen');
  } else {
    const repoProject = resolvedComponent.component?.repo_project;
    try {
      const adapter = await deps.pullRequestProvider.resolve(ctx, flow, repoProject ? { project: repoProject } : undefined);
      const prRef = adapter.parsePrUrl(story.pr_url);
      // Con la base sin archivos de instrucciones no hay nada que leer, pero sí que marcar.
      if (gitRef && recorded.length > 0) {
        const read = await readInstructionFiles(adapter, prRef, gitRef, ctx, {
          logger: deps.logger,
          storyId: story.story_id,
        });
        warnings.push(...read.warnings);
        let total = 0;
        for (const f of read.files) {
          const hash = sha256Hex(f.content);
          // Sólo lo que quedó registrado en el evento: si cambió desde el pedido (branch movida), no se entrega.
          if (!recorded.some((r) => r.path === f.path && r.sha256 === hash)) {
            warnings.push(`${f.path} cambió desde que se pidió el review: no se incluye`);
            continue;
          }
          const room = Math.min(INSTRUCTION_MAX_BYTES, INSTRUCTIONS_TOTAL_MAX_BYTES - total);
          const cut = truncateBytes(f.content, Math.max(room, 0));
          total += Buffer.byteLength(cut.text, 'utf8');
          review.instructions!.push({ path: f.path, sha256: hash, content: cut.text, truncated: cut.truncated });
        }
      }
      // Cuáles de los tres archivos toca el PR (también si la base no tenía ninguno: un REVIEW.md
      // nuevo cuenta): la base manda, y el reviewer tiene que saberlo.
      const changed = await adapter.getChangedLines(prRef, p.head_sha, ctx);
      review.instructions_changed_in_pr = REVIEW_INSTRUCTION_PATHS.filter((path) => changed.has(path));
    } catch (err) {
      warnings.push(`no se pudieron leer las instrucciones de la base: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (warnings.length > 0) review.warnings = warnings;
  return { ok: true, review };
}

/**
 * Deja la respuesta completa de `for:"review"` en 40 KB o menos (JSON serializado) y avisa qué se
 * recortó. Primero los candidatos (los nit y pre_existing primero), pero con un piso de 8 KB; si
 * así no entra, se acortan las instrucciones (de la última a la primera, marcadas `truncated`);
 * y si ni así, los candidatos ceden el piso. Muta `review` (el objeto de `data.review`).
 */
function fitReviewResponse(data: Record<string, unknown>, review: ReviewContext): void {
  const limit = REVIEW_RESPONSE_MAX_BYTES - WARNING_RESERVE_BYTES;
  const size = () => Buffer.byteLength(JSON.stringify({ ok: true, data, next_actions: ['generate_qa_plan'] }), 'utf8');
  // Lo que entra en 40 KB no se toca: la reserva es para el aviso, no un tope más bajo.
  if (size() <= REVIEW_RESPONSE_MAX_BYTES) return;

  const all = review.candidates ?? [];
  let omitted = 0;
  const total = all.reduce((n, p) => n + p.findings.length, 0);
  const capCandidatesTo = (max: number) => {
    const capped = capCandidates(all, max);
    review.candidates = capped.candidates;
    omitted = capped.omitted;
  };
  const withoutCandidates = () => {
    review.candidates = [];
    const n = size();
    return n;
  };

  const rest = withoutCandidates();
  let cutInstructions = 0;
  if (limit - rest >= CANDIDATES_MIN_BYTES) {
    capCandidatesTo(limit - rest);
  } else {
    capCandidatesTo(CANDIDATES_MIN_BYTES);
    // Sacar un byte crudo saca al menos un byte del JSON serializado: un solo recorte alcanza.
    let excess = size() - limit;
    for (const f of [...(review.instructions ?? [])].reverse()) {
      if (excess <= 0) break;
      const bytes = Buffer.byteLength(f.content, 'utf8');
      const cut = truncateBytes(f.content, Math.max(bytes - excess, 0));
      excess -= bytes - Buffer.byteLength(cut.text, 'utf8');
      if (cut.text !== f.content) {
        f.content = cut.text;
        f.truncated = true;
        cutInstructions++;
      }
    }
    if (size() > limit) {
      // Sin nada más que recortar en las instrucciones: los candidatos ceden el piso.
      capCandidatesTo(Math.max(limit - withoutCandidates(), 0));
    }
  }
  // Los recortes escapados (comillas, saltos de línea) pueden dejar unos bytes de más: se afina.
  for (let max = CANDIDATES_MIN_BYTES; size() > limit && (review.candidates ?? []).some((p) => p.findings.length > 0); max -= 1024) {
    capCandidatesTo(Math.max(max, 0));
  }
  const parts: string[] = [];
  if (omitted > 0) parts.push(`candidatos (se omitieron ${omitted} de ${total} hallazgos, los nit y pre_existing primero)`);
  if (cutInstructions > 0) parts.push(`instrucciones (${cutInstructions} archivo${cutInstructions > 1 ? 's' : ''} marcado${cutInstructions > 1 ? 's' : ''} truncated)`);
  if (parts.length > 0) {
    review.warnings = [
      ...(review.warnings ?? []),
      `respuesta recortada para no pasar de ${REVIEW_RESPONSE_MAX_BYTES / 1024} KB: ${parts.join(' e ')}`,
    ];
  }
  // Con candidatos e instrucciones vaciados puede seguir arriba: lo que pesa es la story o el review_envelope.
  if (size() > REVIEW_RESPONSE_MAX_BYTES) {
    review.warnings = [
      ...(review.warnings ?? []),
      `la respuesta sigue arriba de ${REVIEW_RESPONSE_MAX_BYTES / 1024} KB aunque se vació lo recortable (candidatos e instrucciones): la story o el review_envelope de la ronda anterior son demasiado grandes`,
    ];
  }
}

export function makeGetImplementationContextTool(
  store: FlowStore,
  catalog: Catalog,
  ticket?: ImplementationContextTicketDeps,
) {
  return {
    name: 'get_implementation_context',
    description:
      'Returns the bundle that QA (or anyone else) needs to validate a story: the story itself, the flow rfc_ref/architecture_mode, pr_url, scenario-resolved QA skills, and (if rfc_markdown is supplied) a Design+Risks excerpt extracted from it.',
    inputSchema: GetImplementationContextInput,
    handler: async (input: GetImplementationContextInput, ctx: TenantCtx) => {
      // Esta tool entra por `story_id`, no por `flow_id`: el workspace que manda es el
      // del flow **de la story**, no ninguno que venga en el input. `resolveStoryForCtx`
      // resuelve exactamente eso —workspace, story y flow, con el gate y el backstop
      // contra `flow.project`— y tiene que correr antes del chequeo de status de abajo:
      // si corriera después, el error "not been claimed yet" confirmaría que la story
      // existe para alguien sin acceso al workspace, el mismo oráculo que este cambio
      // cierra, entrando por otra puerta.
      const resolved = await resolveStoryForCtx(store, ctx, input.story_id, { archived: 'read' });
      if (!resolved.ok) return { ok: false, error: resolved.error };
      const { story, flow } = resolved;

      if (story.status === 'created') {
        return {
          ok: false,
          error: 'Story has not been claimed yet (status=created); nothing to validate.',
        };
      }

      let review: ReviewContext | undefined;
      if (input.for) {
        const built = await buildReviewContext(input.for, catalog, store, ticket, ctx, flow, story);
        if (!built.ok) return { ok: false, error: built.error };
        // review_plan es lo único que lee la sesión principal: sólo el bloque, sin el resto del bundle.
        if (input.for === 'review_plan') return { ok: true, data: { review: built.review } };
        review = built.review;
      }

      // Flow ticket: la descripción del ancla y del ticket reemplaza al extracto del RFC (que no hay).
      // A mejor esfuerzo: si Jira no responde no se corta (QA y review no dependen de él).
      const ticketSpec =
        flow.origin === 'ticket' && ticket && !flow.merged_from
          ? await readTicketSpecBundle({ store, taskSystemProvider: ticket.taskSystemProvider, integrations: ticket.integrations }, flow, story, ctx)
          : undefined;
      const rfc_excerpt = ticketSpec ? null : input.rfc_markdown ? buildExcerpt(input.rfc_markdown) : null;

      const bundle = await catalog.getRolePrompt('qa', 'qa', scenarioForStory(flow, story));

      const data = {
          story,
          rfc_ref: flow.rfc_ref ?? null,
          architecture_mode: flow.architecture_mode ?? null,
          codebase_status: flow.codebase_status ?? null,
          ...storyTargetFields(flow, story),
          pr_url: story.pr_url ?? null,
          rfc_excerpt,
          ...(review ? { review } : {}),
          ...(ticketSpec ?? {}),
          skills: bundle.skills,
      };
      if (review && input.for === 'review') fitReviewResponse(data, review);

      return { ok: true, data, next_actions: ['generate_qa_plan'] };
    },
  };
}
