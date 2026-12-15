import { createHash } from 'node:crypto';
import type { PullRequestAdapter, PullRequestRef, TenantCtx } from '@sdlc/adapters-contracts';
import { ProcessConfig, ReviewLevel } from '../integrations/types.js';
import { prRepoIdentity } from '../repos/identity.js';

/** Un paso del plan de pasadas del review: qué eje, qué pasada y con qué modelo. */
export interface ReviewPass {
  axis: 'standards' | 'spec' | 'correctness';
  pass: string;
  model: 'sonnet' | 'opus';
}

/** Lo único del catálogo que necesita el plan: los niveles de `review_levels`. */
export interface ReviewLevelsSource {
  readonly reviewLevels: Readonly<Record<string, readonly ReviewPass[]>>;
}

/**
 * Chequeo de arranque: el catálogo (sobre todo uno propio vía CATALOG_ROOT) declara los tres
 * niveles con al menos una pasada. Se hace acá y no en `Catalog.load` porque el loader lo usan
 * consumidores que no hacen review (CLI, fixtures) y un catálogo mínimo les tiene que cargar.
 */
export function assertReviewLevelsDeclared(catalog: ReviewLevelsSource): void {
  const missing = ReviewLevel.options.filter((l) => (catalog.reviewLevels[l]?.length ?? 0) === 0);
  if (missing.length > 0) {
    throw new Error(
      `catalog.yaml: review_levels tiene que declarar quick, standard y deep con al menos una pasada cada uno; ` +
        `falta${missing.length > 1 ? 'n' : ''}: ${missing.join(', ')}`,
    );
  }
}

/**
 * Plan de pasadas del nivel (RFC reviewer-busca-bugs). Sale de `review_levels` del catálogo
 * (packages/catalog/catalog.yaml): el server no guarda copia. Un nivel que el catálogo no declara
 * es un error de configuración y se dice, no se cae a un plan vacío.
 */
export function reviewPlanOf(catalog: ReviewLevelsSource, level: ReviewLevel): readonly ReviewPass[] {
  const plan = catalog.reviewLevels[level];
  if (!plan) throw new Error(`el catálogo no declara el nivel de review "${level}" en review_levels`);
  return plan;
}

/** Los tres archivos de la raíz que se leen de la base del PR. */
export const REVIEW_INSTRUCTION_PATHS = ['REVIEW.md', 'CLAUDE.md', 'AGENTS.md'] as const;

export const INSTRUCTION_MAX_BYTES = 12 * 1024;
export const INSTRUCTIONS_TOTAL_MAX_BYTES = 30 * 1024;

type ReviewConfig = ProcessConfig['review'];

/**
 * Config de review del workspace con los defaults del esquema. Un `process` en null (workspace
 * que nunca lo configuró) no es "sin review": es enabled=false, inline=true, level=standard.
 */
export function reviewConfigOf(process: ProcessConfig | undefined | null): ReviewConfig {
  return (process ?? ProcessConfig.parse({})).review;
}

/** Nivel del review: `by_repo[identidad del PR] ?? level`. Lo decide el server, no el agente. */
export function resolveReviewLevel(review: ReviewConfig, kind: string, prRef: PullRequestRef): ReviewLevel {
  const identity = prRepoIdentity(kind, prRef);
  return (identity ? review.by_repo[identity] : undefined) ?? review.level;
}

export const sha256Hex = (s: string) => createHash('sha256').update(s).digest('hex');

export interface InstructionFile {
  path: string;
  content: string;
}

export const MISSING_PERMISSION_HINT =
  'el token del pr_provider necesita permiso de lectura de contenidos del repo ' +
  '(GitHub: Contents: read; Azure DevOps: Code (Read))';

/** Tope de cada lectura de instrucciones: si vence, se sigue sin ese archivo y con aviso. */
export const INSTRUCTION_READ_TIMEOUT_MS = 4000;

/** Lo que `readInstructionFiles` necesita de un logger (la forma de pino). */
export interface ReviewLogger {
  info(obj: Record<string, unknown>, msg?: string): void;
  warn?(obj: Record<string, unknown>, msg?: string): void;
}

export interface ReadInstructionOptions {
  logger?: ReviewLogger | undefined;
  storyId?: string | undefined;
  timeoutMs?: number | undefined;
}

type ReadFailure = { status: number | 'timeout' | 'unknown'; detail: string };

class InstructionTimeout extends Error {}

function classifyReadError(err: unknown): ReadFailure {
  if (err instanceof InstructionTimeout) return { status: 'timeout', detail: err.message };
  const msg = err instanceof Error ? err.message : String(err);
  const status = (err as { status?: unknown } | null)?.status;
  if (typeof status === 'number') return { status, detail: msg.slice(0, 120) };
  return { status: 'unknown', detail: msg.slice(0, 120) };
}

/**
 * Lee REVIEW.md, CLAUDE.md y AGENTS.md de la raíz en `gitRef`, los tres en paralelo y con
 * `timeoutMs` (4 s) cada uno. Nunca tira: un archivo que no existe se omite; un error o un
 * vencimiento queda en `warnings` (403 distinto de timeout/5xx) y en el log
 * `review.instructions_unavailable {story_id, path, status}`.
 */
export async function readInstructionFiles(
  adapter: PullRequestAdapter,
  prRef: PullRequestRef,
  gitRef: string,
  ctx: TenantCtx,
  opts: ReadInstructionOptions = {},
): Promise<{ files: InstructionFile[]; warnings: string[] }> {
  const timeoutMs = opts.timeoutMs ?? INSTRUCTION_READ_TIMEOUT_MS;
  const results = await Promise.all(
    REVIEW_INSTRUCTION_PATHS.map(async (path) => {
      const controller = new AbortController();
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new InstructionTimeout(`no respondió en ${timeoutMs / 1000} s`));
        }, timeoutMs);
      });
      try {
        const read = adapter.getFileAtRef(prRef, path, gitRef, ctx, { signal: controller.signal });
        read.catch(() => undefined); // si gana el timeout, el rechazo tardío no queda sin atender
        const content = await Promise.race([read, timeout]);
        return { path, content, failure: undefined as ReadFailure | undefined };
      } catch (err) {
        return { path, content: null, failure: classifyReadError(err) };
      } finally {
        clearTimeout(timer);
      }
    }),
  );
  const files: InstructionFile[] = [];
  const warnings: string[] = [];
  const denied: string[] = [];
  for (const r of results) {
    if (r.failure) {
      const log = opts.logger?.warn ?? opts.logger?.info;
      log?.call(opts.logger, {
        evt: 'review.instructions_unavailable',
        story_id: opts.storyId,
        path: r.path,
        status: r.failure.status,
      });
      if (r.failure.status === 401 || r.failure.status === 403) denied.push(r.path);
      else if (r.failure.status === 'timeout') {
        warnings.push(`${r.path} de la base no respondió en ${timeoutMs / 1000} s: el review sigue sin ese archivo`);
      } else {
        warnings.push(
          `no se pudo leer ${r.path} de la base (${r.failure.status}: ${r.failure.detail}): el review sigue sin ese archivo`,
        );
      }
    } else if (r.content !== null) files.push({ path: r.path, content: r.content });
  }
  if (denied.length > 0) {
    warnings.unshift(`no se pudo leer ${denied.join(', ')} de la base (permiso denegado): ${MISSING_PERMISSION_HINT}`);
  }
  return { files, warnings };
}

/** Recorta por bytes UTF-8 sin cortar un carácter. */
export function truncateBytes(s: string, max: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(s, 'utf8');
  if (buf.length <= max) return { text: s, truncated: false };
  let end = max;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true };
}
