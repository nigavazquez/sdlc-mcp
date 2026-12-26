import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { GateConfig } from '../config.js';
import type { GateEvent, GateServer } from '../server.js';
import { classifyOp, isZero, type RefLine } from './refs.js';
import type { BackgroundJob } from './ref-check.js';
import { sequencerState, type GitQueryTree, type HookTree } from './tree.js';

/**
 * Trabajo en segundo plano del hook de git (`sdlc gate ref-check --record`, interno): corre en un
 * proceso aparte, ya desprendido del `git` que lo lanzó, así que nunca demora ni rompe un commit.
 *
 * - `unattended`: sesión de persona. Resuelve worktree y config y manda un `ref.unattended` por ref
 *   (sólo ref, shas, worktree y operación: ni el comando ni la persona; el server agrega el usuario).
 * - `events`: eventos ya armados (lo que un agente habría tenido negado, en `observe`).
 *
 * Si el server no contesta, la línea queda en `<gitdir>/sdlc/ref-check.log`: el registro no se pierde en silencio.
 */

export const MAX_EVENTS_PER_BATCH = 50;

export interface RecordDeps {
  now: () => Date;
  env: Record<string, string | undefined>;
  tree: (cwd: string) => HookTree | undefined;
  loadConfig: (
    tree: HookTree | undefined,
    cwd: string,
  ) => { config: GateConfig } | { error: string };
  repoId: (tree: HookTree) => string;
  makeServer: (serverUrl: string) => GateServer;
  /** Dónde guardar lo que no se pudo mandar. */
  logDir: (cwd: string) => string | undefined;
  isNewCommit: (tree: GitQueryTree, sha: string) => boolean;
}

export async function runBackgroundJob(
  job: BackgroundJob,
  deps: RecordDeps,
  cwd: string,
): Promise<void> {
  if (job.kind === 'events') {
    await send(deps, job.server_url, job.workspace, job.repo, job.events, deps.logDir(cwd));
    return;
  }

  const tree = deps.tree(job.cwd);
  const loaded = deps.loadConfig(tree, job.cwd);
  // Sin config este repo no usa el gate (o es un bare): no hay nada que registrar.
  if (!tree || 'error' in loaded) return;
  const opCtx = { receiving: job.receiving, ...sequencerState(tree.gitDir) };
  const at = deps.now().toISOString();
  // Un HEAD detached que sólo mira un commit (`git switch --detach`) no es una escritura: no se registra.
  const lines = job.lines.filter(
    (l) => l.ref !== 'HEAD' || (!isZero(l.new) && deps.isNewCommit(tree, l.new)),
  );
  if (lines.length === 0) return;
  const events: GateEvent[] = lines.map((l: RefLine) => ({
    kind: 'ref.unattended',
    branch: l.ref.startsWith('refs/heads/')
      ? l.ref.slice('refs/heads/'.length, 300 + 'refs/heads/'.length) || tree.branch
      : tree.branch,
    detail: {
      op: classifyOp(l, opCtx),
      ref: l.ref.slice(0, 500),
      old_sha: l.old.slice(0, 100),
      new_sha: l.new.slice(0, 100),
      worktree: tree.top,
    },
    at,
  }));
  await send(
    deps,
    loaded.config.server_url,
    loaded.config.workspace,
    deps.repoId(tree),
    events,
    join(tree.commonDir, 'sdlc'),
  );
}

async function send(
  deps: RecordDeps,
  serverUrl: string,
  workspace: string,
  repo: string,
  events: GateEvent[],
  logDir: string | undefined,
): Promise<void> {
  const server = deps.makeServer(serverUrl);
  for (let i = 0; i < events.length; i += MAX_EVENTS_PER_BATCH) {
    const batch = events.slice(i, i + MAX_EVENTS_PER_BATCH);
    try {
      await server.events({ workspace, repo, events: batch });
    } catch (err) {
      if (!logDir) return;
      try {
        mkdirSync(logDir, { recursive: true });
        appendFileSync(
          join(logDir, 'ref-check.log'),
          `${JSON.stringify({ at: deps.now().toISOString(), unsent: batch.length, error: err instanceof Error ? err.message : String(err), events: batch })}\n`,
        );
      } catch {
        // Sin dónde escribir tampoco: el commit no depende de esto.
      }
      return;
    }
  }
}
