import type { ComponentKind, Flow, FlowComponent, Story } from '@sdlc/core';
import type { ScenarioContext } from '@sdlc/catalog';

/**
 * Resolves the story's target component from the flow's registry.
 * A story without a component resolves to `undefined` (legacy / single-repo);
 * a story whose component is no longer declared in the RFC is an error —
 * callers must not fall back silently to the flow defaults.
 */
export function resolveStoryComponent(
  flow: Flow,
  story: Story,
): { ok: true; component: FlowComponent | undefined } | { ok: false; error: string } {
  if (!story.component) return { ok: true, component: undefined };
  const component = (flow.components ?? []).find((c) => c.name === story.component);
  if (!component) {
    return {
      ok: false,
      error: `Story targets component "${story.component}" which is no longer declared in the flow's RFC. Re-align the story or the RFC components first.`,
    };
  }
  return { ok: true, component };
}

/** Scenario used to resolve role skills for a story (arch mode + codebase + component kind). */
export function scenarioForStory(flow: Flow, story: Story): ScenarioContext {
  const scenario: ScenarioContext = {};
  if (flow.architecture_mode) scenario.architecture_mode = flow.architecture_mode;
  if (flow.codebase_status) scenario.codebase_status = flow.codebase_status;
  if (story.component_kind) scenario.component_kind = story.component_kind;
  if (flow.initiative_type) scenario.initiative_type = flow.initiative_type;
  return scenario;
}

/**
 * The story's component fields as exposed to implementers/QA. Falls back to
 * flow.existing_repo for legacy stories created before the component registry.
 */
export function storyTargetFields(flow: Flow, story: Story): {
  target_repo: string | null;
  component: string | null;
  component_kind: ComponentKind | null;
} {
  return {
    target_repo: story.target_repo ?? flow.existing_repo ?? null,
    component: story.component ?? null,
    component_kind: story.component_kind ?? null,
  };
}

/** Clave de un ticket de Jira (`PRJ-102`). */
const TICKET_KEY = /^[A-Z][A-Z0-9_]*-\d+$/;
const BRANCH_NAME_MAX = 60;

/** `Apagar la luz!` -> `apagar-la-luz`: minúsculas, sin tildes, sólo [a-z0-9-]. */
export function slugify(title: string): string {
  return title
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** La clave del ticket de la historia si viene de Jira (flow con origen ticket); si no, `undefined`. */
export function storyTicketKey(flow: Flow, story: Story): string | undefined {
  return flow.origin === 'ticket' && TICKET_KEY.test(story.external_id) ? story.external_id : undefined;
}

/**
 * Rama, prefijo del título del PR y rama base que `claim_story` sugiere (RFC
 * jira-y-flujo-configurable, "Rama, PR y rama base por componente"). Sólo trae los campos
 * que aplican: una historia que no viene de Jira y sin `base_branch` devuelve `{}`, o sea la
 * respuesta de siempre.
 */
export function storyBranchFields(
  flow: Flow,
  story: Story,
  component: FlowComponent | undefined,
): { branch_name?: string; pr_title_prefix?: string; base_branch?: string } {
  const out: { branch_name?: string; pr_title_prefix?: string; base_branch?: string } = {};
  const key = storyTicketKey(flow, story);
  if (key) {
    const slug = slugify(story.title);
    const name = slug ? `${key}-${slug}` : key;
    out.branch_name = name.slice(0, BRANCH_NAME_MAX).replace(/-+$/, '');
    out.pr_title_prefix = `${key} | `;
  }
  if (component?.base_branch) out.base_branch = component.base_branch;
  return out;
}
