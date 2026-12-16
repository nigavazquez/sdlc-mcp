import { spawnSync } from 'node:child_process';
import { tryGlobToRegExp } from '../gate/glob.js';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fetchMergedNextStep } from './merged-workspace.js';
import type { Env } from '../credentials.js';
import { readConfig, type GateConfig } from '../gate/config.js';
import { gitTree } from '../gate/git.js';
import { repoId } from '../gate/remote.js';
import { fetchRepoConfig, type RepoConfigData } from '../gate/repo-config-client.js';
import {
  hookCommand,
  isCatalogHookCommand,
  isLegacyPreSdlcCommand,
  LEGACY_PRE_SDLC_MATCHER,
} from '../hooks.js';
import { localCatalogClaim, readCurrent, readManifest } from '../catalog/store.js';
import { PATHS } from '../init/plan.js';
import {
  agentPath,
  isManagedAgent,
  isValidAgentId,
  MIN_CLAUDE_CODE,
  readCatalogAgents,
  versionLess,
} from '../init/agents.js';
import { getAccessToken } from '../token.js';
import { dryRunGate } from './dry-run.js';
import { gitHookChecks, type GitHookCheckDeps } from './git-hook-checks.js';
import {
  auditSettings,
  missingDenyRules,
  settingsSources,
  type SettingsSource,
} from './settings-audit.js';

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
  /**
   * Aviso: se informa (`!`) pero no cuenta como falla. Los chequeos del catálogo local
   * (historia #110) son avisos porque sin catálogo todo funciona, sólo gasta más tokens.
   */
  advisory?: boolean;
}

/** Tope del `GET /catalog/current` de doctor: sin red, doctor no se queda esperando. */
const CATALOG_TIMEOUT_MS = 3000;

export interface DoctorDeps extends GitHookCheckDeps {
  cwd: string;
  log: (line: string) => void;
  /** El gate que trae este CLI: el instalado tiene que ser igual. */
  bundledGate: string;
  listWorkspaces: (serverUrl: string, token: string) => Promise<string[]>;
  env?: Env;
  /** Para los tests: los niveles de settings a revisar. */
  sources?: SettingsSource[];
  nodeVersion?: string;
  /** Para los tests: el HOME del catálogo local. */
  home?: string;
  /** Para los tests: reemplaza a `fetch` en las consultas al server (well-known, catálogo y repo-config). */
  fetch?: typeof fetch;
  /** Para los tests: la versión de Claude Code (`undefined` = no se pudo averiguar). */
  claudeVersion?: () => string | undefined;
  /** `agents`: sólo el chequeo de subagentes (para `init --only agents`, sin gate ni hooks). */
  only?: 'agents';
}

/**
 * `sdlc doctor` (historia #14): diagnóstico del repo habilitado y dry-run del gate. Sale
 * con código distinto de 0 si cualquier chequeo falla.
 */
export async function runDoctor(
  deps: DoctorDeps,
): Promise<{ checks: DoctorCheck[]; exitCode: number }> {
  const checks: DoctorCheck[] = [];
  const add: Add = (name, ok, detail, advisory) =>
    checks.push({ name, ok, detail, ...(advisory ? { advisory } : {}) });

  const major = Number((deps.nodeVersion ?? process.versions.node).split('.')[0]);
  add(
    'node',
    major >= 20,
    `v${deps.nodeVersion ?? process.versions.node}${major >= 20 ? '' : ' (hace falta ≥ 20)'}`,
  );

  const tree = gitTree(deps.cwd);
  if (!tree) {
    add('repo', false, 'no es un repo git');
    return finish(deps, checks);
  }
  const root = tree.mainRoot;

  if (deps.only === 'agents') {
    agentsCheck(deps, root, add);
    return finish(deps, checks);
  }

  let config: GateConfig | undefined;
  try {
    config = readConfig(root);
    add('config', true, `workspace ${config.workspace}, server ${config.server_url}`);
  } catch (err) {
    add('config', false, `${(err as Error).message}: corré \`sdlc init\``);
  }

  const gatePath = join(root, PATHS.gate);
  if (!existsSync(gatePath)) {
    add('gate', false, `falta ${PATHS.gate}: corré \`sdlc init\``);
  } else {
    const same = sha(readFileSync(gatePath, 'utf8')) === sha(deps.bundledGate);
    const origin =
      config?.installed_with?.origin ?? 'origen desconocido: reinstalá con `sdlc init`';
    add(
      'versión del gate',
      same,
      `${gateVersion(gatePath)} (${origin})` +
        (same ? '' : ': distinta de la de este CLI, corré `sdlc init` para actualizarla'),
    );
  }

  add(
    'hooks',
    hooksInstalled(join(root, PATHS.settings)),
    'PreToolUse y PostToolUse del gate en .claude/settings.json',
  );
  claimMatcherCheck(root, config, add);
  catalogHooksCheck(join(root, PATHS.settings), add);
  agentsCheck(deps, root, add);
  const missing = missingDenyRules(join(root, PATHS.settings));
  add(
    'permissions.deny',
    missing.length === 0,
    missing.length === 0 ? 'las reglas del gate están' : `faltan: ${missing.join(', ')}`,
  );

  const problems = auditSettings(deps.sources ?? settingsSources(root));
  add(
    'settings que anulan el gate',
    problems.length === 0,
    problems.length === 0 ? 'ninguno en usuario, proyecto, local ni managed' : problems.join('; '),
  );

  if (config) await serverChecks(deps, config, add, root);
  else catalogCheck(deps, undefined, add);

  if (config) await gitHookChecks(deps, root, config, add);

  const invalidRules = (config?.protected_paths ?? []).filter((r) => !tryGlobToRegExp(r.path));
  if (invalidRules.length > 0) {
    add(
      'protected_paths',
      false,
      `regla inválida, el gate la ignora: ${invalidRules.map((r) => r.path).join(', ')} (corregí el glob en process.gate.by_repo)`,
      true,
    );
  }

  if (existsSync(gatePath)) {
    for (const c of dryRunGate(gatePath, config?.protected_paths ?? [], {
      lockRepro: config?.lock_repro_tests === true,
      ...(config?.release ? { release: config.release } : {}),
    })) {
      add(
        `dry-run: ${c.name}`,
        c.ok,
        `esperado ${c.expected}, dio ${c.got}${c.reason && !c.ok ? ` (${c.reason})` : ''}`,
      );
    }
  }
  return finish(deps, checks);
}

/** Subagentes y versión de Claude Code (historia #157): avisos, nunca fallan. */
function agentsCheck(deps: DoctorDeps, root: string, add: Add): void {
  const agents = readCatalogAgents(deps.home ?? homedir());
  if (agents.length > 0) {
    const missing: string[] = [];
    const stale: string[] = [];
    const own: string[] = [];
    const invalid: string[] = [];
    for (const a of agents) {
      if (!isValidAgentId(a.id)) {
        invalid.push(JSON.stringify(a.id));
        continue;
      }
      const p = join(root, agentPath(a.id));
      if (!existsSync(p)) missing.push(a.id);
      else {
        const actual = readFileSync(p, 'utf8');
        if (actual === a.content) continue;
        if (isManagedAgent(actual)) stale.push(a.id);
        else own.push(a.id);
      }
    }
    const problems = [
      ...(invalid.length ? [`ids inválidos en el catálogo: ${invalid.join(', ')}`] : []),
      ...(missing.length ? [`faltan: ${missing.join(', ')}`] : []),
      ...(stale.length ? [`desactualizados: ${stale.join(', ')}`] : []),
    ];
    const ownNote = own.length ? ` (propio, no gestionado: ${own.join(', ')})` : '';
    add(
      'subagentes',
      problems.length === 0,
      problems.length === 0
        ? `${agents.length} en .claude/agents/${ownNote}`
        : `${problems.join('; ')}: corré \`sdlc init --only agents\` (con --force para reescribir los desactualizados)${ownNote}`,
      true,
    );
  }
  const version = deps.claudeVersion ? deps.claudeVersion() : claudeCodeVersion();
  if (version && versionLess(version, MIN_CLAUDE_CODE)) {
    add(
      'versión de Claude Code',
      false,
      `${version} es menor que ${MIN_CLAUDE_CODE}, la probada en el spike de subagentes: actualizá Claude Code`,
      true,
    );
  }
}

function claudeCodeVersion(): string | undefined {
  try {
    const r = spawnSync('claude', ['--version'], { encoding: 'utf8', timeout: 5000 });
    return /(\d+\.\d+\.\d+)/.exec(r.stdout ?? '')?.[1];
  } catch {
    return undefined;
  }
}

type Add = (name: string, ok: boolean, detail: string, advisory?: boolean) => void;

async function serverChecks(deps: DoctorDeps, config: GateConfig, add: Add, root: string) {
  try {
    const res = await (deps.fetch ?? fetch)(`${config.server_url}/.well-known/oauth-authorization-server`, {
      signal: AbortSignal.timeout(3000),
    });
    add(
      'server',
      res.ok,
      res.ok ? `${config.server_url} responde` : `${config.server_url} respondió ${res.status}`,
    );
    if (!res.ok) {
      repoConfigSkipped(config, root, `el server respondió ${res.status}`, add);
      return;
    }
  } catch {
    add('server', false, `${config.server_url} no responde`);
    catalogCheck(deps, undefined, add);
    repoConfigSkipped(config, root, 'el server no responde', add);
    return;
  }
  let token: string;
  try {
    token = await getAccessToken(config.server_url, { env: deps.env ?? process.env });
    add('token', true, 'sesión vigente');
  } catch (err) {
    add('token', false, (err as Error).message);
    catalogCheck(deps, undefined, add);
    repoConfigSkipped(config, root, 'sin sesión vigente', add);
    return;
  }
  catalogCheck(deps, await serverCatalogDigest(deps, config.server_url, token), add);
  const mergedStep = await fetchMergedNextStep(
    config.server_url,
    token,
    { workspace: config.workspace, repo: repoId(root) },
    deps.fetch ?? fetch,
  );
  if (mergedStep) add('workspace unido', false, `${config.workspace} ya no recibe trabajo: ${mergedStep}`);
  try {
    const workspaces = await deps.listWorkspaces(config.server_url, token);
    const member = workspaces.includes(config.workspace);
    add(
      'membresía',
      member,
      member
        ? `sos miembro de ${config.workspace}`
        : `no sos miembro de ${config.workspace} (tus workspaces: ${workspaces.join(', ') || 'ninguno'})`,
    );
  } catch (err) {
    add('membresía', false, (err as Error).message);
  }
  await repoConfigCheck(deps, config, token, root, add);
}

/**
 * Un chequeo no desaparece porque un paso previo falló o tardó: si no se pudo consultar al
 * server, `ramas protegidas` y `puertas del gate` salen igual, como aviso con el motivo.
 */
function repoConfigSkipped(config: GateConfig, root: string, why: string, add: Add): void {
  const local = [...new Set([config.default_branch, ...(config.protected_branches ?? [])])];
  const sinOrigin = repoId(root).startsWith('local:');
  add(
    'ramas protegidas',
    sinOrigin,
    sinOrigin
      ? `${local.join(', ')} (sin remote origin: no se consulta al server)`
      : `no se consultó /gate/repo-config (${why}): sin ramas extra (${local.join(', ')})`,
    true,
  );
  gatesCheck(config, undefined, add, sinOrigin);
}

/**
 * Ramas protegidas, origen y modo de creación del workspace, y si el repo figura en algún
 * `component_map` (RFC jira-y-flujo-configurable). Son avisos: un server viejo (404) o sin
 * red sólo significa "sin ramas extra", como antes.
 */
async function repoConfigCheck(
  deps: DoctorDeps,
  config: GateConfig,
  token: string,
  root: string,
  add: Add,
): Promise<void> {
  const name = 'ramas protegidas';
  const repo = repoId(root);
  const local = [...new Set([config.default_branch, ...(config.protected_branches ?? [])])];
  if (repo.startsWith('local:')) {
    add(name, true, `${local.join(', ')} (sin remote origin: no se consulta al server)`, true);
    gatesCheck(config, undefined, add, true);
    return;
  }
  const res = await fetchRepoConfig(
    config.server_url,
    token,
    { workspace: config.workspace, repo, defaultBranch: config.default_branch },
    deps.fetch ?? fetch,
  );
  if (res.kind === 'not_found') {
    add(
      name,
      false,
      `el server no tiene /gate/repo-config (más viejo que este CLI): se toma como sin ramas extra (${local.join(', ')}). Origen y modo de creación del workspace: desconocidos`,
      true,
    );
    gatesCheck(config, undefined, add);
    return;
  }
  if (res.kind === 'error') {
    add(name, false, `no se pudo consultar /gate/repo-config (${res.detail}): sin ramas extra`, true);
    gatesCheck(config, undefined, add);
    return;
  }
  const d = res.data;
  const want = [...new Set([config.default_branch, ...d.protected_branches])];
  const missing = want.filter((b) => !local.includes(b));
  const info =
    `origen ${d.origin}, creación ${d.creation}, ` +
    (d.in_component_map ? 'el repo figura en un component_map' : 'el repo no figura en ningún component_map');
  add(
    name,
    missing.length === 0,
    missing.length === 0
      ? `${local.join(', ')} (${info})`
      : `el server protege ${want.join(', ')} y el config local no tiene ${missing.join(', ')}: corré \`sdlc init\` (${info})`,
    true,
  );
  gatesCheck(config, d, add);
}

/** `rutas protegidas (2), tests del repro bloqueados, release cli-v*, server-v*`; vacío si no hay puertas. */
function describeGates(g: {
  protected_paths?: unknown[] | undefined;
  lock_repro_tests?: boolean | undefined;
  release?: { tag_patterns: string[] } | undefined;
}): string[] {
  const out: string[] = [];
  if (g.protected_paths && g.protected_paths.length > 0) out.push(`rutas protegidas (${g.protected_paths.length})`);
  if (g.lock_repro_tests) out.push('tests del repro bloqueados');
  if (g.release) out.push(`release ${g.release.tag_patterns.join(', ')}`);
  return out;
}

/**
 * Puertas opcionales (`process.gate`, RFC playbook-metricas-evals-puertas): muestra las del config
 * local y, si el server contestó, las compara con las suyas igual que las ramas protegidas. Sin
 * puertas en ninguno de los dos lados no dice nada: el gate se comporta como siempre. Informativo
 * (no frena el exit code): son opcionales y un config sin ellas es válido.
 */
function gatesCheck(config: GateConfig, server: RepoConfigData | undefined, add: Add, sinOrigin = false): void {
  const name = 'puertas del gate';
  const local = describeGates(config);
  if (!server && sinOrigin) {
    // Sin remote origin no se consulta al server: no es una consulta fallida.
    if (local.length > 0) add(name, true, `${local.join('; ')} (sin remote origin: no se compara con el server)`, true);
    return;
  }
  if (!server) {
    // Sin respuesta del server no se sabe si hay puertas: aviso (!), nunca ✓.
    add(
      name,
      false,
      local.length > 0
        ? `${local.join('; ')} (no se pudo comparar con el server)`
        : 'no se pudo comparar con el server (sin puertas en el config local)',
      true,
    );
    return;
  }
  const want = describeGates(server);
  const same =
    JSON.stringify(config.protected_paths ?? []) === JSON.stringify(server.protected_paths) &&
    (config.lock_repro_tests === true) === server.lock_repro_tests &&
    JSON.stringify(config.release?.tag_patterns ?? null) === JSON.stringify(server.release?.tag_patterns ?? null);
  if (same) {
    if (local.length > 0) add(name, true, local.join('; '), true);
    return;
  }
  add(
    name,
    false,
    `el server tiene ${want.length > 0 ? want.join('; ') : 'las puertas apagadas'} y el config local tiene ${local.length > 0 ? local.join('; ') : 'las puertas apagadas'}: corré \`sdlc init\``,
    true,
  );
}

/**
 * Hooks del catálogo (historias #109 y #131): `SessionStart` sincroniza y declara el
 * catálogo de la sesión. Sin él el server manda todo. El PreToolUse `pre-sdlc` de la #110
 * ya no se exige: si sigue instalado, se avisa.
 */
function catalogHooksCheck(settingsPath: string, add: Add): void {
  let hooks: Record<string, unknown> = {};
  try {
    const s = JSON.parse(readFileSync(settingsPath, 'utf8')) as { hooks?: unknown };
    if (typeof s.hooks === 'object' && s.hooks !== null) hooks = s.hooks as Record<string, unknown>;
  } catch {
    // Un settings ilegible ya lo reporta el chequeo `hooks`.
  }
  const commands = (event: string, matcher?: string): string[] => {
    const list = Array.isArray(hooks[event]) ? (hooks[event] as unknown[]) : [];
    return list
      .filter((e) => matcher === undefined || (e as { matcher?: unknown })?.matcher === matcher)
      .flatMap((e) => {
        const hs = (e as { hooks?: unknown })?.hooks;
        return Array.isArray(hs) ? hs.map((h) => (h as { command?: unknown })?.command) : [];
      })
      .filter((c): c is string => typeof c === 'string');
  };
  const hasSessionStart = commands('SessionStart').some(
    (c) => isCatalogHookCommand(c) && c.includes('session-start'),
  );
  add(
    'hooks del catálogo',
    hasSessionStart,
    hasSessionStart
      ? 'SessionStart en .claude/settings.json (sincroniza y declara el catálogo de la sesión)'
      : 'falta SessionStart (sync y claim del catálogo): el server manda el contenido completo; `sdlc init` lo instala',
    true,
  );
  // Historia #131: el PreToolUse `pre-sdlc` cambiaba el input de las tools y auto mode las
  // rechaza. El bundle nuevo lo ignora, pero un gate viejo copiado en el repo no.
  if (commands('PreToolUse').some(isLegacyPreSdlcCommand)) {
    add(
      'hook pre-sdlc retirado',
      false,
      `sigue instalado el PreToolUse ${LEGACY_PRE_SDLC_MATCHER} (pre-sdlc), que hace que auto mode ` +
        'rechace las tools mcp__sdlc__*: corré `sdlc init` para quitarlo (el catálogo ahora se declara en SessionStart)',
      true,
    );
  }
}

/** Digest vigente del server (`GET /catalog/current`), o el motivo por el que no se sabe. */
async function serverCatalogDigest(
  deps: DoctorDeps,
  serverUrl: string,
  token: string,
): Promise<{ digest: string } | { error: string }> {
  try {
    const res = await (deps.fetch ?? fetch)(`${serverUrl.replace(/\/+$/, '')}/catalog/current`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
    });
    if (res.status === 404)
      return { error: 'el server no expone /catalog (anterior a optimizer-tokens)' };
    if (!res.ok) return { error: `GET /catalog/current respondió ${res.status}` };
    const body = (await res.json()) as { digest?: unknown };
    return typeof body?.digest === 'string' && /^sha256:[0-9a-f]{64}$/.test(body.digest)
      ? { digest: body.digest }
      : { error: 'GET /catalog/current devolvió un digest inválido' };
  } catch {
    return { error: 'GET /catalog/current no respondió' };
  }
}

/** Catálogo local contra el vigente; sin server, sólo lo que hay en disco. */
function catalogCheck(
  deps: DoctorDeps,
  server: { digest: string } | { error: string } | undefined,
  add: Add,
): void {
  const home = deps.home ?? homedir();
  const local = readCurrent(home);
  const manifest = local ? readManifest(home, local) : undefined;
  const claim = localCatalogClaim(home);
  if (!local || !manifest || !claim) {
    add(
      'catálogo local',
      false,
      'no hay catálogo local verificado: el server manda el contenido completo; corré `sdlc catalog sync`',
      true,
    );
    return;
  }
  const verified = `${manifest.version}, ${claim.have.length}/${manifest.entries.length} archivos verificados`;
  if (!server || 'error' in server) {
    add(
      'catálogo local',
      false,
      `${verified}; no se pudo comparar con el vigente (${server ? server.error : 'sin server'})`,
      true,
    );
    return;
  }
  if (server.digest !== local) {
    add(
      'catálogo local',
      false,
      `${verified}, pero el vigente es ${server.digest.slice(0, 19)}… y el local ${local.slice(0, 19)}…: ` +
        'corré `sdlc catalog sync` (o reiniciá la sesión: el SessionStart lo sincroniza)',
      true,
    );
    return;
  }
  const partial = claim.have.length < manifest.entries.length;
  add(
    'catálogo local',
    !partial,
    partial
      ? `${verified}: los que no coinciden llegan completos; corré \`sdlc catalog sync --force\``
      : `${verified}, igual al vigente`,
    true,
  );
}

function hooksInstalled(settingsPath: string): boolean {
  try {
    const s = JSON.parse(readFileSync(settingsPath, 'utf8')) as { hooks?: Record<string, unknown> };
    const has = (event: string, mode: 'pre' | 'post') =>
      JSON.stringify(s.hooks?.[event] ?? []).includes(
        JSON.stringify(hookCommand(mode)).slice(1, -1),
      );
    return has('PreToolUse', 'pre') && has('PostToolUse', 'post');
  } catch {
    return false;
  }
}

/**
 * El PostToolUse del gate tiene que dispararse con el `claim_story` del server tal como lo
 * llama Claude Code (`mcp__{nombre}__claim_story`). Con un matcher que no cubre el nombre
 * del server el claim responde bien pero no deja lease, y el gate niega todos los commits.
 */
function claimMatcherCheck(root: string, config: GateConfig | undefined, add: Add): void {
  const names = mcpServerNames(join(root, PATHS.mcp), config);
  if (names.length === 0) {
    add('claim del gate', false, `no hay un server sdlc en ${PATHS.mcp}: corré \`sdlc init\``);
    return;
  }
  const matchers = postGateMatchers(join(root, PATHS.settings));
  const uncovered = names.filter(
    (n) => !matchers.some((m) => matcherMatches(m, `mcp__${n}__claim_story`)),
  );
  add(
    'claim del gate',
    uncovered.length === 0,
    uncovered.length === 0
      ? `el PostToolUse cubre el claim_story de ${names.join(', ')}`
      : `el PostToolUse del gate no cubre el claim_story del server ${uncovered.join(', ')}: el claim no deja lease. Corré \`sdlc init\``,
  );
}

/** Servers de `.mcp.json` que apuntan al server del config (o el nombre del config). */
function mcpServerNames(mcpPath: string, config: GateConfig | undefined): string[] {
  try {
    const servers = (JSON.parse(readFileSync(mcpPath, 'utf8')) as { mcpServers?: unknown })
      .mcpServers;
    if (typeof servers !== 'object' || servers === null) return [];
    const url = config ? `${config.server_url.replace(/\/+$/, '')}/mcp` : undefined;
    const pointing = Object.entries(servers as Record<string, { url?: unknown }>)
      .filter(([, s]) => url !== undefined && s?.url === url)
      .map(([n]) => n);
    if (pointing.length > 0) return pointing;
    const named = config?.mcp_name ?? 'sdlc';
    return named in servers ? [named] : [];
  } catch {
    return [];
  }
}

function postGateMatchers(settingsPath: string): string[] {
  try {
    const s = JSON.parse(readFileSync(settingsPath, 'utf8')) as { hooks?: Record<string, unknown> };
    const post = s.hooks?.PostToolUse;
    if (!Array.isArray(post)) return [];
    const cmd = JSON.stringify(hookCommand('post')).slice(1, -1);
    return post
      .filter((e) => JSON.stringify(e).includes(cmd))
      .map((e) => (e as { matcher?: unknown }).matcher)
      .filter((m): m is string => typeof m === 'string');
  } catch {
    return [];
  }
}

/** Como Claude Code: el matcher es una regex sobre el nombre completo de la tool. */
export function matcherMatches(matcher: string, tool: string): boolean {
  try {
    return new RegExp(`^(?:${matcher})$`).test(tool);
  } catch {
    return matcher === tool;
  }
}

function finish(deps: DoctorDeps, checks: DoctorCheck[]) {
  for (const c of checks) deps.log(`${c.ok ? '✓' : c.advisory ? '!' : '✗'} ${c.name}: ${c.detail}`);
  const failed = checks.filter((c) => !c.ok && !c.advisory).length;
  deps.log(failed === 0 ? '\nTodo en orden.' : `\n${failed} chequeo(s) fallaron.`);
  return { checks, exitCode: failed === 0 ? 0 : 1 };
}

function sha(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

/** Lo que responde el gate instalado a `--version`; los gates anteriores a #16 no lo saben. */
function gateVersion(gatePath: string): string {
  const r = spawnSync(process.execPath, [gatePath, '--version'], {
    encoding: 'utf8',
    timeout: 5000,
  });
  const v = r.stdout.trim();
  return r.status === 0 && v && !v.startsWith('{') ? `v${v}` : 'versión desconocida';
}
