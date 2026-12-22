import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FROM_TERMINAL } from '../gate/agent-session.js';
import { gitTree } from '../gate/git.js';
import { isCatalogHookEntry, LEGACY_PRE_SDLC_MATCHER } from '../hooks.js';
import { managedAgentPaths } from '../init/agents.js';
import { uninstallGitHook } from '../init/git-hook.js';
import { AGENT_MARK_VALUE, BLOCK_BEGIN, BLOCK_END, DENY_RULES, PATHS } from '../init/plan.js';

export interface UninstallPlan {
  /** Archivos que se reescriben, con su contenido nuevo. */
  rewrite: Array<{ path: string; after: string }>;
  /** Archivos y carpetas que se borran. */
  remove: string[];
}

/**
 * Qué quita `sdlc uninstall` (historia #15, RFC § Rollback): los hooks y deny rules del
 * gate en `.claude/settings.json`, el gate, `.claude/sdlc/` y el bloque de `CLAUDE.md`.
 * El resto de esos archivos, `.mcp.json` y `.gitignore` quedan como están.
 */
export function planUninstall(root: string, only?: UninstallOnly): UninstallPlan {
  const plan: UninstallPlan = { rewrite: [], remove: [] };
  if (only === 'agents') {
    plan.remove.push(...managedAgentPaths(root));
    return plan;
  }

  const settingsPath = join(root, PATHS.settings);
  if (existsSync(settingsPath)) {
    const before = readFileSync(settingsPath, 'utf8');
    const after = only === 'catalog' ? stripCatalogHooks(before) : stripSettings(before);
    if (after !== before) plan.rewrite.push({ path: PATHS.settings, after });
  }
  if (only === 'catalog') return plan;

  const mdPath = join(root, PATHS.claudeMd);
  if (existsSync(mdPath)) {
    const before = readFileSync(mdPath, 'utf8');
    const after = stripBlock(before);
    if (after !== before) plan.rewrite.push({ path: PATHS.claudeMd, after });
  }

  for (const p of [PATHS.gate, '.claude/sdlc']) if (existsSync(join(root, p))) plan.remove.push(p);
  plan.remove.push(...managedAgentPaths(root));
  return plan;
}

/** `--only catalog` (historia #110): sólo los hooks del catálogo; el gate queda instalado. */
export type UninstallOnly = 'catalog' | 'agents';

export function stripSettings(text: string): string {
  const s = JSON.parse(text) as Record<string, unknown>;
  dropHookEntries(s, (entry) => JSON.stringify(entry).includes('sdlc-gate.mjs'));
  // La marca de agente que escribió `init --agent claude`; un SDLC_AGENT propio de la persona queda.
  const env = s.env as Record<string, unknown> | undefined;
  if (env && env.SDLC_AGENT === AGENT_MARK_VALUE.claude) {
    delete env.SDLC_AGENT;
    if (Object.keys(env).length === 0) delete s.env;
  }
  const permissions = s.permissions as { deny?: unknown } | undefined;
  if (permissions && Array.isArray(permissions.deny)) {
    permissions.deny = permissions.deny.filter((r) => !DENY_RULES.includes(r as string));
    if ((permissions.deny as unknown[]).length === 0) delete permissions.deny;
    if (Object.keys(permissions).length === 0) delete s.permissions;
  }
  return JSON.stringify(s, null, 2) + '\n';
}

/**
 * Quita las entradas `SessionStart` (sync y claim) y, si quedó de un init anterior a la
 * #131, la `mcp__sdlc__.*` (`pre-sdlc`) del catálogo.
 * Los hooks `pre`/`post` del gate, los del usuario y las deny rules quedan como están. Sin
 * esas entradas el CLI no declara `catalog` y el server manda el contenido completo.
 */
export function stripCatalogHooks(text: string): string {
  const s = JSON.parse(text) as Record<string, unknown>;
  dropHookEntries(s, isCatalogHookEntry);
  return JSON.stringify(s, null, 2) + '\n';
}

/** Saca de `hooks` las entradas que cumplen `drop`; un evento o `hooks` vacío se borra. */
function dropHookEntries(s: Record<string, unknown>, drop: (entry: unknown) => boolean): void {
  const hooks = s.hooks as Record<string, unknown> | undefined;
  if (!hooks || typeof hooks !== 'object') return;
  for (const [event, list] of Object.entries(hooks)) {
    if (!Array.isArray(list)) continue;
    const kept = list.filter((entry) => !drop(entry));
    if (kept.length === 0) delete hooks[event];
    else hooks[event] = kept;
  }
  if (Object.keys(hooks).length === 0) delete s.hooks;
}

export function stripBlock(text: string): string {
  const start = text.indexOf(BLOCK_BEGIN);
  const end = text.indexOf(BLOCK_END);
  if (start === -1 || end < start) return text;
  const before = text.slice(0, start).replace(/\n+$/, '\n');
  const after = text.slice(end + BLOCK_END.length).replace(/^\n+/, '');
  return (before.trim() === '' ? '' : before) + after;
}

export interface UninstallDeps {
  cwd: string;
  confirm: (question: string) => Promise<boolean>;
  log: (line: string) => void;
  only?: UninstallOnly;
  /** Hay una persona del otro lado (TTY). La desinstalación completa saca el gate: sin eso se niega; `undefined` (tests) cuenta como sí. */
  isTTY?: boolean;
  /** Agente de la sesión en la que corre el CLI; la desinstalación completa se niega con uno. */
  agentSession?: string | undefined;
}

export async function runUninstall(
  deps: UninstallDeps,
): Promise<{ applied: boolean; plan: UninstallPlan }> {
  const tree = gitTree(deps.cwd);
  if (!tree) throw new Error('no es un repo git');
  if (tree.top !== tree.mainRoot)
    throw new Error(`corré \`sdlc uninstall\` desde el checkout principal (${tree.mainRoot})`);
  if (deps.only === undefined && deps.agentSession) {
    throw new Error(
      `\`sdlc uninstall\` no se hace desde una sesión de agente (${deps.agentSession}): ${FROM_TERMINAL}`,
    );
  }
  if (deps.only === undefined && deps.isTTY === false) {
    throw new Error(
      '`sdlc uninstall` necesita una terminal interactiva: saca el gate del repo y lo hace una persona, no un agente',
    );
  }
  const catalogOnly = deps.only === 'catalog';
  const agentsOnly = deps.only === 'agents';
  const plan = planUninstall(tree.mainRoot, deps.only);
  if (plan.rewrite.length === 0 && plan.remove.length === 0) {
    deps.log(
      agentsOnly
        ? 'No hay subagentes de sdlc instalados en este repo.'
        : catalogOnly
          ? 'No hay hooks del catálogo instalados en este repo.'
          : 'No hay nada de sdlc instalado en este repo.',
    );
    return { applied: true, plan };
  }
  for (const r of plan.rewrite)
    deps.log(
      catalogOnly
        ? `- se quitan de ${r.path} los hooks del catálogo (SessionStart y, si quedó de antes, ${LEGACY_PRE_SDLC_MATCHER}); el gate queda`
        : `- se limpia ${r.path}`,
    );
  for (const p of plan.remove) deps.log(`- se borra ${p}`);
  const question = agentsOnly
    ? '¿Quitar los subagentes de sdlc de este repo?'
    : catalogOnly
      ? '¿Quitar los hooks del catálogo de este repo?'
      : '¿Desinstalar el gate de este repo?';
  if (!(await deps.confirm(question))) {
    deps.log('Cancelado: no se tocó nada.');
    return { applied: false, plan };
  }
  for (const r of plan.rewrite) writeFileSync(join(tree.mainRoot, r.path), r.after);
  for (const p of plan.remove) rmSync(join(tree.mainRoot, p), { recursive: true, force: true });
  if (!catalogOnly && !agentsOnly) {
    // El hook de git sin la config del gate niega a los agentes: se saca junto con todo lo demás.
    try {
      const r = uninstallGitHook(tree.mainRoot);
      if (r.removed) deps.log('- se sacó el hook de git y se restauró el hooks path previo.');
    } catch {
      deps.log('Atención: no se pudo sacar el hook de git: corré `sdlc init --git-hook off`.');
    }
  }
  deps.log(
    agentsOnly
      ? 'Listo. Reiniciá la sesión de Claude Code. `sdlc init --only agents` los vuelve a instalar.'
      : catalogOnly
        ? 'Listo. Reiniciá la sesión de Claude Code: el server va a mandar el contenido completo. `sdlc init` los vuelve a instalar.'
        : 'Listo. Reiniciá la sesión de Claude Code para que deje de cargar los hooks.',
  );
  return { applied: true, plan };
}
