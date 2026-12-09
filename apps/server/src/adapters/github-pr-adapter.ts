import type {
  Annotation,
  ChangedFile,
  PrDetails,
  PullRequestAdapter,
  PullRequestRef,
  RequestReviewInput,
  SubmitOutcomeInput,
} from '@sdlc/adapters-contracts';
import type { TenantCtx } from '@sdlc/adapters-contracts';
export { PrApiError, PrAuthError, PrRateLimitError } from './pull-request-errors.js';
import { PrApiError, PrAuthError, PrRateLimitError } from './pull-request-errors.js';
import { annotateGitHubIssue } from './github-annotation.js';

const GH_PR_RE = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/i;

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

  private async request(url: string, options: RequestInit): Promise<unknown> {
    const res = await fetch(url, {
      ...options,
      headers: {
        Authorization: `Bearer ${this.opts.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
        ...((options.headers ?? {}) as Record<string, string>),
      },
    });

    if (res.status === 429) throw new PrRateLimitError('GitHub rate limit reached; retry later');
    if (res.status === 401 || res.status === 403)
      // Safe message — does NOT leak the auth token
      throw new PrAuthError(`GitHub auth failed (HTTP ${res.status})`);
    if (res.status === 404) throw new Error(`PR not found: ${url}`);
    if (!res.ok) {
      // Read body for context but never include Authorization header value
      const body = await res.text().catch(() => '');
      throw new PrApiError(res.status, `GitHub API error ${res.status}: ${body}`);
    }

    const text = await res.text();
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
    sha: string,
    _ctx: TenantCtx,
  ): Promise<string | null> {
    const { owner, repo } = ref._parsed;
    const encPath = path.split('/').map(encodeURIComponent).join('/');
    const res = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/contents/${encPath}?ref=${encodeURIComponent(sha)}`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.opts.token}`,
          Accept: 'application/vnd.github.raw+json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
      },
    );
    if (res.status === 404) return null;
    if (res.status === 429) throw new PrRateLimitError('GitHub rate limit reached; retry later');
    if (res.status === 401 || res.status === 403)
      throw new PrAuthError(`GitHub auth failed (HTTP ${res.status})`);
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new PrApiError(res.status, `GitHub API error ${res.status}: ${body}`);
    }
    return res.text();
  }

  async getChangedLines(ref: PullRequestRef, _ctx: TenantCtx): Promise<ChangedFile[]> {
    const out: ChangedFile[] = [];
    for (let page = 1; ; page++) {
      const files = (await this.request(`${this.base(ref)}/files?per_page=100&page=${page}`, {
        method: 'GET',
      })) as Array<{ filename: string; status?: string; patch?: string }>;
      for (const f of files) {
        // Sin patch: binario, o diff demasiado grande para la API. GitHub no deja comentar ahí.
        if (f.status === 'removed' || typeof f.patch !== 'string' || f.patch === '') {
          out.push({ path: f.filename, commentable: false, lines: [] });
          continue;
        }
        out.push({ path: f.filename, commentable: true, lines: rightSideLines(f.patch) });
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
      body: JSON.stringify({ event, ...(input.comment !== undefined ? { body: input.comment } : { body: '' }) }),
    });
  }
}

/** Líneas del lado derecho (contexto y agregadas) de los hunks de un patch unificado. */
export function rightSideLines(patch: string): number[] {
  const lines: number[] = [];
  let next = 0;
  let inHunk = false;
  for (const l of patch.split('\n')) {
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
