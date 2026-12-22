import { z } from 'zod';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { ProcessConfig } from '../integrations/types.js';
import { lazyCounter, lazyHistogram } from '../telemetry/meter.js';
import { COMMIT_SHA_RE, foldRef, tagMatches, releaseConfigOf } from '../approvals/release.js';
import { assertAccessOrMerged, mergedGateNextStep } from '../mcp/tools/workspace-merged.js';
import { hashLeaseId, STORY_LEASE_TTL_MS } from './lease.js';
import { repoConfig, type RepoConfigDeps } from './repo-config.js';
import { releaseCheck } from './release-check.js';
import { NEXT_STEP as LEASE_NEXT_STEP, storyIsActive, type GateCheckDeps } from './check.js';
import type { GateEventRow, GateLease, RefEventDetail } from './types.js';

/**
 * `POST /gate/v1/check` con `op: "ref"` (RFC gate-valida-desde-git, historia #545): el hook
 * `reference-transaction` de git pregunta si una sesión de agente puede actualizar estas refs.
 * La regla de rama es la de `location` del CLI (no se escribe en la rama default ni en las
 * protegidas; el lease se ata a una rama), evaluada sobre el worktree real, más la puerta de
 * release para los tags de `release.tag_patterns`.
 *
 * Modo (`process.gate.git_hook`): `off` permite sin evaluar ni registrar; `observe` evalúa y registra
 * lo que habría negado, pero responde allow; `enforce` niega de verdad.
 */

const sha = z.string().trim().toLowerCase().regex(COMMIT_SHA_RE);
const shortText = z.string().trim().min(1).max(300);

export const MAX_REFS_PER_CHECK = 100;
export const MAX_COMMITS_PER_REF = 200;
export const MAX_REMOTE_REFS = 5;
export const REF_OPS = [
  'commit',
  'tag',
  'branch',
  'reset',
  'merge',
  'rebase',
  'receive',
  'other',
] as const;

export const RefCheckRequest = z
  .object({
    op: z.literal('ref'),
    workspace: shortText,
    /**
     * Modo que el hook de git lee de su archivo local (RFC gate-observe-a-enforce). El server aplica
     * max(local_mode, process.gate.git_hook). Un CLI viejo no lo manda y rige el modo del workspace.
     */
    local_mode: z.enum(['off', 'observe', 'enforce']).optional(),
    /** Sin lease el hook igual pregunta: la respuesta es `no_lease`. */
    lease_id: z.string().min(1).max(200).optional(),
    repo: shortText,
    /** Rama del HEAD del worktree (puede ser `HEAD` si está detached). */
    worktree_branch: shortText,
    /** Toplevel real del worktree. */
    worktree: z.string().max(1000),
    /** Rama default del repo que conoce el CLI; sin ella rigen `main` y `master`. */
    default_branch: shortText.optional(),
    refs: z
      .array(
        z
          .object({
            ref: z.string().min(1).max(500).refine(isValidRefName, { message: 'nombre de ref inválido (git check-ref-format)' }),
            old_sha: sha,
            new_sha: sha,
            op: z.enum(REF_OPS),
            /**
             * Commits que esta actualización de rama hace alcanzables (`git rev-list old..new`, el más nuevo
             * primero). Si la decisión es allow, cada uno se registra como `ref.allowed` junto con el tip: en
             * un rebase o cherry-pick los intermedios no mueven la rama y la auditoría los buscaría por sha.
             */
            commits: z.array(sha).max(MAX_COMMITS_PER_REF).nullable().optional(),
            /**
             * `refs/remotes/*` que contienen `new_sha` (hasta 5, primero la del mismo nombre que la rama y la
             * default). Sólo sirve para confirmar el sha con el remoto (`confirmRemote`).
             */
            remote_refs: z.array(z.object({ ref: shortText, sha }).strict()).max(MAX_REMOTE_REFS).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(MAX_REFS_PER_CHECK),
    agent: shortText.optional(),
    agent_source: z.enum(['env', 'ancestry']).optional(),
  })
  .strict();
export type RefCheckRequest = z.infer<typeof RefCheckRequest>;

export type RefDenyReason =
  | 'no_lease'
  | 'expired'
  | 'story_inactive'
  | 'branch_mismatch'
  | 'invalid_ref'
  | 'default_branch'
  | 'release_unapproved'
  | 'workspace_merged';

export type RefCheckMode = 'off' | 'observe' | 'enforce';
/** Motivo de un allow que no pasó por el lease de una historia. */
export type RefAllowReason = 'no_new_work' | 'release_approved';

const MODE_RANK: Record<RefCheckMode, number> = { off: 0, observe: 1, enforce: 2 };
const maxMode = (a: RefCheckMode, b: RefCheckMode): RefCheckMode => (MODE_RANK[a] >= MODE_RANK[b] ? a : b);

export type RefCheckResult =
  | {
      decision: 'allow';
      mode: RefCheckMode;
      /** Aditivo: por qué se permitió sin lease de historia (todas las refs del pedido coinciden). */
      reason?: RefAllowReason;
      /** En `observe`: lo que habría negado. */
      observed?: { reason: RefDenyReason; next_step: string };
    }
  | { decision: 'deny'; mode: 'enforce'; reason: RefDenyReason; next_step: string };

const NEXT_STEP = {
  no_lease:
    'no hay un lease vigente para este worktree: reclamá una historia con claim_story (o pedí un bypass a una persona) y reintentá',
  expired: LEASE_NEXT_STEP.expired,
  story_inactive: LEASE_NEXT_STEP.story_inactive,
  branch_mismatch: LEASE_NEXT_STEP.branch_mismatch,
} as const;

const refDecisions = lazyCounter('gate_ref_decisions_total', {
  description: 'Decisiones del chequeo de refs del gate, por decisión, operación y fuente del agente',
});
const refDuration = lazyHistogram('gate_ref_check_duration_ms', {
  description: 'Duración del chequeo de refs del gate (ms)',
  unit: 'ms',
});

export interface RefCheckDeps extends GateCheckDeps, RepoConfigDeps {
  /** Punto de extensión: confirma con el remoto del repo registrado. Por defecto, no confirma. */
  confirmRemote?: ConfirmRemote;
  logger?: { info: (obj: Record<string, unknown>, msg: string) => void };
}

/**
 * Confirmación por el remoto (RFC gate-observe-a-enforce, Cambio 1): si `new_sha` está en la rama del
 * remoto que se indica. La implementación real es `createRemoteConfirm` (remote-confirm.ts); este default
 * nunca confirma (falla cerrado). Puede devolver sólo el booleano o, con la falla, un `RemoteConfirmation`.
 */
export type ConfirmRemote = (input: {
  ctx: TenantCtx;
  workspace: string;
  repo: string;
  /** Rama (sin `refs/heads/`) del remoto donde el sha tiene que estar. */
  branch: string;
  new_sha: string;
  remote_refs: Array<{ ref: string; sha: string }>;
  /** Presupuesto compartido por todas las consultas de un mismo pedido (tiempo y cantidad). */
  budget?: RemoteBudget;
}) => Promise<boolean | RemoteConfirmation>;

/** Estado mutable del presupuesto de un pedido; lo administra la implementación de `ConfirmRemote`. */
export interface RemoteBudget {
  deadline?: number;
  used: number;
  /** ¿El repo del pedido está registrado en el workspace? Se resuelve una sola vez por pedido. */
  registered?: Promise<boolean>;
}

/** Resultado de una consulta al remoto; `failure` es un código corto (timeout, no_provider, http_500…). */
export interface RemoteConfirmation {
  confirmed: boolean;
  branch: string;
  failure?: string;
}

export const confirmRemote: ConfirmRemote = async () => false;

type Verdict = { ok: true; reason?: RefAllowReason } | { ok: false; reason: RefDenyReason; next_step: string };

const ZERO_SHA = '0'.repeat(40);

/**
 * Subconjunto estricto de `git check-ref-format`: lo que no cumple se rechaza (400) y el hook niega.
 * Evita formas que git normaliza o resuelve a otra ref (`refs/heads//main`, `refs/heads/./main`).
 */
export function isValidRefName(ref: string): boolean {
  if (/[\u0000-\u0020\u007f~^:?*[\\]/.test(ref)) return false;
  // HFS+ ignora ciertos invisibles (U+200C–200F, U+202A–202E, U+206A–206F, U+FEFF): `ma\u200Cin` mueve `main`.
  if (/[\p{Default_Ignorable_Code_Point}\p{Cf}]/u.test(ref)) return false;
  if (ref.startsWith('/') || ref.endsWith('/') || ref.includes('..')) return false;
  if (ref.includes('@{') || ref === '@') return false;
  return ref.split('/').every((c) => c !== '' && !c.startsWith('.') && !c.endsWith('.') && !c.endsWith('.lock'));
}

/**
 * Sólo se permite lo que tiene forma canónica: el prefijo exacto `refs/heads/` o `refs/tags/` en ASCII.
 * Todo lo demás (otro namespace, o un texto que un FS que no distingue mayúsculas plegaría a esos
 * prefijos: `refs/HEADS/`, `refs/headſ/`) se niega: `invalid_ref`.
 */
function refSuffix(ref: string, prefix: 'refs/heads/' | 'refs/tags/'): string | undefined {
  return ref.startsWith(prefix) ? ref.slice(prefix.length) : undefined;
}
const headsBranch = (ref: string) => refSuffix(ref, 'refs/heads/');
const tagName = (ref: string) => refSuffix(ref, 'refs/tags/');
const isCanonicalRef = (ref: string) => headsBranch(ref) !== undefined || tagName(ref) !== undefined;

/** Lease de esta persona y workspace; uno ajeno se trata como inexistente (no se revela que existe). */
function ownLeaseOf(lease: GateLease | undefined, ctx: TenantCtx, workspace: string): GateLease | undefined {
  return lease &&
    lease.tenant_id === ctx.tenantId &&
    lease.user_id === ctx.userId &&
    lease.workspace_id === workspace
    ? lease
    : undefined;
}

export async function checkRef(
  deps: RefCheckDeps,
  ctx: TenantCtx,
  req: RefCheckRequest,
): Promise<{ error: string } | { result: RefCheckResult }> {
  const access = await assertAccessOrMerged(deps.flowStore, ctx, req.workspace);
  if (access && 'denied' in access) return { error: access.denied };
  const merged = access?.merged;

  const started = performance.now();
  const now = (deps.now ?? (() => new Date()))();
  const process = await deps.integrations?.getProcessConfig(ctx.tenantId, req.workspace);
  // Un workspace unido ya no tiene integración (la unión la borra): sin esto el modo sería `off` y
  // dejaría pasar todo. Un repo que apunta a él no puede trabajar hasta correr `sdlc init`, así que se niega siempre.
  const mode: RefCheckMode = merged
    ? 'enforce'
    : maxMode(process?.gate?.git_hook ?? 'off', req.local_mode ?? 'off');
  if (mode === 'off') return { result: { decision: 'allow', mode } };

  const cfg = await repoConfig(deps, ctx, {
    workspace: req.workspace,
    repo: req.repo,
    ...(req.default_branch ? { default_branch: req.default_branch } : {}),
  });
  // Git en un FS que no distingue mayúsculas mueve `main` con `refs/heads/MAIN`: se compara en minúsculas.
  const protectedBranches = new Set<string>(
    ('config' in cfg ? cfg.config.protected_branches : []).map((b) => foldRef(b)),
  );
  if (!req.default_branch) {
    protectedBranches.add('main');
    protectedBranches.add('master');
  }

  const lease = req.lease_id ? await deps.gateStore.getLease(hashLeaseId(req.lease_id)) : undefined;
  const ownLease = ownLeaseOf(lease, ctx, req.workspace);
  const leaseVerdict = await validateLease(deps, ownLease, now);
  const confirm = deps.confirmRemote ?? confirmRemote;

  // Shas que el server ya vio entrar con historia o bypass (una consulta indexada por pedido).
  const knownShas = merged
    ? new Set<string>()
    : await deps.gateStore.findKnownRefShas(ctx.tenantId, req.workspace, [
        ...new Set(req.refs.filter((r) => r.new_sha !== ZERO_SHA && isCanonicalRef(r.ref)).map((r) => r.new_sha)),
      ]);

  // Primero se decide cada ref; el lease se ata (o no) recién con la transacción completa decidida.
  // Orden por ref: merged/invalid_ref, release, borrar rama, default o protegida, sha conocido, lease.
  const verdicts: Verdict[] = [];
  // Lo que se consultó al remoto por cada ref (queda en el detail del evento, con la falla si la hubo).
  const remoteInfo: Array<RemoteConfirmation | undefined> = [];
  const budget: RemoteBudget = { used: 0 };
  const ask = async (r: RefCheckRequest['refs'][number], branch: string): Promise<RemoteConfirmation> => {
    try {
      const out = await confirm({
        ctx,
        workspace: req.workspace,
        repo: req.repo,
        branch,
        new_sha: r.new_sha,
        remote_refs: r.remote_refs ?? [],
        budget,
      });
      return typeof out === 'boolean' ? { confirmed: out, branch } : out;
    } catch {
      return { confirmed: false, branch, failure: 'error' }; // falla cerrado: aplican las reglas actuales
    }
  };
  for (const r of req.refs) {
    const branch = headsBranch(r.ref);
    const tag = tagName(r.ref);
    const isProtected = branch !== undefined && protectedBranches.has(foldRef(branch));
    let found: RemoteConfirmation | undefined;
    if (merged) {
      verdicts.push({
        ok: false,
        reason: 'workspace_merged',
        next_step: mergedGateNextStep(req.workspace, merged),
      });
    } else if (!isCanonicalRef(r.ref)) {
      verdicts.push({
        ok: false,
        reason: 'invalid_ref',
        next_step:
          'la ref no tiene la forma canónica refs/heads/<rama> o refs/tags/<tag> (minúsculas ASCII en el prefijo): usá el nombre exacto de la rama o del tag',
      });
    } else if (tag !== undefined && isReleaseTag(process, req.repo, tag)) {
      // Un tag de release lo decide sólo la aprobación: ni el lease ni la procedencia cuentan.
      verdicts.push(await releaseVerdict(deps, ctx, req, process, tag, r.new_sha));
    } else if (branch !== undefined && !isProtected && r.new_sha === ZERO_SHA) {
      verdicts.push({ ok: true, reason: 'no_new_work' });
    } else if (isProtected) {
      // En la default o protegida sólo vale la rama del remoto con el mismo nombre.
      const found = r.new_sha !== ZERO_SHA ? await ask(r, branch!) : undefined;
      remoteInfo[verdicts.length] = found;
      verdicts.push(
        found?.confirmed
          ? { ok: true, reason: 'no_new_work' }
          : {
              ok: false,
              reason: 'default_branch',
              next_step: `no se escribe en la rama default o protegida (${branch}): creá una branch (\`git switch -c feat/…\`) o trabajá en un worktree en .claude/worktrees/`,
            },
      );
    } else if (knownShas.has(r.new_sha)) {
      verdicts.push({ ok: true, reason: 'no_new_work' });
    } else if (branch !== undefined && (found = await confirmedElsewhere(r, ask))?.confirmed) {
      // Sha que llegó del remoto (fetch/pull/checkout) y que el proveedor confirma en alguna de sus ramas.
      remoteInfo[verdicts.length] = found;
      verdicts.push({ ok: true, reason: 'no_new_work' });
    } else if (!leaseVerdict.ok) {
      remoteInfo[verdicts.length] = found;
      verdicts.push(leaseVerdict);
    } else {
      remoteInfo[verdicts.length] = found;
      verdicts.push({ ok: true });
    }
  }

  // El lease se ata a la rama que se escribe (una creación con `git switch -c` fija la rama nueva).
  // No se ata si algo se niega ni al borrar una rama, y el resultado no depende del orden de las refs.
  if (ownLease && !verdicts.some((v) => !v.ok)) {
    const written = req.refs
      .map((r, i) => ({ i, branch: headsBranch(r.ref), del: r.new_sha === ZERO_SHA }))
      .filter((x) => x.branch !== undefined && !x.del && !verdictReason(verdicts[x.i]!));
    const names = new Set(written.map((x) => foldRef(x.branch!)));
    if (names.size > 0) {
      const mismatch =
        names.size > 1 ||
        (ownLease.branch !== null && !names.has(foldRef(ownLease.branch))) ||
        !(await bindBranch(deps, ownLease, req, written[0]!.branch!, now));
      if (mismatch) {
        for (const x of written)
          verdicts[x.i] = { ok: false, reason: 'branch_mismatch', next_step: NEXT_STEP.branch_mismatch };
      }
    }
  }

  const anyDeny = verdicts.some((v) => !v.ok);
  const rows: GateEventRow[] = [];
  const decided: Array<{ op: string; decision: 'allow' | 'deny' }> = [];
  const denials: Array<{ reason: RefDenyReason; next_step: string }> = [];
  req.refs.forEach((r, i) => {
    const v = verdicts[i]!;
    if (!v.ok) denials.push({ reason: v.reason, next_step: v.next_step });
    // Una transacción de git es atómica: si una ref se niega, ninguna se registra como permitida.
    if (v.ok && anyDeny) return;
    decided.push({ op: r.op, decision: v.ok ? 'allow' : 'deny' });
    const detail: RefEventDetail & { mode: RefCheckMode; at: string; remote_confirm?: RemoteConfirmation } = {
      op: r.op,
      ref: r.ref,
      old_sha: r.old_sha,
      new_sha: r.new_sha,
      worktree: req.worktree,
      ...(req.agent ? { agent: req.agent } : {}),
      ...(req.agent_source ? { agent_source: req.agent_source } : {}),
      mode,
      ...(req.local_mode ? { local_mode: req.local_mode } : {}),
      ...(v.ok && v.reason ? { allow_reason: v.reason } : {}),
      at: now.toISOString(),
      ...(remoteInfo[i] ? { remote_confirm: remoteInfo[i] } : {}),
    };
    rows.push({
      tenant_id: ctx.tenantId,
      workspace_id: req.workspace,
      user_id: ctx.userId,
      repo: req.repo,
      branch: headsBranch(r.ref) ?? req.worktree_branch,
      kind: v.ok ? 'ref.allowed' : 'ref.blocked',
      // Un allow por procedencia o por aprobación no lleva historia: no blanquea commits en la auditoría.
      lease_kind: verdictReason(v) ? null : (ownLease?.kind ?? null),
      story_id: verdictReason(v) ? null : (ownLease?.story_id ?? null),
      reason: v.ok ? (v.reason ?? null) : v.reason,
      detail: { ...detail },
      created_at: now.toISOString(),
    });
    // Los commits de `old..new` quedan como `ref.allowed` en la misma decisión (sólo ramas permitidas).
    if (v.ok && !v.reason && headsBranch(r.ref) !== undefined) {
      for (const c of new Set(r.commits ?? [])) {
        if (c === r.new_sha) continue;
        rows.push({
          ...rows[rows.length - 1]!,
          detail: { ...detail, new_sha: c, tip: r.new_sha },
        });
      }
    }
  });
  await deps.gateStore.insertEvents(rows);

  const first = denials[0];
  const reasons = new Set(verdicts.map((v) => (v.ok ? (v.reason ?? '') : 'deny')));
  const allowReason = !first && reasons.size === 1 ? ([...reasons][0] as RefAllowReason | '') : '';
  const result: RefCheckResult =
    first && mode === 'enforce'
      ? { decision: 'deny', mode, reason: first.reason, next_step: first.next_step }
      : {
          decision: 'allow',
          mode,
          ...(allowReason ? { reason: allowReason } : {}),
          ...(first ? { observed: first } : {}),
        };

  const duration = performance.now() - started;
  for (const d of decided) {
    refDecisions.add(1, { decision: d.decision, op: d.op, agent_source: req.agent_source ?? 'none', mode });
  }
  refDuration.record(duration, { repo: req.repo });
  deps.logger?.info(
    {
      evt: 'gate.ref.check',
      workspace: req.workspace,
      repo: req.repo,
      ref: req.refs.slice(0, 5).map((r) => r.ref.slice(0, 200)).join(','),
      refs_count: req.refs.length,
      op: [...new Set(req.refs.map((r) => r.op))].join(','),
      decision: result.decision,
      mode,
      ...(req.local_mode ? { local_mode: req.local_mode } : {}),
      ...(first ? { reason: first.reason } : allowReason ? { allow_reason: allowReason } : {}),
      ...(req.agent ? { agent: req.agent } : {}),
      ...(req.agent_source ? { agent_source: req.agent_source } : {}),
      duration_ms: Math.round(duration),
    },
    'gate ref check',
  );
  return { result };
}

/**
 * Ramas del remoto donde el cliente vio el sha (distintas, hasta 5): se consultan en paralelo y alcanza una.
 * Devuelve la que confirmó o, si ninguna, la primera con su falla (para el detail del evento).
 */
async function confirmedElsewhere(
  r: RefCheckRequest['refs'][number],
  ask: (r: RefCheckRequest['refs'][number], branch: string) => Promise<RemoteConfirmation>,
): Promise<RemoteConfirmation | undefined> {
  if (r.new_sha === ZERO_SHA) return undefined;
  const branches = [
    ...new Set((r.remote_refs ?? []).filter((x) => x.sha === r.new_sha).map((x) => remoteBranch(x.ref))),
  ].filter((b): b is string => b !== undefined);
  if (branches.length === 0) return undefined;
  const all = await Promise.all(branches.map((b) => ask(r, b)));
  return all.find((x) => x.confirmed) ?? all.find((x) => x.failure) ?? all[0];
}

/**
 * `refs/remotes/origin/feat/x` -> `feat/x` (el remoto es un solo segmento). Un ref que no cumple las
 * reglas de `git check-ref-format` (isValidRefName) o que traería `:`, `...` o sólo hex de 40/64 no es una rama: `undefined`.
 * `remote_refs` es evidencia, no una orden: lo inválido se ignora (no confirma) en vez de tumbar con 400
 * todo el pedido del hook por un nombre raro.
 */
export function remoteBranch(ref: string): string | undefined {
  if (!isValidRefName(ref)) return undefined;
  const m = /^refs\/remotes\/[^/]+\/(.+)$/.exec(ref);
  const b = m?.[1];
  return b && b !== 'HEAD' && isSafeBranchName(b) ? b : undefined;
}

/** Defensa en profundidad antes de armar la URL de compare: `owner:branch` apunta a un fork y `...` parte el rango. */
export function isSafeBranchName(branch: string): boolean {
  // Un nombre de sólo hex de 40 o 64 es un sha (compare/x...x lo daría por `identical`).
  return !branch.includes(':') && !branch.includes('...') && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(branch);
}

const verdictReason = (v: Verdict): RefAllowReason | undefined => (v.ok ? v.reason : undefined);

function isReleaseTag(process: ProcessConfig | undefined, repo: string, tag: string): boolean {
  const release = releaseConfigOf(process?.gate, repo);
  return !!release && release.tag_patterns.some((p) => tagMatches(p, tag));
}

/** Lease vigente, sin atarlo todavía a ninguna rama. */
async function validateLease(
  deps: GateCheckDeps,
  lease: GateLease | undefined,
  now: Date,
): Promise<Verdict> {
  const fail = (reason: keyof typeof NEXT_STEP): Verdict => ({
    ok: false,
    reason,
    next_step: NEXT_STEP[reason],
  });
  if (!lease || lease.revoked_at !== null) return fail('no_lease');
  if (Date.parse(lease.expires_at) <= now.getTime()) return fail('expired');
  if (lease.kind === 'story' && !(await storyIsActive(deps.flowStore, lease))) return fail('story_inactive');
  return { ok: true };
}

async function bindBranch(
  deps: GateCheckDeps,
  lease: GateLease,
  req: RefCheckRequest,
  branch: string,
  now: Date,
): Promise<boolean> {
  const expiresAt =
    lease.kind === 'story'
      ? new Date(now.getTime() + STORY_LEASE_TTL_MS).toISOString()
      : lease.expires_at;
  const bound = await deps.gateStore.bindAndRenew(lease.lease_hash, {
    repo: req.repo,
    branch: lease.branch !== null && foldRef(lease.branch) === foldRef(branch) ? lease.branch : branch,
    expires_at: expiresAt,
  });
  return !!bound;
}

async function releaseVerdict(
  deps: RefCheckDeps,
  ctx: TenantCtx,
  req: RefCheckRequest,
  process: ProcessConfig | undefined,
  tag: string,
  newSha: string,
): Promise<Verdict> {
  if (newSha === ZERO_SHA) return { ok: true, reason: 'no_new_work' }; // borrar un tag no publica nada
  const out = await releaseCheck(
    { flowStore: deps.flowStore, integrations: deps.integrations },
    ctx,
    { workspace: req.workspace, repo: req.repo, tag, commit_sha: newSha },
  );
  if ('error' in out) return { ok: false, reason: 'release_unapproved', next_step: out.error };
  if (out.result.valid) return { ok: true, reason: 'release_approved' };
  return { ok: false, reason: 'release_unapproved', next_step: out.result.next_step };
}
