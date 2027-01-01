import { z } from "zod";
import { logWarn } from "../../../lib/logger";
import {
  MAX_PR_COMMENT_CHARS,
  PR_COMMENT_MARKER,
  formatPrCommentBody,
} from "../../comments";
import type {
  VcsClient,
  VcsConnectionTestResult,
  VcsMergeMethod,
  VcsPullRequestSnapshot,
} from "../../types";
import {
  DEFAULT_GITHUB_API_BASE_URL,
  getInstallationAccessToken,
  signGitHubAppJwt,
  validateGitHubApiBaseUrl,
  type GitHubAppCredentials,
} from "./auth";

export { MAX_PR_COMMENT_CHARS, formatPrCommentBody };

const GITHUB_API_VERSION = "2022-11-28";
const GITHUB_ACCEPT_HEADER = "application/vnd.github+json";
const GITHUB_USER_AGENT = "agent-pm-control-plane";

const GitHubAppInfoSchema = z.object({
  slug: z.string().nullable().optional(),
  name: z.string().nullable().optional(),
});

const GitHubUserSchema = z.object({
  login: z.string().min(1),
});

const GitHubPullRequestSchema = z.object({
  number: z.number().int().positive(),
  state: z.enum(["open", "closed"]),
  merged: z.boolean().optional(),
  merged_at: z.string().nullable().optional(),
  html_url: z.string(),
  head: z.object({
    sha: z.string(),
    ref: z.string(),
  }),
});

const GitHubMergePullRequestResponseSchema = z.object({
  sha: z.string().nullable().optional(),
  merged: z.boolean().optional(),
  message: z.string().optional(),
});

const IssueCommentSchema = z.object({
  id: z.number().int().positive(),
  body: z.string().nullable().optional(),
  html_url: z.string(),
});

const IssueCommentListSchema = z.array(IssueCommentSchema);

const GraphQlErrorSchema = z.object({
  message: z.string(),
});

const PullRequestNodeQuerySchema = z.object({
  data: z
    .object({
      repository: z
        .object({
          pullRequest: z
            .object({
              id: z.string().min(1),
            })
            .nullable()
            .optional(),
        })
        .nullable()
        .optional(),
    })
    .optional(),
  errors: z.array(GraphQlErrorSchema).optional(),
});

const EnableAutoMergeMutationSchema = z.object({
  data: z
    .object({
      enablePullRequestAutoMerge: z
        .object({
          pullRequest: z
            .object({
              id: z.string().min(1),
              autoMergeRequest: z
                .object({
                  enabledAt: z.string().nullable().optional(),
                })
                .nullable()
                .optional(),
            })
            .nullable()
            .optional(),
        })
        .nullable()
        .optional(),
    })
    .optional(),
  errors: z.array(GraphQlErrorSchema).optional(),
});

export interface GitHubRateLimitInfo {
  remaining: number | null;
  resetEpochSeconds: number | null;
  retryAfterSeconds: number | null;
}

/** Error raised by GitHubClient carrying HTTP status and retry/rate-limit metadata. */
export class GitHubApiError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  readonly retryAfterSeconds: number | null;
  readonly rateLimitRemaining: number | null;
  readonly rateLimitResetEpochSeconds: number | null;

  constructor(
    message: string,
    options: {
      status: number;
      retryable: boolean;
      retryAfterSeconds?: number | null;
      rateLimitRemaining?: number | null;
      rateLimitResetEpochSeconds?: number | null;
    }
  ) {
    super(message);
    this.name = "GitHubApiError";
    this.status = options.status;
    this.retryable = options.retryable;
    this.retryAfterSeconds = options.retryAfterSeconds ?? null;
    this.rateLimitRemaining = options.rateLimitRemaining ?? null;
    this.rateLimitResetEpochSeconds = options.rateLimitResetEpochSeconds ?? null;
  }
}

interface EtagCacheEntry {
  etag: string;
  data: unknown;
}

export interface GitHubClientOptions {
  appId?: string | null;
  privateKeyPem?: string | null;
  accessToken?: string | null;
  apiBaseUrl?: string;
  defaultInstallationId?: number | null;
  fetchImpl?: typeof fetch;
  allowLocalHttp?: boolean;
}

function parseOptionalIntHeader(headers: Headers, name: string): number | null {
  const raw = headers.get(name);
  if (!raw) {
    return null;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseRetryAfterHeader(headers: Headers, nowMs: number): number | null {
  const raw = headers.get("Retry-After");
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    return Number.isFinite(seconds) ? Math.max(0, seconds) : null;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, Math.ceil((dateMs - nowMs) / 1000));
  }
  return null;
}

function extractRateLimitInfo(headers: Headers, nowMs: number): GitHubRateLimitInfo {
  const remaining = parseOptionalIntHeader(headers, "X-RateLimit-Remaining");
  const resetEpochSeconds = parseOptionalIntHeader(headers, "X-RateLimit-Reset");
  let retryAfterSeconds = parseRetryAfterHeader(headers, nowMs);
  if (retryAfterSeconds === null && resetEpochSeconds !== null) {
    retryAfterSeconds = Math.max(1, resetEpochSeconds - Math.floor(nowMs / 1000));
  }
  return {
    remaining,
    resetEpochSeconds,
    retryAfterSeconds,
  };
}

/** GitHub REST + GraphQL client with App or PAT auth, ETag caching, and rate-limit awareness. */
export class GitHubClient implements VcsClient {
  private readonly credentials: GitHubAppCredentials | null;
  private readonly accessToken: string | null;
  private readonly defaultInstallationId: number | null;
  private readonly fetchImpl: typeof fetch;
  private readonly apiBaseUrl: string;
  private readonly etagCache = new Map<string, EtagCacheEntry>();
  private readonly rateLimitsByInstallation = new Map<number, GitHubRateLimitInfo>();

  constructor(options: GitHubClientOptions) {
    const allowLocalHttp = options.allowLocalHttp ?? false;
    this.apiBaseUrl = validateGitHubApiBaseUrl(
      options.apiBaseUrl?.trim() || DEFAULT_GITHUB_API_BASE_URL,
      { allowLocalHttp }
    );
    const appId = options.appId?.trim();
    const privateKeyPem = options.privateKeyPem?.trim();
    this.credentials =
      appId && privateKeyPem
        ? {
            appId,
            privateKeyPem,
            apiBaseUrl: this.apiBaseUrl,
            allowLocalHttp,
          }
        : null;
    this.accessToken = options.accessToken?.trim() || null;
    if (!this.credentials && !this.accessToken) {
      throw new GitHubApiError(
        "GitHub client requires either App credentials or an access token",
        {
          status: 400,
          retryable: false,
        }
      );
    }
    this.defaultInstallationId = options.defaultInstallationId ?? null;
    this.fetchImpl =
      options.fetchImpl ??
      ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  }

  private resolveInstallationId(installationId?: number): number {
    const resolved =
      installationId !== undefined && installationId > 0
        ? installationId
        : this.defaultInstallationId !== null && this.defaultInstallationId > 0
          ? this.defaultInstallationId
          : 0;
    if (this.credentials && Number.isInteger(resolved) && resolved > 0) {
      return resolved;
    }
    if (this.accessToken) {
      return 0;
    }
    throw new GitHubApiError("GitHub installationId must be a positive integer", {
      status: 400,
      retryable: false,
    });
  }

  private buildCacheKey(installationId: number, url: string): string {
    const effectiveKey = installationId > 0 && this.credentials ? String(installationId) : "pat";
    return `${effectiveKey}:${url}`;
  }

  /** Returns the last observed rate-limit headers for an installation, if any. */
  getRateLimitInfo(installationId: number): GitHubRateLimitInfo | null {
    return this.rateLimitsByInstallation.get(installationId) ?? null;
  }

  /** Performs a conditional GET request with ETag / If-None-Match caching. */
  async getJson<T>(opts: {
    path: string;
    installationId?: number;
    schema: z.ZodType<T>;
  }): Promise<T> {
    return this.requestJson({
      method: "GET",
      path: opts.path,
      installationId: opts.installationId,
      schema: opts.schema,
    });
  }

  /** Performs a GitHub API JSON request with standard headers, ETag caching, and rate-limit errors. */
  async requestJson<T>(opts: {
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
    path: string;
    installationId?: number;
    body?: unknown;
    schema: z.ZodType<T>;
  }): Promise<T> {
    const effectiveInstId = opts.installationId ?? 0;
    let token: string;
    if (this.credentials && effectiveInstId > 0) {
      token = await getInstallationAccessToken(
        this.credentials,
        effectiveInstId,
        this.fetchImpl
      );
    } else if (this.accessToken) {
      token = this.accessToken;
    } else if (this.credentials) {
      throw new GitHubApiError("GitHub installationId must be a positive integer", {
        status: 400,
        retryable: false,
      });
    } else {
      throw new GitHubApiError("GitHub client requires either App credentials or an access token", {
        status: 400,
        retryable: false,
      });
    }

    const normalizedPath = opts.path.startsWith("/") ? opts.path : `/${opts.path}`;
    const url = `${this.apiBaseUrl}${normalizedPath}`;
    const cacheKey = this.buildCacheKey(effectiveInstId, url);

    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: GITHUB_ACCEPT_HEADER,
      "X-GitHub-Api-Version": GITHUB_API_VERSION,
      "User-Agent": GITHUB_USER_AGENT,
    };

    const cached = opts.method === "GET" ? this.etagCache.get(cacheKey) : undefined;
    if (cached) {
      headers["If-None-Match"] = cached.etag;
    }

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

    const rateLimit = extractRateLimitInfo(response.headers, Date.now());
    if (rateLimit.remaining !== null || rateLimit.resetEpochSeconds !== null) {
      this.rateLimitsByInstallation.set(effectiveInstId, rateLimit);
      if (rateLimit.remaining === 0 && response.ok) {
        logWarn("github_rate_limit_remaining_zero", {
          installationId: effectiveInstId,
          path: normalizedPath,
          resetEpochSeconds: rateLimit.resetEpochSeconds,
        });
      }
    }

    if (opts.method === "GET" && response.status === 304 && cached) {
      return opts.schema.parse(cached.data);
    }

    if (!response.ok) {
      const errorText = await response.text();
      const isRateLimitStatus =
        response.status === 429 ||
        (response.status === 403 &&
          (rateLimit.remaining === 0 ||
            rateLimit.retryAfterSeconds !== null ||
            rateLimit.resetEpochSeconds !== null ||
            /rate limit/i.test(errorText)));
      const retryable = isRateLimitStatus || response.status >= 500;

      throw new GitHubApiError(
        `GitHub API ${opts.method} ${normalizedPath} failed (${response.status}): ${errorText.slice(0, 300)}`,
        {
          status: response.status,
          retryable,
          retryAfterSeconds: rateLimit.retryAfterSeconds,
          rateLimitRemaining: rateLimit.remaining,
          rateLimitResetEpochSeconds: rateLimit.resetEpochSeconds,
        }
      );
    }

    const rawJson: unknown = await response.json();
    const parsed = opts.schema.parse(rawJson);

    if (opts.method === "GET") {
      const etag = response.headers.get("ETag");
      if (etag) {
        this.etagCache.set(cacheKey, { etag, data: parsed });
      }
    }

    return parsed;
  }

  /** Fetches the current state of a GitHub pull request. */
  async getPullRequest(opts: {
    owner: string;
    repo: string;
    prNumber: number;
    installationId?: number;
  }): Promise<VcsPullRequestSnapshot> {
    const installationId = this.resolveInstallationId(opts.installationId);
    const pr = await this.getJson({
      path: `/repos/${encodeURIComponent(opts.owner)}/${encodeURIComponent(opts.repo)}/pulls/${opts.prNumber}`,
      installationId,
      schema: GitHubPullRequestSchema,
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

  /** Creates or updates a single tracked PR conversation comment, truncated under 60,000 chars. */
  async upsertPrComment(opts: {
    owner: string;
    repo: string;
    prNumber: number;
    body: string;
    installationId?: number;
  }): Promise<{ id: number; htmlUrl: string; updated: boolean }> {
    const installationId = this.resolveInstallationId(opts.installationId);
    const commentsListPath = `/repos/${encodeURIComponent(opts.owner)}/${encodeURIComponent(opts.repo)}/issues/${opts.prNumber}/comments?per_page=100`;
    const comments = await this.getJson({
      path: commentsListPath,
      installationId,
      schema: IssueCommentListSchema,
    });

    const formattedBody = formatPrCommentBody(opts.body);
    const existing = comments.find(
      (comment) => typeof comment.body === "string" && comment.body.includes(PR_COMMENT_MARKER)
    );

    const listCacheKey = this.buildCacheKey(
      installationId,
      `${this.apiBaseUrl}${commentsListPath}`
    );

    if (existing) {
      const updated = await this.requestJson({
        method: "PATCH",
        path: `/repos/${encodeURIComponent(opts.owner)}/${encodeURIComponent(opts.repo)}/issues/comments/${existing.id}`,
        installationId,
        body: { body: formattedBody },
        schema: IssueCommentSchema,
      });
      this.etagCache.delete(listCacheKey);
      return {
        id: updated.id,
        htmlUrl: updated.html_url,
        updated: true,
      };
    }

    const created = await this.requestJson({
      method: "POST",
      path: `/repos/${encodeURIComponent(opts.owner)}/${encodeURIComponent(opts.repo)}/issues/${opts.prNumber}/comments`,
      installationId,
      body: { body: formattedBody },
      schema: IssueCommentSchema,
    });
    this.etagCache.delete(listCacheKey);

    return {
      id: created.id,
      htmlUrl: created.html_url,
      updated: false,
    };
  }

  /** Enables GitHub auto-merge via GraphQL without bypassing branch protection. */
  async enablePullRequestAutoMerge(opts: {
    owner: string;
    repo: string;
    prNumber: number;
    prNodeId?: string;
    mergeMethod?: "MERGE" | "SQUASH" | "REBASE";
    installationId?: number;
  }): Promise<{ pullRequestId: string; enabledAt: string | null }> {
    const installationId = this.resolveInstallationId(opts.installationId);
    let pullRequestId = opts.prNodeId;

    if (!pullRequestId) {
      const queryResult = await this.requestJson({
        method: "POST",
        path: "/graphql",
        installationId,
        body: {
          query: `query GetPullRequestNodeId($owner: String!, $repo: String!, $prNumber: Int!) {
            repository(owner: $owner, name: $repo) {
              pullRequest(number: $prNumber) {
                id
              }
            }
          }`,
          variables: {
            owner: opts.owner,
            repo: opts.repo,
            prNumber: opts.prNumber,
          },
        },
        schema: PullRequestNodeQuerySchema,
      });

      if (queryResult.errors && queryResult.errors.length > 0) {
        throw new GitHubApiError(
          `GitHub GraphQL PR lookup failed: ${queryResult.errors.map((e) => e.message).join("; ")}`,
          { status: 422, retryable: false }
        );
      }

      const resolvedId = queryResult.data?.repository?.pullRequest?.id;
      if (!resolvedId) {
        throw new GitHubApiError(
          `Pull request ${opts.owner}/${opts.repo}#${opts.prNumber} not found in GraphQL`,
          { status: 404, retryable: false }
        );
      }
      pullRequestId = resolvedId;
    }

    const mutationResult = await this.requestJson({
      method: "POST",
      path: "/graphql",
      installationId,
      body: {
        query: `mutation EnablePullRequestAutoMerge($pullRequestId: ID!, $mergeMethod: PullRequestMergeMethod!) {
          enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId, mergeMethod: $mergeMethod }) {
            pullRequest {
              id
              autoMergeRequest {
                enabledAt
              }
            }
          }
        }`,
        variables: {
          pullRequestId,
          mergeMethod: opts.mergeMethod ?? "SQUASH",
        },
      },
      schema: EnableAutoMergeMutationSchema,
    });

    if (mutationResult.errors && mutationResult.errors.length > 0) {
      throw new GitHubApiError(
        `GitHub GraphQL enablePullRequestAutoMerge failed: ${mutationResult.errors.map((e) => e.message).join("; ")}`,
        { status: 422, retryable: false }
      );
    }

    const pr = mutationResult.data?.enablePullRequestAutoMerge?.pullRequest;
    return {
      pullRequestId: pr?.id ?? pullRequestId,
      enabledAt: pr?.autoMergeRequest?.enabledAt ?? null,
    };
  }

  /** Merges a GitHub pull request directly via the REST API. */
  async mergePullRequest(opts: {
    owner: string;
    repo: string;
    prNumber: number;
    headSha?: string;
    mergeMethod?: VcsMergeMethod;
    installationId?: number;
  }): Promise<{ merged: boolean; sha: string | null }> {
    const installationId = this.resolveInstallationId(opts.installationId);
    const mergeMethod = (opts.mergeMethod ?? "SQUASH").toLowerCase() as
      | "merge"
      | "squash"
      | "rebase";
    const result = await this.requestJson({
      method: "PUT",
      path: `/repos/${encodeURIComponent(opts.owner)}/${encodeURIComponent(opts.repo)}/pulls/${opts.prNumber}/merge`,
      installationId,
      body: {
        ...(opts.headSha ? { sha: opts.headSha } : {}),
        merge_method: mergeMethod,
      },
      schema: GitHubMergePullRequestResponseSchema,
    });

    return {
      merged: Boolean(result.merged),
      sha: result.sha ?? null,
    };
  }

  /** Verifies GitHub App or PAT connectivity without throwing on HTTP or network errors. */
  async testConnection(): Promise<VcsConnectionTestResult> {
    try {
      const useAppAuth =
        this.credentials !== null &&
        (!this.accessToken || (this.defaultInstallationId ?? 0) > 0);

      if (useAppAuth && this.credentials) {
        const jwt = await signGitHubAppJwt(
          this.credentials.appId,
          this.credentials.privateKeyPem
        );
        const response = await this.fetchImpl(`${this.apiBaseUrl}/app`, {
          method: "GET",
          redirect: "error",
          headers: {
            Authorization: `Bearer ${jwt}`,
            Accept: GITHUB_ACCEPT_HEADER,
            "X-GitHub-Api-Version": GITHUB_API_VERSION,
            "User-Agent": GITHUB_USER_AGENT,
          },
        });
        if (!response.ok) {
          const errorText = await response.text();
          throw new GitHubApiError(
            `GitHub API GET /app failed (${response.status}): ${errorText.slice(0, 300)}`,
            {
              status: response.status,
              retryable: response.status === 429 || response.status >= 500,
            }
          );
        }
        const rawJson: unknown = await response.json();
        const data = GitHubAppInfoSchema.parse(rawJson);
        if (this.defaultInstallationId && this.defaultInstallationId > 0) {
          await getInstallationAccessToken(
            this.credentials,
            this.defaultInstallationId,
            this.fetchImpl
          );
        }
        const account = data.slug ?? data.name ?? this.credentials.appId;
        return {
          ok: true,
          provider: "github",
          apiBaseUrl: this.apiBaseUrl,
          account,
          message:
            this.defaultInstallationId && this.defaultInstallationId > 0
              ? `Connected to GitHub App ${account} (installation ${this.defaultInstallationId})`
              : `Connected to GitHub App ${account}`,
        };
      }

      const user = await this.requestJson({
        method: "GET",
        path: "/user",
        schema: GitHubUserSchema,
      });
      return {
        ok: true,
        provider: "github",
        apiBaseUrl: this.apiBaseUrl,
        account: user.login,
        message: `Connected to GitHub as @${user.login}`,
      };
    } catch (error) {
      const statusCode = error instanceof GitHubApiError ? error.status : undefined;
      const message = error instanceof Error ? error.message : "GitHub connection test failed";
      return {
        ok: false,
        provider: "github",
        apiBaseUrl: this.apiBaseUrl,
        account: null,
        ...(statusCode !== undefined ? { statusCode } : {}),
        message,
      };
    }
  }
}
