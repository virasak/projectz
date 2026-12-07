import { z } from "zod";
import { ProjectRecordSchema, WorkItemTypeSchema } from "../../src/domain/schemas";
import { type WorkerReadyTicket, WorkerReadyTicketSchema } from "../../src/domain/worker-protocol";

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
}
