import { locationDeny } from '../location.js';
import type { GateConfig } from '../config.js';
import type { LeaseFile } from '../session-files.js';
import {
  LoginRequiredError,
  ServerRejectedError,
  ServerUnavailableError,
  type GateEvent,
  type GateServer,
  type RefCheckRequestBody,
} from '../server.js';
import type { AgentSession } from './agent.js';
import {
  classifyOp,
  isDetachedHeadUpdate,
  isSymbolic,
  isReceiving,
  isZero,
  parseTransaction,
  refsForServer,
  type RefLine,
} from './refs.js';
import { modeOrEnforce, type ModeRead } from './mode-file.js';
import type { GitQueryTree, HookTree } from './tree.js';

/**
 * `sdlc gate ref-check --stdin` (historia #546): lo que decide el hook `reference-transaction` de git
 * en la fase `prepared`. Exit 0 deja que git siga; `EXIT_DENY` lo aborta y git no toca ninguna ref.
 *
 * - Sólo refs que no están en la lista de seguras (refs.ts) llegan acá; un `git fetch`, `git switch`
 *   o `git stash` no cuesta ni una consulta.
 * - Sesión de persona (sin `SDLC_AGENT` ni ancestro agente): permite sin esperar y registra
 *   `ref.unattended` en segundo plano.
 * - Sesión de agente: resuelve el worktree real, lee su lease, aplica las reglas que sólo conoce el
 *   CLI (`location`) y pregunta al server (`op: "ref"`). Falla cerrado: sin server, sin config o con
 *   un error inesperado, se niega.
 *
 * Modo: `<git dir común>/sdlc/mode` (RFC gate-observe-a-enforce); `git_hook` de la config es sólo el pedido de
 * instalación. Identidad: `<git dir común>/sdlc/repo` contra el `origin` del repo: si no coincide, `repo_mismatch`.
 *
 * Evasiones: `observe` NO afloja las negaciones por evasión del repo (entorno que redirige `GIT_DIR`,
 * `GIT_COMMON_DIR` o `GIT_NAMESPACE`, árbol de trabajo no registrado, sin árbol). Son intentos de escribir
 * en otro repo o de falsear lo que el hook lee, no reglas de proceso que se estén midiendo: niegan en
 * cualquier modo (decisión de #547; INSTALL.md lo documenta).
 *
 * Qué pasa con lo que el server no decide (no hay `mode` en la respuesta):
 * - 400 (ref inválida, llega en cualquier modo) y server caído: `enforce` (o sin archivo de modo) niega; `observe` permite, avisa por stderr y deja `ref.unattended` con el motivo.
 */

export const EXIT_ALLOW = 0;
/** Distinto de 1: el sh del hook distingue "el CLI negó" de "el CLI se rompió" (que decide por su cuenta). */
export const EXIT_DENY = 3;

export interface HookOutcome {
  exit: typeof EXIT_ALLOW | typeof EXIT_DENY;
  stderr: string[];
}

/** Trabajo que sigue después de que el hook ya contestó. */
export type BackgroundJob =
  | { kind: 'unattended'; cwd: string; receiving: boolean; lines: RefLine[] }
  | { kind: 'events'; server_url: string; workspace: string; repo: string; events: GateEvent[] };

export interface RefCheckDeps {
  cwd: string;
  env: Record<string, string | undefined>;
  now: () => Date;
  /** Config del worktree (`undefined` si no hay o no se puede leer: ver `configError`). */
  loadConfig: (
    tree: HookTree | undefined,
    cwd: string,
  ) => { config: GateConfig } | { error: string };
  /** Variable del entorno que redirige el repo de git (`GIT_DIR`, `GIT_COMMON_DIR`, `GIT_NAMESPACE`), si la hay. */
  redirect: () => string | undefined;
  /**
   * Refs a las que apunta el HEAD del worktree (cadena de symrefs leída de archivos, sin git); vacío si está
   * detached; `undefined` si no se sabe (el hook juzga entonces toda línea salteada).
   */
  headRefs: (cwd: string) => ReadonlySet<string> | undefined;
  /** Lista `agents` para detectar la sesión sin resolver el worktree (la persona no paga ese costo). */
  agentsHint: (cwd: string) => readonly string[];
  detect: (agents: readonly string[]) => AgentSession | undefined;
  tree: (cwd: string) => HookTree | undefined;
  sequencer: (gitDir: string) => { rebasing: boolean; merging: boolean };
  repoId: (tree: HookTree) => string;
  /** Modo fijado por `init` en `<git dir común>/sdlc/mode` (fuera del árbol de trabajo). */
  readMode: (commonDir: string) => ModeRead;
  /** Identidad fijada por `init` en `<git dir común>/sdlc/repo`; `undefined` si no hay. */
  readRepo: (commonDir: string) => string | undefined;
  peel: (tree: GitQueryTree, sha: string) => string;
  /** Commits que la actualización hace alcanzables, para registrarlos junto con el tip; `null` si no se pudieron calcular. */
  commits: (tree: GitQueryTree, oldSha: string, newSha: string) => string[] | null;
  /** `refs/remotes/*` que contienen `sha` (hasta 5, primero la rama del mismo nombre y la default): evidencia para el server. */
  remoteRefs: (
    tree: GitQueryTree,
    sha: string,
    branch: string | undefined,
    defaultBranch: string | undefined,
  ) => Array<{ ref: string; sha: string }>;
  /** Borra el lease muerto (vencido, revocado o de una historia inactiva) del índice del repo y el `lease.json` legado si es el mismo. */
  dropLease: (tree: HookTree, leaseId: string) => void;
  /** ¿El sha es un commit recién creado (ninguna rama, tag ni remote lo alcanza)? */
  isNewCommit: (tree: GitQueryTree, sha: string) => boolean;
  readLease: (tree: HookTree) => LeaseFile | undefined;
  makeServer: (serverUrl: string) => GateServer;
  background: (job: BackgroundJob) => Promise<void>;
}

const allow = (stderr: string[] = []): HookOutcome => ({ exit: EXIT_ALLOW, stderr });
const deny = (stderr: string[]): HookOutcome => ({ exit: EXIT_DENY, stderr });

export async function runRefCheck(
  stdin: string,
  deps: RefCheckDeps,
  onAgent?: () => void,
): Promise<HookOutcome> {
  const lines = parseTransaction(stdin);
  // `GIT_DIR=.` lo puede poner quien corre git, así que el lado que recibe no se trata distinto: el cwd ahí es el
  // gitdir y `headRefs` lee su HEAD (a la rama checkouteada de un repo con árbol, un push no la actualiza).
  const toServer = refsForServer(lines, () => deps.headRefs(deps.cwd));
  const detached = lines.filter(isDetachedHeadUpdate);
  if (toServer.length === 0 && detached.length === 0) return allow();

  const session = deps.detect(deps.agentsHint(deps.cwd));
  const relevant = [...toServer, ...detached];
  if (!session) {
    await deps
      .background({
        kind: 'unattended',
        cwd: deps.cwd,
        receiving: isReceiving(deps.env),
        lines: relevant,
      })
      .catch(() => undefined);
    return allow();
  }
  onAgent?.();

  try {
    return await agentFlow({ deps, session, toServer, detached, relevant });
  } catch (err) {
    return deny([
      `sdlc: error inesperado en el hook de git (${errMessage(err)}): en una sesión de agente se niega.`,
      'Próximo paso: reintentá; si sigue, corré `sdlc doctor` y avisale a una persona.',
    ]);
  }
}

interface Flow {
  deps: RefCheckDeps;
  session: AgentSession;
  toServer: RefLine[];
  detached: RefLine[];
  relevant: RefLine[];
}

async function agentFlow(f: Flow): Promise<HookOutcome> {
  const { deps, session } = f;
  const redirected = deps.redirect();
  if (redirected) {
    return deny([
      `sdlc: no se permite redirigir el repositorio de git en una sesión de agente (${redirected}).`,
      `Próximo paso: corré git sin ${redirected} (con git -C o desde el worktree) o pedile a una persona que lo haga desde su terminal.`,
    ]);
  }
  const tree = deps.tree(deps.cwd);
  const loaded = deps.loadConfig(tree, deps.cwd);
  if ('error' in loaded) {
    return deny([
      `sdlc: ${loaded.error}.`,
      'Próximo paso: este repo no tiene el gate configurado: una persona corre `sdlc init` desde su terminal.',
    ]);
  }
  const config = loaded.config;
  if (tree && !tree.registered) {
    return deny([
      `sdlc: el árbol de trabajo ${tree.top} no es el checkout principal ni un worktree de este repo (¿--work-tree, GIT_WORK_TREE o core.worktree?).`,
      'Próximo paso: trabajá desde el checkout principal o desde un worktree creado con `git worktree add` en .claude/worktrees/.',
    ]);
  }
  if (!tree) {
    return deny([
      'sdlc: el hook corrió sin un worktree (repo bare o gitdir suelto, o git no acepta el repo porque es de otro usuario): no se puede leer el lease.',
      'Próximo paso: hacé la operación desde un worktree de este repo, dentro de .claude/worktrees/. Si el repo es de otro usuario, una persona pone safe.directory en la config global de git (la ruta del repo y, para sus worktrees, <ruta del repo>/.claude/worktrees/*): el hook no usa la de `git -c` ni GIT_CONFIG_COUNT.',
    ]);
  }

  // La identidad del repo es una evasión (como las de arriba): niega en cualquier modo.
  const repo = deps.repoId(tree);
  const pinned = deps.readRepo(tree.commonDir);
  if (pinned !== undefined && pinned !== repo) {
    return deny([
      `sdlc: repo_mismatch: el remote origin de este repo (${truncate(repo)}) no coincide con el que fijó \`sdlc init\` (${truncate(pinned)}).`,
      'Próximo paso: no se cambia el remote desde una sesión de agente; una persona lo corrige o vuelve a correr `sdlc init` desde su terminal.',
    ]);
  }

  // El modo sale del archivo que escribe `init`, no de la config versionada (que un checkout o un stash cambian).
  // Con el hook instalado, un archivo faltante o ilegible vale `enforce`.
  const mode = modeOrEnforce(deps.readMode(tree.commonDir));
  if (mode === 'off') return allow();
  const observing = mode === 'observe';
  const ctx: Ctx = { f, tree, config, observing, repo, session, mode };

  let lease: LeaseFile | undefined;
  try {
    lease = deps.readLease(tree);
  } catch {
    return await decideFailure(
      ctx,
      'lease_unreadable',
      'el lease de este worktree no se puede leer',
      claimHint(config, f.toServer),
    );
  }

  // Reglas que sólo conoce el CLI. Se evalúan antes de preguntarle al server: si el commit se va a
  // negar acá, el server no tiene que registrar un `ref.allowed` de algo que no ocurre.
  const local = localVerdict(ctx, lease);
  if (local) return await decideFailure(ctx, local.reason, local.message, local.next);

  if (f.toServer.length === 0) return allow();

  const req = buildRequest(ctx, lease);
  let res;
  try {
    res = await deps.makeServer(config.server_url).refCheck(req);
  } catch (err) {
    if (err instanceof ServerRejectedError) {
      return await decideFailure(
        ctx,
        'invalid_ref',
        `el server no acepta esta actualización de refs (${err.message})`,
        'usá nombres de rama y de tag normales (refs/heads/<rama>, refs/tags/<tag>, sin caracteres raros ni invisibles)',
      );
    }
    if (err instanceof ServerUnavailableError || err instanceof LoginRequiredError) {
      return await decideFailure(
        ctx,
        'server_unreachable',
        `no se pudo consultar al server de sdlc (${err.message})`,
        'esperá a que el server responda y reintentá; si es urgente, una persona resuelve desde su terminal (`sdlc doctor`, `sdlc bypass`)',
      );
    }
    throw err;
  }

  // Se permite SÓLO con un `allow` explícito (falla cerrado): una respuesta con otra forma (un server de otra
  // versión, un proxy, un `decision` desconocido) no se interpreta como permiso.
  if (res.decision !== 'allow') {
    const known = res as { decision: string; reason?: unknown; next_step?: unknown };
    const reason = typeof known.reason === 'string' ? known.reason : 'respuesta inesperada del server';
    dropIfDead(ctx, reason, lease);
    const next =
      reason === 'no_lease'
        ? claimHint(config, f.toServer)
        : typeof known.next_step === 'string'
          ? known.next_step
          : 'reintentá; si sigue, corré `sdlc doctor` y avisale a una persona';
    return deny([
      `sdlc: git no deja actualizar ${refsText(f.toServer)} (${truncate(reason)}).`,
      `Próximo paso: ${next}`,
    ]);
  }
  if (res.observed) {
    dropIfDead(ctx, res.observed.reason, lease);
    return allow([
      `sdlc (observe): ${refsText(f.toServer)} se habría negado (${res.observed.reason}); queda registrado y sigue.`,
      `Próximo paso: ${res.observed.reason === 'no_lease' ? claimHint(config, f.toServer) : res.observed.next_step}`,
    ]);
  }
  return allow();
}

interface Ctx {
  f: Flow;
  tree: HookTree;
  config: GateConfig;
  observing: boolean;
  repo: string;
  session: AgentSession;
  /** Modo del archivo local (`observe` o `enforce`; con `off` el hook ya salió). */
  mode: 'off' | 'observe' | 'enforce';
}

/**
 * Cómo se reclama una historia para que el lease valga en la rama que se niega (el hook resuelve el lease por
 * rama). Nombra la rama de la ref, no la de HEAD (`git switch -c feat/x` parado en la default); nunca la default
 * ni una protegida: ahí no se trabaja, y un lease para ella no sirve.
 */
function claimHint(config: GateConfig, refs: readonly RefLine[]): string {
  // La misma ref que nombra el mensaje del deny (`refsText`): la primera. Las ramas se comparan sin distinguir
  // mayúsculas (en macOS `Main` es la misma ref que `main`).
  const blocked = new Set(
    [config.default_branch, ...(config.protected_branches ?? [])].map((b) => b.toLowerCase()),
  );
  const first = refs[0]?.ref ?? '';
  const name = first.startsWith('refs/heads/') ? first.slice('refs/heads/'.length) : '';
  const branch = name !== '' && !blocked.has(name.toLowerCase()) ? name : undefined;
  return branch
    ? `reclamá la historia con claim_story pasando branch: ${truncate(branch)} (o pedí un bypass a una persona) y reintentá`
    : 'reclamá la historia con claim_story pasando branch: <rama de trabajo> (o pedí un bypass a una persona) y reintentá';
}

/**
 * El server dijo que el lease que mandó ya no sirve (vencido, historia inactiva, o revocado/desconocido, que
 * contesta `no_lease` con lease): se borra del índice del repo para que el próximo chequeo no lo vuelva a usar.
 */
function dropIfDead(ctx: Ctx, reason: string, lease: LeaseFile | undefined): void {
  if (!lease) return;
  if (reason !== 'expired' && reason !== 'story_inactive' && reason !== 'no_lease') return;
  try {
    ctx.f.deps.dropLease(ctx.tree, lease.lease_id);
  } catch {
    // Limpiar es best-effort: la decisión ya está tomada.
  }
}

interface Failure {
  reason: string;
  message: string;
  next: string;
}

/** Reglas locales: `location` (worktree afuera de .claude/worktrees/, HEAD detached en el checkout principal), refs simbólicas y HEAD detached sin lease. */
function localVerdict(ctx: Ctx, lease: LeaseFile | undefined): Failure | undefined {
  const { f, tree, config } = ctx;

  const symbolic = f.toServer.find((l) => isSymbolic(l.new) || isSymbolic(l.old));
  if (symbolic) {
    return {
      reason: 'invalid_ref',
      message: `${truncate(symbolic.ref)} es una ref simbólica: no se crean ni se mueven alias de ramas`,
      next: 'trabajá con la rama real (refs/heads/<rama>)',
    };
  }

  // `location` aplica a lo que escribe en el árbol de trabajo: un commit sobre la rama actual o un commit nuevo
  // con HEAD detached. Crear otra rama (`git switch -c feat/x` desde la default) tiene que poder pasar: es lo
  // que el deny recomienda. Mirar un commit (`git switch --detach`) tampoco escribe nada.
  const fresh = f.detached.filter((l) => !isZero(l.new) && f.deps.isNewCommit(tree, l.new));
  const seq =
    fresh.length > 0 ? f.deps.sequencer(tree.gitDir) : { rebasing: false, merging: false };
  const current = `refs/heads/${tree.branch}`.toLowerCase();
  const writesBranch = f.toServer.some((l) => l.ref.toLowerCase() === current);
  // Un rebase o merge en curso mueve HEAD detached en el checkout principal: la rama que termina escribiendo
  // pasa por el server (y por `location` si es la actual), así que ahí no se aplica.
  const detachedWrites = fresh.length > 0 && !seq.rebasing && !seq.merging;
  if (writesBranch || detachedWrites) {
    const loc = locationDeny(tree, config);
    if (loc) return { reason: 'location', message: loc.reason, next: loc.next };
  }

  // Un commit nuevo con HEAD detached no pasa por el server (no es una rama): al menos exige un lease local vigente.
  if (fresh.length > 0) {
    const missing = !lease
      ? 'no hay un lease para este worktree'
      : Date.parse(lease.expires_at) <= f.deps.now().getTime()
        ? 'el lease de este worktree venció'
        : undefined;
    if (missing) {
      return {
        reason: 'no_lease',
        message: `${missing} (HEAD detached)`,
        next: 'reclamá la historia con claim_story pasando branch: <rama de trabajo>, o salí del HEAD detached con `git switch -c feat/…`',
      };
    }
  }
  return undefined;
}

/** `commits` sólo para ramas que se mueven a un sha (no tags ni borrados). */
function commitsOf(deps: RefCheckDeps, tree: GitQueryTree, l: RefLine): { commits?: string[] | null } {
  if (!l.ref.startsWith('refs/heads/') || isZero(l.new) || isSymbolic(l.new)) return {};
  const commits = deps.commits(tree, l.old, l.new);
  // `null` (git falló) se manda tal cual: no es lo mismo que "sin commits".
  return commits === null ? { commits: null } : commits.length > 0 ? { commits } : {};
}

/** Evidencia de que el sha ya está en el remoto: sólo para ramas y tags que se mueven a un sha. */
function remoteRefsOf(ctx: Ctx, l: RefLine, newSha: string): { remote_refs?: Array<{ ref: string; sha: string }> } {
  if (isZero(newSha) || isSymbolic(newSha)) return {};
  const branch = l.ref.startsWith('refs/heads/') ? l.ref.slice('refs/heads/'.length) : undefined;
  const found = ctx.f.deps.remoteRefs(ctx.tree, newSha, branch, ctx.config.default_branch);
  return found.length > 0 ? { remote_refs: found } : {};
}

function buildRequest(ctx: Ctx, lease: LeaseFile | undefined): RefCheckRequestBody {
  const { f, tree, config, session } = ctx;
  const seq = f.deps.sequencer(tree.gitDir);
  const opCtx = { receiving: isReceiving(f.deps.env), ...seq };
  return {
    op: 'ref',
    workspace: config.workspace,
    ...(lease ? { lease_id: lease.lease_id } : {}),
    repo: ctx.repo,
    worktree_branch: tree.branch,
    worktree: tree.top,
    // De la config del CLI que escribe `sdlc init`, nunca de refs/remotes/origin/HEAD (el agente la puede cambiar).
    default_branch: config.default_branch,
    refs: f.toServer.map((l) => {
      // Un tag anotado: la puerta de release compara el commit, no el objeto tag.
      const newSha =
        l.ref.startsWith('refs/tags/') && !isZero(l.new) ? f.deps.peel(tree, l.new) : l.new;
      return {
        ref: l.ref,
        old_sha: l.old,
        new_sha: newSha,
        op: classifyOp(l, opCtx),
        ...commitsOf(f.deps, tree, l),
        ...remoteRefsOf(ctx, l, newSha),
      };
    }),
    local_mode: ctx.mode,
    agent: session.agent,
    agent_source: session.source,
  };
}

/**
 * Lo que el server no resolvió (o que sólo sabe el CLI): `enforce` niega; `observe` deja pasar, avisa
 * y registra `ref.unattended` con el motivo, para que lo que se habría negado no quede sin rastro.
 */
async function decideFailure(
  ctx: Ctx,
  reason: string,
  message: string,
  next: string,
): Promise<HookOutcome> {
  const lines = [`sdlc: ${message}.`, `Próximo paso: ${next}`];
  if (!ctx.observing) return deny(lines);

  const { f, tree, session } = ctx;
  const at = f.deps.now().toISOString();
  const opCtx = { receiving: isReceiving(f.deps.env), ...f.deps.sequencer(tree.gitDir) };
  const events: GateEvent[] = f.relevant.slice(0, 50).map((l) => ({
    kind: 'ref.unattended',
    branch: l.ref.startsWith('refs/heads/')
      ? l.ref.slice('refs/heads/'.length).slice(0, 300) || tree.branch
      : tree.branch,
    reason,
    detail: {
      op: classifyOp(l, opCtx),
      ref: l.ref.slice(0, 500),
      old_sha: l.old.slice(0, 100),
      new_sha: l.new.slice(0, 100),
      worktree: tree.top,
      agent: session.agent,
      agent_source: session.source,
      mode: 'observe',
      observed: true,
    },
    at,
  }));
  await f.deps
    .background({
      kind: 'events',
      server_url: ctx.config.server_url,
      workspace: ctx.config.workspace,
      repo: ctx.repo,
      events,
    })
    .catch(() => undefined);
  return allow([`sdlc (observe): ${message}; se habría negado y sigue.`, `Próximo paso: ${next}`]);
}

function refsText(lines: readonly RefLine[]): string {
  const first = truncate(lines[0]?.ref ?? '');
  return lines.length > 1 ? `${first} (y ${lines.length - 1} más)` : first;
}

function truncate(s: string): string {
  // Sin caracteres de control ni invisibles en lo que se imprime en la terminal.
  // eslint-disable-next-line no-control-regex
  const safe = s.replace(/[\u0000-\u001f\u007f​-‏‪-‮⁠-⁯﻿]/g, '?');
  return safe.length > 120 ? `${safe.slice(0, 117)}...` : safe;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
