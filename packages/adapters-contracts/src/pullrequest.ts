import type { Annotation } from './annotation.js';
import type { TenantCtx } from './tenant-context.js';

export type PrProviderKind = 'azure-devops-repos' | 'github';

/** Opaque reference to a pull request parsed from its URL. */
export interface PullRequestRef {
  url: string;
  pr_id: string;
  _parsed: Record<string, string>;
}

export type ReviewOutcome = 'approved' | 'changes_requested';

export interface RequestReviewInput {
  pr_ref: PullRequestRef;
  /** GitHub logins or ADO identity descriptor GUIDs. */
  reviewer_ids: string[];
  message?: string;
}

export interface SubmitOutcomeInput {
  pr_ref: PullRequestRef;
  outcome: ReviewOutcome;
  /** Required when outcome=changes_requested; posted as a review comment. */
  comment?: string;
  /**
   * Quien firma es el autor del PR (review propio, épica #20). Las plataformas que
   * no dejan que el autor apruebe su propio PR (GitHub) publican el outcome como
   * un comentario de review con `comment` como detalle, en vez de un voto.
   */
  as_author?: boolean;
}

export interface PrDetails {
  pr_id: string;
  url: string;
  title: string;
  /** Raw platform status: ADO 'active'|'completed'|'abandoned'; GitHub 'open'|'closed'. */
  status: string;
  created_by: string;
  /** Rama destino del PR (sin `refs/heads/`), si el provider la informa. */
  base_ref?: string;
  /** Rama origen del PR (sin `refs/heads/`), si el provider la informa. */
  head_ref?: string;
  /** Sha del último commit de la rama origen del PR (el código que se revisó), si el provider lo informa. */
  head_sha?: string;
  /** Sha del commit base del PR (la rama destino en el punto del PR), si el provider lo informa. */
  base_sha?: string;
  /** El PR se mergeó (no sólo se cerró). Ausente si el provider no lo informa. */
  merged?: boolean;
  /** Sha del commit del merge, si el provider lo informa. */
  merge_commit_sha?: string;
}

/** Archivo del PR y dónde se puede comentar en línea (lado derecho, o sea el código nuevo). */
export interface ChangedFile {
  path: string;
  /** El provider acepta un comentario en línea sobre este archivo (falso: binario, borrado, sin diff). */
  commentable: boolean;
  /**
   * Líneas del lado derecho que acepta el provider. `null` si no se conoce el
   * rango exacto: el provider acepta cualquier línea del archivo nuevo.
   */
  lines: number[] | 'any';
}

export interface PullRequestAdapter {
  readonly kind: PrProviderKind;
  requestReview(input: RequestReviewInput, ctx: TenantCtx): Promise<void>;
  submitOutcome(input: SubmitOutcomeInput, ctx: TenantCtx): Promise<void>;
  getPullRequest(ref: PullRequestRef, ctx: TenantCtx): Promise<PrDetails>;
  /**
   * Etiqueta el PR y deja un comentario (ver `Annotation`). Idempotente por el
   * marcador del body. Tira un error explícito si el provider no sabe anotar.
   */
  annotate(ref: PullRequestRef, annotation: Annotation, ctx: TenantCtx): Promise<void>;
  /**
   * Contenido del archivo `path` en el commit `sha`, o `null` si no existe ahí.
   * Otros errores (auth, rate limit, 5xx) se propagan.
   */
  getFileAtRef(ref: PullRequestRef, path: string, sha: string, ctx: TenantCtx): Promise<string | null>;
  /** Archivos cambiados del PR y las líneas donde el provider acepta comentarios en línea. */
  getChangedLines(ref: PullRequestRef, ctx: TenantCtx): Promise<ChangedFile[]>;
  /** Parse a pr_url into a PullRequestRef. Throws if URL format is unrecognised. */
  parsePrUrl(url: string): PullRequestRef;
}
