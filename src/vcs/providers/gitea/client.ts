import { z } from "zod";
import { DomainError } from "../../../lib/errors";
import { formatPrCommentBody, isTrackingCommentBody } from "../../comments";
import type {
  VcsClient,
  VcsConnectionTestResult,
  VcsMergeMethod,
  VcsPullRequestSnapshot,
} from "../../types";
import { validateGiteaApiBaseUrl } from "./auth";

const GITEA_USER_AGENT = "agent-pm-control-plane";

const GiteaCommentSchema = z.object({
  id: z.number().int().positive(),
  body: z.string().nullable().optional(),
  html_url: z.string().nullable().optional(),
});

const GiteaCommentListSchema = z.array(GiteaCommentSchema);

const GiteaUserResponseSchema = z.object({
  login: z.string().optional(),
  username: z.string().optional(),
});

const GiteaPullRequestSchema = z.object({
  number: z.number().int().positive(),
  state: z.enum(["open", "closed"]),
  merged: z.boolean().nullable().optional(),
  merged_at: z.string().nullable().optional(),
  html_url: z.string(),
  head: z.object({
    sha: z.string(),
    ref: z.string(),
  }),
});

const GITEA_MERGE_METHOD_MAP: Record<VcsMergeMethod, "merge" | "squash" | "rebase"> = {
  MERGE: "merge",
  SQUASH: "squash",
  REBASE: "rebase",
};

/** Error raised by GiteaClient carrying HTTP status and retryability metadata. */
export class GiteaApiError extends Error {
  readonly status: number;
  readonly retryable: boolean;

  constructor(
    message: string,
    options: {
      status: number;
      retryable: boolean;
    }
  ) {
    super(message);
    this.name = "GiteaApiError";
    this.status = options.status;
    this.retryable = options.retryable;
  }
}

export interface GiteaClientOptions {
  provider: "gitea" | "forgejo";
  accessToken: string;
  apiBaseUrl: string;
  mergeMethod?: VcsMergeMethod;
  fetchImpl?: typeof fetch;
  allowLocalHttp?: boolean;
}

/** Shared Gitea/Forgejo REST API v1 client supporting PR comments, auto-merge, and health checks. */
export class GiteaClient implements VcsClient {
  private readonly provider: "gitea" | "forgejo";
  private readonly providerLabel: string;
  private readonly accessToken: string;
  private readonly apiBaseUrl: string;
  private readonly defaultMergeMethod: VcsMergeMethod;
  private readonly fetchImpl: typeof fetch;

  constructor(options: GiteaClientOptions) {
    const providerLabel = options.provider === "forgejo" ? "Forgejo" : "Gitea";
    const trimmedToken = options.accessToken.trim();
    if (!trimmedToken) {
      throw new DomainError("BAD_REQUEST", `${providerLabel} accessToken must not be empty`);
    }

    this.provider = options.provider;
    this.providerLabel = providerLabel;
    this.accessToken = trimmedToken;
    this.apiBaseUrl = validateGiteaApiBaseUrl(options.apiBaseUrl, {
      allowLocalHttp: options.allowLocalHttp ?? false,
      providerLabel,
    });
    this.defaultMergeMethod = options.mergeMethod ?? "SQUASH";
    this.fetchImpl =
      options.fetchImpl ??
      ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  }

  private async request(opts: {
    method: "GET" | "POST" | "PATCH";
    path: string;
    body?: unknown;
  }): Promise<Response> {
    const normalizedPath = opts.path.startsWith("/") ? opts.path : `/${opts.path}`;
    const url = `${this.apiBaseUrl}${normalizedPath}`;

    const headers: Record<string, string> = {
      Authorization: `token ${this.accessToken}`,
      Accept: "application/json",
      "User-Agent": GITEA_USER_AGENT,
    };

    let requestBody: string | undefined;
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      requestBody = JSON.stringify(opts.body);
    }

    const response = await this.fetchImpl(url, {
      method: opts.method,
      redirect: "error",
      headers,
      body: requestBody,
    });

    if (!response.ok) {
      const errorText = await response.text();
      const retryable = response.status === 429 || response.status >= 500;
      throw new GiteaApiError(
        `${this.providerLabel} API ${opts.method} ${normalizedPath} failed (${response.status}): ${errorText.slice(0, 300)}`,
        { status: response.status, retryable }
      );
    }

    return response;
  }

  private async requestJson<T>(opts: {
    method: "GET" | "POST" | "PATCH";
    path: string;
    body?: unknown;
    schema: z.ZodType<T>;
  }): Promise<T> {
    const response = await this.request(opts);
    const rawJson: unknown = await response.json();
    return opts.schema.parse(rawJson);
  }

  private buildCommentFallbackUrl(owner: string, repo: string, prNumber: number, id: number): string {
    const webBaseUrl = this.apiBaseUrl.replace(/\/api\/v1$/, "");
    return `${webBaseUrl}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${prNumber}#issuecomment-${id}`;
  }

  /** Fetches the current state of a Gitea or Forgejo pull request. */
  async getPullRequest(opts: {
    owner: string;
    repo: string;
    prNumber: number;
    installationId?: number;
  }): Promise<VcsPullRequestSnapshot> {
    const pr = await this.requestJson({
      method: "GET",
      path: `/repos/${encodeURIComponent(opts.owner)}/${encodeURIComponent(opts.repo)}/pulls/${opts.prNumber}`,
      schema: GiteaPullRequestSchema,
    });
    const merged = Boolean(pr.merged) || pr.merged_at != null;
    const state = merged ? "merged" : pr.state;
    return {
      prNumber: pr.number,
      state,
      merged,
      mergedAt: pr.merged_at ?? null,
      headSha: pr.head.sha,
      branchName: pr.head.ref,
      prUrl: pr.html_url,
    };
  }

  /** Creates or updates a single tracked PR conversation comment. */
  async upsertPrComment(opts: {
    owner: string;
    repo: string;
    prNumber: number;
    body: string;
  }): Promise<{ id: number; htmlUrl: string; updated: boolean }> {
    const ownerEncoded = encodeURIComponent(opts.owner);
    const repoEncoded = encodeURIComponent(opts.repo);
    const comments = await this.requestJson({
      method: "GET",
      path: `/repos/${ownerEncoded}/${repoEncoded}/issues/${opts.prNumber}/comments?limit=100`,
      schema: GiteaCommentListSchema,
    });

    const formattedBody = formatPrCommentBody(opts.body);
    const existing = comments.find(
      (comment) => typeof comment.body === "string" && isTrackingCommentBody(comment.body)
    );

    if (existing) {
      const updated = await this.requestJson({
        method: "PATCH",
        path: `/repos/${ownerEncoded}/${repoEncoded}/issues/comments/${existing.id}`,
        body: { body: formattedBody },
        schema: GiteaCommentSchema,
      });
      return {
        id: updated.id,
        htmlUrl:
          updated.html_url ??
          this.buildCommentFallbackUrl(opts.owner, opts.repo, opts.prNumber, updated.id),
        updated: true,
      };
    }

    const created = await this.requestJson({
      method: "POST",
      path: `/repos/${ownerEncoded}/${repoEncoded}/issues/${opts.prNumber}/comments`,
      body: { body: formattedBody },
      schema: GiteaCommentSchema,
    });

    return {
      id: created.id,
      htmlUrl:
        created.html_url ??
        this.buildCommentFallbackUrl(opts.owner, opts.repo, opts.prNumber, created.id),
      updated: false,
    };
  }

  /** Enables auto-merge when checks succeed on a Gitea/Forgejo pull request. */
  async enablePullRequestAutoMerge(opts: {
    owner: string;
    repo: string;
    prNumber: number;
    mergeMethod?: VcsMergeMethod;
  }): Promise<{ pullRequestId: string; enabledAt: string | null }> {
    const mergeMethod = opts.mergeMethod ?? this.defaultMergeMethod;
    const doMethod = GITEA_MERGE_METHOD_MAP[mergeMethod];
    const response = await this.request({
      method: "POST",
      path: `/repos/${encodeURIComponent(opts.owner)}/${encodeURIComponent(opts.repo)}/pulls/${opts.prNumber}/merge`,
      body: {
        Do: doMethod,
        merge_when_checks_succeed: true,
      },
    });
    // Gitea/Forgejo frequently returns 200/201/204 with an empty body; drain cleanly without JSON parsing.
    await response.arrayBuffer();

    return {
      pullRequestId: String(opts.prNumber),
      enabledAt: new Date().toISOString(),
    };
  }

  /** Merges a Gitea/Forgejo pull request immediately via the REST API. */
  async mergePullRequest(opts: {
    owner: string;
    repo: string;
    prNumber: number;
    headSha?: string;
    mergeMethod?: VcsMergeMethod;
  }): Promise<{ merged: boolean; sha: string | null }> {
    const mergeMethod = opts.mergeMethod ?? this.defaultMergeMethod;
    const doMethod = GITEA_MERGE_METHOD_MAP[mergeMethod];
    const response = await this.request({
      method: "POST",
      path: `/repos/${encodeURIComponent(opts.owner)}/${encodeURIComponent(opts.repo)}/pulls/${opts.prNumber}/merge`,
      body: {
        Do: doMethod,
        ...(opts.headSha ? { head_commit_id: opts.headSha } : {}),
      },
    });
    await response.arrayBuffer();

    return {
      merged: true,
      sha: null,
    };
  }

  /** Verifies credentials and connectivity against `GET /user`. */
  async testConnection(): Promise<VcsConnectionTestResult> {
    try {
      const user = await this.requestJson({
        method: "GET",
        path: "/user",
        schema: GiteaUserResponseSchema,
      });
      const account = user.login?.trim() || user.username?.trim() || null;
      return {
        ok: true,
        provider: this.provider,
        apiBaseUrl: this.apiBaseUrl,
        account,
        message: account
          ? `Connected to ${this.providerLabel} as ${account}`
          : `Connected to ${this.providerLabel}`,
      };
    } catch (error) {
      if (error instanceof GiteaApiError) {
        return {
          ok: false,
          provider: this.provider,
          apiBaseUrl: this.apiBaseUrl,
          account: null,
          statusCode: error.status,
          message: error.message,
        };
      }
      return {
        ok: false,
        provider: this.provider,
        apiBaseUrl: this.apiBaseUrl,
        account: null,
        message: error instanceof Error ? error.message : `${this.providerLabel} connection test failed`,
      };
    }
  }
}
