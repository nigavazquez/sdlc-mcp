import { CONFIG_PATH, DEFAULT_EXCLUDE, DEFAULT_MCP_NAME } from '../gate/config.js';
import { hookCommand, sessionStartCommand } from '../hooks.js';
import type { GateProtectedPath } from '../gate/repo-config-client.js';
import { planAgents, type CatalogAgent } from './agents.js';

/**
 * Qué escribe `sdlc init` en el repo (historia #13, RFC sdlc-repo-onboarding § CLI init).
 *
 * Es una función pura: recibe el contenido actual de cada archivo y devuelve el nuevo.
 * Todo es merge: se respetan las claves del usuario y se reemplazan sólo las entradas y
 * bloques de sdlc, así que correrlo dos veces no cambia nada la segunda.
 */
export interface InstallInput {
  serverUrl: string;
  workspace: string;
  exclude: string[];
  defaultBranch: string;
  /** Ramas protegidas que informó el server; sin ellas el config no lleva la clave. */
  protectedBranches?: string[];
  /** Puertas de `process.gate` para este repo; sin ellas (o vacías) el config no lleva las claves. */
  gate?: { protectedPaths: GateProtectedPath[]; lockReproTests: boolean; release?: { tag_patterns: string[] } };
  /** Commit desde el que se instaló: el Rollback del RFC lo usa para volver atrás. */
  installedFrom: string;
  /** Contenido de `sdlc-gate.mjs` (el bundle). */
  gateSource: string;
  /** Versión del CLI que instala y de dónde corre (npm o monorepo). */
  installedWith?: { version: string; origin: 'npm' | 'monorepo' };
  /** Contenido actual de cada archivo, o `undefined` si no existe. */
  current: Record<string, string | undefined>;
  /** Subagentes del catálogo local a instalar; sin ellos no se toca nada. */
  agents?: CatalogAgent[];
  /** Reescribe los subagentes gestionados que difieren del catálogo. */
  force?: boolean;
  /** Nombre del server MCP en el archivo de servers (`--mcp-name`); default `sdlc`. */
  mcpName?: string;
  /** El nombre que había escrito un `init` anterior: si cambia, esa entrada se saca. */
  previousMcpName?: string;
  /** Modo del hook de git (`--git-hook`); queda en config.json para el hook, `doctor` y `gate status`. */
  gitHook?: 'off' | 'observe' | 'enforce';
  /** Agentes con la marca `SDLC_AGENT` en su config (`--agent`). Claude escribe `env.SDLC_AGENT` en settings.json. */
  agentMarks?: AgentMark[];
  /** `agents` de la config anterior (binarios para el árbol de procesos): se conserva. */
  ancestryAgents?: string[];
}

/** Agentes que `sdlc init --agent` sabe marcar. */
export const AGENT_MARKS = ['claude', 'opencode'] as const;
export type AgentMark = (typeof AGENT_MARKS)[number];

/** Valor de `SDLC_AGENT` de cada agente (el RFC usa `claude-code` para Claude Code). */
export const AGENT_MARK_VALUE: Record<AgentMark, string> = { claude: 'claude-code', opencode: 'opencode' };

export interface FileChange {
  path: string;
  before: string | undefined;
  after: string;
}

export const PATHS = {
  mcp: '.mcp.json',
  settings: '.claude/settings.json',
  gate: '.claude/hooks/sdlc-gate.mjs',
  config: CONFIG_PATH,
  gitignore: '.gitignore',
  claudeMd: 'CLAUDE.md',
} as const;

export const MANAGED_PATHS: readonly string[] = Object.values(PATHS);

const PRE_MATCHER = 'Edit|Write|MultiEdit|NotebookEdit|Bash';
/**
 * Regex de Claude Code: el `claim_story` de cualquier server MCP dispara el gate, así que
 * el nombre del server (`--mcp-name`) no lo rompe. El gate valida la respuesta
 * (`gate/post.ts`): un `claim_story` sin `gate_lease` no escribe nada.
 */
export const POST_MATCHER = 'mcp__.*__claim_story';

/** Segunda capa de protección, independiente del gate (RFC § Security). */
export const DENY_RULES = [
  'Edit(.claude/settings*.json)',
  'Edit(.claude/hooks/**)',
  'Edit(.claude/sdlc/**)',
  'Edit(.mcp.json)',
];

export const GITIGNORE_LINES = [
  '.claude/sdlc/lease.json',
  '.claude/sdlc/cache.json',
  '.claude/worktrees/',
];

export const BLOCK_BEGIN = '<!-- sdlc:begin -->';
export const BLOCK_END = '<!-- sdlc:end -->';

/** Sólo los archivos que cambian. */
export function planInstall(input: InstallInput): FileChange[] {
  const c = input.current;
  const changes: FileChange[] = [
    {
      path: PATHS.mcp,
      before: c[PATHS.mcp],
      after: mergeMcp(c[PATHS.mcp], input.serverUrl, input.mcpName, input.previousMcpName),
    },
    { path: PATHS.settings, before: c[PATHS.settings], after: mergeSettings(c[PATHS.settings], input.agentMarks) },
    { path: PATHS.gate, before: c[PATHS.gate], after: input.gateSource },
    { path: PATHS.config, before: c[PATHS.config], after: configJson(input, c[PATHS.config]) },
    {
      path: PATHS.gitignore,
      before: c[PATHS.gitignore],
      after: mergeGitignore(c[PATHS.gitignore]),
    },
    {
      path: PATHS.claudeMd,
      before: c[PATHS.claudeMd],
      after: mergeClaudeMd(c[PATHS.claudeMd], input),
    },
  ];
  changes.push(...planAgents(input.agents ?? [], c, input.force).changes);
  return changes.filter((ch) => ch.before !== ch.after);
}

export function mergeMcp(
  before: string | undefined,
  serverUrl: string,
  name: string = DEFAULT_MCP_NAME,
  previousName: string = DEFAULT_MCP_NAME,
): string {
  const obj = parseObject(before, PATHS.mcp);
  const servers = asObject(obj.mcpServers);
  // Si cambió el nombre, se saca sólo la entrada que había escrito init: dos servers que
  // apuntan al mismo sdlc dejan dos juegos de tools y el claim puede salir por cualquiera.
  if (previousName !== name) delete servers[previousName];
  servers[name] = { type: 'http', url: `${serverUrl.replace(/\/+$/, '')}/mcp` };
  obj.mcpServers = servers;
  return json(obj);
}

export function mergeSettings(before: string | undefined, marks: readonly AgentMark[] = []): string {
  const obj = parseObject(before, PATHS.settings);
  if (marks.includes('claude')) {
    // Marca de agente del hook de git (RFC gate-valida-desde-git): el resto del env queda como está.
    obj.env = { ...asObject(obj.env), SDLC_AGENT: AGENT_MARK_VALUE.claude };
  }
  const hooks = asObject(obj.hooks);
  // Sin el PreToolUse `pre-sdlc` (retirado en la #131): `withoutGate` quita el de un
  // init anterior, así que reinstalar lo limpia.
  hooks.PreToolUse = [...withoutGate(hooks.PreToolUse), hookEntry(PRE_MATCHER, 'pre')];
  hooks.PostToolUse = [...withoutGate(hooks.PostToolUse), hookEntry(POST_MATCHER, 'post')];
  hooks.SessionStart = [...withoutGate(hooks.SessionStart), SESSION_START_ENTRY];
  obj.hooks = hooks;

  const permissions = asObject(obj.permissions);
  const deny = Array.isArray(permissions.deny) ? (permissions.deny as unknown[]) : [];
  permissions.deny = [...deny, ...DENY_RULES.filter((r) => !deny.includes(r))];
  obj.permissions = permissions;
  return json(obj);
}

function hookEntry(matcher: string, mode: 'pre' | 'post') {
  return { matcher, hooks: [{ type: 'command', command: hookCommand(mode) }] };
}

/**
 * Sin matcher: corre en startup, resume, clear y compact. Con el digest al día es un GET,
 * una verificación local y el `PUT /catalog/claim` que declara el catálogo de la sesión
 * (historia #131). El timeout (segundos) acota lo que la sesión espera.
 */
const SESSION_START_ENTRY = {
  hooks: [{ type: 'command', command: sessionStartCommand(), timeout: 30 }],
};

/** Las entradas de hooks que no son del gate quedan tal cual; las del gate se reemplazan. */
function withoutGate(list: unknown): unknown[] {
  if (!Array.isArray(list)) return [];
  return list.filter((entry) => !JSON.stringify(entry).includes('sdlc-gate.mjs'));
}

function configJson(input: InstallInput, before: string | undefined): string {
  let installedFrom = input.installedFrom;
  if (before !== undefined) {
    const prev = parseObject(before, PATHS.config);
    // Se conserva el de la primera instalación: es el punto al que vuelve el rollback.
    if (typeof prev.installed_from === 'string') installedFrom = prev.installed_from;
  }
  return json({
    version: 1,
    server_url: input.serverUrl.replace(/\/+$/, ''),
    workspace: input.workspace,
    default_branch: input.defaultBranch,
    ...(input.protectedBranches ? { protected_branches: input.protectedBranches } : {}),
    exclude: input.exclude,
    ...(input.gate && input.gate.protectedPaths.length > 0 ? { protected_paths: input.gate.protectedPaths } : {}),
    ...(input.gate?.lockReproTests ? { lock_repro_tests: true } : {}),
    ...(input.gate?.release ? { release: input.gate.release } : {}),
    installed_from: installedFrom,
    ...(input.installedWith ? { installed_with: input.installedWith } : {}),
    ...(input.mcpName && input.mcpName !== DEFAULT_MCP_NAME ? { mcp_name: input.mcpName } : {}),
    ...(input.gitHook ? { git_hook: input.gitHook } : {}),
    ...(input.agentMarks && input.agentMarks.length > 0 ? { agent_marks: input.agentMarks } : {}),
    ...(input.ancestryAgents ? { agents: input.ancestryAgents } : {}),
  });
}

export function mergeGitignore(before: string | undefined): string {
  const text = before ?? '';
  const have = new Set(text.split('\n').map((l) => l.trim()));
  const missing = GITIGNORE_LINES.filter((l) => !have.has(l));
  if (missing.length === 0) return text;
  const sep = text === '' || text.endsWith('\n') ? '' : '\n';
  const header = text === '' ? '' : '\n';
  return `${text}${sep}${header}# sdlc (gate)\n${missing.join('\n')}\n`;
}

export function mergeClaudeMd(
  before: string | undefined,
  input: Pick<InstallInput, 'workspace' | 'exclude'>,
): string {
  const block = claudeMdBlock(input);
  const text = before ?? '';
  const start = text.indexOf(BLOCK_BEGIN);
  const end = text.indexOf(BLOCK_END);
  if (start !== -1 && end > start) {
    return text.slice(0, start) + block + text.slice(end + BLOCK_END.length);
  }
  const sep = text === '' ? '' : text.endsWith('\n') ? '\n' : '\n\n';
  return `${text}${sep}${block}\n`;
}

function claudeMdBlock(input: Pick<InstallInput, 'workspace' | 'exclude'>): string {
  const exclude = [...DEFAULT_EXCLUDE, ...input.exclude].map((e) => `\`${e}\``).join(', ');
  return [
    BLOCK_BEGIN,
    '## Flujo SDLC',
    '',
    `Este repo tiene el SDLC obligatorio activado (workspace \`${input.workspace}\`). Un gate en los hooks de Claude Code`,
    'deniega ediciones y commits que no pertenezcan a una historia reclamada.',
    '',
    '1. Al empezar la sesión corré `sdlc doctor`.',
    '2. No se trabaja en la branch default: creá una branch, o un worktree en `.claude/worktrees/{slug}` para trabajo en paralelo.',
    '3. Antes de editar, reclamá la historia con `claim_story`: el gate guarda el lease de la sesión.',
    '4. Cada `git commit`/`git push` se valida contra el server y queda registrado.',
    '5. Si el gate deniega, el mensaje dice el próximo paso. `sdlc bypass` es sólo para personas, desde una terminal.',
    '',
    'Precedencia: `CLAUDE.md`, `AGENTS.md` y `.claude/skills/` mandan sobre el catálogo; los controles del gate y del server se cumplen igual y, si chocan con una instrucción del repo, frenás y se lo reportás a la persona.',
    '',
    `No requieren historia: ${exclude}.`,
    'No se editan (sólo los cambia `sdlc init`): `.claude/settings*.json`, `.claude/hooks/sdlc-gate.mjs`, `.claude/sdlc/`, `.mcp.json`.',
    BLOCK_END,
  ].join('\n');
}

function parseObject(text: string | undefined, path: string): Record<string, unknown> {
  if (text === undefined || text.trim() === '') return {};
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new Error(`${path} no es JSON válido: arreglalo a mano antes de correr init`);
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v))
    throw new Error(`${path} no es un objeto JSON`);
  return v as Record<string, unknown>;
}

function asObject(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

function json(v: unknown): string {
  return JSON.stringify(v, null, 2) + '\n';
}
