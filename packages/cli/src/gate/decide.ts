import { ghApiWrite } from './gh-api.js';
import { realpathSync } from 'node:fs';
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { DEFAULT_EXCLUDE, PROTECTED, type GateConfig } from './config.js';
import { committedOnBranch, gitTree, nearestExistingDir, type GitTree } from './git.js';
import { gitDashCDir, pushRemoteIsLocal, sameRepo, sharesRefs } from './command-dir.js';
import { commitFiles } from './commit-files.js';
import { mentionsCommitOrPush, mentionsRelease, scanBash, stripHeredocBodies } from './git-guard.js';
import { cliDenial, cliThenVerb, decodeEscapes, wordsOfText } from './cli-guard.js';
import { harnessTrustsGitHook } from './hook-installed.js';
import { locationDeny } from './location.js';
import { matchesAny, tryGlobToRegExp } from './glob.js';
import { classify, mentionsProtected } from './protected-read.js';
import { scanShell } from './shell-scan.js';
import { scanRelease, type ReleaseOp } from './release-cmd.js';
import { resolveSessionLease } from './lease-index.js';
import { triggerSegment } from './trigger.js';

/**
 * Decisiones locales del gate en PreToolUse (historia #10): pasos 1-6 del orden de
 * evaluación del RFC sdlc-repo-onboarding. Lo que no se resuelve acá necesita lease y
 * sigue en `needs_lease` (pasos 7-9, historia #11).
 */
export type PreDecision =
  | { decision: 'allow' }
  | { decision: 'deny'; reason: string; next: string; event?: DenyEvent }
  | {
      decision: 'needs_lease';
      action: 'edit' | 'commit';
      /** Raíz de la sesión: el checkout principal o el worktree. Ahí vive `lease.json`. */
      root: string;
      branch: string;
      /** Segmento del comando que activó `COMMIT_OR_PUSH` (sólo commits; va a `detail.trigger`). */
      trigger?: string;
      /** Ruta relativa a `root` (sólo en edits). */
      path?: string;
      /**
       * Toca una ruta protegida y la sesión tiene un lease de bypass: el server tiene que
       * confirmar que es de verdad un bypass (un lease de historia no alcanza).
       */
      protected?: ProtectedHit;
    }
  | {
      /**
       * Tag de release (`release.tag_patterns`): se valida con `/gate/v1/release-check` antes de
       * permitir. Un push que además lleva branch o un commit exige también el lease.
       */
      decision: 'needs_release';
      ops: ReleaseOp[];
      /** Directorio del repo donde corre el comando (para resolver el sha de cada tag). */
      dir: string;
      branch: string;
      lease?: Extract<PreDecision, { decision: 'needs_lease' }>;
    };

/** Una ruta que coincidió con una regla de `protected_paths`. */
export interface ProtectedHit {
  path: string;
  glob: string;
  reason: string;
  exception?: string;
  branch: string;
}

/** Lo que el gate registra en el server cuando una ruta protegida bloquea (`protected.blocked`). */
export interface ProtectedEvent {
  kind: 'protected.blocked';
  branch: string;
  lease_id?: string;
  reason: string;
  detail:
    | { rule: 'path'; path: string; glob: string }
    | { rule: 'repro_test'; path: string; action: 'edit' | 'commit' }
    | { rule: 'protected_text'; trigger: string };
}

/** Lo que el gate de release registra cuando bloquea un tag (`release.blocked`). */
export interface ReleaseBlockedEvent {
  kind: 'release.blocked';
  branch: string;
  reason: string;
  detail:
    | { tag: string; commit_sha: string; via: string }
    | { rule: 'release_scan'; trigger: string };
}

/** Evento que acompaña a un deny y que `run.ts` registra en el server (un solo camino). */
export type DenyEvent = ProtectedEvent | ReleaseBlockedEvent;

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
 * El bypass, `init` y `uninstall` son para personas en una terminal: el agente no puede pedirlos (RFC § Security).
 * Se mira por palabras (`cliThenVerb`, lineal): una palabra que puede ser el CLI y, después, una que puede ser exactamente
 * el verbo. El texto libre (`git commit -m`, `gh --body`) y las lecturas seguras (`grep -rn "sdlc uninstall" docs/`) nombran
 * los comandos sin correrlos. Si el comando no se puede leer entero, se parte el texto en palabras sueltas.
 */
function isBypassCommand(s: string): boolean {
  const scan = scanShell(s);
  if (scan.errors.length > 0 || scan.loopVars.length > 0) {
    return cliThenVerb(wordsOfText(s), undefined, false) || cliThenVerb(wordsOfText(decodeEscapes(s)), undefined, false);
  }
  return scan.commands.some((c) => {
    const cls = classify(c);
    return cls.kind !== 'safe' && cliThenVerb(c.words, cls.kind === 'free' ? cls.values : undefined, false);
  });
}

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

/** Largo máximo (en caracteres) de un comando que el gate analiza. */
export const MAX_COMMAND_LENGTH = 64 * 1024;

function decideBash(
  command: string,
  cwd: string,
  project: GitTree,
  config: GateConfig,
): PreDecision {
  // Tope de tamaño: ningún comando real se acerca; analizar uno enorme sólo sirve para trabar el hook.
  if (command.length > MAX_COMMAND_LENGTH) {
    return deny(
      'comando demasiado largo para que el gate lo analice (más de 64 KB)',
      'partilo en comandos más cortos; los archivos grandes se escriben con Write, no con un heredoc',
    );
  }
  // 2. Protegidos, con o sin lease.
  if (mentionsProtected(command, PROTECTED_IN_COMMANDS)) {
    return deny(
      'el comando toca archivos protegidos del SDLC',
      'esos archivos sólo los cambia `sdlc init`; pedile a la persona que lo corra',
      textEvent(project, command, (s) => PROTECTED_IN_COMMANDS.some((p) => s.includes(p))),
    );
  }
  if (isBypassCommand(command)) {
    return deny(
      'el bypass, `sdlc init` y `sdlc uninstall` no se pueden correr desde el agente',
      'si hace falta un bypass, un init o un uninstall, pedile a la persona que lo corra en su terminal',
      textEvent(project, command, (s) => isBypassCommand(s)),
    );
  }
  const cli = cliDenial(command);
  if (cli) return deny(cli.reason, cli.next, textEvent(project, command, (s) => cliDenial(s) !== undefined));
  // 2a'. Escribir contenido o refs por la API de GitHub (`gh api -X PUT …/contents`) no pasa por el hook de git.
  const api = ghApiWrite(command);
  if (api) {
    return deny(api, 'cambiá el repo con git (commit y push desde tu rama) y abrí un PR; la API de GitHub no se usa para escribir contenido ni refs');
  }
  // 2a. La capa de git (RFC gate-valida-desde-git, capa 2): escribir bajo `.git/` en cualquier modo; con el
  // hook de git en `enforce`, además no desactivarlo ni redirigir el repo, y el harness deja de leer `commit`.
  const enforce = harnessTrustsGitHook(config, project.top, project.commonDir);
  const sessionTree = gitTree(nearestExistingDir(cwd));
  const gitScan = scanBash(command, enforce, {
    cwd,
    tops: [project.top, project.mainRoot, ...(sessionTree ? [sessionTree.top] : [])],
  });
  if (gitScan.denial) return deny(gitScan.denial.reason, gitScan.denial.next);
  // Otro `.git` con las `refs` de éste (symlink): su hook de git no es el nuestro. Con enforce el harness lo niega.
  if (enforce) {
    const alias = gitScan.dirs.find((d) => sharesRefsWithProject(d, cwd, project));
    if (alias) {
      return deny(
        `${alias} es un repo cuyas refs son las de este proyecto (symlink): git ahí no pasa por el hook de git`,
        'trabajá desde este repo o desde uno de sus worktrees; pedile a la persona que revise ese directorio',
      );
    }
  }
  // 2b. Releases: sólo con `release` en la config; sin él, el comportamiento es el de siempre.
  // Un comando que sólo tiene comandos inertes (`cat > f <<EOF …`, `echo "…"`) no ejecuta nada: lo que menciona es texto.
  if (config.release && gitScan.nonInert) {
    const { dashC, dir, tree: t, same } = commandTree(command, cwd, project);
    if (t && same) {
      const scan = scanRelease(command, dir, config.release.tag_patterns);
      // `echo v1 | xargs git tag`, `echo '…' | sh`: lo que se ejecuta llega por stdin y el gate no lo lee.
      const unresolved =
        scan.unresolved ??
        // `cd "$(git tag v1)"`, `git -c core.pager='git tag v1' log`, `difftool -x '…'`: un release dentro de un texto que
        // se evalúa o que git ejecuta; la puerta lee el comando, no ese texto.
        (gitScan.relNested || substitutionMentionsRelease(command)
          ? 'un release dentro de una sustitución o de un texto que git ejecuta'
          : undefined) ??
        ((gitScan.stdinExec || gitScan.evalSurface) && scan.ops.length === 0 && mentionsRelease(command)
          ? 'el comando recibe por stdin, o evalúa después, un texto con un tag o un release'
          : undefined);
      if (unresolved) {
        return deny(
          `el comando puede crear o pushear un tag de release y el gate no puede leerlo: ${unresolved}`,
          'corré `git push`/`git tag`/`gh release create` como comando simple (sin `sh -c`/`eval`/`timeout`/`env -u`/`sudo -u`/`$(…)`/variables) para que el gate verifique la aprobación del release',
          {
            kind: 'release.blocked',
            branch: t.branch,
            reason: 'release_scan',
            detail: {
              rule: 'release_scan',
              trigger: triggerSegment(command, (s) => RELEASE_WORDS.test(s)),
            },
          },
        );
      }
      if (scan.ops.length > 0) {
        let lease: Extract<PreDecision, { decision: 'needs_lease' }> | undefined;
        if (scan.needsLease) {
          // Un comando mixto (`git commit -am x && git push origin <tag>`) pasa también por la rama
          // de commit/push completa: rutas protegidas, lock del repro, bypass y lease.
          const full = commitDecision(command, cwd, project, config, !enforce || gitScan.push);
          if (full.decision === 'deny') return full;
          if (full.decision === 'needs_lease') lease = withTrigger(full, command);
        }
        return {
          decision: 'needs_release',
          ops: scan.ops,
          dir,
          branch: t.branch,
          ...(lease ? { lease } : {}),
        };
      }
    }
  }
  // 3. Bash que no es commit ni push. Con el hook de git en `enforce` se lee el comando, no el texto: el commit
  // lo ve el hook; sólo un push (a un remote no local no pasa por el hook) conserva lease y rama.
  if (enforce) {
    if (!gitScan.push && !gitScan.commit) return { decision: 'allow' };
    return withTrigger(commitDecision(command, cwd, project, config, gitScan.push), command);
  }
  // Sin el hook de git, el commit se lee del comando (RFC gate-observe-a-enforce, Cambio 5): un segmento cuyo comando
  // efectivo es `git commit|push`; sólo lo que el lector no puede leer (intérpretes, scripts, alias, `xargs`) sigue
  // con la regla de texto de siempre, y un comando que no se pudo recorrer vuelve entero a ella.
  const commitLike = gitScan.commit || gitScan.push || gitScan.textual || (gitScan.unreadable && mentionsCommitOrPush(command, false));
  if (!commitLike) return { decision: 'allow' };
  return withTrigger(commitDecision(command, cwd, project, config), command);
}

function sharesRefsWithProject(dir: string, cwd: string, project: GitTree): boolean {
  const abs = isAbsolute(dir) ? dir : resolve(cwd, dir);
  const tree = gitTree(nearestExistingDir(abs));
  return !!tree && sameRepo(tree.commonDir, project.commonDir) !== true && sharesRefs(tree.commonDir, project.commonDir);
}

/** Cuerpos de `$(…)` y de backticks, un nivel de paréntesis. */
const SUBSTITUTION = /\$\(((?:[^()]|\([^()]*\))*)\)|(?<!\\)`((?:[^`\\]|\\.)*)`/g;

function substitutionMentionsRelease(command: string): boolean {
  for (const m of stripHeredocBodies(command).matchAll(SUBSTITUTION)) {
    if (mentionsRelease(m[1] ?? m[2] ?? '')) return true;
  }
  return false;
}

/** Segmentos que huelen a crear o pushear un tag de release (para el `trigger` de `release_scan`). */
const RELEASE_WORDS =
  /\b(?:git|gh)\b.*\b(?:push|tag|release)\b|\b(?:push|tag|release)\b.*\b(?:git|gh)\b/;

/** Bloqueo por texto de un comando con archivos protegidos o del subcomando de excepción (`protected_text`). */
function textEvent(
  project: GitTree,
  command: string,
  matches: (segment: string) => boolean,
): ProtectedEvent {
  return {
    kind: 'protected.blocked',
    branch: project.branch,
    reason: 'protected_text',
    detail: { rule: 'protected_text', trigger: triggerSegment(command, matches) },
  };
}

/** Un `needs_lease` de commit lleva el segmento que activó `COMMIT_OR_PUSH` (`commit_regex`). */
function withTrigger<T extends PreDecision>(d: T, command: string): T {
  if (d.decision !== 'needs_lease' || d.action !== 'commit') return d;
  return { ...d, trigger: triggerSegment(command, (s) => mentionsCommitOrPush(s, false)) };
}

/** Rama de commit/push: repo del comando, ubicación, lock del repro y rutas protegidas. */
function commitDecision(
  command: string,
  cwd: string,
  project: GitTree,
  config: GateConfig,
  /** `false`: sólo rutas protegidas y lock del repro (el lease y la rama del commit los ve el hook de git). */
  leaseRules = true,
): PreDecision {
  // Única excepción al cwd de la sesión: `git -C <ruta absoluta> commit|push` en su forma exacta.
  const { dashC, tree, same } = commandTree(command, cwd, project);
  // 4. Un commit en otro repo no es asunto de este gate.
  if (!tree || !same) return { decision: 'allow' };
  const base: PreDecision = leaseRules
    ? location(tree, config, { action: 'commit' })
    : { decision: 'needs_lease', action: 'commit', root: tree.top, branch: tree.branch };
  const none: PreDecision = leaseRules ? base : { decision: 'allow' };
  const lease = config.lock_repro_tests === true ? resolveSessionLease(tree) : undefined;
  const reproFiles = reproFilesOf(lease);
  const hasProtected = !!config.protected_paths?.length;
  // Sin repro_files ni reglas de rutas no hay nada que mirar: ni se corre git.
  if (!reproFiles.length && !hasProtected) return none;
  // Índice, `-a`, pathspec del commit y lo que agregan los `git add` del mismo comando.
  const files = commitFiles(tree.top, dashC ?? cwd, command);
  const locked = reproLock(tree, config, 'commit', files, reproFiles, lease?.lease_id);
  if (locked) return locked;
  const hit = hasProtected ? firstProtected(files, config, tree.branch) : undefined;
  return hit ? withProtected(base, tree, hit) : none;
}

/**
 * Árbol del comando y si es del repo del proyecto. Con `git -C` es el destino de `-C`; si el stat
 * que compara los repos falla, no hay veredicto y se decide por el cwd (nunca allow por no saber).
 */
function commandTree(command: string, cwd: string, project: GitTree) {
  let dashC = gitDashCDir(command);
  let dir = nearestExistingDir(dashC ?? cwd);
  let tree = gitTree(dir);
  let same = tree && (dashC ? sameRepo(tree.commonDir, project.commonDir) : tree.commonDir === project.commonDir);
  // Un push hacia otro repo cuyo remote es local podría escribir refs de éste: se decide por el cwd.
  if (dashC && tree && same === false && pushRemoteIsLocal(command, dir)) same = undefined;
  if (dashC && tree && same === undefined) {
    dashC = undefined;
    dir = nearestExistingDir(cwd);
    tree = gitTree(dir);
    same = tree && tree.commonDir === project.commonDir;
  }
  return { dashC, dir, tree, same };
}

function decideEdit(raw: string, cwd: string, project: GitTree, config: GateConfig): PreDecision {
  const abs = canonical(isAbsolute(raw) ? raw : resolve(cwd, raw));
  // 1. Bajo `.git/` (config, hooks, refs, la caché del agente) no se escribe: con o sin lease y en cualquier modo.
  if ([raw, abs].some((p) => p.split(/[\\/]/).some((c) => c.toLowerCase() === '.git'))) {
    return deny(
      `${raw} está dentro de .git: ahí no se escribe desde el agente`,
      'cambiá el repo con comandos de git; la config y los hooks de git los cambia una persona desde su terminal',
    );
  }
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

  // 4a. Puerta opcional: los tests del repro, ya commiteados, no se tocan.
  if (config.lock_repro_tests === true) {
    const lease = resolveSessionLease(tree);
    const locked = reproLock(tree, config, 'edit', [rel], reproFilesOf(lease), lease?.lease_id);
    if (locked) return locked;
  }

  // 4b. Rutas protegidas del workspace (`process.gate.protected_paths`): valen aun en una ruta excluida.
  const hit = firstProtected([rel], config, tree.branch);
  if (hit) return withProtected(location(tree, config, { action: 'edit', path: rel }), tree, hit);

  // 5. Exclusiones.
  if (matchesAny(rel, [...DEFAULT_EXCLUDE, ...config.exclude])) return { decision: 'allow' };

  return location(tree, config, { action: 'edit', path: rel });
}

/** `repro_files` del lease de story (normalizados como los ve git: `/`, sin `./` ni `//`). */
function reproFilesOf(lease: ReturnType<typeof resolveSessionLease>): string[] {
  const files = lease?.kind === 'story' ? lease.repro_files : undefined;
  if (!Array.isArray(files)) return [];
  return files.filter((f): f is string => typeof f === 'string' && f !== '').map((f) => posix.normalize(f));
}

/**
 * `process.gate.lock_repro_tests` (RFC playbook-metricas-evals-puertas): el lease de un flow fix
 * trae `repro_files`; uno que ya tiene commits en la branch no se edita ni se commitea de nuevo.
 * Mientras no esté commiteado (el agente lo está escribiendo) se permite.
 */
function reproLock(
  tree: GitTree,
  config: GateConfig,
  action: 'edit' | 'commit',
  paths: readonly string[],
  locked: readonly string[],
  leaseId: string | undefined,
): PreDecision | undefined {
  if (!locked.length) return undefined;
  const set = new Set(locked);
  const hit = paths.find((p) => set.has(p) && committedOnBranch(tree.top, config.default_branch, p));
  if (!hit) return undefined;
  return {
    decision: 'deny',
    reason: `${hit} es el test del repro de este fix y ya está commiteado en la branch: no se edita`,
    next: 'dejá el test como está y cambiá el código; si el test está mal, pedile a la persona que lo corrija desde su terminal',
    event: {
      kind: 'protected.blocked',
      branch: tree.branch,
      ...(leaseId ? { lease_id: leaseId } : {}),
      reason: 'repro_test',
      detail: { rule: 'repro_test', path: hit, action },
    },
  };
}

/**
 * Con lease de bypass sigue a la validación online (que tiene que devolver `bypass`); sin él,
 * deny con el motivo, cómo pedir la excepción y el evento `protected.blocked`.
 */
function withProtected(base: PreDecision, tree: GitTree, hit: ProtectedHit): PreDecision {
  if (base.decision !== 'needs_lease') return base;
  if (resolveSessionLease(tree)?.kind === 'bypass') return { ...base, protected: hit };
  return {
    decision: 'deny',
    reason: `ruta protegida: ${hit.path} (${hit.reason})`,
    next: hit.exception ?? PROTECTED_NEXT,
    event: {
      kind: 'protected.blocked',
      branch: hit.branch,
      reason: hit.reason,
      detail: { rule: 'path', path: hit.path, glob: hit.glob },
    },
  };
}

export const PROTECTED_NEXT =
  'pedile a la persona un bypass (lo crea ella desde su terminal) o que cambie `process.gate.protected_paths`';

/** La primera ruta que coincide con una regla de `protected_paths`. */
function firstProtected(
  files: readonly string[],
  config: GateConfig,
  branch: string,
): ProtectedHit | undefined {
  const rules = config.protected_paths;
  if (!rules?.length || !files.length) return undefined;
  // Una regla con glob inválido se ignora (el doctor avisa): no tumba el gate.
  const compiled = rules.flatMap((r) => {
    const re = tryGlobToRegExp(r.path, CASE_INSENSITIVE_FS ? 'i' : '');
    return re ? [{ r, re }] : [];
  });
  for (const path of files) {
    for (const { r, re } of compiled) {
      if (re.test(path)) {
        return {
          path,
          glob: r.path,
          reason: r.reason,
          ...(r.exception ? { exception: r.exception } : {}),
          branch,
        };
      }
    }
  }
  return undefined;
}

/** 6. Dónde está trabajando la sesión. */
function location(
  tree: GitTree,
  config: GateConfig,
  what: { action: 'edit' | 'commit'; path?: string },
): PreDecision {
  const denied = locationDeny(tree, config);
  if (denied) return deny(denied.reason, denied.next);
  return {
    decision: 'needs_lease',
    action: what.action,
    root: tree.top,
    branch: tree.branch,
    ...(what.path ? { path: what.path } : {}),
  };
}

function deny(reason: string, next: string, event?: DenyEvent): PreDecision {
  return { decision: 'deny', reason, next, ...(event ? { event } : {}) };
}

/** Ruta absoluta con los symlinks resueltos (macOS: /tmp → /private/tmp), aunque no exista. */
function canonical(abs: string): string {
  try {
    // Si existe, también resuelve un symlink del propio archivo y la capitalización real del FS.
    return realpathSync.native(abs);
  } catch {
    const dir = nearestExistingDir(abs);
    return join(realpathSync.native(dir), relative(dir, abs));
  }
}

/** macOS y Windows suelen ser case-insensitive: ahí `MIGRATIONS/` es la misma carpeta. */
const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';

function inside(rel: string): boolean {
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function toPosix(p: string): string {
  return p.split(sep).join('/');
}
