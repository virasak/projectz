import { z } from "zod";
import { formatPrCommentBody, isTrackingCommentBody } from "../../comments";
import type {
  VcsClient,
  VcsConnectionTestResult,
  VcsMergeMethod,
  VcsPullRequestSnapshot,
} from "../../types";
import { DEFAULT_GITLAB_API_BASE_URL, validateGitLabApiBaseUrl } from "./auth";

const GITLAB_USER_AGENT = "agent-pm-control-plane";

const MergeRequestNoteSchema = z.object({
  id: z.number().int().positive(),
  body: z.string().nullable().optional(),
  system: z.boolean().optional(),
});

const MergeRequestNoteListSchema = z.array(MergeRequestNoteSchema);

const MergeRequestMergeResponseSchema = z.record(z.string(), z.unknown());

const GitLabCurrentUserSchema = z.object({
  username: z.string().min(1),
  name: z.string().optional(),
});

const GitLabMergeRequestSchema = z.object({
  iid: z.number().int().positive(),
  state: z.enum(["opened", "closed", "merged", "locked"]),
  merged_at: z.string().nullable().optional(),
  sha: z.string().nullable().optional(),
  source_branch: z.string(),
  web_url: z.string(),
  diff_refs: z
    .object({
      head_sha: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
});

/** Error raised by GitLabClient carrying HTTP status and retryability metadata. */
export class GitLabApiError extends Error {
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
    this.name = "GitLabApiError";
    this.status = options.status;
    this.retryable = options.retryable;
  }
}

export interface GitLabClientOptions {
  accessToken: string;
  apiBaseUrl?: string;
  mergeMethod?: VcsMergeMethod;
  fetchImpl?: typeof fetch;
  allowLocalHttp?: boolean;
}

function encodeProjectPath(owner: string, repo: string): string {
  return encodeURIComponent(`${owner}/${repo}`);
}

function deriveWebBaseUrl(apiBaseUrl: string): string {
  const parsed = new URL(apiBaseUrl);
  return `${parsed.origin}${parsed.pathname}`.replace(/\/api\/v4$/, "");
}

function parseNextPageHeader(headerValue: string | null, currentPage: number): number | null {
  if (headerValue === null) {
    return null;
  }
  const trimmed = headerValue.trim();
  if (trimmed === "") {
    return null;
  }
  const nextPage = /^[1-9]\d*$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!Number.isSafeInteger(nextPage) || nextPage <= currentPage) {
    throw new GitLabApiError(
      `Invalid GitLab x-next-page header "${trimmed}" while on page ${currentPage}`,
      { status: 502, retryable: false }
    );
  }
  return nextPage;
}

/** GitLab REST API v4 client for MR comments, auto-merge, and token verification. */
export class GitLabClient implements VcsClient {
  private readonly accessToken: string;
  private readonly apiBaseUrl: string;
  private readonly mergeMethod: VcsMergeMethod;
  private readonly fetchImpl: typeof fetch;

  constructor(options: GitLabClientOptions) {
    const accessToken = options.accessToken.trim();
    if (!accessToken) {
      throw new GitLabApiError("GitLab accessToken must not be empty", {
        status: 400,
        retryable: false,
      });
    }
    this.accessToken = accessToken;
    this.apiBaseUrl = validateGitLabApiBaseUrl(
      options.apiBaseUrl?.trim() || DEFAULT_GITLAB_API_BASE_URL,
      { allowLocalHttp: options.allowLocalHttp ?? false }
    );
    this.mergeMethod = options.mergeMethod ?? "SQUASH";
    this.fetchImpl =
      options.fetchImpl ??
      ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  }

  private async request(opts: {
    method: "GET" | "POST" | "PUT";
    path: string;
    body?: unknown;
  }): Promise<Response> {
    const normalizedPath = opts.path.startsWith("/") ? opts.path : `/${opts.path}`;
    const url = `${this.apiBaseUrl}${normalizedPath}`;
    const headers: Record<string, string> = {
      "PRIVATE-TOKEN": this.accessToken,
      Accept: "application/json",
      "User-Agent": GITLAB_USER_AGENT,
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
      throw new GitLabApiError(
        `GitLab API ${opts.method} ${normalizedPath} failed (${response.status}): ${errorText.slice(0, 300)}`,
        {
          status: response.status,
          retryable,
        }
      );
    }

    return response;
  }

  private async requestJson<T>(opts: {
    method: "GET" | "POST" | "PUT";
    path: string;
    body?: unknown;
    schema: z.ZodType<T>;
  }): Promise<T> {
    const response = await this.request(opts);
    const rawJson: unknown = await response.json();
    return opts.schema.parse(rawJson);
  }

  private async findTrackingNote(
    notesPath: string
  ): Promise<z.infer<typeof MergeRequestNoteSchema> | null> {
    let page = 1;
    while (true) {
      const response = await this.request({
        method: "GET",
        path: `${notesPath}?per_page=100&order_by=created_at&sort=asc&page=${page}`,
      });
      const rawJson: unknown = await response.json();
      const notes = MergeRequestNoteListSchema.parse(rawJson);
      const existing = notes.find(
        (note) =>
          note.system !== true &&
          typeof note.body === "string" &&
          isTrackingCommentBody(note.body)
      );
      if (existing) {
        return existing;
      }

      const nextPage = parseNextPageHeader(response.headers.get("x-next-page"), page);
      if (nextPage === null) {
        return null;
      }
      page = nextPage;
    }
  }

  /** Fetches the current state of a GitLab merge request. */
  async getPullRequest(opts: {
    owner: string;
    repo: string;
    prNumber: number;
    installationId?: number;
  }): Promise<VcsPullRequestSnapshot> {
    const mr = await this.requestJson({
      method: "GET",
      path: `/projects/${encodeProjectPath(opts.owner, opts.repo)}/merge_requests/${opts.prNumber}`,
      schema: GitLabMergeRequestSchema,
    });
    const merged = mr.state === "merged" || mr.merged_at != null;
    // Map `locked` to `open` so an MR mid-merge is never falsely closed.
    const state = merged ? "merged" : mr.state === "closed" ? "closed" : "open";
    const headSha = mr.sha ?? mr.diff_refs?.head_sha ?? "";
    return {
      prNumber: mr.iid,
      state,
      merged,
      mergedAt: mr.merged_at ?? null,
      headSha,
      branchName: mr.source_branch,
      prUrl: mr.web_url,
    };
  }

  /** Creates or updates a single tracked MR note, truncated under 60,000 chars. */
  async upsertPrComment(opts: {
    owner: string;
    repo: string;
    prNumber: number;
    body: string;
  }): Promise<{ id: number; htmlUrl: string; updated: boolean }> {
    const projectPath = encodeProjectPath(opts.owner, opts.repo);
    const notesPath = `/projects/${projectPath}/merge_requests/${opts.prNumber}/notes`;
    const existing = await this.findTrackingNote(notesPath);
    const formattedBody = formatPrCommentBody(opts.body);

    const webBaseUrl = deriveWebBaseUrl(this.apiBaseUrl);
    const buildNoteUrl = (noteId: number) =>
      `${webBaseUrl}/${opts.owner}/${opts.repo}/-/merge_requests/${opts.prNumber}#note_${noteId}`;

    if (existing) {
      const updated = await this.requestJson({
        method: "PUT",
        path: `${notesPath}/${existing.id}`,
        body: { body: formattedBody },
        schema: MergeRequestNoteSchema,
      });
      return {
        id: updated.id,
        htmlUrl: buildNoteUrl(updated.id),
        updated: true,
      };
    }

    const created = await this.requestJson({
      method: "POST",
      path: notesPath,
      body: { body: formattedBody },
      schema: MergeRequestNoteSchema,
    });
    return {
      id: created.id,
      htmlUrl: buildNoteUrl(created.id),
      updated: false,
    };
  }

  /** Schedules auto-merge when pipeline succeeds on a GitLab merge request. */
  async enablePullRequestAutoMerge(opts: {
    owner: string;
    repo: string;
    prNumber: number;
    mergeMethod?: VcsMergeMethod;
  }): Promise<{ pullRequestId: string; enabledAt: string | null }> {
    const effectiveMethod = opts.mergeMethod ?? this.mergeMethod ?? "SQUASH";
    const projectPath = encodeProjectPath(opts.owner, opts.repo);
    await this.requestJson({
      method: "PUT",
      path: `/projects/${projectPath}/merge_requests/${opts.prNumber}/merge`,
      body: {
        auto_merge: true,
        merge_when_pipeline_succeeds: true,
        squash: effectiveMethod === "SQUASH",
      },
      schema: MergeRequestMergeResponseSchema,
    });

    return {
      pullRequestId: String(opts.prNumber),
      enabledAt: new Date().toISOString(),
    };
  }

  /** Merges a GitLab merge request immediately via the REST API. */
  async mergePullRequest(opts: {
    owner: string;
    repo: string;
    prNumber: number;
    headSha?: string;
    mergeMethod?: VcsMergeMethod;
  }): Promise<{ merged: boolean; sha: string | null }> {
    const effectiveMethod = opts.mergeMethod ?? this.mergeMethod ?? "SQUASH";
    const projectPath = encodeProjectPath(opts.owner, opts.repo);
    const result = await this.requestJson({
      method: "PUT",
      path: `/projects/${projectPath}/merge_requests/${opts.prNumber}/merge`,
      body: {
        ...(opts.headSha ? { sha: opts.headSha } : {}),
        squash: effectiveMethod === "SQUASH",
      },
      schema: MergeRequestMergeResponseSchema,
    });
    const mergeCommitSha =
      typeof result.merge_commit_sha === "string" ? result.merge_commit_sha : null;
    const state = typeof result.state === "string" ? result.state : null;
    return {
      merged: state === null || state === "merged",
      sha: mergeCommitSha,
    };
  }

  /** Tests the configured GitLab access token by fetching `/user`. */
  async testConnection(): Promise<VcsConnectionTestResult> {
    try {
      const user = await this.requestJson({
        method: "GET",
        path: "/user",
        schema: GitLabCurrentUserSchema,
      });
      return {
        ok: true,
        provider: "gitlab",
        apiBaseUrl: this.apiBaseUrl,
        account: user.username,
        message: `Connected to GitLab as @${user.username}`,
      };
    } catch (error) {
      return {
        ok: false,
        provider: "gitlab",
        apiBaseUrl: this.apiBaseUrl,
        account: null,
        statusCode: error instanceof GitLabApiError ? error.status : undefined,
        message: error instanceof Error ? error.message : "Failed to connect to GitLab",
      };
    }
  }
}
