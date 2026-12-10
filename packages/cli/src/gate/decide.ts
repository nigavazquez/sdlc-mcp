import { realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DEFAULT_EXCLUDE, PROTECTED, type GateConfig } from './config.js';
import { committedOnBranch, filesOfCommit, gitTree, nearestExistingDir, type GitTree } from './git.js';
import { readLease } from './session-files.js';
import { gitDashCDir, sameRepo } from './command-dir.js';
import { matchesAny } from './glob.js';

/**
 * Decisiones locales del gate en PreToolUse (historia #10): pasos 1-6 del orden de
 * evaluación del RFC sdlc-repo-onboarding. Lo que no se resuelve acá necesita lease y
 * sigue en `needs_lease` (pasos 7-9, historia #11).
 */
export type PreDecision =
  | { decision: 'allow' }
  | { decision: 'deny'; reason: string; next: string; event?: BlockEvent }
  | {
      decision: 'needs_lease';
      action: 'edit' | 'commit';
      /** Raíz de la sesión: el checkout principal o el worktree. Ahí vive `lease.json`. */
      root: string;
      branch: string;
      /** Ruta relativa a `root` (sólo en edits). */
      path?: string;
    };

/** Un deny de las puertas opcionales que además se registra en el server (`protected.blocked`). */
export interface BlockEvent {
  kind: 'protected.blocked';
  branch: string;
  lease_id?: string;
  detail: { rule: 'repro_test'; path: string; action: 'edit' | 'commit' };
}

export interface PreToolUseEvent {
  tool_name?: unknown;
  tool_input?: unknown;
  cwd?: unknown;
}

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

/** Lo que un comando de Bash no puede nombrar: las rutas protegidas, sin globs. */
const PROTECTED_IN_COMMANDS = [
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.claude/hooks/sdlc-gate.mjs',
  '.claude/sdlc',
  '.mcp.json',
];

/**
 * Conservador a propósito: cualquier `git … commit|push` cuenta, aunque la palabra sea
 * un argumento. Pedir lease de más es seguro; pedirlo de menos dejaría commitear sin él.
 */
/** `sdlc bypass` es para personas en una terminal: el agente no puede pedirlo (RFC § Security). */
const BYPASS_COMMAND = /\b(?:sdlc|cli\.mjs)\b[^;&|\n]*\bbypass\b/;

const COMMIT = /\bgit\b[^;&|\n]*\bcommit\b/;

/** `git commit -a`, `-am`, `--all`: también entran los archivos modificados sin indexar. */
const COMMIT_ALL = /\bcommit\b[^;&|\n]*\s(?:--all|-[A-Za-z]*a[A-Za-z]*)(?=\s|$)/;

const COMMIT_OR_PUSH = /\bgit\b[^;&|\n]*\b(?:commit|push)\b/;

export function decidePre(
  event: PreToolUseEvent,
  projectDir: string,
  config: GateConfig,
): PreDecision {
  const tool = event.tool_name;
  const input = (event.tool_input ?? {}) as Record<string, unknown>;
  const cwd = typeof event.cwd === 'string' && event.cwd ? event.cwd : projectDir;
  const project = gitTree(projectDir);
  if (!project) throw new Error(`el proyecto ${projectDir} no es un repo git`);

  if (tool === 'Bash') return decideBash(String(input.command ?? ''), cwd, project, config);
  if (typeof tool === 'string' && EDIT_TOOLS.has(tool)) {
    const raw = input.file_path ?? input.notebook_path;
    if (typeof raw !== 'string' || !raw) throw new Error(`${tool} sin ruta destino`);
    return decideEdit(raw, cwd, project, config);
  }
  return deny(
    `la herramienta ${String(tool)} no está prevista por el gate`,
    'revisá los hooks con `sdlc doctor`',
  );
}

function decideBash(
  command: string,
  cwd: string,
  project: GitTree,
  config: GateConfig,
): PreDecision {
  // 2. Protegidos, con o sin lease.
  if (PROTECTED_IN_COMMANDS.some((p) => command.includes(p))) {
    return deny(
      'el comando toca archivos protegidos del SDLC',
      'esos archivos sólo los cambia `sdlc init`; pedile a la persona que lo corra',
    );
  }
  if (BYPASS_COMMAND.test(command)) {
    return deny(
      '`sdlc bypass` no se puede correr desde el agente',
      'si hace falta un bypass, pedile a la persona que lo corra en su terminal',
    );
  }
  // 3. Bash que no es commit ni push.
  if (!COMMIT_OR_PUSH.test(command)) return { decision: 'allow' };

  // Única excepción al cwd de la sesión: `git -C <ruta absoluta> commit|push` en su forma exacta.
  const dashC = gitDashCDir(command);
  const tree = gitTree(nearestExistingDir(dashC ?? cwd));
  // 4. Un commit en otro repo no es asunto de este gate.
  const same =
    tree && (dashC ? sameRepo(tree.commonDir, project.commonDir) : tree.commonDir === project.commonDir);
  if (!tree || !same) return { decision: 'allow' };
  // Puerta opcional: un commit sobre un test del repro ya commiteado (cubre sed y scripts).
  if (config.lock_repro_tests === true && COMMIT.test(command)) {
    const locked = reproLock(tree, config, 'commit', filesOfCommit(tree.top, COMMIT_ALL.test(command)));
    if (locked) return locked;
  }
  return location(tree, config, { action: 'commit' });
}

function decideEdit(raw: string, cwd: string, project: GitTree, config: GateConfig): PreDecision {
  const abs = canonical(isAbsolute(raw) ? raw : resolve(cwd, raw));
  const tree = gitTree(nearestExistingDir(abs));

  // 2. Protegidos: relativos al árbol del archivo y al proyecto (un worktree tiene su propia copia).
  const rels = [tree ? relative(tree.top, abs) : undefined, relative(project.top, abs)];
  if (rels.some((r) => r !== undefined && inside(r) && matchesAny(toPosix(r), PROTECTED))) {
    return deny(
      'ese archivo está protegido',
      'los archivos del SDLC (.claude/settings*, hooks, .claude/sdlc, .mcp.json) sólo los cambia `sdlc init`',
    );
  }

  // 4. Fuera del repo: otro repo o ningún repo.
  if (!tree || tree.commonDir !== project.commonDir) return { decision: 'allow' };

  const rel = toPosix(relative(tree.top, abs));
  // Puerta opcional: los tests del repro, ya commiteados, no se tocan.
  const locked = reproLock(tree, config, 'edit', [rel]);
  if (locked) return locked;

  // 5. Exclusiones.
  if (matchesAny(rel, [...DEFAULT_EXCLUDE, ...config.exclude])) return { decision: 'allow' };

  return location(tree, config, { action: 'edit', path: rel });
}

/**
 * `process.gate.lock_repro_tests` (RFC playbook-metricas-evals-puertas): el lease de un flow fix
 * trae `repro_files`; uno que ya tiene commits en la branch no se edita ni se commitea de nuevo.
 * Mientras no esté commiteado (el agente lo está escribiendo) se permite. Sin puerta, sin lease
 * de story o sin `repro_files`, no hace nada: el comportamiento es el de siempre.
 */
function reproLock(
  tree: GitTree,
  config: GateConfig,
  action: 'edit' | 'commit',
  paths: string[],
): PreDecision | undefined {
  if (config.lock_repro_tests !== true || paths.length === 0) return undefined;
  const lease = readLease(tree.top);
  const files = lease?.kind === 'story' ? lease.repro_files : undefined;
  if (!lease || !Array.isArray(files) || files.length === 0) return undefined;
  const locked = new Set(files.filter((f): f is string => typeof f === 'string').map((f) => f.replace(/^\.\//, '')));
  const hit = paths.find((p) => locked.has(p) && committedOnBranch(tree.top, config.default_branch, p));
  if (!hit) return undefined;
  return {
    decision: 'deny',
    reason: `${hit} es el test del repro de este fix y ya está commiteado en la branch: no se edita`,
    next: 'dejá el test como está y cambiá el código; si el test está mal, pedile a la persona que lo corrija desde su terminal',
    event: {
      kind: 'protected.blocked',
      branch: tree.branch,
      lease_id: lease.lease_id,
      detail: { rule: 'repro_test', path: hit, action },
    },
  };
}

/** 6. Dónde está trabajando la sesión. */
function location(
  tree: GitTree,
  config: GateConfig,
  what: { action: 'edit' | 'commit'; path?: string },
): PreDecision {
  const needs = (): PreDecision => ({
    decision: 'needs_lease',
    action: what.action,
    root: tree.top,
    branch: tree.branch,
    ...(what.path ? { path: what.path } : {}),
  });

  if (tree.top === tree.mainRoot) {
    const isDefault = tree.branch === config.default_branch;
    const isProtected = !isDefault && (config.protected_branches ?? []).includes(tree.branch);
    if (isDefault || isProtected || tree.branch === 'HEAD') {
      const what =
        tree.branch === 'HEAD'
          ? 'un HEAD detached'
          : isProtected
            ? `la branch protegida (${tree.branch})`
            : `la branch default (${config.default_branch})`;
      return deny(
        `no se trabaja sobre ${what} del checkout principal`,
        'creá una branch (`git switch -c feat/…`) o un worktree en .claude/worktrees/',
      );
    }
    return needs();
  }

  const worktrees = join(tree.mainRoot, '.claude', 'worktrees') + sep;
  if (tree.top.startsWith(worktrees)) return needs();
  return deny(
    `el worktree ${tree.top} está fuera de .claude/worktrees/`,
    `creá el worktree en ${worktrees}`,
  );
}

function deny(reason: string, next: string): PreDecision {
  return { decision: 'deny', reason, next };
}

/** Ruta absoluta con los symlinks resueltos (macOS: /tmp → /private/tmp), aunque no exista. */
function canonical(abs: string): string {
  const dir = nearestExistingDir(abs);
  return join(realpathSync(dir), relative(dir, abs));
}

function inside(rel: string): boolean {
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function toPosix(p: string): string {
  return p.split(sep).join('/');
}
