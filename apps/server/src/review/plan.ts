import { createHash } from 'node:crypto';
import type { PullRequestAdapter, PullRequestRef, TenantCtx } from '@sdlc/adapters-contracts';
import { ProcessConfig, type ReviewLevel } from '../integrations/types.js';
import { prRepoIdentity } from '../repos/identity.js';

/** Un paso del plan de pasadas del review: qué eje, qué pasada y con qué modelo. */
export interface ReviewPass {
  axis: 'standards' | 'spec' | 'correctness';
  pass: string;
  model: 'sonnet' | 'opus';
}

const QUICK: ReviewPass[] = [
  { axis: 'standards', pass: 'conventions', model: 'sonnet' },
  { axis: 'spec', pass: 'rfc', model: 'sonnet' },
  { axis: 'correctness', pass: 'logic', model: 'sonnet' },
];
const STANDARD: ReviewPass[] = [...QUICK, { axis: 'correctness', pass: 'errors-security', model: 'sonnet' }];
const DEEP: ReviewPass[] = [
  { axis: 'standards', pass: 'conventions', model: 'opus' },
  { axis: 'spec', pass: 'rfc', model: 'opus' },
  { axis: 'correctness', pass: 'logic', model: 'opus' },
  { axis: 'correctness', pass: 'errors-security', model: 'opus' },
  { axis: 'correctness', pass: 'contracts-data', model: 'opus' },
  { axis: 'correctness', pass: 'tests-regression', model: 'opus' },
];

/**
 * Plan de pasadas por nivel (RFC reviewer-busca-bugs). El catálogo lo declara en `review_levels`
 * (packages/catalog/catalog.yaml) y apps/server/test/catalog-review.test.ts cruza las dos copias.
 */
export const REVIEW_PLANS: Readonly<Record<ReviewLevel, readonly ReviewPass[]>> = {
  quick: QUICK,
  standard: STANDARD,
  deep: DEEP,
};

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

/**
 * Lee REVIEW.md, CLAUDE.md y AGENTS.md de la raíz en `gitRef`. Nunca tira: un archivo que no
 * existe se omite, y un error del provider (típicamente permisos) queda en `warnings`.
 */
export async function readInstructionFiles(
  adapter: PullRequestAdapter,
  prRef: PullRequestRef,
  gitRef: string,
  ctx: TenantCtx,
): Promise<{ files: InstructionFile[]; warnings: string[] }> {
  const files: InstructionFile[] = [];
  const warnings: string[] = [];
  for (const path of REVIEW_INSTRUCTION_PATHS) {
    try {
      const content = await adapter.getFileAtRef(prRef, path, gitRef, ctx);
      if (content !== null) files.push({ path, content });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(`no se pudo leer ${path} de la base (${msg.slice(0, 120)}): ${MISSING_PERMISSION_HINT}`);
      // Un error de permisos se repite en los demás archivos: un solo aviso alcanza.
      break;
    }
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
