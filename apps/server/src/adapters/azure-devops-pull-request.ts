import type {
  Annotation,
  ListCommitsResult,
  PrCommit,
  CommentableLines,
  PrDetails,
  PublishReviewInput,
  PublishReviewResult,
  PullRequestAdapter,
  PullRequestRef,
  RequestReviewInput,
  SubmitOutcomeInput,
} from '@sdlc/adapters-contracts';
import type { FindingComment, TenantCtx } from '@sdlc/adapters-contracts';
import { findAnnotationMarker, findingMarker, reviewMarker } from '@sdlc/adapters-contracts';
export { PrApiError, PrAuthError, PrRateLimitError } from './pull-request-errors.js';
import { PrApiError, PrAuthError, PrRateLimitError } from './pull-request-errors.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Matches ADO pull-request URLs.
 * Only allows digit sequences for the PR id — no injection possible.
 * Org/project/repo segments are captured but later URL-encoded before use.
 */
const ADO_PR_RE =
  /^https:\/\/dev\.azure\.com\/([^/]+)\/([^/]+)\/_git\/([^/]+)\/pullrequest\/(\d+)/i;

const API_VERSION = 'api-version=7.1';

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface AzureDevOpsPrAdapterOptions {
  pat: string;
  /** Logger estilo pino; sin él, el aviso va a stderr (stdout es el canal MCP). */
  logger?: { warn(obj: Record<string, unknown>, msg?: string): void };
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

export class AzureDevOpsPullRequestAdapter implements PullRequestAdapter {
  readonly kind = 'azure-devops-repos' as const;

  /**
   * Base64-encoded "Basic :<pat>" auth header.
   * The PAT itself is never interpolated into URL paths or error messages.
   */
  private readonly authHeader: string;

  constructor(private readonly opts: AzureDevOpsPrAdapterOptions) {
    // Standard ADO basic-auth: colon-prefixed PAT, base64-encoded.
    this.authHeader = 'Basic ' + Buffer.from(':' + opts.pat).toString('base64');
  }

  // ---------------------------------------------------------------------------
  // PullRequestAdapter — public API
  // ---------------------------------------------------------------------------

  parsePrUrl(url: string): PullRequestRef {
    const m = ADO_PR_RE.exec(url);
    if (!m) {
      throw new Error(
        `AzureDevOpsPullRequestAdapter: cannot parse PR URL — expected ` +
          `https://dev.azure.com/<org>/<project>/_git/<repo>/pullrequest/<id>`,
      );
    }
    // Coerce pr_id to integer to guarantee it is a safe integer — prevents
    // any residual injection via a crafted URL that somehow slips through the regex.
    const prId = String(parseInt(m[4]!, 10));
    return {
      url,
      pr_id: prId,
      _parsed: {
        org: m[1]!,
        project: m[2]!,
        repo: m[3]!,
        prId,
      },
    };
  }

  async getPullRequest(ref: PullRequestRef, _ctx: TenantCtx): Promise<PrDetails> {
    const url = `${this.baseUrl(ref)}?${API_VERSION}`;
    const data = (await this.request(url, { method: 'GET' })) as {
      pullRequestId: number;
      title: string;
      status: string;
      createdBy: { uniqueName: string };
      targetRefName?: string;
      sourceRefName?: string;
      lastMergeCommit?: { commitId?: string };
      lastMergeSourceCommit?: { commitId?: string };
      lastMergeTargetCommit?: { commitId?: string };
    };
    const branch = (r?: string) => (r ? r.replace(/^refs\/heads\//, '') : undefined);
    const base_ref = branch(data.targetRefName);
    const head_ref = branch(data.sourceRefName);
    return {
      pr_id: String(data.pullRequestId),
      url: ref.url,
      title: data.title,
      status: data.status,
      created_by: data.createdBy.uniqueName,
      ...(base_ref ? { base_ref } : {}),
      ...(head_ref ? { head_ref } : {}),
      ...(data.lastMergeTargetCommit?.commitId
        ? { base_sha: data.lastMergeTargetCommit.commitId }
        : {}),
      ...(data.lastMergeSourceCommit?.commitId
        ? { head_sha: data.lastMergeSourceCommit.commitId }
        : {}),
      // 'completed' es el PR mergeado; 'abandoned' no.
      merged: data.status === 'completed',
      ...(data.status === 'completed' && data.lastMergeCommit?.commitId
        ? { merge_commit_sha: data.lastMergeCommit.commitId }
        : {}),
    };
  }

  /** `GET .../pullRequests/{id}/commits`: los commits del PR, paginados con `$top` y `continuationToken`, hasta `limit` (default 250). */
  async listCommits(
    ref: PullRequestRef,
    _ctx: TenantCtx,
    opts: { limit?: number } = {},
  ): Promise<ListCommitsResult> {
    const limit = opts.limit ?? 250;
    type Item = {
      commitId: string;
      author?: { name?: string; email?: string };
      committer?: { name?: string; email?: string };
    };
    const raw: Item[] = [];
    const seen = new Set<string>();
    const seenTokens = new Set<string>();
    const pageSize = 100;
    let token: string | undefined;
    let incomplete = false;
    // El endpoint pagina con `$top` y `continuationToken` (header `x-ms-continuationtoken` en la respuesta);
    // no documenta `$skip`. Una página repetida o un token que no avanza falla cerrado.
    while (raw.length <= limit) {
      const tokenParam = token ? `&continuationToken=${encodeURIComponent(token)}` : '';
      const { body, headers } = (await this.request(
        `${this.baseUrl(ref)}/commits?${API_VERSION}&$top=${pageSize}${tokenParam}`,
        { method: 'GET' },
        { withHeaders: true },
      )) as { body: { value?: Item[] }; headers: Headers };
      const items = body.value ?? [];
      for (const it of items) {
        const id = it.commitId.toLowerCase();
        if (seen.has(id)) {
          throw new Error('ADO devolvió commits repetidos al paginar: el endpoint ignoró el continuationToken');
        }
        seen.add(id);
      }
      raw.push(...items);
      const next = headers.get('x-ms-continuationtoken');
      if (!next) {
        // Página llena sin token: puede haber más y el endpoint no lo dice. No se corta en silencio.
        if (items.length >= pageSize) {
          incomplete = true;
          const info = { evt: 'ado.commits_pagination', pr_url: ref.url, commits: raw.length };
          const msg = 'ADO devolvió una página llena de commits sin x-ms-continuationtoken: la lista puede estar incompleta';
          if (this.opts.logger) this.opts.logger.warn(info, msg);
          else console.warn(msg, info);
        }
        break;
      }
      if (items.length === 0 || seenTokens.has(next)) {
        throw new Error('ADO devolvió un continuationToken que no avanza al paginar commits');
      }
      seenTokens.add(next);
      token = next;
    }
    const commits: PrCommit[] = raw.slice(0, limit).map((c) => ({
      sha: c.commitId.toLowerCase(),
      author: c.author?.name ?? c.author?.email ?? '',
      committer: c.committer?.name ?? c.committer?.email ?? '',
      // ADO no firma la identidad: nombre y email los escribe quien commiteó, así que nada se ignora.
      committer_login: '',
      merges_base: false,
    }));
    return { commits, truncated: incomplete || raw.length > limit };
  }

  async getFileAtRef(
    ref: PullRequestRef,
    path: string,
    gitRef: string,
    _ctx: TenantCtx,
    opts?: { signal?: AbortSignal },
  ): Promise<string | null> {
    const { org, project, repo } = ref._parsed;
    // Un sha de commit (40 hex) se lee como commit; cualquier otra cosa, como branch.
    const versionType = /^[0-9a-f]{40}$/i.test(gitRef) ? 'commit' : 'branch';
    const url =
      `https://dev.azure.com/${encodeURIComponent(org!)}/${encodeURIComponent(project!)}` +
      `/_apis/git/repositories/${encodeURIComponent(repo!)}/items` +
      `?path=${encodeURIComponent('/' + path.replace(/^\//, ''))}` +
      `&versionDescriptor.version=${encodeURIComponent(gitRef)}&versionDescriptor.versionType=${versionType}` +
      `&includeContent=true&$format=text&${API_VERSION}`;
    return (await this.request(
      url,
      { method: 'GET', ...(opts?.signal ? { signal: opts.signal } : {}) },
      { raw: true },
    )) as string | null;
  }

  /**
   * ADO acepta un thread con `threadContext` sobre cualquier línea del archivo nuevo, así
   * que no hay rango por hunk: `'any'`. Los borrados no se pueden comentar en línea.
   * Según la doc de la API; no se probó contra un repo real de ADO (no hay instancia disponible).
   * Con `sha` usa la iteración cuyo commit fuente es ese sha; si no hay, la última.
   */
  async getChangedLines(
    ref: PullRequestRef,
    sha: string | undefined,
    _ctx: TenantCtx,
  ): Promise<Map<string, CommentableLines>> {
    const iterations = (await this.request(`${this.baseUrl(ref)}/iterations?${API_VERSION}`, {
      method: 'GET',
    })) as { value?: Array<{ id: number; sourceRefCommit?: { commitId?: string } }> };
    const all = iterations.value ?? [];
    const wanted = sha
      ? all.find((i) => i.sourceRefCommit?.commitId?.toLowerCase() === sha.toLowerCase())
      : undefined;
    const iter = wanted?.id ?? all.reduce<number>((m, i) => Math.max(m, i.id), 0);
    const out = new Map<string, CommentableLines>();
    if (!iter) return out;
    for (let skip = 0; ; ) {
      const data = (await this.request(
        `${this.baseUrl(ref)}/iterations/${iter}/changes?$compareTo=0&$top=2000&$skip=${skip}&${API_VERSION}`,
        { method: 'GET' },
      )) as {
        changeEntries?: Array<{
          changeType?: string | number;
          item?: { path?: string; isFolder?: boolean };
        }>;
        nextSkip?: number;
      };
      for (const c of data.changeEntries ?? []) {
        const path = c.item?.path;
        if (!path || c.item?.isFolder) continue;
        out.set(path.replace(/^\//, ''), isDeleteChange(c.changeType) ? 'none' : 'any');
      }
      if (!data.nextSkip) break;
      skip = data.nextSkip;
    }
    return out;
  }

  async requestReview(input: RequestReviewInput, _ctx: TenantCtx): Promise<void> {
    for (const reviewerId of input.reviewer_ids) {
      // URL-encode reviewer ID to prevent path injection via crafted GUIDs/descriptors.
      await this.request(
        `${this.baseUrl(input.pr_ref)}/reviewers/${encodeURIComponent(reviewerId)}?${API_VERSION}`,
        { method: 'PUT', body: JSON.stringify({ vote: 0, isRequired: false }) },
      );
    }
    if (input.message !== undefined) {
      await this.postThread(input.pr_ref, input.message);
    }
  }

  /**
   * Labels + thread con el detalle en el PR (historia #25).
   *
   * Agregar un label que el PR ya tiene no lo duplica. Si el body tiene marcador, se
   * busca el thread cuyo primer comentario lo lleva y se edita ese comentario. El
   * thread nuevo nace `closed`: es un registro, no una conversación pendiente, así que
   * no traba la política de "todos los comentarios resueltos".
   */
  async annotate(ref: PullRequestRef, annotation: Annotation, _ctx: TenantCtx): Promise<void> {
    for (const name of annotation.labels) {
      await this.request(`${this.baseUrl(ref)}/labels?${API_VERSION}`, {
        method: 'POST',
        body: JSON.stringify({ name }),
      });
    }

    if (!annotation.body) return;

    const marker = findAnnotationMarker(annotation.body);
    if (marker) {
      const data = (await this.request(`${this.baseUrl(ref)}/threads?${API_VERSION}`, {
        method: 'GET',
      })) as {
        value?: Array<{ id: number; comments?: Array<{ id: number; content?: string | null }> }>;
      };
      for (const thread of data.value ?? []) {
        const first = thread.comments?.[0];
        if (first && (first.content ?? '').includes(marker)) {
          await this.request(
            `${this.baseUrl(ref)}/threads/${thread.id}/comments/${first.id}?${API_VERSION}`,
            { method: 'PATCH', body: JSON.stringify({ content: annotation.body }) },
          );
          return;
        }
      }
    }
    await this.request(`${this.baseUrl(ref)}/threads?${API_VERSION}`, {
      method: 'POST',
      body: JSON.stringify({
        comments: [{ parentCommentId: 0, content: annotation.body, commentType: 1 }],
        status: 'closed',
      }),
    });
  }

  // `as_author` no cambia nada acá: ADO sí deja que el autor vote su propio PR, así
  // que el review propio mantiene el voto.
  async submitOutcome(input: SubmitOutcomeInput, ctx: TenantCtx): Promise<void> {
    const vote = input.outcome === 'approved' ? 10 : -10;
    // URL-encode userId — prevents path injection if userId contains slashes or special chars.
    await this.request(
      `${this.baseUrl(input.pr_ref)}/reviewers/${encodeURIComponent(ctx.userId)}?${API_VERSION}`,
      { method: 'PUT', body: JSON.stringify({ vote }) },
    );
    if (input.comment !== undefined) {
      await this.postThread(input.pr_ref, input.comment);
    }
  }

  /**
   * Review con comentarios en línea (historia #392). Voto, un thread por hallazgo en su
   * línea (`threadContext`) y un thread de resumen; todo con marcadores para que reintentar
   * no duplique. Si ADO rechaza un thread en línea (400), el hallazgo se mueve al resumen.
   * Según la doc de la API; no se probó contra un repo real de ADO.
   */
  async publishReview(
    input: PublishReviewInput,
    ctx: TenantCtx,
  ): Promise<PublishReviewResult> {
    const ref = input.pr_ref;
    const vote = input.outcome === 'approved' ? 10 : -10;
    await this.request(
      `${this.baseUrl(ref)}/reviewers/${encodeURIComponent(ctx.userId)}?${API_VERSION}`,
      { method: 'PUT', body: JSON.stringify({ vote }) },
    );

    const threads = await this.listThreads(ref);
    // El hilo de un hallazgo que se arregló o se cerró ya no sirve: si el hallazgo reaparece, va un
    // hilo nuevo. El resumen nace cerrado (es un registro), así que a él no se le aplica.
    const findFirst = (marker: string, inlineOnly = false) =>
      threads.find(
        (t) =>
          !t.isDeleted &&
          (!inlineOnly || (t.threadContext != null && t.status !== 'fixed' && t.status !== 'closed')) &&
          (t.comments?.[0]?.content ?? '').includes(marker),
      );

    let inline = 0;
    let alreadyOpen = 0;
    const moved: FindingComment[] = [];
    for (const c of input.comments) {
      const marker = findingMarker(c.key);
      // Sólo threads en línea: un hallazgo movido al resumen no cuenta como publicado.
      if (findFirst(marker, true)) {
        alreadyOpen++;
        continue;
      }
      const content = c.body.includes(marker) ? c.body : `${c.body}\n\n${marker}`;
      try {
        await this.request(`${this.baseUrl(ref)}/threads?${API_VERSION}`, {
          method: 'POST',
          body: JSON.stringify({
            comments: [{ parentCommentId: 0, content, commentType: 1 }],
            status: 'active',
            threadContext: {
              filePath: '/' + c.path.replace(/^\//, ''),
              rightFileStart: { line: c.line, offset: 1 },
              rightFileEnd: { line: c.line_end ?? c.line, offset: c.line_end ? 1 : 2 },
            },
          }),
        });
        inline++;
      } catch (e) {
        if (e instanceof PrApiError && e.status === 400) moved.push(c);
        else throw e;
      }
    }

    const marker = reviewMarker(input.review_key);
    let body = input.body.includes(marker) ? input.body : `${marker}\n${input.body}`;
    const header = '**Fuera del diff o sin línea**';
    if (moved.length > 0 && !body.includes(header)) {
      // Sin el marcador del hallazgo: no debe parecer un thread en línea.
      const bare = (t: string) => t.replace(/<!-- sdlc-finding:[^>]*-->\s*/g, '').trim();
      body +=
        `\n\n${header}\n` +
        moved.map((c) => `- \`${c.path}:${c.line}\` — ${bare(c.body)}`).join('\n');
    }
    const existing = findFirst(marker);
    const first = existing?.comments?.[0];
    if (existing && first) {
      await this.request(
        `${this.baseUrl(ref)}/threads/${existing.id}/comments/${first.id}?${API_VERSION}`,
        { method: 'PATCH', body: JSON.stringify({ content: body }) },
      );
    } else {
      // Nace cerrado: es un registro, no una conversación pendiente (igual que annotate).
      await this.request(`${this.baseUrl(ref)}/threads?${API_VERSION}`, {
        method: 'POST',
        body: JSON.stringify({
          comments: [{ parentCommentId: 0, content: body, commentType: 1 }],
          status: 'closed',
        }),
      });
    }
    return { published_inline: inline, already_open: alreadyOpen };
  }

  /** Pasa a `fixed` los threads de los hallazgos `keys`; los demás no se tocan. */
  async resolveFindingThreads(
    ref: PullRequestRef,
    keys: string[],
    _ctx: TenantCtx,
  ): Promise<{ resolved: number }> {
    if (keys.length === 0) return { resolved: 0 };
    const markers = keys.map(findingMarker);
    let resolved = 0;
    for (const t of await this.listThreads(ref)) {
      if (t.isDeleted || t.status === 'fixed') continue;
      const content = t.comments?.[0]?.content ?? '';
      if (!markers.some((m) => content.includes(m))) continue;
      await this.request(`${this.baseUrl(ref)}/threads/${t.id}?${API_VERSION}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: 'fixed' }),
      });
      resolved++;
    }
    return { resolved };
  }

  // ---------------------------------------------------------------------------
  // Private helpers

  private async listThreads(ref: PullRequestRef): Promise<AdoThread[]> {
    const data = (await this.request(`${this.baseUrl(ref)}/threads?${API_VERSION}`, {
      method: 'GET',
    })) as { value?: AdoThread[] };
    return data.value ?? [];
  }
  // ---------------------------------------------------------------------------

  /**
   * Constructs the base ADO Git/PR REST API URL for the given ref.
   * All dynamic segments (org, project, repo, prId) are URL-encoded to prevent
   * path injection if a crafted URL somehow contained encoded slashes.
   */
  private baseUrl(ref: PullRequestRef): string {
    const { org, project, repo, prId } = ref._parsed;
    return (
      `https://dev.azure.com/${encodeURIComponent(org!)}` +
      `/${encodeURIComponent(project!)}` +
      `/_apis/git/repositories/${encodeURIComponent(repo!)}` +
      `/pullRequests/${encodeURIComponent(prId!)}`
    );
  }

  /**
   * Posts a comment thread on the PR.
   * `content` is embedded in JSON (not HTML), so no HTML-escaping needed here.
   */
  private async postThread(ref: PullRequestRef, content: string): Promise<void> {
    await this.request(`${this.baseUrl(ref)}/threads?${API_VERSION}`, {
      method: 'POST',
      body: JSON.stringify({
        comments: [{ parentCommentId: 0, content, commentType: 1 }],
        status: 'active',
      }),
    });
  }

  /**
   * Core fetch wrapper.
   * Security:
   * - Authorization header carries the PAT; it is NEVER echoed in error messages.
   * - 429 → PrRateLimitError (safe message, no body read).
   * - 401/403 → PrAuthError (status code only, no body).
   * - 404 → generic Error with "PR not found" (no ADO body, no PAT).
   * - Other non-2xx → PrApiError (status + safe body text, no PAT).
   */
  private async request(
    url: string,
    options: RequestInit,
    mode: { raw?: boolean; withHeaders?: boolean } = {},
  ): Promise<unknown> {
    const res = await fetch(url, {
      ...options,
      headers: {
        Authorization: this.authHeader,
        Accept: mode.raw ? 'text/plain' : 'application/json',
        'Content-Type': 'application/json',
        ...((options.headers ?? {}) as Record<string, string>),
      },
    });

    if (res.status === 429) {
      throw new PrRateLimitError('ADO rate limit reached; retry later');
    }
    if (res.status === 401 || res.status === 403) {
      throw new PrAuthError(`ADO auth failed (${res.status})`, res.status);
    }
    if (res.status === 404) {
      if (mode.raw) return null;
      throw new Error(`PR not found: ${url}`);
    }
    if (!res.ok) {
      // Read response body for debugging, but keep message safe (no PAT).
      const text = await res.text().catch(() => '');
      throw new PrApiError(res.status, `ADO API error ${res.status}: ${text}`);
    }

    if (mode.withHeaders) return { body: await res.json(), headers: res.headers };
    return mode.raw ? res.text() : (res.json() as Promise<unknown>);
  }
}

/** `changeType` llega como texto ("delete", "edit, rename") o como flags numéricos (delete = 16). */
function isDeleteChange(t: string | number | undefined): boolean {
  if (typeof t === 'number') return (t & 16) !== 0;
  return String(t ?? '')
    .toLowerCase()
    .includes('delete');
}

interface AdoThread {
  id: number;
  status?: string;
  isDeleted?: boolean;
  threadContext?: unknown;
  comments?: Array<{ id: number; content?: string | null }>;
}
