import { z } from "zod";
import { logWarn } from "../../../lib/logger";
import type { VcsClient } from "../../types";
import {
  DEFAULT_GITHUB_API_BASE_URL,
  getInstallationAccessToken,
  validateGitHubApiBaseUrl,
  type GitHubAppCredentials,
} from "./auth";

const GITHUB_API_VERSION = "2022-11-28";
const GITHUB_ACCEPT_HEADER = "application/vnd.github+json";
const GITHUB_USER_AGENT = "agent-pm-control-plane";

const PR_COMMENT_MARKER = "<!-- agent-pm-tracking -->";
const TRUNCATION_NOTICE = "\n\n...[truncated: comment exceeded 60000 character limit]";
export const MAX_PR_COMMENT_CHARS = 59_999;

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
  appId: string;
  privateKeyPem: string;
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

/** Bounds a PR comment strictly under 60,000 characters with a truncation notice when clipped. */
export function formatPrCommentBody(rawBody: string): string {
  const bodyWithMarker = rawBody.includes(PR_COMMENT_MARKER)
    ? rawBody
    : `${PR_COMMENT_MARKER}\n${rawBody}`;

  if (bodyWithMarker.length <= MAX_PR_COMMENT_CHARS) {
    return bodyWithMarker;
  }

  const maxPrefixLength = MAX_PR_COMMENT_CHARS - TRUNCATION_NOTICE.length;
  return `${bodyWithMarker.slice(0, maxPrefixLength)}${TRUNCATION_NOTICE}`;
}

/** GitHub REST + GraphQL client with App token auth, ETag caching, and rate-limit awareness. */
export class GitHubClient implements VcsClient {
  private readonly credentials: GitHubAppCredentials;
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
    this.credentials = {
      appId: options.appId,
      privateKeyPem: options.privateKeyPem,
      apiBaseUrl: this.apiBaseUrl,
      allowLocalHttp,
    };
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
    if (!Number.isInteger(resolved) || resolved <= 0) {
      throw new GitHubApiError("GitHub installationId must be a positive integer", {
        status: 400,
        retryable: false,
      });
    }
    return resolved;
  }

  /** Returns the last observed rate-limit headers for an installation, if any. */
  getRateLimitInfo(installationId: number): GitHubRateLimitInfo | null {
    return this.rateLimitsByInstallation.get(installationId) ?? null;
  }

  /** Performs a conditional GET request with ETag / If-None-Match caching. */
  async getJson<T>(opts: {
    path: string;
    installationId: number;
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
    installationId: number;
    body?: unknown;
    schema: z.ZodType<T>;
  }): Promise<T> {
    const token = await getInstallationAccessToken(
      this.credentials,
      opts.installationId,
      this.fetchImpl
    );
    const normalizedPath = opts.path.startsWith("/") ? opts.path : `/${opts.path}`;
    const url = `${this.apiBaseUrl}${normalizedPath}`;
    const cacheKey = `${opts.installationId}:${url}`;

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
      this.rateLimitsByInstallation.set(opts.installationId, rateLimit);
      if (rateLimit.remaining === 0 && response.ok) {
        logWarn("github_rate_limit_remaining_zero", {
          installationId: opts.installationId,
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

    const listCacheKey = `${installationId}:${this.apiBaseUrl}${commentsListPath}`;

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
}
