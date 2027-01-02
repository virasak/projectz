import { z } from "zod";
import {
  ProjectRecordSchema,
  type ReleaseLeaseResponse,
  ReleaseLeaseResponseSchema,
  type UsageReportInput,
  type UsageReportResponse,
  UsageReportResponseSchema,
  WorkItemTypeSchema,
} from "../../src/domain/schemas";
import {
  ClaimBacklogResponseSchema,
  type ClaimReviewResponse,
  ClaimReviewResponseSchema,
  DEFAULT_BACKLOG_LEASE_TTL_SECONDS,
  DEFAULT_REVIEW_FOCUS,
  ReleaseBacklogResponseSchema,
  type ReleaseReviewResponse,
  ReleaseReviewResponseSchema,
  RenewBacklogResponseSchema,
  type RenewReviewResponse,
  RenewReviewResponseSchema,
  ReviewTasksResponseSchema,
  type WorkerBacklogTicket,
  WorkerBacklogTicketSchema,
  type WorkerReadyTicket,
  WorkerReadyTicketSchema,
  type WorkerReviewTicket,
} from "../../src/domain/worker-protocol";
import { parseJsonWithSchema } from "../../src/lib/json";

export interface ResolvedProject {
  id: string;
  key: string;
  name: string;
}

export type ClaimTaskOutcome =
  | {
      ok: true;
      leaseId: string;
      fencingToken: number;
      expiresAt: string;
      recommendedBranch: string;
    }
  | {
      ok: false;
      conflict: boolean;
      status: number;
      code: string;
      message: string;
    };

export type ClaimBacklogTaskOutcome =
  { ok: true } | { ok: false; conflict: boolean; status: number; code: string; message: string };

export type ClaimReviewOutcome =
  | { ok: true; lease: ClaimReviewResponse }
  | {
      ok: false;
      conflict: boolean;
      actorSeparation: boolean;
      status: number;
      code: string;
      message: string;
    };

export interface RenewLeaseResult {
  fencingToken: number;
  expiresAt: string;
}

export class ProjectzApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ProjectzApiError";
    this.status = status;
    this.code = code;
  }
}

export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

export interface ProjectzApiClientOptions {
  baseUrl: string;
  token?: string;
  devActorId?: string;
  fetchImpl?: typeof fetch;
  requestTimeoutMs?: number;
}

export interface ReportUsageOptions {
  timeoutMs?: number;
}

const ApiErrorBodySchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
  }),
});

const ProjectsListResponseSchema = z.object({
  projects: z.array(
    ProjectRecordSchema.pick({
      id: true,
      key: true,
      name: true,
    })
  ),
});

const ReadyTaskWorkItemSchema = z.object({
  id: z.string(),
  itemKey: z.string(),
  title: z.string(),
  type: WorkItemTypeSchema,
  status: z.string(),
  priority: z.number(),
  lane: z.string().nullable().optional().default(null),
  targetRepoId: z.string().nullable().optional().default(null),
  labels: z.array(z.string()).optional().default([]),
});

const ReadyTasksResponseSchema = z.object({
  items: z.array(ReadyTaskWorkItemSchema),
});

const ClaimTaskResponseSchema = z.object({
  leaseId: z.string().optional(),
  fencingToken: z.number().int(),
  expiresAt: z.string(),
  recommendedBranch: z.string(),
});

const RenewLeaseResponseSchema = z.object({
  fencingToken: z.number().int(),
  expiresAt: z.string(),
});

async function readErrorDetails(response: Response): Promise<{ code: string; message: string }> {
  const fallbackCode = `HTTP_${response.status}`;
  const fallbackMessage =
    `HTTP ${response.status} ${response.statusText || "Request failed"}`.trim();
  let rawText = "";
  try {
    rawText = await response.text();
  } catch {
    return { code: fallbackCode, message: fallbackMessage };
  }
  if (!rawText) {
    return { code: fallbackCode, message: fallbackMessage };
  }
  try {
    return parseJsonWithSchema(rawText, ApiErrorBodySchema, "API error response").error;
  } catch {
    // Non-JSON or schema-invalid error response body.
  }
  return {
    code: fallbackCode,
    message: rawText.slice(0, 300),
  };
}

async function parseJsonBody<T>(
  response: Response,
  schema: z.ZodType<T>,
  label: string
): Promise<T> {
  let decoded: unknown;
  try {
    decoded = await response.json();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON in ${label}: ${message}`);
  }
  const parsed = schema.safeParse(decoded);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Unexpected response schema for ${label}: ${issues}`);
  }
  return parsed.data;
}

export class ProjectzApiClient {
  private readonly baseUrl: string;
  private readonly token: string | undefined;
  private readonly devActorId: string | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly requestTimeoutMs: number;

  constructor(options: ProjectzApiClientOptions) {
    if (
      options.requestTimeoutMs !== undefined &&
      (!Number.isFinite(options.requestTimeoutMs) || options.requestTimeoutMs <= 0)
    ) {
      throw new RangeError(
        `requestTimeoutMs must be a finite number greater than 0, received ${String(options.requestTimeoutMs)}`
      );
    }
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.token = options.token;
    this.devActorId = options.devActorId;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  private buildHeaders(includeJsonContentType = false): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (includeJsonContentType) {
      headers["Content-Type"] = "application/json";
    }
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    if (this.devActorId) {
      headers["X-Dev-Actor-Id"] = this.devActorId;
    }
    return headers;
  }

  private withRequestTimeout<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    timeoutMs = this.requestTimeoutMs
  ): Promise<T> {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new RangeError(
        `timeoutMs must be a finite number greater than 0, received ${String(timeoutMs)}`
      );
    }
    const controller = new AbortController();
    const timeoutError = new DOMException(`Request timed out after ${timeoutMs}ms`, "TimeoutError");
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;

    const result = new Promise<T>((resolve, reject) => {
      timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        reject(timeoutError);
        controller.abort(timeoutError);
      }, timeoutMs);

      let pending: Promise<T>;
      try {
        pending = Promise.resolve(operation(controller.signal));
      } catch (error) {
        pending = Promise.reject(error);
      }
      // A late abort from fetch or body parsing must not surface as an unhandled rejection
      // after the timeout has already settled the caller.
      void pending.catch(() => {});
      void pending.then(
        (value) => {
          if (settled) {
            return;
          }
          settled = true;
          resolve(value);
        },
        (error: unknown) => {
          if (settled) {
            return;
          }
          settled = true;
          reject(error);
        }
      );
    });

    return result.finally(() => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    });
  }

  async resolveProject(projectIdOrKey: string): Promise<ResolvedProject> {
    return this.withRequestTimeout(async (signal) => {
      const target = projectIdOrKey.trim();
      const response = await this.fetchImpl(`${this.baseUrl}/api/v1/projects`, {
        method: "GET",
        headers: this.buildHeaders(),
        signal,
      });
      if (!response.ok) {
        const err = await readErrorDetails(response);
        throw new ProjectzApiError(response.status, err.code, err.message);
      }

      const parsed = await parseJsonBody(
        response,
        ProjectsListResponseSchema,
        "GET /api/v1/projects"
      );
      const byId = parsed.projects.find((project) => project.id === target);
      if (byId) {
        return byId;
      }
      const lowerTarget = target.toLowerCase();
      const byKey = parsed.projects.find((project) => project.key.toLowerCase() === lowerTarget);
      if (byKey) {
        return byKey;
      }
      throw new Error(`Project '${projectIdOrKey}' was not found on ${this.baseUrl}`);
    });
  }

  async listReadyTasks(projectId: string, lane?: string): Promise<WorkerReadyTicket[]> {
    return this.withRequestTimeout(async (signal) => {
      const url = new URL(
        `${this.baseUrl}/api/v1/projects/${encodeURIComponent(projectId)}/ready-tasks`
      );
      if (lane) {
        url.searchParams.set("lane", lane);
      }

      const response = await this.fetchImpl(url.toString(), {
        method: "GET",
        headers: this.buildHeaders(),
        signal,
      });
      if (!response.ok) {
        const err = await readErrorDetails(response);
        throw new ProjectzApiError(response.status, err.code, err.message);
      }

      const parsed = await parseJsonBody(
        response,
        ReadyTasksResponseSchema,
        "GET /api/v1/projects/:projectId/ready-tasks"
      );

      const tickets: WorkerReadyTicket[] = [];
      for (const item of parsed.items) {
        if (item.status !== "ready" && item.status !== "changes_requested") {
          continue;
        }
        const ticket = WorkerReadyTicketSchema.parse({
          workItemId: item.id,
          itemKey: item.itemKey,
          title: item.title,
          type: item.type,
          status: item.status,
          priority: Math.trunc(item.priority),
          lane: item.lane,
          targetRepoId: item.targetRepoId,
          labels: item.labels,
        });
        tickets.push(ticket);
      }
      return tickets;
    });
  }

  async listBacklogTasks(
    projectId: string,
    lane?: string,
    limit?: number
  ): Promise<WorkerBacklogTicket[]> {
    return this.withRequestTimeout(async (signal) => {
      const url = new URL(
        `${this.baseUrl}/api/v1/projects/${encodeURIComponent(projectId)}/backlog-tasks`
      );
      if (lane) {
        url.searchParams.set("lane", lane);
      }
      if (limit !== undefined) {
        url.searchParams.set("limit", String(limit));
      }

      const response = await this.fetchImpl(url.toString(), {
        method: "GET",
        headers: this.buildHeaders(),
        signal,
      });
      if (!response.ok) {
        const err = await readErrorDetails(response);
        throw new ProjectzApiError(response.status, err.code, err.message);
      }

      const parsed = await parseJsonBody(
        response,
        ReadyTasksResponseSchema,
        "GET /api/v1/projects/:projectId/backlog-tasks"
      );

      const tickets: WorkerBacklogTicket[] = [];
      for (const item of parsed.items) {
        if (item.status !== "backlog") {
          continue;
        }
        const ticket = WorkerBacklogTicketSchema.parse({
          workItemId: item.id,
          itemKey: item.itemKey,
          title: item.title,
          type: item.type,
          status: item.status,
          priority: Math.trunc(item.priority),
          lane: item.lane,
          targetRepoId: item.targetRepoId,
          labels: item.labels,
        });
        tickets.push(ticket);
      }
      return tickets;
    });
  }

  async claimBacklogTask(
    workItemId: string,
    ttlSeconds?: number
  ): Promise<ClaimBacklogTaskOutcome> {
    return this.withRequestTimeout(async (signal) => {
      const response = await this.fetchImpl(
        `${this.baseUrl}/api/v1/work-items/${encodeURIComponent(workItemId)}/claim-backlog`,
        {
          method: "POST",
          headers: this.buildHeaders(true),
          body: JSON.stringify({
            ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
          }),
          signal,
        }
      );

      if (!response.ok) {
        const err = await readErrorDetails(response);
        if (response.status === 401 || response.status === 403) {
          throw new ProjectzApiError(response.status, err.code, err.message);
        }
        return {
          ok: false,
          conflict: response.status === 409,
          status: response.status,
          code: err.code,
          message: err.message,
        };
      }

      await parseJsonBody(
        response,
        ClaimBacklogResponseSchema,
        "POST /api/v1/work-items/:id/claim-backlog"
      );
      return { ok: true };
    });
  }

  async renewBacklogLease(workItemId: string, ttlSeconds?: number): Promise<void> {
    return this.withRequestTimeout(async (signal) => {
      const response = await this.fetchImpl(
        `${this.baseUrl}/api/v1/work-items/${encodeURIComponent(workItemId)}/renew-backlog`,
        {
          method: "POST",
          headers: this.buildHeaders(true),
          body: JSON.stringify({
            ttlSeconds: ttlSeconds ?? DEFAULT_BACKLOG_LEASE_TTL_SECONDS,
          }),
          signal,
        }
      );

      if (!response.ok) {
        const err = await readErrorDetails(response);
        throw new ProjectzApiError(response.status, err.code, err.message);
      }

      await parseJsonBody(
        response,
        RenewBacklogResponseSchema,
        "POST /api/v1/work-items/:id/renew-backlog"
      );
    });
  }

  async releaseBacklogTask(workItemId: string, reason?: string): Promise<boolean> {
    try {
      return await this.withRequestTimeout(async (signal) => {
        const response = await this.fetchImpl(
          `${this.baseUrl}/api/v1/work-items/${encodeURIComponent(workItemId)}/release-backlog`,
          {
            method: "POST",
            headers: this.buildHeaders(true),
            body: JSON.stringify({
              ...(reason !== undefined ? { reason } : {}),
            }),
            signal,
          }
        );
        if (!response.ok) {
          return false;
        }
        const parsed = await parseJsonBody(
          response,
          ReleaseBacklogResponseSchema,
          "POST /api/v1/work-items/:id/release-backlog"
        );
        return parsed.released;
      });
    } catch {
      return false;
    }
  }

  async claimTask(workItemId: string, ttlSeconds?: number): Promise<ClaimTaskOutcome> {
    return this.withRequestTimeout(async (signal) => {
      const body = ttlSeconds !== undefined ? { ttlSeconds } : {};
      const response = await this.fetchImpl(
        `${this.baseUrl}/api/v1/work-items/${encodeURIComponent(workItemId)}/claim`,
        {
          method: "POST",
          headers: this.buildHeaders(true),
          body: JSON.stringify(body),
          signal,
        }
      );

      if (!response.ok) {
        const err = await readErrorDetails(response);
        if (response.status === 401 || response.status === 403) {
          throw new ProjectzApiError(response.status, err.code, err.message);
        }
        if (response.status === 409 || response.status === 400) {
          return {
            ok: false,
            conflict: true,
            status: response.status,
            code: err.code,
            message: err.message,
          };
        }
        return {
          ok: false,
          conflict: false,
          status: response.status,
          code: err.code,
          message: err.message,
        };
      }

      const parsed = await parseJsonBody(
        response,
        ClaimTaskResponseSchema,
        "POST /api/v1/work-items/:id/claim"
      );
      return {
        ok: true,
        leaseId: parsed.leaseId ?? `${workItemId}:${parsed.fencingToken}`,
        fencingToken: parsed.fencingToken,
        expiresAt: parsed.expiresAt,
        recommendedBranch: parsed.recommendedBranch,
      };
    });
  }

  async renewLease(
    workItemId: string,
    fencingToken: number,
    ttlSeconds?: number
  ): Promise<RenewLeaseResult> {
    return this.withRequestTimeout(async (signal) => {
      const payload: { fencingToken: number; ttlSeconds?: number } = { fencingToken };
      if (ttlSeconds !== undefined) {
        payload.ttlSeconds = ttlSeconds;
      }

      const response = await this.fetchImpl(
        `${this.baseUrl}/api/v1/work-items/${encodeURIComponent(workItemId)}/renew`,
        {
          method: "POST",
          headers: this.buildHeaders(true),
          body: JSON.stringify(payload),
          signal,
        }
      );

      if (!response.ok) {
        const err = await readErrorDetails(response);
        throw new ProjectzApiError(response.status, err.code, err.message);
      }

      return parseJsonBody(response, RenewLeaseResponseSchema, "POST /api/v1/work-items/:id/renew");
    });
  }

  async releaseLease(
    workItemId: string,
    fencingToken: number,
    reason?: string
  ): Promise<ReleaseLeaseResponse> {
    return this.withRequestTimeout(async (signal) => {
      const payload = reason !== undefined ? { fencingToken, reason } : { fencingToken };

      const response = await this.fetchImpl(
        `${this.baseUrl}/api/v1/work-items/${encodeURIComponent(workItemId)}/release`,
        {
          method: "POST",
          headers: this.buildHeaders(true),
          body: JSON.stringify(payload),
          signal,
        }
      );

      if (!response.ok) {
        const err = await readErrorDetails(response);
        throw new ProjectzApiError(response.status, err.code, err.message);
      }

      return parseJsonBody(
        response,
        ReleaseLeaseResponseSchema,
        "POST /api/v1/work-items/:id/release"
      );
    });
  }

  async listReviewTasks(
    projectId: string,
    options?: { focus?: string; lane?: string; limit?: number }
  ): Promise<WorkerReviewTicket[]> {
    return this.withRequestTimeout(async (signal) => {
      const url = new URL(
        `${this.baseUrl}/api/v1/projects/${encodeURIComponent(projectId)}/review-tasks`
      );
      if (options?.focus) {
        url.searchParams.set("focus", options.focus);
      }
      if (options?.lane) {
        url.searchParams.set("lane", options.lane);
      }
      if (options?.limit !== undefined) {
        url.searchParams.set("limit", String(options.limit));
      }

      const response = await this.fetchImpl(url.toString(), {
        method: "GET",
        headers: this.buildHeaders(),
        signal,
      });
      if (!response.ok) {
        const err = await readErrorDetails(response);
        throw new ProjectzApiError(response.status, err.code, err.message);
      }

      const parsed = await parseJsonBody(
        response,
        ReviewTasksResponseSchema,
        "GET /api/v1/projects/:projectId/review-tasks"
      );
      return parsed.items;
    });
  }

  async claimReview(
    workItemId: string,
    input: { focus?: string; reviewedSha: string; ttlSeconds?: number }
  ): Promise<ClaimReviewOutcome> {
    return this.withRequestTimeout(async (signal) => {
      const payload: { focus: string; reviewedSha: string; ttlSeconds?: number } = {
        focus: input.focus ?? DEFAULT_REVIEW_FOCUS,
        reviewedSha: input.reviewedSha,
      };
      if (input.ttlSeconds !== undefined) {
        payload.ttlSeconds = input.ttlSeconds;
      }

      const response = await this.fetchImpl(
        `${this.baseUrl}/api/v1/work-items/${encodeURIComponent(workItemId)}/claim-review`,
        {
          method: "POST",
          headers: this.buildHeaders(true),
          body: JSON.stringify(payload),
          signal,
        }
      );

      if (!response.ok) {
        const err = await readErrorDetails(response);
        if (
          response.status === 401 ||
          (response.status === 403 && err.code !== "ACTOR_SEPARATION_VIOLATION")
        ) {
          throw new ProjectzApiError(response.status, err.code, err.message);
        }
        if (response.status === 403 && err.code === "ACTOR_SEPARATION_VIOLATION") {
          return {
            ok: false,
            conflict: false,
            actorSeparation: true,
            status: response.status,
            code: err.code,
            message: err.message,
          };
        }
        if (response.status === 409 || response.status === 400) {
          return {
            ok: false,
            conflict: true,
            actorSeparation: false,
            status: response.status,
            code: err.code,
            message: err.message,
          };
        }
        return {
          ok: false,
          conflict: false,
          actorSeparation: false,
          status: response.status,
          code: err.code,
          message: err.message,
        };
      }

      const parsed = await parseJsonBody(
        response,
        ClaimReviewResponseSchema,
        "POST /api/v1/work-items/:id/claim-review"
      );
      return {
        ok: true,
        lease: parsed,
      };
    });
  }

  async renewReview(
    workItemId: string,
    leaseId: string,
    ttlSeconds?: number
  ): Promise<RenewReviewResponse> {
    return this.withRequestTimeout(async (signal) => {
      const payload: { leaseId: string; ttlSeconds?: number } = { leaseId };
      if (ttlSeconds !== undefined) {
        payload.ttlSeconds = ttlSeconds;
      }

      const response = await this.fetchImpl(
        `${this.baseUrl}/api/v1/work-items/${encodeURIComponent(workItemId)}/renew-review`,
        {
          method: "POST",
          headers: this.buildHeaders(true),
          body: JSON.stringify(payload),
          signal,
        }
      );

      if (!response.ok) {
        const err = await readErrorDetails(response);
        throw new ProjectzApiError(response.status, err.code, err.message);
      }

      return parseJsonBody(
        response,
        RenewReviewResponseSchema,
        "POST /api/v1/work-items/:id/renew-review"
      );
    });
  }

  async releaseReview(
    workItemId: string,
    leaseId: string,
    reason?: string
  ): Promise<ReleaseReviewResponse> {
    return this.withRequestTimeout(async (signal) => {
      const payload: { leaseId: string; reason?: string } = { leaseId };
      if (reason !== undefined) {
        payload.reason = reason;
      }

      const response = await this.fetchImpl(
        `${this.baseUrl}/api/v1/work-items/${encodeURIComponent(workItemId)}/release-review`,
        {
          method: "POST",
          headers: this.buildHeaders(true),
          body: JSON.stringify(payload),
          signal,
        }
      );

      if (!response.ok) {
        const err = await readErrorDetails(response);
        throw new ProjectzApiError(response.status, err.code, err.message);
      }

      return parseJsonBody(
        response,
        ReleaseReviewResponseSchema,
        "POST /api/v1/work-items/:id/release-review"
      );
    });
  }

  async reportUsage(
    workItemId: string,
    input: UsageReportInput,
    options?: ReportUsageOptions
  ): Promise<UsageReportResponse> {
    if (
      options?.timeoutMs !== undefined &&
      (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)
    ) {
      throw new RangeError(
        `timeoutMs must be a finite number greater than 0, received ${String(options.timeoutMs)}`
      );
    }
    const timeoutMs =
      options?.timeoutMs === undefined
        ? this.requestTimeoutMs
        : Math.min(this.requestTimeoutMs, options.timeoutMs);
    return this.withRequestTimeout(async (signal) => {
      const response = await this.fetchImpl(
        `${this.baseUrl}/api/v1/work-items/${encodeURIComponent(workItemId)}/usage`,
        {
          method: "POST",
          headers: this.buildHeaders(true),
          body: JSON.stringify(input),
          signal,
        }
      );

      if (!response.ok) {
        const err = await readErrorDetails(response);
        throw new ProjectzApiError(response.status, err.code, err.message);
      }

      return parseJsonBody(
        response,
        UsageReportResponseSchema,
        "POST /api/v1/work-items/:id/usage"
      );
    }, timeoutMs);
  }
}
