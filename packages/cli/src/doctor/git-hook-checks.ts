import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { GateConfig } from '../gate/config.js';
import { referenceTransactionHook, shAcceptsPrivileged } from '../gate/git-hook/hook-script.js';
import {
  brokenWrappers,
  chainDirOf,
  gitTooOld,
  gitVersion,
  MIN_GIT_VERSION,
  missingWrappers,
  parseHookPaths,
  readGitHookState,
  readHookFile,
} from '../init/git-hook.js';
import { PATHS } from '../init/plan.js';
import { DEFAULT_AGENTS } from '../gate/git-hook/agent.js';
import { LAUNCHABLE_AGENTS, findBinary } from '../agent/run.js';
import { modeReport } from '../gate/git-hook/mode-report.js';
import { dryRunGitHook } from './git-hook-dry-run.js';

type Add = (name: string, ok: boolean, detail: string, advisory?: boolean) => void;

export interface GitHookCheckDeps {
  /** Para los tests: la versión de git (`undefined` = no se pudo averiguar). */
  gitVersion?: () => string | undefined;
  /** Contenido del `gate-hook.mjs` que trae este CLI; el del hook instalado tiene que ser igual. */
  bundledGateHook?: string;
  /** No corre el dry-run en repo temporal (los tests de los chequeos baratos). */
  skipGitHookDryRun?: boolean;
  /** Para los tests: ruta del binario de opencode (`undefined` = no está instalado). */
  findOpencode?: () => string | undefined;
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** Valor de `env.SDLC_AGENT` en `.claude/settings.json`. */
function claudeMark(root: string): string | undefined {
  try {
    const s = JSON.parse(readFileSync(join(root, PATHS.settings), 'utf8')) as { env?: { SDLC_AGENT?: unknown } };
    return typeof s.env?.SDLC_AGENT === 'string' && s.env.SDLC_AGENT !== '' ? s.env.SDLC_AGENT : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Chequeos del hook de git (historia #547). Con `git_hook` apagado o sin definir sólo informa; con `observe`
 * o `enforce` cada falla es un error con el comando para arreglarla.
 */
export async function gitHookChecks(
  deps: GitHookCheckDeps,
  root: string,
  config: GateConfig,
  add: Add,
): Promise<void> {
  const mode = config.git_hook ?? 'off';
  const fix = `corré \`sdlc init --git-hook ${mode === 'off' ? 'observe' : mode}\``;
  const report = modeReport(root, config);
  add(
    'hook de git: modo',
    !report.differs,
    report.lines.map((l) => l.trim()).join('. '),
    true,
  );
  if (report.identityMismatch) {
    add(
      'hook de git: identidad del repo',
      false,
      'el origin no coincide con la identidad fijada por init (sdlc/repo): el hook niega con repo_mismatch en sesiones de agente. Si el cambio es legítimo, una persona corre `sdlc init` desde su terminal',
    );
  }
  if (mode === 'off') {
    add('hook de git', true, 'apagado (git_hook: off): el gate sólo mira el texto del comando. Para activarlo: `sdlc init --git-hook observe`', true);
    marksCheck(deps, root, config, add);
    return;
  }

  const version = (deps.gitVersion ?? gitVersion)();
  const old = gitTooOld(version);
  add(
    'git ≥ 2.28',
    !old,
    old
      ? `git ${version ?? 'no encontrado'}: sin el hook reference-transaction (hace falta ≥ ${MIN_GIT_VERSION}). Actualizá git y después ${fix}`
      : `git ${version}`,
  );

  let state;
  try {
    state = readGitHookState(root);
  } catch (err) {
    add('hook de git: hooks path', false, `no se pudo leer la config de git (${(err as Error).message}): ${fix}`);
    return;
  }
  add(
    'hook de git: hooks path',
    state.active,
    state.active
      ? `apunta al hook del gate (${state.hooksDir})${state.previous !== undefined ? `; encadena ${state.previous}` : ''}`
      : `el hooks path local es ${state.hooksPath ?? '(sin definir)'}, no ${state.hooksDir}: ${fix}`,
  );

  const script = readHookFile(state.hookFile);
  if (script === undefined) {
    add('hook de git: archivo', false, `falta ${state.hookFile}: ${fix}`);
    return;
  }
  const paths = parseHookPaths(script);
  if (!paths) {
    add('hook de git: archivo', false, `${state.hookFile} no tiene el formato del gate (sin rutas absolutas de node y del bundle): ${fix}`);
    return;
  }
  const chained = chainDirOf(root, state);
  let expected: string;
  try {
    expected = referenceTransactionHook({
      node: paths.node,
      entry: paths.entry,
      ...(config.agents ? { agents: config.agents } : {}),
      previousHooksDir: chained,
      privileged: shAcceptsPrivileged(),
    });
  } catch (err) {
    add(
      'hook de git: sha del hook',
      false,
      `no se puede generar el hook con esta config (${(err as Error).message}): corregí agents en config.json y ${fix}`,
    );
    return;
  }
  const same = sha(script) === sha(expected);
  add(
    'hook de git: sha del hook',
    same,
    same
      ? `sha256 ${sha(script).slice(0, 12)}`
      : `el hook instalado (sha256 ${sha(script).slice(0, 12)}) no es el que genera este CLI (${sha(expected).slice(0, 12)}): ${fix}`,
  );

  const absolute = isAbsolute(paths.node) && isAbsolute(paths.entry);
  const exist = existsSync(paths.node) && existsSync(paths.entry);
  add(
    'hook de git: node y bundle',
    absolute && exist,
    absolute && exist
      ? `node ${paths.node}, bundle ${paths.entry}`
      : !absolute
        ? `el hook usa rutas relativas (${paths.node}, ${paths.entry}): ${fix}`
        : `no existe ${[paths.node, paths.entry].filter((p) => !existsSync(p)).join(' ni ')}: ${fix}`,
  );
  if (exist && deps.bundledGateHook !== undefined) {
    const bundleSame = sha(readFileSync(paths.entry, 'utf8')) === sha(deps.bundledGateHook);
    add(
      'hook de git: versión del bundle',
      bundleSame,
      bundleSame
        ? 'el bundle del hook es el de este CLI'
        : `el bundle ${paths.entry} es distinto del de este CLI: ${fix}`,
    );
  }
  const broken = brokenWrappers(root, state);
  if (broken.length > 0) {
    add(
      'hook de git: hooks encadenados que faltan',
      false,
      `${broken.join(', ')} ya no existe(n) en ${state.previous ?? 'el directorio previo'}: el wrapper los saltea y el commit sigue, pero ese hook no corre (¿husky sin install en este worktree?). Si es esperado, ignoralo; si no, reinstalá el hook previo`,
      true,
    );
  }
  const missing = missingWrappers(root, state);
  if (missing.length > 0) {
    add(
      'hook de git: hooks encadenados',
      false,
      `${state.previous} tiene hooks sin enlazar (${missing.join(', ')}): ${fix}`,
    );
  }

  marksCheck(deps, root, config, add);

  if (deps.skipGitHookDryRun || !same || !absolute || !exist || old || !state.active) return;
  try {
    for (const c of await dryRunGitHook({ node: paths.node, entry: paths.entry })) {
      add(`dry-run del hook de git: ${c.name}`, c.ok, c.detail, c.pending);
    }
  } catch (err) {
    add('dry-run del hook de git', false, `no se pudo correr (${(err as Error).message})`, true);
  }
}

/** `SDLC_AGENT` en la config de cada agente declarado (`sdlc init --agent`). */
function marksCheck(deps: GitHookCheckDeps, root: string, config: GateConfig, add: Add): void {
  const marks = config.agent_marks ?? [];
  if (marks.includes('claude')) {
    const v = claudeMark(root);
    add(
      'SDLC_AGENT de claude',
      v !== undefined,
      v !== undefined
        ? `env.SDLC_AGENT=${v} en .claude/settings.json`
        : 'falta env.SDLC_AGENT en .claude/settings.json: corré `sdlc init --agent claude`',
    );
  }
  if (marks.includes('opencode')) {
    // Su config no tiene env para sus comandos: la marca la exporta el lanzador, así que se verifica que se pueda
    // lanzar (binario con ruta absoluta) y que, sin la marca, el árbol de procesos lo reconozca.
    const bin = (deps.findOpencode ?? (() => findBinary(LAUNCHABLE_AGENTS.opencode!)))();
    const listed = (config.agents ?? DEFAULT_AGENTS).includes('opencode');
    const problems = [
      ...(bin === undefined
        ? ['no encuentro el binario opencode (PATH ni ~/.opencode/bin): instalalo para poder correr `sdlc agent run opencode`']
        : []),
      ...(!listed
        ? ['`opencode` no está en process.gate.agents: sin la marca (lanzado sin `sdlc agent run opencode`) sus commits quedan ref.unattended']
        : []),
    ];
    add(
      'SDLC_AGENT de opencode',
      problems.length === 0,
      problems.length === 0
        ? `se marca al lanzarlo con \`sdlc agent run opencode\` (${bin}); sin la marca, el árbol de procesos lo detecta`
        : problems.join('; '),
      true,
    );
  }
}
