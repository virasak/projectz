import { z } from "zod";
import {
  ProjectRecordSchema,
  type UsageReportInput,
  type UsageReportResponse,
  UsageReportResponseSchema,
  WorkItemTypeSchema,
} from "../../src/domain/schemas";
import {
  type ClaimReviewResponse,
  ClaimReviewResponseSchema,
  DEFAULT_REVIEW_FOCUS,
  type ReleaseReviewResponse,
  ReleaseReviewResponseSchema,
  type RenewReviewResponse,
  RenewReviewResponseSchema,
  ReviewTasksResponseSchema,
  type WorkerBacklogTicket,
  WorkerBacklogTicketSchema,
  type WorkerReadyTicket,
  WorkerReadyTicketSchema,
  type WorkerReviewTicket,
} from "../../src/domain/worker-protocol";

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
  | { ok: true }
  | { ok: false; conflict: boolean; status: number; code: string; message: string };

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

export interface ProjectzApiClientOptions {
  baseUrl: string;
  token?: string;
  devActorId?: string;
  fetchImpl?: typeof fetch;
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
    const decoded: unknown = JSON.parse(rawText);
    const parsed = ApiErrorBodySchema.safeParse(decoded);
    if (parsed.success) {
      return parsed.data.error;
    }
  } catch {
    // Non-JSON error response body.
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

  constructor(options: ProjectzApiClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.token = options.token;
    this.devActorId = options.devActorId;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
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

  async resolveProject(projectIdOrKey: string): Promise<ResolvedProject> {
    const target = projectIdOrKey.trim();
    const response = await this.fetchImpl(`${this.baseUrl}/api/v1/projects`, {
      method: "GET",
      headers: this.buildHeaders(),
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
  }

  async listReadyTasks(projectId: string, lane?: string): Promise<WorkerReadyTicket[]> {
    const url = new URL(
      `${this.baseUrl}/api/v1/projects/${encodeURIComponent(projectId)}/ready-tasks`
    );
    if (lane) {
      url.searchParams.set("lane", lane);
    }

    const response = await this.fetchImpl(url.toString(), {
      method: "GET",
      headers: this.buildHeaders(),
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
  }

  async listBacklogTasks(
    projectId: string,
    lane?: string,
    limit?: number
  ): Promise<WorkerBacklogTicket[]> {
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
  }

  async claimBacklogTask(
    workItemId: string,
    ttlSeconds?: number
  ): Promise<ClaimBacklogTaskOutcome> {
    const response = await this.fetchImpl(
      `${this.baseUrl}/api/v1/work-items/${encodeURIComponent(workItemId)}`,
      {
        method: "PATCH",
        headers: this.buildHeaders(true),
        body: JSON.stringify({
          expectedStatus: "backlog",
          status: "specifying",
          ...(ttlSeconds !== undefined ? { leaseTtlSeconds: ttlSeconds } : {}),
        }),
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

    return { ok: true };
  }

  async renewBacklogLease(workItemId: string, ttlSeconds?: number): Promise<void> {
    const response = await this.fetchImpl(
      `${this.baseUrl}/api/v1/work-items/${encodeURIComponent(workItemId)}`,
      {
        method: "PATCH",
        headers: this.buildHeaders(true),
        body: JSON.stringify({
          expectedStatus: "specifying",
          status: "specifying",
          leaseTtlSeconds: ttlSeconds ?? 900,
        }),
      }
    );

    if (!response.ok) {
      const err = await readErrorDetails(response);
      throw new ProjectzApiError(response.status, err.code, err.message);
    }
  }

  async releaseBacklogTask(workItemId: string): Promise<boolean> {
    try {
      const response = await this.fetchImpl(
        `${this.baseUrl}/api/v1/work-items/${encodeURIComponent(workItemId)}`,
        {
          method: "PATCH",
          headers: this.buildHeaders(true),
          body: JSON.stringify({ expectedStatus: "specifying", status: "backlog" }),
        }
      );
      return response.ok;
    } catch {
      return false;
    }
  }

  async claimTask(workItemId: string, ttlSeconds?: number): Promise<ClaimTaskOutcome> {
    const body = ttlSeconds !== undefined ? { ttlSeconds } : {};
    const response = await this.fetchImpl(
      `${this.baseUrl}/api/v1/work-items/${encodeURIComponent(workItemId)}/claim`,
      {
        method: "POST",
        headers: this.buildHeaders(true),
        body: JSON.stringify(body),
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
  }

  async renewLease(
    workItemId: string,
    fencingToken: number,
    ttlSeconds?: number
  ): Promise<RenewLeaseResult> {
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
      }
    );

    if (!response.ok) {
      const err = await readErrorDetails(response);
      throw new ProjectzApiError(response.status, err.code, err.message);
    }

    return parseJsonBody(response, RenewLeaseResponseSchema, "POST /api/v1/work-items/:id/renew");
  }

  async listReviewTasks(
    projectId: string,
    options?: { focus?: string; lane?: string; limit?: number }
  ): Promise<WorkerReviewTicket[]> {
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
  }

  async claimReview(
    workItemId: string,
    input: { focus?: string; reviewedSha: string; ttlSeconds?: number }
  ): Promise<ClaimReviewOutcome> {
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
  }

  async renewReview(
    workItemId: string,
    leaseId: string,
    ttlSeconds?: number
  ): Promise<RenewReviewResponse> {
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
  }

  async releaseReview(
    workItemId: string,
    leaseId: string,
    reason?: string
  ): Promise<ReleaseReviewResponse> {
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
  }

  async reportUsage(workItemId: string, input: UsageReportInput): Promise<UsageReportResponse> {
    const response = await this.fetchImpl(
      `${this.baseUrl}/api/v1/work-items/${encodeURIComponent(workItemId)}/usage`,
      {
        method: "POST",
        headers: this.buildHeaders(true),
        body: JSON.stringify(input),
      }
    );

    if (!response.ok) {
      const err = await readErrorDetails(response);
      throw new ProjectzApiError(response.status, err.code, err.message);
    }

    return parseJsonBody(response, UsageReportResponseSchema, "POST /api/v1/work-items/:id/usage");
  }
}
