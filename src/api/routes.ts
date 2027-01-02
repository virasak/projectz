import { Hono } from "hono";
import { ZodError, z } from "zod";
import packageJson from "../../package.json";
import { authenticateRequest, requireScope } from "../auth/middleware";
import {
  PublicItemCommandSchema,
  PublicProjectCommandSchema,
  authorizeWorkItemCommand,
  extractCommandType,
  isInternalCommandType,
} from "../domain/commands";
import { formatGitHubPrMergedLine } from "../domain/event-lines";
import {
  MergeWorkItemPullRequestInputSchema,
  MergeWorkItemPullRequestResultSchema,
  formatMergeIneligibleMessage,
} from "../domain/merge";
import { normalizeReleaseVersion } from "../domain/release-version";
import {
  AckRoleMessageInputSchema,
  ActorRoleSchema,
  AddDependencyInputSchema,
  ClaimReviewInputSchema,
  ClaimTaskInputSchema,
  CreateActorInputSchema,
  CreateProjectInputSchema,
  CreateRepoInputSchema,
  CreateWorkItemInputSchema,
  DecideApprovalGateInputSchema,
  DeclareBlockerInputSchema,
  PauseForExternalInputSchema,
  ReconcileStalePrsInputSchema,
  VcsWebhookDeliveriesQuerySchema,
  VcsWebhookDeliveriesResponseSchema,
  RecordReviewFindingInputSchema,
  ReleaseLeaseInputSchema,
  ReleaseReviewInputSchema,
  RenewLeaseInputSchema,
  RenewReviewInputSchema,
  RequestHumanApprovalInputSchema,
  ResetQuarantineInputSchema,
  ResumeFromExternalInputSchema,
  RoleMessageStatusSchema,
  SaveCheckpointInputSchema,
  SendRoleMessageInputSchema,
  SubmitForReviewInputSchema,
  SubmitReviewVerdictInputSchema,
  UpdateActorInputSchema,
  UpdateProjectVcsSettingsInputSchema,
  UpdateRepoInputSchema,
  UpdateWorkItemInputSchema,
  UsageReportInputSchema,
  WorkItemStatusSchema,
  WorkItemTypeSchema,
  WorkerClientRoleSchema,
  hasScope,
} from "../domain/schemas";
import {
  ClaimBacklogInputSchema,
  DEFAULT_REVIEW_FOCUS,
  PauseWorkerDispatchInputSchema,
  ReleaseBacklogInputSchema,
  RenewBacklogInputSchema,
  StopWorkerJobInputSchema,
  WorkerLogsQuerySchema,
} from "../domain/worker-protocol";
import type { AuthenticatedActor, WorkItemStatus } from "../domain/types";
import { DomainError, parseDomainError, sanitizeVcsErrorMessage } from "../lib/errors";
import { parseContentLength, readStreamWithByteLimit } from "../lib/http";
import { logError, logWarn } from "../lib/logger";
import { buildWorkItemPermalink } from "../lib/urls";
import { handleMcpRequest } from "../mcp/server";
import { MAX_MEDIA_BYTES, getArtifactObject, getPublicMediaObject } from "../services/artifacts";
import {
  ackRoleMessage,
  buildBootReport,
  listRoleMessages,
  pollLaneEvents,
  sendRoleMessage,
} from "../services/coordination";
import {
  ApproveDeviceEnrollmentInputSchema,
  DenyDeviceEnrollmentInputSchema,
  DeviceAuthStartInputSchema,
  DeviceAuthTokenInputSchema,
  DeviceEnrollmentStatusSchema,
} from "../domain/device-auth";
import {
  DeviceAuthProtocolError,
  approveDeviceEnrollment,
  attachActorKeyFingerprints,
  denyDeviceEnrollment,
  getDeviceEnrollmentByCodeOrId,
  listDeviceEnrollments,
  pollDeviceAuthToken,
  startDeviceAuth,
} from "../services/device-auth";
import {
  CreatePushSubscriptionInputSchema,
  TestPushNotificationInputSchema,
  UpdatePushSubscriptionInputSchema,
} from "../domain/notifications";
import {
  deletePushSubscription,
  getNotificationConfig,
  listPushSubscriptions,
  sendTestPushNotification,
  updatePushSubscription,
  upsertPushSubscription,
} from "../services/push-subscriptions";
import { seedDemoData } from "../services/dev-seed";
import {
  addProjectRepository,
  buildTaskContext,
  createActor,
  createProject,
  deleteProjectRepository,
  getApprovalGateWithProject,
  getApprovalInbox,
  getProjectBoard,
  getProjectById,
  getProjectDag,
  getProjectTelemetry,
  getWorkItemById,
  getWorkItemByIdOrKey,
  getWorkItemDetail,
  listActors,
  listBacklogTasks,
  listProjectRepositories,
  listProjects,
  listReadyTasks,
  listWorkItems,
  loadWorkItemMergeEligibility,
  recordWorkItemMedia,
  revokeActorToken,
  rotateActorToken,
  searchWorkItems,
  updateActor,
  updateProjectRepository,
} from "../services/work-items";
import { createVcsClient, listVcsProviderMetadata } from "../vcs/registry";
import {
  getProjectVcsSettingsView,
  getResolvedProjectVcsConfig,
  saveProjectVcsSettings,
  testProjectVcsConnection,
} from "../vcs/settings";
import { handleProjectVcsWebhook, listProjectWebhookDeliveries } from "../vcs/webhook";
import { reconcileStaleOpenPrLinks } from "../workflows/reconcile";

type AppBindings = {
  Bindings: Env;
  Variables: {
    actor: AuthenticatedActor;
  };
};

async function parseJsonBody<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    // Intentionally not logged: malformed client JSON is returned as 400 BAD_REQUEST.
    throw new DomainError("BAD_REQUEST", "Request body must be valid JSON");
  }
  return schema.parse(raw);
}

async function parseOptionalJsonBody<T>(
  request: Request,
  schema: z.ZodType<T>
): Promise<T> {
  const text = await request.text();
  if (text.trim().length === 0) {
    return schema.parse({});
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // Intentionally not logged: malformed client JSON is returned as 400 BAD_REQUEST.
    throw new DomainError("BAD_REQUEST", "Request body must be valid JSON");
  }
  return schema.parse(raw);
}

async function parsePublicCommandBody<T>(
  request: Request,
  schema: z.ZodType<T>
): Promise<T> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    throw new DomainError("BAD_REQUEST", "Request body must be valid JSON");
  }
  const commandType = extractCommandType(raw);
  if (isInternalCommandType(commandType)) {
    throw new DomainError(
      "FORBIDDEN",
      `Command '${commandType}' is restricted to internal system callers`
    );
  }
  return schema.parse(raw);
}

const MULTIPART_OVERHEAD_BYTES = 256 * 1024;

export const CONTROL_PLANE_VERSION = normalizeReleaseVersion(packageJson.version);

export function createApp(): Hono<AppBindings> {
  const app = new Hono<AppBindings>();

  app.onError((error, c) => {
    if (error instanceof DeviceAuthProtocolError) {
      c.header("Cache-Control", "no-store");
      return c.json(
        {
          error: {
            code: error.code,
            message: error.detailMessage,
          },
        },
        error.statusCode
      );
    }

    const domainError = parseDomainError(error);
    if (domainError) {
      return c.json(
        {
          error: {
            code: domainError.code,
            message: domainError.detailMessage,
          },
        },
        domainError.statusCode
      );
    }

    if (error instanceof ZodError) {
      return c.json(
        {
          error: {
            code: "BAD_REQUEST",
            message: "Validation failed",
            issues: error.issues,
          },
        },
        400
      );
    }

    logError("api_unhandled_error", {
      path: c.req.path,
      method: c.req.method,
      error,
    });

    return c.json(
      {
        error: {
          code: "INTERNAL_ERROR",
          message: "Internal server error",
        },
      },
      500
    );
  });

  app.get("/api/v1/health", async (c) => {
    await c.env.DB.prepare("SELECT 1").first();
    return c.json({
      ok: true,
      service: "agent-pm-control-plane",
      version: CONTROL_PLANE_VERSION,
      timestamp: new Date().toISOString(),
    });
  });

  app.get("/api/v1/config", (c) => {
    return c.json({
      devMode: c.env.DEV_BYPASS_AUTH === "true",
      version: CONTROL_PLANE_VERSION,
    });
  });

  app.get("/media/*", async (c) => {
    const rawKey = c.req.path.replace(/^\/+/, "");
    const object = await getPublicMediaObject(c.env.ARTIFACTS_BUCKET, rawKey);
    if (!object) {
      throw new DomainError("NOT_FOUND", `Media '${rawKey}' not found`);
    }
    const headers = new Headers();
    object.writeHttpMetadata(headers);
    if (!headers.has("Content-Type")) {
      headers.set("Content-Type", "application/octet-stream");
    }
    headers.set("ETag", object.httpEtag);
    headers.set("Content-Length", String(object.size));
    headers.set("Cache-Control", "public, max-age=31536000, immutable");
    headers.set("X-Content-Type-Options", "nosniff");
    return new Response(object.body, {
      status: 200,
      headers,
    });
  });

  app.post("/api/v1/device-auth/start", async (c) => {
    const input = await parseJsonBody(c.req.raw, DeviceAuthStartInputSchema);
    const result = await startDeviceAuth(c.env.DB, c.env, input, c.req.url);
    c.header("Cache-Control", "no-store");
    return c.json(result, 201);
  });

  app.post("/api/v1/device-auth/token", async (c) => {
    const input = await parseJsonBody(c.req.raw, DeviceAuthTokenInputSchema);
    const result = await pollDeviceAuthToken(c.env.DB, c.env, input, c.req.url);
    c.header("Cache-Control", "no-store");
    return c.json(result, 200);
  });

  app.use("/api/v1/*", async (c, next) => {
    if (
      c.req.path === "/api/v1/health" ||
      c.req.path === "/api/v1/config" ||
      c.req.path === "/api/v1/device-auth/start" ||
      c.req.path === "/api/v1/device-auth/token"
    ) {
      await next();
      return;
    }
    if (c.req.path.startsWith("/api/v1/dev/") && c.env.DEV_BYPASS_AUTH !== "true") {
      return c.json(
        {
          error: {
            code: "NOT_FOUND",
            message: "Not found",
          },
        },
        404
      );
    }
    const actor = await authenticateRequest(c.req.raw, c.env);
    c.set("actor", actor);
    await next();
    return;
  });

  app.use("/ws/*", async (c, next) => {
    const actor = await authenticateRequest(c.req.raw, c.env);
    c.set("actor", actor);
    await next();
  });

  app.all("/mcp", async (c) => {
    const actor = await authenticateRequest(c.req.raw, c.env);
    return handleMcpRequest(c.req.raw, c.env, actor);
  });

  app.post("/webhooks/projects/:projectId/:provider", (c) => {
    return handleProjectVcsWebhook(
      c.req.raw,
      c.env,
      c.req.param("projectId"),
      c.req.param("provider")
    );
  });

  app.all("/webhooks/*", (c) => {
    return c.json(
      {
        error: {
          code: "NOT_FOUND",
          message: "Webhook route not found",
        },
      },
      404
    );
  });

  app.get("/api/v1/me", (c) => {
    return c.json({
      actor: c.get("actor"),
      devBypassAuth: c.env.DEV_BYPASS_AUTH === "true",
    });
  });

  app.post("/api/v1/dev/seed", async (c) => {
    if (c.env.DEV_BYPASS_AUTH !== "true") {
      return c.json(
        {
          error: {
            code: "NOT_FOUND",
            message: "Not found",
          },
        },
        404
      );
    }
    requireScope(c.get("actor"), "projects:write");
    const result = await seedDemoData(c.env);
    return c.json(result);
  });

  app.get("/api/v1/projects", async (c) => {
    requireScope(c.get("actor"), "projects:read");
    const projects = await listProjects(c.env.DB);
    return c.json({ projects });
  });

  app.post("/api/v1/projects", async (c) => {
    requireScope(c.get("actor"), "projects:write");
    const input = await parseJsonBody(c.req.raw, CreateProjectInputSchema);
    const project = await createProject(c.env.DB, input);
    return c.json({ project }, 201);
  });

  app.get("/api/v1/vcs/providers", (c) => {
    requireScope(c.get("actor"), "projects:read");
    return c.json({ providers: listVcsProviderMetadata() });
  });

  app.get("/api/v1/projects/:projectId/vcs", async (c) => {
    requireScope(c.get("actor"), "projects:read");
    const vcs = await getProjectVcsSettingsView(c.env, c.req.param("projectId"));
    return c.json({ vcs, providers: listVcsProviderMetadata() });
  });

  app.put("/api/v1/projects/:projectId/vcs", async (c) => {
    requireScope(c.get("actor"), "projects:write");
    const projectId = c.req.param("projectId");
    const input = await parseJsonBody(c.req.raw, UpdateProjectVcsSettingsInputSchema);
    const saved = await saveProjectVcsSettings(c.env, projectId, input);
    return c.json({
      vcs: saved.vcs,
      providers: listVcsProviderMetadata(),
      ...(saved.generatedWebhookSecret
        ? { generatedWebhookSecret: saved.generatedWebhookSecret }
        : {}),
    });
  });

  app.post("/api/v1/projects/:projectId/vcs/test", async (c) => {
    requireScope(c.get("actor"), "projects:write");
    const result = await testProjectVcsConnection(c.env, c.req.param("projectId"));
    return c.json({ result });
  });

  app.post("/api/v1/projects/:projectId/vcs/reconcile-prs", async (c) => {
    requireScope(c.get("actor"), "projects:write");
    const projectId = c.req.param("projectId");
    await getProjectById(c.env.DB, projectId);
    const input = await parseOptionalJsonBody(c.req.raw, ReconcileStalePrsInputSchema);
    const result = await reconcileStaleOpenPrLinks(c.env, {
      projectId,
      minAgeSeconds: input.minAgeSeconds,
      limit: input.limit,
      dryRun: input.dryRun,
    });
    return c.json(result);
  });

  app.get("/api/v1/projects/:projectId/vcs/webhook-deliveries", async (c) => {
    requireScope(c.get("actor"), "projects:read");
    const projectId = c.req.param("projectId");
    await getProjectById(c.env.DB, projectId);
    const limitParam = c.req.query("limit");
    const { limit } = VcsWebhookDeliveriesQuerySchema.parse(
      limitParam === undefined ? {} : { limit: limitParam }
    );
    const deliveries = await listProjectWebhookDeliveries(c.env.DB, projectId, limit);
    return c.json(VcsWebhookDeliveriesResponseSchema.parse({ deliveries }));
  });

  app.get("/api/v1/projects/:projectId/repositories", async (c) => {
    requireScope(c.get("actor"), "projects:read");
    const repositories = await listProjectRepositories(
      c.env.DB,
      c.req.param("projectId")
    );
    return c.json({ repositories });
  });

  app.post("/api/v1/projects/:projectId/repositories", async (c) => {
    requireScope(c.get("actor"), "projects:write");
    const projectId = c.req.param("projectId");
    const input = await parseJsonBody(c.req.raw, CreateRepoInputSchema);
    const repository = await addProjectRepository(c.env.DB, projectId, input);
    return c.json({ repository }, 201);
  });

  app.patch("/api/v1/projects/:projectId/repositories/:repoId", async (c) => {
    requireScope(c.get("actor"), "projects:write");
    const projectId = c.req.param("projectId");
    const repoId = c.req.param("repoId");
    const input = await parseJsonBody(c.req.raw, UpdateRepoInputSchema);
    const repository = await updateProjectRepository(c.env.DB, projectId, repoId, input);
    return c.json({ repository });
  });

  app.delete("/api/v1/projects/:projectId/repositories/:repoId", async (c) => {
    requireScope(c.get("actor"), "projects:write");
    const projectId = c.req.param("projectId");
    const repoId = c.req.param("repoId");
    const result = await deleteProjectRepository(c.env.DB, projectId, repoId);
    return c.json(result);
  });

  app.get("/api/v1/actors", async (c) => {
    requireScope(c.get("actor"), "actors:read");
    const roleParam = c.req.query("role")?.trim();
    const role = roleParam ? ActorRoleSchema.parse(roleParam) : undefined;
    const actors = await attachActorKeyFingerprints(
      c.env.DB,
      await listActors(c.env.DB, role ? { role } : undefined)
    );
    return c.json({ actors });
  });

  app.get("/api/v1/device-auth/requests", async (c) => {
    requireScope(c.get("actor"), "actors:read");
    const statusParam = c.req.query("status")?.trim();
    const status = statusParam
      ? DeviceEnrollmentStatusSchema.parse(statusParam)
      : undefined;
    const enrollments = await listDeviceEnrollments(
      c.env.DB,
      status ? { status } : undefined
    );
    return c.json({ enrollments });
  });

  app.get("/api/v1/device-auth/requests/:code", async (c) => {
    requireScope(c.get("actor"), "actors:read");
    const enrollment = await getDeviceEnrollmentByCodeOrId(
      c.env.DB,
      c.req.param("code")
    );
    return c.json({ enrollment });
  });

  app.post("/api/v1/device-auth/requests/:code/approve", async (c) => {
    const actingActor = c.get("actor");
    requireScope(actingActor, "actors:write");
    const input = await parseOptionalJsonBody(
      c.req.raw,
      ApproveDeviceEnrollmentInputSchema
    );
    const result = await approveDeviceEnrollment(
      c.env.DB,
      c.req.param("code"),
      input,
      actingActor
    );
    return c.json(result);
  });

  app.post("/api/v1/device-auth/requests/:code/deny", async (c) => {
    const actingActor = c.get("actor");
    requireScope(actingActor, "actors:write");
    const input = await parseOptionalJsonBody(
      c.req.raw,
      DenyDeviceEnrollmentInputSchema
    );
    const result = await denyDeviceEnrollment(
      c.env.DB,
      c.req.param("code"),
      input,
      actingActor
    );
    return c.json(result);
  });

  app.post("/api/v1/actors", async (c) => {
    requireScope(c.get("actor"), "actors:write");
    const input = await parseJsonBody(c.req.raw, CreateActorInputSchema);
    const created = await createActor(c.env.DB, input);
    c.header("Cache-Control", "no-store");
    return c.json(created, 201);
  });

  app.patch("/api/v1/actors/:actorId", async (c) => {
    const actingActor = c.get("actor");
    requireScope(actingActor, "actors:write");
    const actorId = c.req.param("actorId");
    const input = await parseJsonBody(c.req.raw, UpdateActorInputSchema);
    const actor = await updateActor(c.env.DB, actorId, input, actingActor);
    return c.json({ actor });
  });

  app.post("/api/v1/actors/:actorId/rotate-token", async (c) => {
    requireScope(c.get("actor"), "actors:write");
    const actorId = c.req.param("actorId");
    const rotated = await rotateActorToken(c.env.DB, actorId);
    c.header("Cache-Control", "no-store");
    return c.json(rotated);
  });

  app.post("/api/v1/actors/:actorId/revoke-token", async (c) => {
    const actingActor = c.get("actor");
    requireScope(actingActor, "actors:write");
    const actorId = c.req.param("actorId");
    const actor = await revokeActorToken(c.env.DB, actorId, actingActor);
    return c.json({ actor });
  });

  app.get("/api/v1/projects/:projectId/work-items", async (c) => {
    requireScope(c.get("actor"), "tasks:read");
    const projectId = c.req.param("projectId");
    const statusParam = c.req.query("status");
    const typeParam = c.req.query("type");
    const status = statusParam ? WorkItemStatusSchema.parse(statusParam) : undefined;
    const type = typeParam ? WorkItemTypeSchema.parse(typeParam) : undefined;
    const items = await listWorkItems(c.env.DB, projectId, { status, type });
    return c.json({ items });
  });

  app.post("/api/v1/projects/:projectId/work-items", async (c) => {
    const actor = c.get("actor");
    requireScope(actor, "tasks:create");
    const projectId = c.req.param("projectId");
    const project = await getProjectById(c.env.DB, projectId);
    const input = await parseJsonBody(c.req.raw, CreateWorkItemInputSchema);
    const stub = c.env.PROJECT_COORDINATOR.getByName(project.id);
    const workItem = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      parentId: input.parentId ?? null,
      type: input.type,
      title: input.title,
      specMarkdown: input.specMarkdown,
      acceptanceCriteria: input.acceptanceCriteria ?? [],
      status: input.status,
      priority: input.priority,
      targetRepoId: input.targetRepoId ?? null,
      labels: input.labels,
      lane: input.lane ?? null,
      isBrief: input.isBrief ?? false,
      budget: {
        ...project.defaultBudget,
        ...input.budget,
      },
      trustBoundaryGlobs: project.trustBoundaryGlobs,
      blockerIds: input.blockerIds,
      createdBy: actor.id,
    });
    return c.json(
      { workItem, permalink: buildWorkItemPermalink(c.env, workItem.itemKey) },
      201
    );
  });

  app.post("/api/v1/projects/:projectId/commands", async (c) => {
    const actor = c.get("actor");
    const command = await parsePublicCommandBody(c.req.raw, PublicProjectCommandSchema);
    authorizeWorkItemCommand(actor, command);
    const project = await getProjectById(c.env.DB, c.req.param("projectId"));
    const stub = c.env.PROJECT_COORDINATOR.getByName(project.id);
    const result = await stub.executeProjectCommand({
      projectId: project.id,
      projectKey: project.key,
      defaultBudget: project.defaultBudget,
      trustBoundaryGlobs: project.trustBoundaryGlobs,
      actorId: actor.id,
      actorRole: actor.role,
      command,
    });
    return c.json(result, 201);
  });

  app.get("/api/v1/projects/:projectId/ready-tasks", async (c) => {
    requireScope(c.get("actor"), "tasks:read");
    const projectId = c.req.param("projectId");
    const limitParam = c.req.query("limit");
    const typeParam = c.req.query("type");
    const label = c.req.query("label");
    const lane = c.req.query("lane");
    const limit = limitParam ? z.coerce.number().int().min(1).max(100).parse(limitParam) : undefined;
    const type = typeParam ? WorkItemTypeSchema.parse(typeParam) : undefined;
    const items = await listReadyTasks(c.env.DB, { projectId, limit, type, label, lane });
    return c.json({ items });
  });

  app.get("/api/v1/projects/:projectId/backlog-tasks", async (c) => {
    requireScope(c.get("actor"), "tasks:read");
    const projectId = c.req.param("projectId");
    const limitParam = c.req.query("limit");
    const typeParam = c.req.query("type");
    const label = c.req.query("label");
    const lane = c.req.query("lane");
    const limit = limitParam ? z.coerce.number().int().min(1).max(100).parse(limitParam) : undefined;
    const type = typeParam ? WorkItemTypeSchema.parse(typeParam) : undefined;
    const items = await listBacklogTasks(c.env.DB, { projectId, limit, type, label, lane });
    return c.json({ items });
  });

  app.get("/api/v1/projects/:projectId/search", async (c) => {
    requireScope(c.get("actor"), "tasks:read");
    const projectId = c.req.param("projectId");
    const query = c.req.query("query");
    const lane = c.req.query("lane");
    const statusParam = c.req.query("status");
    const typeParam = c.req.query("type");
    const includePrsParam = c.req.query("includePrs");
    const limitParam = c.req.query("limit");
    const status = statusParam ? WorkItemStatusSchema.parse(statusParam) : undefined;
    const type = typeParam ? WorkItemTypeSchema.parse(typeParam) : undefined;
    const limit = limitParam ? z.coerce.number().int().min(1).max(100).parse(limitParam) : undefined;
    const items = await searchWorkItems(c.env.DB, {
      projectId,
      query,
      lane,
      status,
      type,
      includePrs: includePrsParam === "true",
      limit,
    });
    return c.json({ items });
  });

  app.get("/api/v1/projects/:projectId/boot-report", async (c) => {
    const actor = c.get("actor");
    requireScope(actor, "tasks:read");
    const projectId = c.req.param("projectId");
    const roleId = c.req.query("roleId") ?? actor.role;
    const lane = c.req.query("lane");
    const markSeen = c.req.query("markSeen") !== "false";
    const report = await buildBootReport(c.env.DB, {
      projectId,
      roleId,
      lane,
      markSeen,
    });
    const withPermalink = <T extends { itemKey: string }>(item: T) => ({
      ...item,
      permalink: buildWorkItemPermalink(c.env, item.itemKey),
    });
    return c.json({
      ...report,
      readyItems: report.readyItems.map(withPermalink),
      activeItems: report.activeItems.map(withPermalink),
      awaitingExternalItems: report.awaitingExternalItems.map(withPermalink),
      pendingGates: report.pendingGates.map(withPermalink),
      quarantinedItems: report.quarantinedItems.map(withPermalink),
      awaitingSpecApprovalItems: report.awaitingSpecApprovalItems.map(withPermalink),
    });
  });

  app.get("/api/v1/projects/:projectId/events", async (c) => {
    const actor = c.get("actor");
    requireScope(actor, "tasks:read");
    const projectId = c.req.param("projectId");
    const roleId = c.req.query("roleId") ?? actor.role;
    const lane = c.req.query("lane");
    const afterSeqParam = c.req.query("afterSeq");
    const limitParam = c.req.query("limit");
    const advanceCursorParam = c.req.query("advanceCursor");
    const afterSeq = afterSeqParam !== undefined ? z.coerce.number().int().min(0).parse(afterSeqParam) : undefined;
    const limit = limitParam !== undefined ? z.coerce.number().int().min(1).max(500).parse(limitParam) : undefined;
    const result = await pollLaneEvents(c.env.DB, {
      projectId,
      roleId,
      lane,
      afterSeq,
      limit,
      includeHandledBus: c.req.query("includeHandledBus") === "true",
      advanceCursor: advanceCursorParam !== "false",
    });
    return c.json(result);
  });

  app.get("/api/v1/projects/:projectId/role-messages", async (c) => {
    requireScope(c.get("actor"), "tasks:read");
    const projectId = c.req.param("projectId");
    const toRole = c.req.query("toRole");
    const statusParam = c.req.query("status");
    const lane = c.req.query("lane");
    const limitParam = c.req.query("limit");
    const status = statusParam ? RoleMessageStatusSchema.parse(statusParam) : undefined;
    const limit = limitParam ? z.coerce.number().int().min(1).max(200).parse(limitParam) : undefined;
    const messages = await listRoleMessages(c.env.DB, {
      projectId,
      toRole,
      status,
      lane,
      limit,
    });
    return c.json({ messages });
  });

  app.post("/api/v1/projects/:projectId/role-messages", async (c) => {
    const actor = c.get("actor");
    requireScope(actor, "tasks:write");
    const projectId = c.req.param("projectId");
    const input = await parseJsonBody(c.req.raw, SendRoleMessageInputSchema);
    const message = await sendRoleMessage(c.env.DB, c.env, {
      projectId,
      actor,
      fromRole: input.fromRole,
      toRole: input.toRole,
      lane: input.lane ?? null,
      workItemId: input.workItemId ?? null,
      subject: input.subject,
      body: input.body,
    });
    return c.json({ message }, 201);
  });

  app.post("/api/v1/role-messages/:id/ack", async (c) => {
    requireScope(c.get("actor"), "tasks:write");
    const messageId = c.req.param("id");
    const input = await parseOptionalJsonBody(c.req.raw, AckRoleMessageInputSchema);
    const message = await ackRoleMessage(c.env.DB, {
      messageId,
      status: input.status,
    });
    return c.json({ message });
  });

  app.get("/api/v1/projects/:projectId/board", async (c) => {
    requireScope(c.get("actor"), "tasks:read");
    const board = await getProjectBoard(c.env.DB, c.req.param("projectId"));
    return c.json(board);
  });

  app.get("/api/v1/projects/:projectId/dag", async (c) => {
    requireScope(c.get("actor"), "tasks:read");
    const dag = await getProjectDag(c.env.DB, c.req.param("projectId"));
    return c.json(dag);
  });

  app.get("/api/v1/projects/:projectId/inbox", async (c) => {
    requireScope(c.get("actor"), "tasks:read");
    const inbox = await getApprovalInbox(c.env.DB, c.req.param("projectId"));
    return c.json(inbox);
  });

  app.get("/api/v1/projects/:projectId/telemetry", async (c) => {
    requireScope(c.get("actor"), "tasks:read");
    const telemetry = await getProjectTelemetry(c.env.DB, c.req.param("projectId"));
    return c.json(telemetry);
  });

  app.get("/api/v1/projects/:projectId/workers", async (c) => {
    requireScope(c.get("actor"), "tasks:read");
    const projectId = c.req.param("projectId");
    const project = await getProjectById(c.env.DB, projectId);
    const stub = c.env.PROJECT_COORDINATOR.getByName(project.id);
    const includeDisconnected = c.req.query("includeDisconnected") === "true";
    return c.json(await stub.listWorkerClients({ projectId: project.id, includeDisconnected }));
  });

  app.post("/api/v1/projects/:projectId/workers/pause", async (c) => {
    const actor = c.get("actor");
    requireScope(actor, "projects:write");
    const project = await getProjectById(c.env.DB, c.req.param("projectId"));
    const input = await parseOptionalJsonBody(c.req.raw, PauseWorkerDispatchInputSchema);
    const stub = c.env.PROJECT_COORDINATOR.getByName(project.id);
    return c.json(
      await stub.pauseWorkerDispatch({
        projectId: project.id,
        actorId: actor.id,
        reason: input.reason,
      })
    );
  });

  app.post("/api/v1/projects/:projectId/workers/resume", async (c) => {
    const actor = c.get("actor");
    requireScope(actor, "projects:write");
    const project = await getProjectById(c.env.DB, c.req.param("projectId"));
    const stub = c.env.PROJECT_COORDINATOR.getByName(project.id);
    return c.json(
      await stub.resumeWorkerDispatch({
        projectId: project.id,
        actorId: actor.id,
      })
    );
  });

  app.post("/api/v1/projects/:projectId/worker-jobs/stop", async (c) => {
    const actor = c.get("actor");
    requireScope(actor, "projects:write");
    const input = await parseJsonBody(c.req.raw, StopWorkerJobInputSchema);
    const project = await getProjectById(c.env.DB, c.req.param("projectId"));
    const stub = c.env.PROJECT_COORDINATOR.getByName(project.id);
    return c.json(
      await stub.stopWorkerJob({
        projectId: project.id,
        clientId: input.clientId,
        runId: input.runId,
        actorId: actor.id,
        actorRole: actor.role,
        reason: input.reason,
      })
    );
  });

  app.get("/api/v1/projects/:projectId/worker-logs", async (c) => {
    requireScope(c.get("actor"), "tasks:read");
    const parsed = WorkerLogsQuerySchema.safeParse(c.req.query());
    if (!parsed.success) {
      throw new DomainError(
        "BAD_REQUEST",
        `Invalid worker log query parameters: ${parsed.error.issues.map((i) => i.message).join(", ")}`
      );
    }
    const project = await getProjectById(c.env.DB, c.req.param("projectId"));
    const stub = c.env.PROJECT_COORDINATOR.getByName(project.id);
    return c.json(await stub.listWorkerLogs({ projectId: project.id, ...parsed.data }));
  });

  app.get("/api/v1/projects/:projectId/review-tasks", async (c) => {
    requireScope(c.get("actor"), "tasks:read");
    const projectId = c.req.param("projectId");
    const focusParam = c.req.query("focus");
    const laneParam = c.req.query("lane");
    const limitParam = c.req.query("limit");
    const focus =
      focusParam !== undefined
        ? z.string().trim().min(1).max(60).parse(focusParam)
        : DEFAULT_REVIEW_FOCUS;
    const lane = laneParam?.trim() || undefined;
    const limit =
      limitParam !== undefined ? z.coerce.number().int().min(1).max(100).parse(limitParam) : undefined;
    const project = await getProjectById(c.env.DB, projectId);
    const stub = c.env.PROJECT_COORDINATOR.getByName(project.id);
    return c.json(await stub.listReviewTasks({ projectId: project.id, focus, lane, limit }));
  });

  app.get("/api/v1/work-items/:id", async (c) => {
    requireScope(c.get("actor"), "tasks:read");
    const detail = await getWorkItemDetail(
      c.env.DB,
      c.req.param("id"),
      c.env.ARTIFACTS_BUCKET,
      c.env
    );
    return c.json(detail);
  });

  app.patch("/api/v1/work-items/:id", async (c) => {
    const actor = c.get("actor");
    requireScope(actor, "tasks:write");
    const workItemId = c.req.param("id");
    const input = await parseJsonBody(c.req.raw, UpdateWorkItemInputSchema);
    const existing = await getWorkItemByIdOrKey(c.env.DB, workItemId);
    const stub = c.env.PROJECT_COORDINATOR.getByName(existing.projectId);
    const workItem = await stub.updateWorkItem({
      workItemId: existing.id,
      actorId: actor.id,
      actorRole: actor.role,
      title: input.title,
      specMarkdown: input.specMarkdown,
      acceptanceCriteria: input.acceptanceCriteria,
      priority: input.priority,
      lane: input.lane,
      labels: input.labels,
      isBrief: input.isBrief,
      status: input.status,
      expectedStatus: input.expectedStatus,
      specChangeReason: input.specChangeReason,
      reason: input.reason,
    });
    return c.json({
      workItem,
      permalink: buildWorkItemPermalink(c.env, workItem.itemKey),
    });
  });

  app.post("/api/v1/work-items/:id/commands", async (c) => {
    const actor = c.get("actor");
    const command = await parsePublicCommandBody(c.req.raw, PublicItemCommandSchema);
    authorizeWorkItemCommand(actor, command);
    const existing = await getWorkItemByIdOrKey(c.env.DB, c.req.param("id"));
    const permalink = buildWorkItemPermalink(c.env, existing.itemKey);
    const stub = c.env.PROJECT_COORDINATOR.getByName(existing.projectId);
    const result = await stub.executeItemCommand({
      workItemId: existing.id,
      actorId: actor.id,
      actorRole: actor.role,
      command,
      permalink,
    });
    return c.json(result, 200);
  });

  app.get("/api/v1/work-items/:id/context", async (c) => {
    requireScope(c.get("actor"), "tasks:read");
    const context = await buildTaskContext(
      c.env.DB,
      c.req.param("id"),
      c.env.ARTIFACTS_BUCKET,
      c.env
    );
    return c.json(context);
  });

  app.post("/api/v1/work-items/:id/dependencies", async (c) => {
    requireScope(c.get("actor"), "tasks:write");
    const workItemId = c.req.param("id");
    const input = await parseJsonBody(c.req.raw, AddDependencyInputSchema);
    const workItem = await getWorkItemById(c.env.DB, workItemId);
    const stub = c.env.PROJECT_COORDINATOR.getByName(workItem.projectId);
    const result = await stub.addDependency(input.blockerId, workItemId);
    return c.json(result, result.added ? 201 : 200);
  });

  app.delete("/api/v1/work-items/:id/dependencies/:blockerId", async (c) => {
    requireScope(c.get("actor"), "tasks:write");
    const workItemId = c.req.param("id");
    const blockerId = c.req.param("blockerId");
    const workItem = await getWorkItemById(c.env.DB, workItemId);
    const stub = c.env.PROJECT_COORDINATOR.getByName(workItem.projectId);
    const result = await stub.removeDependency(blockerId, workItemId);
    return c.json(result);
  });

  app.post("/api/v1/work-items/:id/claim", async (c) => {
    const actor = c.get("actor");
    requireScope(actor, "tasks:claim");
    const workItemId = c.req.param("id");
    const input = await parseOptionalJsonBody(c.req.raw, ClaimTaskInputSchema);
    const workItem = await getWorkItemById(c.env.DB, workItemId);
    const stub = c.env.PROJECT_COORDINATOR.getByName(workItem.projectId);
    const lease = await stub.claimTask({
      workItemId,
      actorId: actor.id,
      ttlSeconds: input.ttlSeconds,
    });
    return c.json(lease);
  });

  app.post("/api/v1/work-items/:id/renew", async (c) => {
    const actor = c.get("actor");
    requireScope(actor, "tasks:claim");
    const workItemId = c.req.param("id");
    const input = await parseJsonBody(c.req.raw, RenewLeaseInputSchema);
    const workItem = await getWorkItemById(c.env.DB, workItemId);
    const stub = c.env.PROJECT_COORDINATOR.getByName(workItem.projectId);
    const renewed = await stub.renewLease({
      workItemId,
      actorId: actor.id,
      fencingToken: input.fencingToken,
      ttlSeconds: input.ttlSeconds,
    });
    return c.json(renewed);
  });

  app.post("/api/v1/work-items/:id/release", async (c) => {
    const actor = c.get("actor");
    requireScope(actor, "tasks:claim");
    const workItemId = c.req.param("id");
    const input = await parseJsonBody(c.req.raw, ReleaseLeaseInputSchema);
    const workItem = await getWorkItemById(c.env.DB, workItemId);
    const stub = c.env.PROJECT_COORDINATOR.getByName(workItem.projectId);
    const released = await stub.releaseLease({
      workItemId,
      actorId: actor.id,
      fencingToken: input.fencingToken,
      reason: input.reason,
    });
    return c.json(released);
  });

  app.post("/api/v1/work-items/:id/claim-backlog", async (c) => {
    const actor = c.get("actor");
    requireScope(actor, "tasks:write");
    const workItemId = c.req.param("id");
    const input = await parseOptionalJsonBody(c.req.raw, ClaimBacklogInputSchema);
    const workItem = await getWorkItemById(c.env.DB, workItemId);
    const stub = c.env.PROJECT_COORDINATOR.getByName(workItem.projectId);
    const result = await stub.claimBacklog({
      workItemId,
      actorId: actor.id,
      actorRole: actor.role,
      ttlSeconds: input.ttlSeconds,
    });
    return c.json(result);
  });

  app.post("/api/v1/work-items/:id/renew-backlog", async (c) => {
    const actor = c.get("actor");
    requireScope(actor, "tasks:write");
    const workItemId = c.req.param("id");
    const input = await parseOptionalJsonBody(c.req.raw, RenewBacklogInputSchema);
    const workItem = await getWorkItemById(c.env.DB, workItemId);
    const stub = c.env.PROJECT_COORDINATOR.getByName(workItem.projectId);
    const result = await stub.renewBacklog({
      workItemId,
      actorId: actor.id,
      actorRole: actor.role,
      ttlSeconds: input.ttlSeconds,
    });
    return c.json(result);
  });

  app.post("/api/v1/work-items/:id/release-backlog", async (c) => {
    const actor = c.get("actor");
    requireScope(actor, "tasks:write");
    const workItemId = c.req.param("id");
    const input = await parseOptionalJsonBody(c.req.raw, ReleaseBacklogInputSchema);
    const workItem = await getWorkItemById(c.env.DB, workItemId);
    const stub = c.env.PROJECT_COORDINATOR.getByName(workItem.projectId);
    const result = await stub.releaseBacklog({
      workItemId,
      actorId: actor.id,
      actorRole: actor.role,
      reason: input.reason,
    });
    return c.json(result);
  });

  app.post("/api/v1/work-items/:id/checkpoint", async (c) => {
    const actor = c.get("actor");
    requireScope(actor, "tasks:write");
    const workItemId = c.req.param("id");
    const input = await parseJsonBody(c.req.raw, SaveCheckpointInputSchema);
    const workItem = await getWorkItemById(c.env.DB, workItemId);

    const stub = c.env.PROJECT_COORDINATOR.getByName(workItem.projectId);
    const result = await stub.saveCheckpoint({
      workItemId,
      actorId: actor.id,
      actorRole: actor.role,
      fencingToken: input.fencingToken,
      summary: input.summary,
      decisions: input.decisions,
      filesTouched: input.filesTouched,
      gitBranch: input.gitBranch,
      gitHeadSha: input.gitHeadSha,
      nextStep: input.nextStep,
      turnsUsedDelta: input.turnsUsedDelta,
      costUsdDelta: input.costUsdDelta,
      artifactPayloadJson: input.artifactPayload
        ? JSON.stringify(input.artifactPayload)
        : undefined,
    });
    return c.json(result);
  });

  app.post("/api/v1/work-items/:id/usage", async (c) => {
    const actor = c.get("actor");
    if (actor.role === "reviewer_agent") {
      requireScope(actor, "reviews:write");
    } else if (actor.role === "builder_agent" || actor.role === "triage_agent") {
      requireScope(actor, "tasks:write");
    } else if (actor.role === "human") {
      if (!hasScope(actor, "tasks:write") && !hasScope(actor, "reviews:write")) {
        requireScope(actor, "tasks:write");
      }
    } else {
      throw new DomainError(
        "FORBIDDEN",
        `Role '${actor.role}' is not allowed to report usage`
      );
    }

    const workItemId = c.req.param("id");
    const input = await parseJsonBody(c.req.raw, UsageReportInputSchema);
    const workItem = await getWorkItemById(c.env.DB, workItemId);
    const stub = c.env.PROJECT_COORDINATOR.getByName(workItem.projectId);
    const result = await stub.recordUsage({
      workItemId: workItem.id,
      actorId: actor.id,
      actorRole: actor.role,
      runId: input.runId,
      runtime: input.runtime,
      model: input.model ?? null,
      effort: input.effort ?? null,
      turnsDelta: input.turnsDelta,
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
      cachedTokens: input.cachedTokens,
      costUsdDelta: input.costUsdDelta,
      costSource: input.costSource,
      reviewFocus: input.reviewFocus ?? null,
      source: "daemon",
    });
    return c.json(result, 200);
  });

  app.post("/api/v1/work-items/:id/submit-review", async (c) => {
    const actor = c.get("actor");
    requireScope(actor, "tasks:write");
    const workItemId = c.req.param("id");
    const input = await parseJsonBody(c.req.raw, SubmitForReviewInputSchema);
    const workItem = await getWorkItemById(c.env.DB, workItemId);

    const stub = c.env.PROJECT_COORDINATOR.getByName(workItem.projectId);
    const result = await stub.submitForReview({
      workItemId,
      actorId: actor.id,
      fencingToken: input.fencingToken,
      summary: input.summary,
      filesChanged: input.filesChanged,
      verificationPacket: input.verificationPacket,
      pullRequest: input.pullRequest,
    });
    return c.json(result);
  });

  app.post("/api/v1/work-items/:id/review-findings", async (c) => {
    const actor = c.get("actor");
    requireScope(actor, "reviews:write");
    const workItemId = c.req.param("id");
    const input = await parseJsonBody(c.req.raw, RecordReviewFindingInputSchema);
    const workItem = await getWorkItemById(c.env.DB, workItemId);
    const stub = c.env.PROJECT_COORDINATOR.getByName(workItem.projectId);
    const result = await stub.recordReviewFinding({
      workItemId,
      actorId: actor.id,
      actorRole: actor.role,
      verdict: input.verdict,
      filePath: input.filePath,
      lineNumber: input.lineNumber,
      severity: input.severity,
      body: input.body,
      reviewLeaseId: input.reviewLeaseId,
    });
    return c.json(result, 201);
  });

  app.post("/api/v1/work-items/:id/review-verdicts", async (c) => {
    const actor = c.get("actor");
    requireScope(actor, "reviews:write");
    const workItemId = c.req.param("id");
    const input = await parseJsonBody(c.req.raw, SubmitReviewVerdictInputSchema);
    const workItem = await getWorkItemById(c.env.DB, workItemId);
    const stub = c.env.PROJECT_COORDINATOR.getByName(workItem.projectId);
    const result = await stub.submitReviewVerdict({
      workItemId,
      actorId: actor.id,
      actorRole: actor.role,
      focus: input.focus,
      isAdvisory: input.isAdvisory,
      verdict: input.verdict,
      reviewedSha: input.reviewedSha,
      baseSha: input.baseSha,
      frozenDefaultSha: input.frozenDefaultSha,
      provider: input.provider,
      model: input.model,
      summary: input.summary,
      errorMessage: input.errorMessage,
      findings: input.findings,
      reviewLeaseId: input.reviewLeaseId,
    });
    return c.json(result, 201);
  });

  app.post("/api/v1/work-items/:id/claim-review", async (c) => {
    const actor = c.get("actor");
    requireScope(actor, "reviews:write");
    const workItemId = c.req.param("id");
    const input = await parseJsonBody(c.req.raw, ClaimReviewInputSchema);
    const workItem = await getWorkItemById(c.env.DB, workItemId);
    const stub = c.env.PROJECT_COORDINATOR.getByName(workItem.projectId);
    const result = await stub.claimReview({
      workItemId,
      actorId: actor.id,
      actorRole: actor.role,
      focus: input.focus,
      reviewedSha: input.reviewedSha,
      ttlSeconds: input.ttlSeconds,
    });
    return c.json(result);
  });

  app.post("/api/v1/work-items/:id/renew-review", async (c) => {
    const actor = c.get("actor");
    requireScope(actor, "reviews:write");
    const workItemId = c.req.param("id");
    const input = await parseJsonBody(c.req.raw, RenewReviewInputSchema);
    const workItem = await getWorkItemById(c.env.DB, workItemId);
    const stub = c.env.PROJECT_COORDINATOR.getByName(workItem.projectId);
    const result = await stub.renewReview({
      workItemId,
      actorId: actor.id,
      actorRole: actor.role,
      leaseId: input.leaseId,
      ttlSeconds: input.ttlSeconds,
    });
    return c.json(result);
  });

  app.post("/api/v1/work-items/:id/release-review", async (c) => {
    const actor = c.get("actor");
    requireScope(actor, "reviews:write");
    const workItemId = c.req.param("id");
    const input = await parseJsonBody(c.req.raw, ReleaseReviewInputSchema);
    const workItem = await getWorkItemById(c.env.DB, workItemId);
    const stub = c.env.PROJECT_COORDINATOR.getByName(workItem.projectId);
    const result = await stub.releaseReview({
      workItemId,
      actorId: actor.id,
      actorRole: actor.role,
      leaseId: input.leaseId,
      reason: input.reason,
    });
    return c.json(result);
  });

  app.post("/api/v1/work-items/:id/pause-external", async (c) => {
    const actor = c.get("actor");
    requireScope(actor, "tasks:write");
    const workItemId = c.req.param("id");
    const input = await parseJsonBody(c.req.raw, PauseForExternalInputSchema);
    const workItem = await getWorkItemById(c.env.DB, workItemId);
    const stub = c.env.PROJECT_COORDINATOR.getByName(workItem.projectId);
    const result = await stub.pauseForExternal({
      workItemId,
      actorId: actor.id,
      fencingToken: input.fencingToken,
      externalRef: input.externalRef,
      checkCommand: input.checkCommand,
      remainingWork: input.remainingWork,
      gitHeadSha: input.gitHeadSha,
    });
    return c.json(result);
  });

  app.post("/api/v1/work-items/:id/resume-external", async (c) => {
    const actor = c.get("actor");
    requireScope(actor, "tasks:write");
    const workItemId = c.req.param("id");
    const input = await parseOptionalJsonBody(c.req.raw, ResumeFromExternalInputSchema);
    const workItem = await getWorkItemById(c.env.DB, workItemId);
    const stub = c.env.PROJECT_COORDINATOR.getByName(workItem.projectId);
    const result = await stub.resumeFromExternal({
      workItemId,
      actorId: actor.id,
      outcome: input.outcome,
      reason: input.reason,
    });
    return c.json(result);
  });

  app.post("/api/v1/work-items/:id/media", async (c) => {
    const actor = c.get("actor");
    requireScope(actor, "tasks:write");
    const workItemId = c.req.param("id");
    const contentType = c.req.header("Content-Type") ?? "";
    const contentLength = parseContentLength(c.req.header("Content-Length"));

    let label: string;
    let pairGroup: string | null = null;
    let pairRole: "before" | "after" | null = null;
    let bytes: ArrayBuffer;
    let mediaMimeType: string;

    if (contentType.toLowerCase().includes("multipart/form-data")) {
      const maxMultipartBytes = MAX_MEDIA_BYTES + MULTIPART_OVERHEAD_BYTES;
      if (contentLength !== null && contentLength > maxMultipartBytes) {
        throw new DomainError("PAYLOAD_TOO_LARGE", "Media upload exceeds 5 MiB limit");
      }
      const boundedBody = await readStreamWithByteLimit(
        c.req.raw.body,
        maxMultipartBytes,
        "Media payload"
      );
      const form = await new Request(c.req.raw.url, {
        method: c.req.raw.method,
        headers: { "Content-Type": contentType },
        body: boundedBody,
      }).formData();
      const fileEntry = form.get("file");
      if (!fileEntry || typeof fileEntry === "string") {
        throw new DomainError("BAD_REQUEST", "Multipart field 'file' is required");
      }
      const file = fileEntry;
      const labelEntry = form.get("label");
      const pairGroupEntry = form.get("pairGroup");
      const pairRoleEntry = form.get("pairRole");
      label =
        typeof labelEntry === "string" && labelEntry.trim().length > 0
          ? labelEntry.trim()
          : file.name || "screenshot";
      pairGroup =
        typeof pairGroupEntry === "string" && pairGroupEntry.trim().length > 0
          ? pairGroupEntry.trim()
          : null;
      pairRole =
        typeof pairRoleEntry === "string" && pairRoleEntry.trim().length > 0
          ? z.enum(["before", "after"]).parse(pairRoleEntry.trim())
          : null;
      if (file.size > MAX_MEDIA_BYTES) {
        throw new DomainError(
          "PAYLOAD_TOO_LARGE",
          `Media payload exceeds 5 MiB limit (${file.size} bytes)`
        );
      }
      bytes = await readStreamWithByteLimit(file.stream(), MAX_MEDIA_BYTES, "Media payload");
      mediaMimeType = file.type || "application/octet-stream";
    } else {
      const labelQuery = c.req.query("label")?.trim();
      if (!labelQuery) {
        throw new DomainError("BAD_REQUEST", "Query parameter 'label' is required");
      }
      const pairGroupQuery = c.req.query("pairGroup")?.trim();
      const pairRoleQuery = c.req.query("pairRole")?.trim();
      label = labelQuery;
      pairGroup = pairGroupQuery && pairGroupQuery.length > 0 ? pairGroupQuery : null;
      pairRole =
        pairRoleQuery && pairRoleQuery.length > 0
          ? z.enum(["before", "after"]).parse(pairRoleQuery)
          : null;
      if (contentLength !== null && contentLength > MAX_MEDIA_BYTES) {
        throw new DomainError(
          "PAYLOAD_TOO_LARGE",
          `Media payload exceeds 5 MiB limit (${contentLength} bytes)`
        );
      }
      bytes = await readStreamWithByteLimit(c.req.raw.body, MAX_MEDIA_BYTES, "Media payload");
      mediaMimeType = contentType || "application/octet-stream";
    }

    const media = await recordWorkItemMedia(c.env.DB, c.env, {
      workItemId,
      actorId: actor.id,
      label,
      pairGroup,
      pairRole,
      contentType: mediaMimeType,
      bytes,
    });
    return c.json({ media }, 201);
  });

  app.post("/api/v1/work-items/:id/request-approval", async (c) => {
    const actor = c.get("actor");
    requireScope(actor, "approvals:request");
    const workItemId = c.req.param("id");
    const input = await parseJsonBody(c.req.raw, RequestHumanApprovalInputSchema);
    const workItem = await getWorkItemById(c.env.DB, workItemId);
    const stub = c.env.PROJECT_COORDINATOR.getByName(workItem.projectId);
    const result = await stub.requestHumanApproval({
      workItemId,
      actorId: actor.id,
      actorRole: actor.role,
      fencingToken: input.fencingToken,
      gateType: input.gateType,
      reason: input.reason,
      reviewLeaseId: input.reviewLeaseId,
    });
    return c.json(result, 201);
  });

  app.post("/api/v1/work-items/:id/block", async (c) => {
    const actor = c.get("actor");
    requireScope(actor, "tasks:write");
    const workItemId = c.req.param("id");
    const input = await parseJsonBody(c.req.raw, DeclareBlockerInputSchema);
    const workItem = await getWorkItemById(c.env.DB, workItemId);
    const stub = c.env.PROJECT_COORDINATOR.getByName(workItem.projectId);
    const result = await stub.declareBlocker({
      workItemId,
      actorId: actor.id,
      fencingToken: input.fencingToken,
      reason: input.reason,
    });
    return c.json(result);
  });

  app.post("/api/v1/work-items/:id/reset-quarantine", async (c) => {
    const actor = c.get("actor");
    requireScope(actor, "approvals:decide");
    const workItemId = c.req.param("id");
    const input = await parseOptionalJsonBody(c.req.raw, ResetQuarantineInputSchema);
    const workItem = await getWorkItemById(c.env.DB, workItemId);
    const stub = c.env.PROJECT_COORDINATOR.getByName(workItem.projectId);
    const result = await stub.resetQuarantine({
      workItemId,
      actorId: actor.id,
      actorRole: actor.role,
      budgetOverride: input.budgetOverride,
    });
    return c.json(result);
  });

  app.post("/api/v1/work-items/:id/merge-pr", async (c) => {
    const actor = c.get("actor");
    requireScope(actor, "approvals:decide");
    if (actor.role !== "human") {
      throw new DomainError(
        "FORBIDDEN",
        "Only human actors can manually merge pull requests"
      );
    }

    const input = await parseOptionalJsonBody(
      c.req.raw,
      MergeWorkItemPullRequestInputSchema
    );
    const workItem = await getWorkItemByIdOrKey(c.env.DB, c.req.param("id"));
    if (workItem.status === "done") {
      throw new DomainError("CONFLICT", "Work item is already merged / done");
    }

    const { eligibility, repo, prLink } = await loadWorkItemMergeEligibility(
      c.env.DB,
      workItem
    );

    if (
      input.prNumber !== undefined &&
      (!eligibility.pr || eligibility.pr.prNumber !== input.prNumber)
    ) {
      throw new DomainError(
        "CONFLICT",
        "Pull request does not match the current open pull request for this work item"
      );
    }
    if (
      input.headSha !== undefined &&
      (!eligibility.pr || eligibility.pr.headSha !== input.headSha)
    ) {
      throw new DomainError(
        "CONFLICT",
        "Head SHA is stale and does not match the current open pull request"
      );
    }

    if (!eligibility.eligible || !eligibility.pr || !repo || !prLink) {
      throw new DomainError(
        "CONFLICT",
        formatMergeIneligibleMessage(eligibility, workItem.status)
      );
    }

    const pr = eligibility.pr;
    const integration = await getResolvedProjectVcsConfig(c.env, workItem.projectId);
    if (integration.provider === "none" || !integration.enabled) {
      throw new DomainError("CONFLICT", "Project VCS integration is disabled");
    }

    const installationId =
      repo.installationId > 0
        ? repo.installationId
        : integration.provider === "github"
          ? (integration.config.defaultInstallationId ?? 0)
          : 0;
    const client = createVcsClient({
      integration,
      allowLocalHttp: c.env.DEV_BYPASS_AUTH === "true",
      installationId,
    });
    if (!client) {
      throw new DomainError(
        "CONFLICT",
        "Project VCS integration is missing required credentials"
      );
    }

    let mergeRes: { merged: boolean; sha: string | null };
    try {
      mergeRes = await client.mergePullRequest({
        owner: repo.owner,
        repo: repo.repo,
        prNumber: pr.prNumber,
        headSha: pr.headSha,
        mergeMethod: input.mergeMethod ?? eligibility.defaultMergeMethod,
        installationId,
      });
    } catch (error) {
      const parsedStatus = z.object({ status: z.number().int() }).safeParse(error);
      const upstreamStatus = parsedStatus.success ? parsedStatus.data.status : null;
      const sanitizedError = sanitizeVcsErrorMessage(error);
      logWarn("vcs_manual_merge_failed", {
        projectId: workItem.projectId,
        workItemId: workItem.id,
        prNumber: pr.prNumber,
        headSha: pr.headSha,
        actorId: actor.id,
        status: upstreamStatus,
        error: sanitizedError,
      });
      if (upstreamStatus === 405 || upstreamStatus === 409 || upstreamStatus === 422) {
        throw new DomainError(
          "CONFLICT",
          sanitizedError || "VCS provider rejected the merge request"
        );
      }
      return c.json(
        {
          error: {
            code: "BAD_GATEWAY",
            message: sanitizedError || "VCS provider failed to merge the pull request",
          },
        },
        502
      );
    }

    if (!mergeRes.merged) {
      throw new DomainError("CONFLICT", "VCS provider did not merge the pull request");
    }

    const nowIso = new Date().toISOString();
    const stub = c.env.PROJECT_COORDINATOR.getByName(workItem.projectId);
    let markRes: { status: WorkItemStatus; unlockedWorkItemIds: string[] };
    try {
      markRes = await stub.markMergedAndUnlock({
        workItemId: workItem.id,
        prNumber: pr.prNumber,
        mergedAt: nowIso,
      });
    } catch (error) {
      logError("vcs_manual_merge_sync_failed", {
        projectId: workItem.projectId,
        workItemId: workItem.id,
        prNumber: pr.prNumber,
        headSha: pr.headSha,
        actorId: actor.id,
        error: sanitizeVcsErrorMessage(error),
      });
      return c.json(
        {
          error: {
            code: "BAD_GATEWAY",
            message:
              "Pull request was merged on the VCS provider, but control-plane sync failed. Reconcile the pull request to complete sync.",
          },
        },
        502
      );
    }

    try {
      await stub.recordProjectEvent({
        projectId: workItem.projectId,
        lane: workItem.lane,
        source: "pr",
        workItemId: workItem.id,
        eventType: "pr_event",
        eventLine: formatGitHubPrMergedLine(pr.prNumber, pr.headSha),
        payload: {
          prNumber: pr.prNumber,
          action: "merged",
          mergedByBackend: true,
          mergedByManualUi: true,
          mergedByActorId: actor.id,
          headSha: pr.headSha,
          mergeCommitSha: mergeRes.sha,
        },
        timestamp: nowIso,
      });
    } catch (error) {
      logWarn("vcs_manual_merge_event_failed", {
        projectId: workItem.projectId,
        workItemId: workItem.id,
        prNumber: pr.prNumber,
        headSha: pr.headSha,
        actorId: actor.id,
        error: sanitizeVcsErrorMessage(error),
      });
    }

    return c.json(
      MergeWorkItemPullRequestResultSchema.parse({
        merged: true,
        prNumber: pr.prNumber,
        headSha: pr.headSha,
        mergeCommitSha: mergeRes.sha,
        status: markRes.status,
        unlockedWorkItemIds: markRes.unlockedWorkItemIds,
      })
    );
  });

  app.post("/api/v1/approval-gates/:gateId/decide", async (c) => {
    const actor = c.get("actor");
    requireScope(actor, "approvals:decide");
    const gateId = c.req.param("gateId");
    const input = await parseJsonBody(c.req.raw, DecideApprovalGateInputSchema);
    const { projectId } = await getApprovalGateWithProject(c.env.DB, gateId);
    const stub = c.env.PROJECT_COORDINATOR.getByName(projectId);
    const result = await stub.decideApprovalGate({
      gateId,
      actorId: actor.id,
      actorRole: actor.role,
      decision: input.decision,
      decisionNote: input.decisionNote,
    });
    return c.json(result);
  });

  app.get("/api/v1/notifications/config", (c) => {
    requireScope(c.get("actor"), "tasks:read");
    return c.json(getNotificationConfig(c.env));
  });

  app.get("/api/v1/notifications/subscriptions", async (c) => {
    const actor = c.get("actor");
    requireScope(actor, "tasks:read");
    const subscriptions = await listPushSubscriptions(c.env.DB, actor.id);
    return c.json({ subscriptions });
  });

  app.post("/api/v1/notifications/subscriptions", async (c) => {
    const actor = c.get("actor");
    requireScope(actor, "tasks:read");
    const input = await parseJsonBody(c.req.raw, CreatePushSubscriptionInputSchema);
    const subscription = await upsertPushSubscription(c.env.DB, c.env, actor.id, input);
    return c.json({ subscription }, 201);
  });

  app.patch("/api/v1/notifications/subscriptions/:id", async (c) => {
    const actor = c.get("actor");
    requireScope(actor, "tasks:read");
    const id = c.req.param("id");
    const input = await parseJsonBody(c.req.raw, UpdatePushSubscriptionInputSchema);
    const subscription = await updatePushSubscription(c.env.DB, actor.id, id, input);
    return c.json({ subscription });
  });

  app.delete("/api/v1/notifications/subscriptions/:id", async (c) => {
    const actor = c.get("actor");
    requireScope(actor, "tasks:read");
    const id = c.req.param("id");
    await deletePushSubscription(c.env.DB, actor.id, id);
    return c.json({ deleted: true, id });
  });

  app.post("/api/v1/notifications/test", async (c) => {
    const actor = c.get("actor");
    requireScope(actor, "tasks:read");
    const input = await parseOptionalJsonBody(c.req.raw, TestPushNotificationInputSchema);
    const result = await sendTestPushNotification(c.env.DB, c.env, actor.id, input);
    return c.json(result);
  });

  app.get("/api/v1/artifacts/*", async (c) => {
    requireScope(c.get("actor"), "artifacts:read");
    const rawKey = c.req.path.replace(/^\/api\/v1\/artifacts\//, "");
    const object = await getArtifactObject(c.env.ARTIFACTS_BUCKET, rawKey);
    if (!object) {
      throw new DomainError("NOT_FOUND", `Artifact '${rawKey}' not found`);
    }
    const headers = new Headers();
    object.writeHttpMetadata(headers);
    if (!headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json; charset=utf-8");
    }
    headers.set("ETag", object.httpEtag);
    headers.set("Content-Length", String(object.size));
    headers.set("Cache-Control", "private, max-age=31536000, immutable");
    return new Response(object.body, {
      status: 200,
      headers,
    });
  });

  app.get("/ws/projects/:projectId/worker", async (c) => {
    const actor = c.get("actor");
    const roleParam = c.req.query("role");
    const parsedRole = WorkerClientRoleSchema.safeParse(roleParam ?? "builder");
    if (!parsedRole.success) {
      throw new DomainError("BAD_REQUEST", "Invalid worker role");
    }
    requireScope(actor, "tasks:read");
    if (parsedRole.data === "reviewer") {
      requireScope(actor, "reviews:write");
    } else if (parsedRole.data === "triage") {
      requireScope(actor, "tasks:write");
    } else {
      requireScope(actor, "tasks:claim");
    }
    const projectId = c.req.param("projectId");
    const project = await getProjectById(c.env.DB, projectId);
    const stub = c.env.PROJECT_COORDINATOR.getByName(project.id);
    const headers = new Headers(c.req.raw.headers);
    headers.set("X-Projectz-Project-Id", project.id);
    headers.set("X-Projectz-Actor-Id", actor.id);
    headers.set("X-Projectz-Actor-Name", actor.displayName);
    headers.set("X-Projectz-Actor-Role", actor.role);
    const forwarded = new Request(c.req.raw.url, {
      method: c.req.raw.method,
      headers,
    });
    return stub.fetch(forwarded);
  });

  app.get("/ws/projects/:projectId", async (c) => {
    requireScope(c.get("actor"), "tasks:read");
    const projectId = c.req.param("projectId");
    await getProjectById(c.env.DB, projectId);
    const stub = c.env.PROJECT_COORDINATOR.getByName(projectId);
    return stub.fetch(c.req.raw);
  });

  app.all("/api/*", (c) => {
    return c.json(
      {
        error: {
          code: "NOT_FOUND",
          message: "API route not found",
        },
      },
      404
    );
  });

  app.all("*", (c) => {
    return c.env.ASSETS.fetch(c.req.raw);
  });

  return app;
}
