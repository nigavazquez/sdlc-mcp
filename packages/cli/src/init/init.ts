import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Env } from '../credentials.js';
import {
  DEFAULT_EXCLUDE,
  DEFAULT_MCP_NAME,
  MCP_NAME_PATTERN,
  readConfig,
  type GateConfig,
} from '../gate/config.js';
import { gitTree } from '../gate/git.js';
import { repoId } from '../gate/remote.js';
import { fetchRepoConfig, type RepoConfigResult } from '../gate/repo-config-client.js';
import { fetchMergedNextStep } from '../doctor/merged-workspace.js';
import { getAccessToken, LoginRequiredError } from '../token.js';
import { homedir } from 'node:os';
import { agentPath, planAgents, readCatalogAgents } from './agents.js';
import { lineDiff } from './diff.js';
import {
  AGENT_MARKS,
  MANAGED_PATHS,
  PATHS,
  planInstall,
  type AgentMark,
  type FileChange,
  type InstallInput,
} from './plan.js';
import {
  commonDirOf,
  gitTooOld,
  gitVersion,
  installGitHook,
  MIN_GIT_VERSION,
  readGitHookState,
  uninstallGitHook,
} from './git-hook.js';
import { FROM_TERMINAL } from '../gate/agent-session.js';
import { rawOriginId } from '../gate/git-hook/tree.js';
import { MODE_RANK, modeOrEnforce, readModeFile, readRepoFile, writeModeFiles, type GitHookMode } from '../gate/git-hook/mode-file.js';

export const DEFAULT_SERVER = 'http://localhost:3100';

export interface Prompter {
  ask(question: string, defaultValue?: string): Promise<string>;
  confirm(question: string): Promise<boolean>;
}

export interface InitFlags {
  server?: string;
  workspace?: string;
  exclude?: string[];
  /** Aplica sin pedir confirmación (sólo con todo lo demás por flag). */
  yes?: boolean;
  /** `--no-agents`: no instala los subagentes del catálogo. */
  noAgents?: boolean;
  /** `--only agents`: sólo los subagentes (sin server, workspace ni gate). */
  only?: 'agents';
  /** `--force`: reescribe los subagentes gestionados que difieren del catálogo. */
  force?: boolean;
  /**
   * `--mcp-name`: nombre del server MCP con el que Claude Code lo conecta (default `sdlc`,
   * o el que dejó un `init` anterior).
   */
  mcpName?: string;
  /**
   * `--git-hook <off|observe|enforce>`: instala (observe, enforce) o saca (off) el hook `reference-transaction`
   * de git en `.git/sdlc/hooks` y lo activa con el hooks path local. Sin la flag no se toca el hook, salvo
   * para refrescarlo si el modo que ya está en la config es observe o enforce.
   */
  gitHook?: 'off' | 'observe' | 'enforce';
  /** `--agent <claude|opencode>` (repetible): agentes a los que se les escribe `SDLC_AGENT`. Sin flag: los de antes o `claude`. */
  agents?: AgentMark[];
}

export interface InitDeps {
  cwd: string;
  prompter: Prompter;
  log: (line: string) => void;
  gateSource: string;
  login: (serverUrl: string) => Promise<void>;
  /** Workspaces de la persona en ese server (vía `whoami`). */
  listWorkspaces: (serverUrl: string, token: string) => Promise<string[]>;
  flags?: InitFlags;
  /** Hay una persona del otro lado (TTY). Bajar el modo del hook de git sin eso se niega; `undefined` (tests) cuenta como sí. */
  isTTY?: boolean;
  /** Agente de la sesión en la que corre el CLI (`cliAgentSession`); bajar el modo del hook de git se niega con uno. */
  agentSession?: string | undefined;
  env?: Env;
  /** Versión y origen del CLI que instala; quedan en config.json para `doctor`. */
  installedWith?: { version: string; origin: 'npm' | 'monorepo' };
  /** HOME del catálogo local (para los tests). */
  home?: string;
  /** Rutas absolutas que se escriben en el sh del hook de git: `node` (default `process.execPath`) y el bundle `gate-hook.mjs`. */
  gitHookRuntime?: { node: string; entry: string };
  /** Si el workspace se unió a otro, el próximo paso que dice el server (para los tests); por defecto le pregunta. */
  mergedNextStep?: (q: { server: string; token: string; workspace: string; repo: string }) => Promise<string | undefined>;
  /** `GET /gate/repo-config` (para los tests); por defecto le pregunta al server. */
  repoConfig?: (q: {
    server: string;
    token: string;
    workspace: string;
    repo: string;
    defaultBranch: string;
  }) => Promise<RepoConfigResult>;
}

export interface InitResult {
  root: string;
  written: string[];
  /** `false` si la persona no confirmó: no se escribió nada. */
  applied: boolean;
}

/**
 * `sdlc init` (historia #13): asistente que habilita el SDLC obligatorio en un repo.
 * Pregunta server, workspace (elección explícita) y exclusiones, muestra el diff de cada
 * archivo y escribe sólo después de confirmar. Deja un `*.bak` sólo de lo que git no
 * respalda (archivo sin trackear o con cambios sin commitear): el resto se recupera con git.
 */
/** Sin preguntas sólo con `--yes`: `--only agents` también confirma salvo que se pase. */
export function isUnattended(flags: InitFlags): boolean {
  if (!flags.yes) return false;
  return flags.only === 'agents' || Boolean(flags.server && flags.workspace && flags.exclude);
}

export async function runInit(deps: InitDeps): Promise<InitResult> {
  const flags = deps.flags ?? {};
  const env = deps.env ?? process.env;
  const tree = gitTree(deps.cwd);
  if (!tree) throw new Error('no es un repo git: corré `sdlc init` dentro del repo');
  if (tree.top !== tree.mainRoot)
    throw new Error(`corré \`sdlc init\` desde el checkout principal (${tree.mainRoot})`);
  const root = tree.mainRoot;
  const agentInputs = () => {
    const agents = flags.noAgents ? [] : readCatalogAgents(deps.home ?? homedir());
    if (!flags.noAgents && agents.length === 0)
      deps.log('Sin catálogo local: no se instalan subagentes (corré `sdlc catalog sync`).');
    return {
      agents,
      current: Object.fromEntries(
        agents.map((a) => [agentPath(a.id), readIfExists(join(root, agentPath(a.id)))]),
      ),
    };
  };
  if (flags.only === 'agents') {
    const { agents, current } = agentInputs();
    if (agents.length === 0 && !flags.noAgents) {
      deps.log('No hay subagentes en el catálogo local: no se instaló nada.');
      return { root, written: [], applied: true };
    }
    const plan = planAgents(agents, current, flags.force);
    return applyChanges(deps, root, plan.changes, plan.warnings, flags);
  }
  const previous = readPrevious(root);
  // El modo RESUELTO (git viejo o ausente lo baja a off) es el que se compara con el vigente, antes de escribir nada.
  const gitHook = resolveGitHookMode(deps, root, flags, previous);
  requireTtyToLower(deps, root, gitHook, previous);
  const previousMcpName = previous?.mcp_name ?? DEFAULT_MCP_NAME;
  const mcpName = (flags.mcpName ?? previousMcpName).trim();
  if (!MCP_NAME_PATTERN.test(mcpName))
    throw new Error(`--mcp-name "${mcpName}" no es un nombre de server MCP: usá letras, números, - o _`);

  const server = (
    flags.server ??
    (await deps.prompter.ask('URL del server sdlc', previous?.server_url ?? DEFAULT_SERVER))
  )
    .trim()
    .replace(/\/+$/, '');
  requireTerminalToRepoint(deps, root, server, previous);

  let token: string;
  try {
    token = await getAccessToken(server, { env });
  } catch (err) {
    if (!(err instanceof LoginRequiredError)) throw err;
    deps.log(`No hay sesión con ${server}: abriendo el login.`);
    await deps.login(server);
    token = await getAccessToken(server, { env });
  }

  // Un workspace unido a otro ya no recibe trabajo: se avisa (o se frena, si lo piden con --workspace) y se nombra el destino.
  const mergedStep = (ws: string) =>
    (deps.mergedNextStep ?? ((a) => fetchMergedNextStep(a.server, a.token, { workspace: a.workspace, repo: a.repo })))({
      server,
      token,
      workspace: ws,
      repo: repoId(root),
    });
  const mergedMsg = (ws: string, step: string) => `el workspace "${ws}" se unió a otro y ya no recibe trabajo: ${step}`;
  if (flags.workspace !== undefined) {
    const step = await mergedStep(flags.workspace);
    if (step) throw new Error(mergedMsg(flags.workspace, step));
  } else if (previous?.workspace) {
    const step = await mergedStep(previous.workspace);
    if (step) deps.log(`Atención: ${mergedMsg(previous.workspace, step)}`);
  }
  const workspaces = await deps.listWorkspaces(server, token);
  if (workspaces.length === 0) {
    throw new Error(
      'tu usuario no pertenece a ningún workspace en ese server: pedile a un admin que te agregue',
    );
  }
  const workspace = await chooseWorkspace(deps, workspaces, flags.workspace);
  if (flags.workspace === undefined && workspace !== previous?.workspace) {
    const step = await mergedStep(workspace);
    if (step) throw new Error(mergedMsg(workspace, step));
  }

  const exclude =
    flags.exclude ??
    (await askExclude(deps, previous && previous.workspace === workspace ? previous.exclude : []));

  const agentMarks = flags.agents ?? previous?.agent_marks ?? (['claude'] as AgentMark[]);
  for (const a of agentMarks) {
    if (!AGENT_MARKS.includes(a)) throw new Error(`--agent "${a}" no es un agente conocido (${AGENT_MARKS.join(', ')})`);
  }
  if (agentMarks.includes('opencode')) {
    deps.log(
      'opencode: su config no admite variables de entorno para los comandos que corre (spike de H8): lanzalo con ' +
        '`sdlc agent run opencode`, que exporta SDLC_AGENT=opencode. Sin la marca el hook igual lo detecta por el árbol ' +
        'de procesos mientras `opencode` esté en process.gate.agents.',
    );
  }
  const { agents, current: agentFiles } = agentInputs();
  for (const w of planAgents(agents, agentFiles, flags.force).warnings) deps.log(`Atención: ${w}`);
  const defaultBranch = detectDefaultBranch(root, tree.branch);
  const { protectedBranches, gate } = await resolveRepoConfig(deps, {
    root,
    server,
    token,
    workspace,
    defaultBranch,
    previous,
  });
  const changes = planInstall({
    serverUrl: server,
    workspace,
    exclude,
    defaultBranch,
    ...(protectedBranches ? { protectedBranches } : {}),
    ...(gate ? { gate } : {}),
    installedFrom: headCommit(root),
    gateSource: deps.gateSource,
    mcpName,
    previousMcpName,
    ...(deps.installedWith ? { installedWith: deps.installedWith } : {}),
    ...(gitHook ? { gitHook } : {}),
    agentMarks,
    ...(previous?.agents ? { ancestryAgents: previous.agents } : {}),
    current: {
      ...Object.fromEntries(MANAGED_PATHS.map((p) => [p, readIfExists(join(root, p))])),
      ...agentFiles,
    },
    agents,
    ...(flags.force ? { force: true } : {}),
  });

  if (changes.length === 0) {
    deps.log('Nada que cambiar: el repo ya tiene sdlc instalado con esta configuración.');
    applyGitHook(deps, root, gitHook, flags, previous);
    warnIgnored(deps, root);
    return { root, written: [], applied: true };
  }

  for (const ch of changes) showDiff(deps, ch);
  if (!flags.yes && !(await deps.prompter.confirm(`¿Escribir estos ${changes.length} archivos?`))) {
    deps.log('Cancelado: no se escribió nada.');
    return { root, written: [], applied: false };
  }

  const backups = changes.filter((ch) => write(root, ch)).map((ch) => `${ch.path}.bak`);
  applyGitHook(deps, root, gitHook, flags, previous);
  warnIgnored(deps, root);
  deps.log('');
  deps.log(`Listo. Se escribieron ${changes.length} archivos.`);
  if (backups.length > 0) deps.log(`Backup de lo que git no respalda: ${backups.join(', ')}.`);
  deps.log(
    'Siguiente: reiniciá la sesión de Claude Code (los hooks se leen al arrancar). Ahora corre `sdlc doctor`.',
  );
  return { root, written: changes.map((c) => c.path), applied: true };
}

/**
 * En una sesión de agente (`!sdlc init` dentro de Claude Code también lo es) `init` puede refrescar el repo, pero no
 * apuntar el gate a otro server ni cambiar la identidad fijada en `sdlc/repo`: apuntar el hook a otro server sería un
 * bypass completo. Esos cambios se hacen desde una terminal fuera de la sesión del agente.
 */
function requireTerminalToRepoint(
  deps: InitDeps,
  root: string,
  server: string,
  previous: GateConfig | undefined,
): void {
  if (!deps.agentSession) return;
  const norm = (u: string) => u.trim().replace(/\/+$/, '');
  if (previous?.server_url && norm(previous.server_url) !== norm(server)) {
    throw new Error(
      `cambiar la URL del server (${previous.server_url} → ${server}) no se hace desde una sesión de agente (${deps.agentSession}): ${FROM_TERMINAL}`,
    );
  }
  const pinned = readRepoFile(commonDirOf(root));
  const origin = rawOriginId(commonDirOf(root));
  if (pinned !== undefined && origin !== pinned) {
    throw new Error(
      `cambiar la identidad del repo fijada por init (${pinned} → ${origin ?? 'sin origin'}) no se hace desde una sesión de agente (${deps.agentSession}): ${FROM_TERMINAL}`,
    );
  }
}

/** Modo del archivo `sdlc/mode`: `enforce` si no se lee, `undefined` si no existe. */
function fileGitHookMode(root: string): GitHookMode | undefined {
  try {
    const read = readModeFile(commonDirOf(root));
    return read.kind === 'missing' ? undefined : modeOrEnforce(read);
  } catch {
    return undefined;
  }
}

/**
 * Modo vigente del hook de git: el archivo `<git dir común>/sdlc/mode`; sin archivo (repo instalado antes de que
 * existiera) el `git_hook` de la config, y con el archivo ilegible `enforce`.
 */
export function currentGitHookMode(root: string, previous: GateConfig | undefined): GitHookMode {
  let read;
  try {
    read = readModeFile(commonDirOf(root));
  } catch {
    return previous?.git_hook ?? 'off';
  }
  // Sin archivo (repo instalado antes de que existiera) NO vale enforce aunque el hook esté instalado: el rollout migra
  // los repos que hoy están en observe con `sdlc init` en el modo que ya tenía la config, y con enforce de acá ese init
  // contaría como "bajar" y se negaría dentro de Claude Code. Quien manda hasta entonces es el `git_hook` de la config.
  if (read.kind === 'missing') return previous?.git_hook ?? 'off';
  return modeOrEnforce(read);
}

/** Bajar el modo (incluido `--git-hook off`) lo pide una persona en una terminal, igual que el bypass. */
function requireTtyToLower(
  deps: InitDeps,
  root: string,
  requested: GitHookMode | undefined,
  previous: GateConfig | undefined,
): void {
  if (requested === undefined) return;
  const current = currentGitHookMode(root, previous);
  const lowering = MODE_RANK[requested] < MODE_RANK[current];
  if (lowering && deps.agentSession) {
    throw new Error(
      `bajar el modo del hook de git (de ${current} a ${requested}) no se hace desde una sesión de agente (${deps.agentSession}): ${FROM_TERMINAL}. ` +
        'Subir o mantener el modo sí se puede',
    );
  }
  if (deps.isTTY !== false) return;
  if (lowering) {
    throw new Error(
      `bajar el modo del hook de git (de ${current} a ${requested}) necesita una terminal interactiva: lo hace una persona, no un agente. ` +
        'Subir el modo (observe, enforce) sí se puede sin terminal',
    );
  }
}

/** Modo del hook de git: la flag, o el que ya tenía la config. Con git viejo queda en `off` y avisa. */
function resolveGitHookMode(
  deps: InitDeps,
  root: string,
  flags: InitFlags,
  previous: GateConfig | undefined,
): 'off' | 'observe' | 'enforce' | undefined {
  // Sin la flag manda el ARCHIVO de modo si existe (un checkout de la config versionada a observe no baja el modo);
  // la config sólo cuenta cuando no hay archivo (la migración de un repo instalado antes).
  const mode = flags.gitHook ?? fileGitHookMode(root) ?? previous?.git_hook;
  if (mode === undefined || mode === 'off') return mode;
  if (gitTooOld(gitVersion())) {
    deps.log(
      `Atención: git ${gitVersion() ?? 'desconocido'} no tiene el hook reference-transaction (hace falta ≥ ${MIN_GIT_VERSION}): ` +
        'el hook de git queda en off. Actualizá git y corré `sdlc init --git-hook observe`.',
    );
    return 'off';
  }
  return mode;
}

/** Instala, refresca o saca el hook de git según el modo (`.git/config`, no es un archivo del repo). */
function applyGitHook(
  deps: InitDeps,
  root: string,
  mode: 'off' | 'observe' | 'enforce' | undefined,
  flags: InitFlags,
  previous: GateConfig | undefined,
): void {
  if (mode === 'off') {
    if (flags.gitHook === undefined && previous?.git_hook === 'off') return;
    const r = uninstallGitHook(root);
    writeModeFiles(commonDirOf(root), 'off', undefined);
    if (r.removed || flags.gitHook === 'off') {
      deps.log(
        r.restored === undefined
          ? 'Hook de git: sacado; el hooks path local quedó sin definir.'
          : `Hook de git: sacado; el hooks path local volvió a ${r.restored}.`,
      );
    }
    return;
  }
  if (mode !== 'observe' && mode !== 'enforce') return;
  const runtime = deps.gitHookRuntime;
  if (!runtime) {
    deps.log('Atención: este CLI no trae el bundle gate-hook.mjs: no se instaló el hook de git.');
    return;
  }
  const origin = rawOriginId(commonDirOf(root));
  const r = installGitHook({
    root,
    node: runtime.node,
    entry: runtime.entry,
    ...(previous?.agents ? { agents: previous.agents } : {}),
    mode,
    // La misma lectura cruda del config que hace el hook (no `git remote get-url`, que expande insteadOf).
    ...(origin ? { repo: origin } : {}),
  });
  deps.log(`Hook de git (${mode}): instalado en ${r.hooksDir}.`);
  if (r.previous !== undefined) {
    deps.log(
      `  Encadena el hooks path anterior (${r.previous}): ${r.wrappers.length} hooks enlazados (${r.wrappers.join(', ') || 'ninguno'}). ` +
        'Se guarda en sdlc.previousHooksPath; `sdlc init --git-hook off` lo restaura.',
    );
  }
  if (readGitHookState(root).hooksDir !== r.hooksDir) deps.log('Atención: el hook no quedó activo.');
}

interface ResolvedRepoConfig {
  protectedBranches: string[] | undefined;
  gate: InstallInput['gate'];
}

/** Las puertas que ya tenía el config local, para conservarlas si no hay respuesta del server. */
function gateOf(c: GateConfig | undefined): InstallInput['gate'] {
  if (!c) return undefined;
  return {
    protectedPaths: c.protected_paths ?? [],
    lockReproTests: c.lock_repro_tests === true,
    ...(c.release ? { release: c.release } : {}),
  };
}

/**
 * Las ramas protegidas y las puertas del repo según el server (RFC jira-y-flujo-configurable,
 * playbook-metricas-evals-puertas). Un 404, un error o un repo sin remote `origin` no escriben
 * nada nuevo: se conserva lo que había (sin red no se pierde una protección) y se avisa.
 */
async function resolveRepoConfig(
  deps: InitDeps,
  q: {
    root: string;
    server: string;
    token: string;
    workspace: string;
    defaultBranch: string;
    previous: GateConfig | undefined;
  },
): Promise<ResolvedRepoConfig> {
  const same = q.previous && q.previous.workspace === q.workspace ? q.previous : undefined;
  const kept: ResolvedRepoConfig = { protectedBranches: same?.protected_branches, gate: gateOf(same) };
  const repo = repoId(q.root);
  if (repo.startsWith('local:')) return kept;
  const ask =
    deps.repoConfig ??
    ((a) =>
      fetchRepoConfig(a.server, a.token, {
        workspace: a.workspace,
        repo: a.repo,
        defaultBranch: a.defaultBranch,
      }));
  const res = await ask({
    server: q.server,
    token: q.token,
    workspace: q.workspace,
    repo,
    defaultBranch: q.defaultBranch,
  });
  if (res.kind === 'ok') {
    const d = res.data;
    return {
      protectedBranches: d.protected_branches,
      gate: {
        protectedPaths: d.protected_paths ?? [],
        lockReproTests: d.lock_repro_tests === true,
        ...(d.release ? { release: d.release } : {}),
      },
    };
  }
  deps.log(
    res.kind === 'not_found'
      ? 'Atención: el server no tiene /gate/repo-config (es más viejo que este CLI): sin ramas protegidas extra ni puertas.'
      : `Atención: no se pudieron pedir las ramas protegidas (${res.detail}): sin ramas extra ni puertas nuevas.`,
  );
  return kept;
}

/** `--only agents`: muestra, confirma y escribe sólo los subagentes. */
async function applyChanges(
  deps: InitDeps,
  root: string,
  changes: FileChange[],
  warnings: string[],
  flags: InitFlags,
): Promise<InitResult> {
  for (const w of warnings) deps.log(`Atención: ${w}`);
  if (changes.length === 0) {
    deps.log('Nada que cambiar: los subagentes ya están al día.');
    return { root, written: [], applied: true };
  }
  for (const ch of changes) showDiff(deps, ch);
  if (!flags.yes && !(await deps.prompter.confirm(`¿Escribir estos ${changes.length} archivos?`))) {
    deps.log('Cancelado: no se escribió nada.');
    return { root, written: [], applied: false };
  }
  for (const ch of changes) write(root, ch);
  deps.log(
    `Listo. Se escribieron ${changes.length} subagentes. Reiniciá la sesión de Claude Code.`,
  );
  return { root, written: changes.map((c) => c.path), applied: true };
}

async function chooseWorkspace(
  deps: InitDeps,
  workspaces: string[],
  flag: string | undefined,
): Promise<string> {
  if (flag !== undefined) {
    if (!workspaces.includes(flag))
      throw new Error(
        `no pertenecés al workspace "${flag}". Tus workspaces: ${workspaces.join(', ')}`,
      );
    return flag;
  }
  deps.log('Tus workspaces:');
  for (const ws of workspaces) deps.log(`  - ${ws}`);
  // Sin default a propósito: el workspace separa clientes y se elige explícitamente.
  for (let attempt = 0; attempt < 3; attempt++) {
    const answer = (
      await deps.prompter.ask('Workspace para este repo (escribilo tal cual)')
    ).trim();
    if (workspaces.includes(answer)) return answer;
    deps.log(`"${answer}" no está en tu lista.`);
  }
  throw new Error('no se eligió un workspace válido');
}

async function askExclude(deps: InitDeps, previous: string[]): Promise<string[]> {
  deps.log(`Exclusiones por defecto (no piden historia): ${DEFAULT_EXCLUDE.join(', ')}`);
  const answer = await deps.prompter.ask(
    'Exclusiones extra, separadas por coma (vacío = ninguna)',
    previous.join(', '),
  );
  return answer
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function showDiff(deps: InitDeps, ch: FileChange): void {
  deps.log('');
  deps.log(`── ${ch.path} ${ch.before === undefined ? '(nuevo)' : '(modificado)'}`);
  if (ch.path === PATHS.gate) {
    deps.log(`  gate del SDLC (${ch.after.length} bytes)`);
    return;
  }
  for (const line of lineDiff(ch.before, ch.after)) deps.log(line);
}

/**
 * Los archivos de init tienen que versionarse: si no, el gate sólo existe en este clon.
 * Git no deja re-incluir un archivo de un directorio ignorado (`.claude/`), así que no se
 * toca el `.gitignore` del usuario: se avisa qué cambiar.
 */
export function ignoredManagedPaths(root: string): string[] {
  try {
    const out = execFileSync('git', ['check-ignore', '--no-index', ...MANAGED_PATHS], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.split('\n').filter(Boolean);
  } catch (err) {
    // Sale con 1 cuando ninguno está ignorado.
    if ((err as { status?: number }).status === 1) return [];
    throw err;
  }
}

function warnIgnored(deps: InitDeps, root: string): void {
  const ignored = ignoredManagedPaths(root);
  if (ignored.length === 0) return;
  deps.log('');
  deps.log(`Atención: .gitignore ignora ${ignored.join(', ')}.`);
  deps.log(
    'Así el gate sólo queda en este clon. Para versionarlo, reemplazá `.claude/` por `.claude/*` y agregá:',
  );
  deps.log('  !.claude/settings.json');
  deps.log('  !.claude/hooks/');
  deps.log('  !.claude/sdlc/');
  deps.log('Después commiteá esos archivos junto con .mcp.json y CLAUDE.md.');
}

/** Escribe el cambio; devuelve `true` si dejó un `.bak`. */
function write(root: string, ch: FileChange): boolean {
  const abs = join(root, ch.path);
  mkdirSync(dirname(abs), { recursive: true });
  const backup = ch.before !== undefined && !backedByGit(root, ch.path);
  if (backup) writeFileSync(`${abs}.bak`, ch.before!);
  writeFileSync(abs, ch.after);
  if (ch.path === PATHS.gate) chmodSync(abs, 0o755);
  return backup;
}

/**
 * `true` si git ya guarda el contenido actual: el archivo está trackeado y sin cambios
 * sin commitear. Ante cualquier duda (no trackeado, git falla) se deja el `.bak`.
 */
export function backedByGit(root: string, path: string): boolean {
  try {
    git(root, ['ls-files', '--error-unmatch', '--', path]);
    return git(root, ['status', '--porcelain', '--', path]) === '';
  } catch {
    return false;
  }
}

function readIfExists(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
}

function readPrevious(root: string): GateConfig | undefined {
  try {
    return readConfig(root);
  } catch {
    return undefined;
  }
}

/** La branch default sale de `origin/HEAD`; sin remote, la branch actual del checkout principal. */
function detectDefaultBranch(root: string, current: string): string {
  try {
    const ref = git(root, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
    return ref.replace(/^origin\//, '');
  } catch {
    return current === 'HEAD' ? 'main' : current;
  }
}

function headCommit(root: string): string {
  try {
    return git(root, ['rev-parse', 'HEAD']);
  } catch {
    return 'none';
  }
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}
