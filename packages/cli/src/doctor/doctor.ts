import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Env } from '../credentials.js';
import { readConfig, type GateConfig } from '../gate/config.js';
import { gitTree } from '../gate/git.js';
import { hookCommand, isCatalogHookCommand, PRE_SDLC_MATCHER } from '../hooks.js';
import { localCatalogClaim, readCurrent, readManifest } from '../catalog/store.js';
import { PATHS } from '../init/plan.js';
import { getAccessToken } from '../token.js';
import { dryRunGate } from './dry-run.js';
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

/** Desde esta versión el spike #106 comprobó que `updatedInput` llega a las tools MCP. */
export const MIN_CLAUDE_CODE_FOR_CATALOG = '2.1.326';

/** Tope del `GET /catalog/current` de doctor: sin red, doctor no se queda esperando. */
const CATALOG_TIMEOUT_MS = 3000;

export interface DoctorDeps {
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
  /** Para los tests: sólo el `GET /catalog/current` (el resto de los chequeos usa `fetch`). */
  fetch?: typeof fetch;
  /** Salida de `claude --version`, o `undefined` si no está instalado. */
  claudeVersion?: () => string | undefined;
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
  catalogHooksCheck(join(root, PATHS.settings), add);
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

  claudeCodeCheck(deps, add);

  if (config) await serverChecks(deps, config, add);
  else catalogCheck(deps, undefined, add);

  if (existsSync(gatePath)) {
    for (const c of dryRunGate(gatePath)) {
      add(
        `dry-run: ${c.name}`,
        c.ok,
        `esperado ${c.expected}, dio ${c.got}${c.reason && !c.ok ? ` (${c.reason})` : ''}`,
      );
    }
  }
  return finish(deps, checks);
}

type Add = (name: string, ok: boolean, detail: string, advisory?: boolean) => void;

async function serverChecks(deps: DoctorDeps, config: GateConfig, add: Add) {
  try {
    const res = await fetch(`${config.server_url}/.well-known/oauth-authorization-server`, {
      signal: AbortSignal.timeout(3000),
    });
    add(
      'server',
      res.ok,
      res.ok ? `${config.server_url} responde` : `${config.server_url} respondió ${res.status}`,
    );
    if (!res.ok) return;
  } catch {
    add('server', false, `${config.server_url} no responde`);
    catalogCheck(deps, undefined, add);
    return;
  }
  let token: string;
  try {
    token = await getAccessToken(config.server_url, { env: deps.env ?? process.env });
    add('token', true, 'sesión vigente');
  } catch (err) {
    add('token', false, (err as Error).message);
    catalogCheck(deps, undefined, add);
    return;
  }
  catalogCheck(deps, await serverCatalogDigest(deps, config.server_url, token), add);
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
}

/**
 * Hooks del catálogo (historias #109 y #110): `SessionStart` sincroniza y `PreToolUse`
 * con matcher `mcp__sdlc__.*` declara el catálogo. Sin ellos el server manda todo.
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
  const missing: string[] = [];
  if (!commands('SessionStart').some((c) => isCatalogHookCommand(c) && c.includes('session-start')))
    missing.push('SessionStart (sync)');
  if (
    !commands('PreToolUse', PRE_SDLC_MATCHER).some(
      (c) => isCatalogHookCommand(c) && c.includes('pre-sdlc'),
    )
  )
    missing.push(`PreToolUse ${PRE_SDLC_MATCHER} (declara el catálogo)`);
  add(
    'hooks del catálogo',
    missing.length === 0,
    missing.length === 0
      ? `SessionStart y PreToolUse ${PRE_SDLC_MATCHER} en .claude/settings.json`
      : `faltan ${missing.join(' y ')}: el server manda el contenido completo; \`sdlc init\` los instala`,
    true,
  );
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

/**
 * La inyección de `catalog` por `updatedInput` se comprobó desde Claude Code
 * `MIN_CLAUDE_CODE_FOR_CATALOG` (spike #106). En versiones anteriores no está probada: si no
 * aplica, el server no recibe `catalog` y manda el contenido completo (sin romper nada).
 */
function claudeCodeCheck(deps: DoctorDeps, add: Add): void {
  const raw = (deps.claudeVersion ?? claudeVersionFromPath)();
  const version = raw ? /(\d+)\.(\d+)\.(\d+)/.exec(raw)?.[0] : undefined;
  if (!version) {
    add(
      'Claude Code',
      false,
      `no se pudo leer \`claude --version\`; la declaración del catálogo requiere ≥ ${MIN_CLAUDE_CODE_FOR_CATALOG}`,
      true,
    );
    return;
  }
  const ok = compareVersions(version, MIN_CLAUDE_CODE_FOR_CATALOG) >= 0;
  add(
    'Claude Code',
    ok,
    ok
      ? `${version}: el hook PreToolUse puede declarar el catálogo`
      : `${version}: la declaración del catálogo se probó desde ${MIN_CLAUDE_CODE_FOR_CATALOG}; ` +
          'con esta versión puede no llegar al server (manda el contenido completo). Actualizá Claude Code',
    true,
  );
}

function claudeVersionFromPath(): string | undefined {
  const r = spawnSync('claude', ['--version'], { encoding: 'utf8', timeout: 5000 });
  return r.status === 0 ? r.stdout : undefined;
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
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
