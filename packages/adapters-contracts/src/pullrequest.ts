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

/**
 * Dónde acepta el provider un comentario en línea sobre un archivo cambiado (lado derecho):
 * `'none'` no se puede comentar (binario, borrado, sin diff); `'any'` cualquier línea del
 * archivo; un `Set` las líneas exactas.
 */
export type CommentableLines = 'none' | 'any' | Set<number>;

/** Comentario en línea de un hallazgo. */
export interface FindingComment {
  /** `${story_id}:${finding.id}`: estable entre rondas. */
  key: string;
  path: string;
  line: number;
  line_end?: number;
  /** Sin marcador: el adapter lo agrega. */
  body: string;
}

export interface PublishReviewResult {
  /** Hilos en línea creados en esta llamada. */
  published_inline: number;
  /** Hallazgos que ya tenían un hilo abierto y no se republicaron. */
  already_open: number;
}

export interface PublishReviewInput {
  pr_ref: PullRequestRef;
  outcome: ReviewOutcome;
  as_author?: boolean;
  commit_sha?: string;
  /** `${story_id}:${round}`: identifica el review para no publicarlo dos veces. */
  review_key: string;
  /** Resumen, sin marcador: el adapter lo agrega. */
  body: string;
  comments: FindingComment[];
}

/** Un commit del PR (los que no están en la rama base). */
export interface PrCommit {
  sha: string;
  /** Login (GitHub) o nombre (ADO) del autor. */
  author: string;
  /** Login (GitHub) o nombre (ADO) de quien committeó; `web-flow` en los commits hechos desde la web de GitHub. Sólo para mostrar. */
  committer: string;
  /**
   * Login del committer respaldado por el provider (GitHub: firma verificada), en minúsculas, o `''`.
   * Es lo único contra lo que se compara `audit_ignore_committers`: nombres y emails son texto libre
   * en git y cualquiera los puede escribir.
   */
  committer_login: string;
  /**
   * Merge de la rama base en la rama del PR (lo que hace "Update branch"): dos padres y mensaje
   * `Merge branch '<base>' into ...`. El resto de los commits de `web-flow` no es eso.
   */
  merges_base: boolean;
}

export interface ListCommitsResult {
  /** Hasta `limit` commits, en el orden del provider. */
  commits: PrCommit[];
  /** El PR tiene más de `limit` commits: la lista está incompleta. */
  truncated: boolean;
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
   * Contenido del archivo `path` en `gitRef` (un sha o el nombre de una branch), o `null`
   * si no existe ahí. Otros errores (auth, rate limit, 5xx) se propagan.
   */
  getFileAtRef(
    ref: PullRequestRef,
    path: string,
    gitRef: string,
    ctx: TenantCtx,
    opts?: { signal?: AbortSignal },
  ): Promise<string | null>;
  /**
   * Archivos cambiados del PR (path -> dónde se puede comentar en línea). `sha` es el commit
   * revisado; si falta, el último del PR.
   */
  getChangedLines(
    ref: PullRequestRef,
    sha: string | undefined,
    ctx: TenantCtx,
  ): Promise<Map<string, CommentableLines>>;
  /**
   * Publica un solo review con el resumen y los comentarios en línea. Idempotente por
   * `review_key`; un hallazgo que ya tiene su hilo no se publica de nuevo. Un comentario
   * que el provider rechaza se mueve al resumen. `published_inline` cuenta los hilos nuevos;
   * `already_open` los hallazgos que ya tenían un hilo abierto y no se republicaron (los dos
   * providers cumplen el mismo contrato: lo que no está en ninguno de los dos fue al resumen).
   */
  publishReview(input: PublishReviewInput, ctx: TenantCtx): Promise<PublishReviewResult>;
  /** Resuelve los hilos de los hallazgos `keys`; los demás no cambian. */
  resolveFindingThreads(
    ref: PullRequestRef,
    keys: string[],
    ctx: TenantCtx,
  ): Promise<{ resolved: number }>;
  /**
   * Commits del PR (los que no están en la rama base: no incluye los de la base que entraron por un
   * merge). Pagina hasta `limit` y marca `truncated` si hay más. Los errores del provider se propagan.
   */
  listCommits(ref: PullRequestRef, ctx: TenantCtx, opts?: { limit?: number }): Promise<ListCommitsResult>;
  /** Parse a pr_url into a PullRequestRef. Throws if URL format is unrecognised. */
  parsePrUrl(url: string): PullRequestRef;
}
