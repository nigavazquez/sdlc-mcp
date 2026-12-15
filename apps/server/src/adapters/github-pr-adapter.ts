import type {
  Annotation,
  ListCommitsResult,
  PrCommit,
  CommentableLines,
  PrDetails,
  PublishReviewInput,
  PublishReviewResult,
  FindingComment,
  PullRequestAdapter,
  PullRequestRef,
  RequestReviewInput,
  SubmitOutcomeInput,
} from '@sdlc/adapters-contracts';
import { findingMarker, reviewMarker } from '@sdlc/adapters-contracts';
import type { TenantCtx } from '@sdlc/adapters-contracts';
export { PrApiError, PrAuthError, PrRateLimitError } from './pull-request-errors.js';
import { WEB_FLOW_LOGIN } from '../gate/audit.js';
import { PrApiError, PrAuthError, PrRateLimitError } from './pull-request-errors.js';
import { annotateGitHubIssue } from './github-annotation.js';

const GH_PR_RE = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/i;

const MAX_PAGES = 50;
/** Máximo de commits que GitHub lista por PR en `GET /pulls/{n}/commits`. */
const GITHUB_COMMITS_CAP = 250;

const THREADS_QUERY = `query($owner:String!,$repo:String!,$number:Int!,$after:String){
  repository(owner:$owner,name:$repo){pullRequest(number:$number){
    reviewThreads(first:100,after:$after){
      pageInfo{hasNextPage endCursor}
      nodes{id isResolved comments(first:1){nodes{body}}}
    }}}}`;

const RESOLVE_MUTATION = `mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id isResolved}}}`;

type ThreadsData = {
  repository?: {
    pullRequest?: {
      reviewThreads: {
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
        nodes: Array<{
          id: string;
          isResolved: boolean;
          comments: { nodes: Array<{ body: string }> };
        }>;
      };
    };
  };
};

// ---------------------------------------------------------------------------

export interface GitHubPrAdapterOptions {
  token: string;
}

export class GitHubPullRequestAdapter implements PullRequestAdapter {
  readonly kind = 'github' as const;

  constructor(private readonly opts: GitHubPrAdapterOptions) {}

  parsePrUrl(url: string): PullRequestRef {
    const m = GH_PR_RE.exec(url);
    if (!m) throw new Error(`GitHubPullRequestAdapter: cannot parse PR URL: ${url}`);
    // Coerce PR number to an integer to prevent injection; URL-encode owner/repo
    const owner = encodeURIComponent(m[1]!);
    const repo = encodeURIComponent(m[2]!);
    const number = String(parseInt(m[3]!, 10));
    return {
      url,
      pr_id: number,
      _parsed: { owner, repo, number },
    };
  }

  private base(ref: PullRequestRef): string {
    const { owner, repo, number } = ref._parsed;
    return `https://api.github.com/repos/${owner}/${repo}/pulls/${number}`;
  }

  private async request(
    url: string,
    options: RequestInit,
    mode: { raw?: boolean } = {},
  ): Promise<unknown> {
    const res = await fetch(url, {
      ...options,
      headers: {
        Authorization: `Bearer ${this.opts.token}`,
        Accept: mode.raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
        ...((options.headers ?? {}) as Record<string, string>),
      },
    });

    if (res.status === 429) throw new PrRateLimitError('GitHub rate limit reached; retry later');
    if (res.status === 401 || res.status === 403)
      // Safe message — does NOT leak the auth token
      throw new PrAuthError(`GitHub auth failed (HTTP ${res.status})`, res.status);
    if (res.status === 404) {
      if (mode.raw) return null;
      throw new Error(`PR not found: ${url}`);
    }
    if (!res.ok) {
      // Read body for context but never include Authorization header value
      const body = await res.text().catch(() => '');
      throw new PrApiError(res.status, `GitHub API error ${res.status}: ${body}`);
    }

    const text = await res.text();
    if (mode.raw) return text;
    return text ? (JSON.parse(text) as unknown) : {};
  }

  async getPullRequest(ref: PullRequestRef, _ctx: TenantCtx): Promise<PrDetails> {
    const data = (await this.request(this.base(ref), { method: 'GET' })) as {
      number: number;
      title: string;
      state: string;
      user: { login: string };
      base?: { ref?: string; sha?: string };
      head?: { ref?: string; sha?: string };
      merged?: boolean;
      merge_commit_sha?: string | null;
    };
    return {
      pr_id: String(data.number),
      url: ref.url,
      title: data.title,
      status: data.state,
      created_by: data.user.login,
      ...(data.base?.ref ? { base_ref: data.base.ref } : {}),
      ...(data.head?.ref ? { head_ref: data.head.ref } : {}),
      ...(data.base?.sha ? { base_sha: data.base.sha } : {}),
      ...(data.head?.sha ? { head_sha: data.head.sha } : {}),
      ...(typeof data.merged === 'boolean' ? { merged: data.merged } : {}),
      ...(data.merge_commit_sha ? { merge_commit_sha: data.merge_commit_sha } : {}),
    };
  }

  async getFileAtRef(
    ref: PullRequestRef,
    path: string,
    gitRef: string,
    _ctx: TenantCtx,
    opts?: { signal?: AbortSignal },
  ): Promise<string | null> {
    const { owner, repo } = ref._parsed;
    const encPath = path.split('/').map(encodeURIComponent).join('/');
    return (await this.request(
      `https://api.github.com/repos/${owner}/${repo}/contents/${encPath}?ref=${encodeURIComponent(gitRef)}`,
      { method: 'GET', ...(opts?.signal ? { signal: opts.signal } : {}) },
      { raw: true },
    )) as string | null;
  }

  async getChangedLines(
    ref: PullRequestRef,
    _sha: string | undefined,
    _ctx: TenantCtx,
  ): Promise<Map<string, CommentableLines>> {
    // GitHub lista los archivos del PR completo; el sha no cambia el resultado.
    const out = new Map<string, CommentableLines>();
    for (let page = 1; ; page++) {
      const files = (await this.request(`${this.base(ref)}/files?per_page=100&page=${page}`, {
        method: 'GET',
      })) as Array<{ filename: string; status?: string; patch?: string }>;
      for (const f of files) {
        // Sin patch: binario, o diff demasiado grande para la API. GitHub no deja comentar ahí.
        if (f.status === 'removed' || typeof f.patch !== 'string' || f.patch === '') {
          out.set(f.filename, 'none');
          continue;
        }
        out.set(f.filename, new Set(rightSideLines(f.patch)));
      }
      if (files.length < 100) break;
    }
    return out;
  }

  async requestReview(input: RequestReviewInput, _ctx: TenantCtx): Promise<void> {
    const { owner, repo, number } = input.pr_ref._parsed;
    await this.request(
      `https://api.github.com/repos/${owner}/${repo}/pulls/${number}/requested_reviewers`,
      { method: 'POST', body: JSON.stringify({ reviewers: input.reviewer_ids }) },
    );
    if (input.message) {
      await this.request(`${this.base(input.pr_ref)}/reviews`, {
        method: 'POST',
        body: JSON.stringify({ event: 'COMMENT', body: input.message }),
      });
    }
  }

  /** Un PR es un issue para GitHub: etiquetas y comentarios van por la API de issues. */
  async annotate(ref: PullRequestRef, annotation: Annotation, _ctx: TenantCtx): Promise<void> {
    const { owner, repo, number } = ref._parsed;
    await annotateGitHubIssue(
      <T>(url: string, method: string, body?: unknown) =>
        this.request(url, {
          method,
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        }) as Promise<T>,
      `https://api.github.com/repos/${owner}/${repo}`,
      parseInt(number ?? '', 10),
      annotation,
    );
  }

  /** `GET /pulls/{n}/commits`: sólo los commits del PR, sin los de la base. Pagina hasta `limit` (default 250, el máximo que lista GitHub). */
  async listCommits(
    ref: PullRequestRef,
    _ctx: TenantCtx,
    opts: { limit?: number } = {},
  ): Promise<ListCommitsResult> {
    const limit = opts.limit ?? 250;
    type Item = {
      sha: string;
      author?: { login?: string } | null;
      committer?: { login?: string } | null;
      parents?: Array<{ sha?: string }> | null;
      commit?: {
        message?: string | null;
        author?: { name?: string; email?: string } | null;
        committer?: { name?: string; email?: string } | null;
        verification?: { verified?: boolean } | null;
      };
    };
    // GitHub no entrega más de 250 commits por este endpoint, así que "llegaron más que el tope" no
    // alcanza para detectar un PR grande: el total sale de `commits` en GET /pulls/{n}.
    const prInfo = (await this.request(this.base(ref), { method: 'GET' })) as {
      commits?: number;
      base?: { ref?: string } | null;
    };
    const baseRef = prInfo.base?.ref;
    const total = typeof prInfo.commits === 'number' ? prInfo.commits : undefined;
    const raw: Item[] = [];
    const pages = Math.ceil((limit + 1) / 100);
    for (let page = 1; page <= pages; page++) {
      const items = (await this.request(`${this.base(ref)}/commits?per_page=100&page=${page}`, {
        method: 'GET',
      })) as Item[];
      raw.push(...items);
      if (items.length < 100 || raw.length > limit) break;
    }
    const commits: PrCommit[] = await Promise.all(raw.slice(0, limit).map(async (c) => {
      const login = c.committer?.login ?? '';
      // Los commits de la web de GitHub (web-flow) van firmados por GitHub: sólo con firma verificada
      // el login es de fiar.
      const verified = c.commit?.verification?.verified === true;
      const firstLine = (c.commit?.message ?? '').split('\n', 1)[0] ?? '';
      return {
        sha: c.sha.toLowerCase(),
        author: c.author?.login ?? c.commit?.author?.name ?? '',
        committer: login || (c.commit?.committer?.name ?? ''),
        committer_login: verified ? login.toLowerCase() : '',
        merges_base:
          !!baseRef &&
          // Una sola llamada a compare por commit de web-flow con firma verificada: el resto no puede ser Update branch.
          verified &&
          login.toLowerCase() === WEB_FLOW_LOGIN &&
          c.parents?.length === 2 &&
          firstLine.startsWith(`Merge branch '${baseRef}' into `) &&
          (await this.isAncestorOfBase(ref, baseRef, c.parents?.[1]?.sha)),
      };
    }));
    // Sin el total, 250 exactos se tratan como truncado: es el techo de GitHub y no hay forma de saber si había más.
    const truncated =
      raw.length > limit || (total !== undefined ? total > commits.length : commits.length >= GITHUB_COMMITS_CAP);
    return { commits, truncated };
  }

  /**
   * ¿`sha` ya está en la rama base? `compare/{base}...{sha}` da `behind` o `identical` sólo si es ancestro.
   * Cualquier error o respuesta rara es "no": un commit que no se pudo comprobar no se ignora.
   */
  private async isAncestorOfBase(ref: PullRequestRef, baseRef: string, sha: string | undefined): Promise<boolean> {
    if (!sha) return false;
    const { owner, repo } = ref._parsed;
    // `heads/<base>` evita que un tag con el mismo nombre gane; las barras de `release/x` quedan, cada tramo se codifica.
    const headsRef = `heads/${baseRef.split('/').map(encodeURIComponent).join('/')}`;
    try {
      const cmp = (await this.request(
        `https://api.github.com/repos/${owner}/${repo}/compare/${headsRef}...${encodeURIComponent(sha)}`,
        { method: 'GET' },
      )) as { status?: string };
      return cmp.status === 'behind' || cmp.status === 'identical';
    } catch {
      return false;
    }
  }

  /** Pagina un GET de lista (100 por página, con tope) y junta los elementos. */
  private async listAll<T>(url: string): Promise<T[]> {
    const out: T[] = [];
    const sep = url.includes('?') ? '&' : '?';
    for (let page = 1; page <= MAX_PAGES; page++) {
      const items = (await this.request(`${url}${sep}per_page=100&page=${page}`, {
        method: 'GET',
      })) as T[];
      out.push(...items);
      if (items.length < 100) break;
    }
    return out;
  }

  async publishReview(
    input: PublishReviewInput,
    _ctx: TenantCtx,
  ): Promise<PublishReviewResult> {
    const base = this.base(input.pr_ref);
    const marker = reviewMarker(input.review_key);

    // Reintento: si el review ya está publicado no se hace nada.
    const reviews = await this.listAll<{ body?: string | null }>(`${base}/reviews`);
    if (reviews.some((r) => r.body?.includes(marker))) return { published_inline: 0, already_open: input.comments.length };

    // Un hallazgo que sigue abierto ya tiene su hilo: no se vuelve a publicar. Si su hilo
    // está resuelto y el hallazgo reapareció en otra ronda, se publica de nuevo en línea
    // (hilo nuevo con el mismo marcador): si no, el hallazgo vigente quedaría sin ubicar.
    const existing = await this.listAll<{ body?: string | null }>(`${base}/comments`);
    const withThread = input.comments.filter((c) => {
      const m = findingMarker(c.key);
      return existing.some((e) => e.body?.includes(m));
    });
    let openMarkers: Set<string> | undefined;
    if (withThread.length > 0) {
      try {
        openMarkers = await this.openThreadMarkers(
          input.pr_ref,
          withThread.map((c) => findingMarker(c.key)),
        );
      } catch {
        openMarkers = undefined; // sin saber el estado, se asume abierto (no duplica)
      }
    }
    const fresh = input.comments.filter((c) => {
      if (!withThread.includes(c)) return true;
      return openMarkers !== undefined && !openMarkers.has(findingMarker(c.key));
    });

    const already_open = input.comments.length - fresh.length;

    const post = async (inline: FindingComment[], moved: FindingComment[]) => {
      const event = input.as_author
        ? 'COMMENT'
        : input.outcome === 'approved'
          ? 'APPROVE'
          : 'REQUEST_CHANGES';
      const body = [
        marker,
        input.body,
        ...(moved.length > 0
          ? [
              '',
              '**Hallazgos que GitHub no pudo ubicar en el diff**',
              ...moved.map((c) => `- \`${c.path}:${c.line}\` — ${c.body}`),
            ]
          : []),
      ].join('\n');
      await this.request(`${base}/reviews`, {
        method: 'POST',
        body: JSON.stringify({
          event,
          body,
          ...(input.commit_sha ? { commit_id: input.commit_sha } : {}),
          comments: inline.map((c) => ({
            path: c.path,
            line: c.line_end ?? c.line,
            side: 'RIGHT',
            ...(c.line_end !== undefined && c.line_end !== c.line
              ? { start_line: c.line, start_side: 'RIGHT' }
              : {}),
            body: `${findingMarker(c.key)}\n${c.body}`,
          })),
        }),
      });
    };

    let first422: PrApiError;
    try {
      await post(fresh, []);
      return { published_inline: fresh.length, already_open };
    } catch (err) {
      if (!(err instanceof PrApiError) || err.status !== 422 || fresh.length === 0) throw err;
      first422 = err;
    }
    // GitHub rechazó alguna línea. El 422 real no suele nombrar cuáles (`comments[i]`): si las
    // nombra, sólo esas van al resumen; si no, van todas. Un segundo 422 deja todo en el
    // resumen, sin comentarios en línea, para que el review se publique igual.
    const bad = new Set(
      [...first422.message.matchAll(/comments\[(\d+)\]/g)].map((m) => parseInt(m[1]!, 10)),
    );
    const moved = bad.size > 0 ? fresh.filter((_, i) => bad.has(i)) : fresh;
    const inline = fresh.filter((c) => !moved.includes(c));
    try {
      await post(inline, moved);
      return { published_inline: inline.length, already_open };
    } catch (err) {
      if (!(err instanceof PrApiError) || err.status !== 422 || inline.length === 0) throw err;
    }
    await post([], fresh);
    return { published_inline: 0, already_open };
  }

  /** Marcadores (de `markers`) que tienen un hilo sin resolver en el PR. */
  private async openThreadMarkers(ref: PullRequestRef, markers: string[]): Promise<Set<string>> {
    const owner = decodeURIComponent(ref._parsed.owner ?? '');
    const repo = decodeURIComponent(ref._parsed.repo ?? '');
    const number = parseInt(ref._parsed.number ?? '', 10);
    const open = new Set<string>();
    let after: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const data: ThreadsData = await this.graphql(THREADS_QUERY, { owner, repo, number, after });
      const threads = data?.repository?.pullRequest?.reviewThreads;
      if (!threads) throw new PrApiError(200, 'GitHub GraphQL: respuesta sin reviewThreads');
      for (const t of threads.nodes) {
        if (t.isResolved) continue;
        const first = t.comments.nodes[0]?.body ?? '';
        for (const m of markers) if (first.includes(m)) open.add(m);
      }
      if (!threads.pageInfo.hasNextPage) break;
      after = threads.pageInfo.endCursor;
    }
    return open;
  }

  async resolveFindingThreads(
    ref: PullRequestRef,
    keys: string[],
    _ctx: TenantCtx,
  ): Promise<{ resolved: number }> {
    if (keys.length === 0) return { resolved: 0 };
    const markers = keys.map((k) => findingMarker(k));
    const owner = decodeURIComponent(ref._parsed.owner ?? '');
    const repo = decodeURIComponent(ref._parsed.repo ?? '');
    const number = parseInt(ref._parsed.number ?? '', 10);
    let resolved = 0;
    let after: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const data: ThreadsData = await this.graphql(THREADS_QUERY, { owner, repo, number, after });
      const threads = data.repository?.pullRequest?.reviewThreads;
      if (!threads) break;
      for (const t of threads.nodes) {
        if (t.isResolved) continue;
        const first = t.comments.nodes[0]?.body ?? '';
        if (!markers.some((m) => first.includes(m))) continue;
        await this.graphql(RESOLVE_MUTATION, { id: t.id });
        resolved++;
      }
      if (!threads.pageInfo.hasNextPage) break;
      after = threads.pageInfo.endCursor;
    }
    return { resolved };
  }

  private async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const res = (await this.request('https://api.github.com/graphql', {
      method: 'POST',
      body: JSON.stringify({ query, variables }),
    })) as { data?: T; errors?: Array<{ message?: string }> };
    if (res.errors?.length) {
      throw new PrApiError(
        200,
        `GitHub GraphQL error: ${res.errors.map((e) => e.message).join('; ')}`,
      );
    }
    if (res.data === undefined || res.data === null) {
      throw new PrApiError(200, 'GitHub GraphQL: la respuesta no trae data ni errors');
    }
    return res.data;
  }

  async submitOutcome(input: SubmitOutcomeInput, _ctx: TenantCtx): Promise<void> {
    if (input.as_author) {
      // GitHub responde 422 si el autor del PR intenta APPROVE o REQUEST_CHANGES
      // sobre su propio PR. El review propio queda como COMMENT con el detalle; el
      // body no puede ir vacío porque GitHub también rechaza un COMMENT sin texto.
      const body = input.comment?.trim() ? input.comment : `Review propio: ${input.outcome}`;
      await this.request(`${this.base(input.pr_ref)}/reviews`, {
        method: 'POST',
        body: JSON.stringify({ event: 'COMMENT', body }),
      });
      return;
    }
    const event = input.outcome === 'approved' ? 'APPROVE' : 'REQUEST_CHANGES';
    await this.request(`${this.base(input.pr_ref)}/reviews`, {
      method: 'POST',
      body: JSON.stringify({
        event,
        ...(input.comment !== undefined ? { body: input.comment } : { body: '' }),
      }),
    });
  }
}

/** Líneas del lado derecho (contexto y agregadas) de los hunks de un patch unificado. */
export function rightSideLines(patch: string): number[] {
  const lines: number[] = [];
  let next = 0;
  let inHunk = false;
  const rows = patch.split('\n');
  if (rows[rows.length - 1] === '') rows.pop(); // el patch termina en \n
  for (const l of rows) {
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (h) {
      next = parseInt(h[1]!, 10);
      inHunk = true;
      continue;
    }
    if (!inHunk || l.startsWith('\\') || l.startsWith('-')) continue;
    lines.push(next++);
  }
  return lines;
}
