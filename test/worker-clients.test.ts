import {
  createExecutionContext,
  env,
  runDurableObjectAlarm,
  runInDurableObject,
  SELF,
  waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createApp } from "../src/api/routes";
import type { ProjectCoordinatorDO } from "../src/do/ProjectCoordinatorDO";
import { ROLE_DEFAULT_SCOPES, WorkItemRecordSchema } from "../src/domain/schemas";
import type { AuthenticatedActor } from "../src/domain/types";
import {
  ClaimReviewResponseSchema,
  ReleaseReviewResponseSchema,
  RenewReviewResponseSchema,
  ReviewTasksResponseSchema,
  StopWorkerJobResponseSchema,
  WORKER_HEARTBEAT_TIMEOUT_MS,
  WORKER_LOG_RETENTION_PER_CLIENT,
  WorkerClientsResponseSchema,
  WorkerLogsAppendedEventSchema,
  WorkerLogsResponseSchema,
  type WorkerServerToClientMessage,
  WorkerServerToClientMessageSchema,
} from "../src/domain/worker-protocol";
import { handleMcpRequest } from "../src/mcp/server";
import { addProjectRepository } from "../src/services/work-items";
import { upsertProjectVcsSettings } from "../src/vcs/settings";
import { reconcileVcsEvent } from "../src/workflows/reconcile";
import { applyTestMigrations, parseJsonResponse, seedActor, seedProject } from "./helpers";

interface WaitForJsonFn {
  <T, U extends T>(
    schema: z.ZodType<T>,
    predicate: (value: T) => value is U,
    label: string,
    timeoutMs?: number,
    minIndex?: number
  ): Promise<U>;
  <T>(
    schema: z.ZodType<T>,
    predicate: (value: T) => boolean,
    label: string,
    timeoutMs?: number,
    minIndex?: number
  ): Promise<T>;
}

interface TrackedSocket {
  ws: WebSocket;
  messages: string[];
  waitForJson: WaitForJsonFn;
  waitForClose: (timeoutMs?: number) => Promise<void>;
  closeAndWait: (code?: number, reason?: string) => Promise<void>;
}

const McpCallEnvelopeSchema = z.object({
  jsonrpc: z.string(),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  result: z
    .object({
      isError: z.boolean().optional(),
      content: z.array(
        z.object({
          type: z.string(),
          text: z.string().optional(),
        })
      ),
      structuredContent: z.unknown().optional(),
    })
    .optional(),
  error: z
    .object({
      code: z.number(),
      message: z.string(),
    })
    .optional(),
});

const ViewerBoardEventSchema = z
  .object({
    kind: z.string(),
    seq: z.number().optional(),
    eventLine: z.string().optional(),
    projectId: z.string().optional(),
    clientId: z.string().optional(),
    clientName: z.string().optional(),
    status: z.string().optional(),
    reason: z.string().nullable().optional(),
    activeJobCount: z.number().optional(),
    activeItemKeys: z.array(z.string()).optional(),
  })
  .passthrough();

const ErrorEnvelopeSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
  }),
});

const ReviewLeaseCountRowSchema = z.object({
  cnt: z.number(),
});

function parseWorkerMessages(socket: TrackedSocket): WorkerServerToClientMessage[] {
  return socket.messages.map((raw) => WorkerServerToClientMessageSchema.parse(JSON.parse(raw)));
}

function countReviewReady(socket: TrackedSocket, workItemId: string, reason?: string): number {
  return parseWorkerMessages(socket).filter(
    (m) =>
      m.kind === "review_ready" &&
      m.ticket.workItemId === workItemId &&
      (reason === undefined || m.reason === reason)
  ).length;
}

function postJson(path: string, token: string, body: unknown): Promise<Response> {
  return SELF.fetch(`https://example.com${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
}

async function assertReviewLeaseCount(
  stub: DurableObjectStub<ProjectCoordinatorDO>,
  workItemId: string,
  expectedCount: number
): Promise<void> {
  await runInDurableObject(stub, async (_instance, state) => {
    const row = state.storage.sql
      .exec("SELECT COUNT(*) AS cnt FROM review_leases WHERE work_item_id = ?", workItemId)
      .one();
    expect(ReviewLeaseCountRowSchema.parse(row).cnt).toBe(expectedCount);
  });
}

async function syncReviewSnapshot(
  socket: TrackedSocket
): Promise<Extract<WorkerServerToClientMessage, { kind: "review_snapshot" }>> {
  const startIndex = socket.messages.length;
  socket.ws.send(JSON.stringify({ kind: "sync_ready" }));
  return socket.waitForJson(
    WorkerServerToClientMessageSchema,
    (msg): msg is Extract<WorkerServerToClientMessage, { kind: "review_snapshot" }> =>
      msg.kind === "review_snapshot",
    "review_snapshot",
    3000,
    startIndex
  );
}

async function syncReadySnapshot(
  socket: TrackedSocket
): Promise<Extract<WorkerServerToClientMessage, { kind: "ready_snapshot" }>> {
  const startIndex = socket.messages.length;
  socket.ws.send(JSON.stringify({ kind: "sync_ready" }));
  return socket.waitForJson(
    WorkerServerToClientMessageSchema,
    (msg): msg is Extract<WorkerServerToClientMessage, { kind: "ready_snapshot" }> =>
      msg.kind === "ready_snapshot",
    "ready_snapshot",
    3000,
    startIndex
  );
}

function extractFirstSseFrame(rawText: string): unknown {
  const dataLines: string[] = [];
  for (const line of rawText.split(/\r?\n/)) {
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    } else if (line.trim() === "" && dataLines.length > 0) {
      break;
    }
  }
  if (dataLines.length === 0) {
    throw new Error(`No SSE frame in response: ${rawText}`);
  }
  return JSON.parse(dataLines.join("\n"));
}

async function callMcpDirect<T>(
  actor: AuthenticatedActor,
  toolName: string,
  args: Record<string, unknown>,
  outputSchema: z.ZodType<T>
): Promise<T> {
  const request = new Request("https://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: toolName,
        arguments: args,
      },
    }),
  });
  const response = await handleMcpRequest(request, env, actor);
  expect(response.status).toBe(200);
  const contentType = response.headers.get("Content-Type") ?? "";
  const rawText = await response.text();
  const payload = contentType.includes("text/event-stream")
    ? extractFirstSseFrame(rawText)
    : JSON.parse(rawText);
  const envelope = McpCallEnvelopeSchema.parse(payload);
  expect(envelope.error).toBeUndefined();
  expect(envelope.result?.isError).not.toBe(true);
  return outputSchema.parse(envelope.result?.structuredContent);
}

function trackWebSocket(ws: WebSocket, registry: TrackedSocket[]): TrackedSocket {
  const messages: string[] = [];
  let closed = ws.readyState === WebSocket.CLOSED;
  const messageWaiters: Array<() => void> = [];
  const closeWaiters: Array<() => void> = [];

  ws.addEventListener("message", (event) => {
    if (typeof event.data === "string") {
      messages.push(event.data);
      for (const notify of messageWaiters.splice(0, messageWaiters.length)) {
        notify();
      }
    }
  });

  ws.addEventListener("close", () => {
    closed = true;
    for (const notify of closeWaiters.splice(0, closeWaiters.length)) {
      notify();
    }
  });

  ws.accept();

  const waitForClose = async (timeoutMs = 2000): Promise<void> => {
    if (closed || ws.readyState === WebSocket.CLOSED) {
      return;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      closeWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  };

  const closeAndWait = async (code = 1000, reason = "done"): Promise<void> => {
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      const closing = waitForClose();
      ws.close(code, reason);
      await closing;
    }
  };

  const waitForJson = (async <T>(
    schema: z.ZodType<T>,
    predicate: (value: T) => boolean,
    label: string,
    timeoutMs = 3000,
    minIndex = 0
  ): Promise<T> => {
    const findMatch = (): T | null => {
      for (let i = minIndex; i < messages.length; i += 1) {
        const raw = messages[i];
        if (raw === undefined) {
          continue;
        }
        try {
          const decoded: unknown = JSON.parse(raw);
          const parsed = schema.safeParse(decoded);
          if (parsed.success && predicate(parsed.data)) {
            return parsed.data;
          }
        } catch {
          // Ignore non-JSON frames.
        }
      }
      return null;
    };

    const existing = findMatch();
    if (existing !== null) {
      return existing;
    }

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const remaining = Math.max(10, deadline - Date.now());
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, remaining);
        messageWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      const match = findMatch();
      if (match !== null) {
        return match;
      }
    }

    throw new Error(`Timed out waiting for '${label}'. Received frames: ${messages.join(" | ")}`);
  }) as WaitForJsonFn;

  const tracked: TrackedSocket = {
    ws,
    messages,
    waitForJson,
    waitForClose,
    closeAndWait,
  };
  registry.push(tracked);
  return tracked;
}

async function openTrackedWs(
  url: string,
  headers: Record<string, string>,
  registry: TrackedSocket[]
): Promise<TrackedSocket> {
  const response = await SELF.fetch(url, {
    headers: {
      Upgrade: "websocket",
      Connection: "Upgrade",
      ...headers,
    },
  });
  expect(response.status).toBe(101);
  const ws = response.webSocket;
  expect(ws).toBeDefined();
  if (!ws) {
    throw new Error(`Expected WebSocket in 101 response for ${url}`);
  }
  return trackWebSocket(ws, registry);
}

describe("Worker client WebSocket tracking and real-time ticket push", () => {
  beforeEach(async () => {
    await applyTestMigrations();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("enforces authentication, scopes, and handshake parameter validation on worker WS", async () => {
    const project = await seedProject({ key: "WRKAUTH" });
    const readOnlyActor = await seedActor({
      id: "read-only-worker",
      displayName: "Read Only",
      role: "triage_agent",
      scopes: ["tasks:read"],
    });
    const workerActor = await seedActor({
      id: "valid-worker-actor",
      displayName: "Valid Worker",
      role: "builder_agent",
      scopes: ["tasks:read", "tasks:claim"],
    });

    const badBearerRes = await SELF.fetch(`https://example.com/ws/projects/${project.id}/worker`, {
      headers: {
        Authorization: "Bearer invalid-token",
        Upgrade: "websocket",
        Connection: "Upgrade",
      },
    });
    expect(badBearerRes.status).toBe(401);

    const app = createApp();
    const ctx = createExecutionContext();
    const noCredsRes = await app.fetch(
      new Request(`https://example.com/ws/projects/${project.id}/worker`, {
        headers: {
          Upgrade: "websocket",
          Connection: "Upgrade",
        },
      }),
      { ...env, DEV_BYPASS_AUTH: "false" },
      ctx
    );
    await waitOnExecutionContext(ctx);
    expect(noCredsRes.status).toBe(401);

    const forbiddenRes = await SELF.fetch(`https://example.com/ws/projects/${project.id}/worker`, {
      headers: {
        Authorization: `Bearer ${readOnlyActor.token}`,
        Upgrade: "websocket",
        Connection: "Upgrade",
      },
    });
    expect(forbiddenRes.status).toBe(403);

    const invalidParamsRes = await SELF.fetch(
      `https://example.com/ws/projects/${project.id}/worker?maxConcurrency=99`,
      {
        headers: {
          Authorization: `Bearer ${workerActor.token}`,
          Upgrade: "websocket",
          Connection: "Upgrade",
        },
      }
    );
    expect(invalidParamsRes.status).toBe(400);
  });

  it("registers workers with pre-existing ready tickets, filters lanes, pushes live ready transitions, broadcasts status events, and handles reconnect/disconnect", async () => {
    const project = await seedProject({ key: "WRKLIVE" });
    const workerActor = await seedActor({
      id: "builder-daemon-actor",
      displayName: "Builder Daemon",
      role: "builder_agent",
      scopes: ["tasks:read", "tasks:claim", "tasks:write", "tasks:create"],
    });
    const reviewerActor = await seedActor({
      id: "reviewer-daemon-actor",
      displayName: "Reviewer Daemon",
      role: "reviewer_agent",
      scopes: ["tasks:read", "reviews:write"],
    });
    const humanActor = await seedActor({
      id: "human-operator",
      displayName: "Human Operator",
      role: "human",
      scopes: ["*"],
    });

    const stub = env.PROJECT_COORDINATOR.getByName(project.id);

    const preExistingBackend = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Pre-existing backend task",
      specMarkdown: "Initial ready task on backend lane",
      acceptanceCriteria: ["Works"],
      lane: "backend",
      labels: ["api"],
      priority: 1,
      budget: project.defaultBudget,
      trustBoundaryGlobs: project.trustBoundaryGlobs,
      createdBy: humanActor.actor.id,
    });

    const preExistingFrontend = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Pre-existing frontend task",
      specMarkdown: "Initial ready task on frontend lane",
      acceptanceCriteria: ["Renders"],
      lane: "frontend",
      priority: 2,
      budget: project.defaultBudget,
      trustBoundaryGlobs: project.trustBoundaryGlobs,
      createdBy: humanActor.actor.id,
    });

    const sockets: TrackedSocket[] = [];
    try {
      const viewer = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}`,
        { Authorization: `Bearer ${humanActor.token}` },
        sockets
      );

      const backendWorker = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}/worker?clientId=wrk-backend-1&name=Backend-Runner&hostname=mac-studio&lane=backend&runtime=claude&maxConcurrency=2&version=1.2.0`,
        { Authorization: `Bearer ${workerActor.token}` },
        sockets
      );

      const registeredMsg = await backendWorker.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "worker_registered" }> =>
          msg.kind === "worker_registered",
        "worker_registered"
      );
      expect(registeredMsg.projectId).toBe(project.id);
      expect(registeredMsg.clientId).toBe("wrk-backend-1");
      expect(registeredMsg.actorId).toBe(workerActor.actor.id);
      expect(registeredMsg.readyTickets.map((t) => t.workItemId)).toEqual([preExistingBackend.id]);

      await viewer.waitForJson(
        ViewerBoardEventSchema,
        (ev) => ev.kind === "worker_connected" && ev.clientId === "wrk-backend-1",
        "viewer worker_connected"
      );

      const workersRestRes = await SELF.fetch(
        `https://example.com/api/v1/projects/${project.id}/workers`,
        { headers: { Authorization: `Bearer ${humanActor.token}` } }
      );
      expect(workersRestRes.status).toBe(200);
      const workersRest = await parseJsonResponse(workersRestRes, WorkerClientsResponseSchema);
      expect(workersRest.projectId).toBe(project.id);
      expect(workersRest.connectedCount).toBe(1);
      expect(workersRest.idleCount).toBe(1);
      expect(workersRest.busyCount).toBe(0);
      expect(workersRest.drainingCount).toBe(0);
      expect(workersRest.workers[0]).toMatchObject({
        clientId: "wrk-backend-1",
        actorId: workerActor.actor.id,
        actorDisplayName: "Builder Daemon",
        clientName: "Backend-Runner",
        hostname: "mac-studio",
        lane: "backend",
        runtime: "claude",
        maxConcurrency: 2,
        status: "idle",
        connected: true,
        version: "1.2.0",
      });

      const mcpWorkers = await callMcpDirect(
        {
          id: humanActor.actor.id,
          displayName: "Human Operator",
          role: "human",
          scopes: ["*"],
          authSource: "bearer",
        },
        "list_connected_workers",
        { projectId: project.id },
        WorkerClientsResponseSchema
      );
      expect(mcpWorkers.connectedCount).toBe(1);
      expect(mcpWorkers.workers[0]?.clientId).toBe("wrk-backend-1");

      const frontendOnlyCreateRes = await SELF.fetch(
        `https://example.com/api/v1/projects/${project.id}/work-items`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${humanActor.token}`,
          },
          body: JSON.stringify({
            type: "chore",
            title: "Frontend only item",
            specMarkdown: "Should not reach backend worker",
            acceptanceCriteria: ["Works"],
            lane: "frontend",
          }),
        }
      );
      expect(frontendOnlyCreateRes.status).toBe(201);

      const backendCreateRes = await SELF.fetch(
        `https://example.com/api/v1/projects/${project.id}/work-items`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${humanActor.token}`,
          },
          body: JSON.stringify({
            type: "bug",
            title: "Backend live bug",
            specMarkdown: "Should push immediately to backend worker",
            acceptanceCriteria: ["Works"],
            lane: "backend",
            priority: 0,
          }),
        }
      );
      expect(backendCreateRes.status).toBe(201);
      const { workItem: backendLiveBug } = await parseJsonResponse(
        backendCreateRes,
        z.object({ workItem: z.object({ id: z.string(), itemKey: z.string() }) })
      );

      const pushedNewTicket = await backendWorker.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "ticket_ready" }> =>
          msg.kind === "ticket_ready" && msg.ticket.workItemId === backendLiveBug.id,
        "ticket_ready work_item_created"
      );
      expect(pushedNewTicket.reason).toBe("work_item_created");
      expect(pushedNewTicket.ticket.lane).toBe("backend");

      const blockedRes = await SELF.fetch(
        `https://example.com/api/v1/projects/${project.id}/work-items`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${humanActor.token}`,
          },
          body: JSON.stringify({
            type: "feature",
            title: "Blocked backend item",
            specMarkdown: "Blocked until dependency removed",
            acceptanceCriteria: ["Works"],
            lane: "backend",
            blockerIds: [preExistingFrontend.id],
          }),
        }
      );
      expect(blockedRes.status).toBe(201);
      const { workItem: blockedItem } = await parseJsonResponse(
        blockedRes,
        z.object({ workItem: z.object({ id: z.string(), status: z.string() }) })
      );
      expect(blockedItem.status).toBe("blocked");

      const removeDepRes = await SELF.fetch(
        `https://example.com/api/v1/work-items/${blockedItem.id}/dependencies/${preExistingFrontend.id}`,
        {
          method: "DELETE",
          headers: { Authorization: `Bearer ${humanActor.token}` },
        }
      );
      expect(removeDepRes.status).toBe(200);

      const unlockedTicket = await backendWorker.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "ticket_ready" }> =>
          msg.kind === "ticket_ready" && msg.ticket.workItemId === blockedItem.id,
        "ticket_ready dependency_removed"
      );
      expect(unlockedTicket.reason).toBe("dependency_removed");

      const claimRes = await SELF.fetch(
        `https://example.com/api/v1/work-items/${preExistingBackend.id}/claim`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${workerActor.token}` },
        }
      );
      expect(claimRes.status).toBe(200);
      const { fencingToken } = await parseJsonResponse(
        claimRes,
        z.object({ fencingToken: z.number() })
      );

      backendWorker.ws.send(
        JSON.stringify({
          kind: "worker_status",
          status: "busy",
          activeJobs: [
            {
              runId: "run-1",
              workItemId: preExistingBackend.id,
              itemKey: preExistingBackend.itemKey,
              startedAt: new Date().toISOString(),
              fencingToken,
              pid: 4242,
              branch: `feat/${preExistingBackend.itemKey.toLowerCase()}`,
            },
          ],
        })
      );

      const busyEvent = await viewer.waitForJson(
        ViewerBoardEventSchema,
        (ev) =>
          ev.kind === "worker_status_updated" &&
          ev.clientId === "wrk-backend-1" &&
          ev.status === "busy",
        "viewer worker_status_updated busy"
      );
      expect(busyEvent.activeJobCount).toBe(1);
      expect(busyEvent.activeItemKeys).toEqual([preExistingBackend.itemKey]);

      const submitRes = await SELF.fetch(
        `https://example.com/api/v1/work-items/${preExistingBackend.id}/submit-review`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${workerActor.token}`,
          },
          body: JSON.stringify({
            fencingToken,
            summary: "Implemented feature",
            filesChanged: ["src/api/routes.ts"],
          }),
        }
      );
      expect(submitRes.status).toBe(200);

      const backendVerdictLeaseRes = await SELF.fetch(
        `https://example.com/api/v1/work-items/${preExistingBackend.id}/claim-review`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${reviewerActor.token}`,
          },
          body: JSON.stringify({
            focus: "code",
            reviewedSha: "deadbeef1234",
          }),
        }
      );
      expect(backendVerdictLeaseRes.status).toBe(200);
      const backendVerdictLease = await parseJsonResponse(
        backendVerdictLeaseRes,
        ClaimReviewResponseSchema
      );

      const verdictRes = await SELF.fetch(
        `https://example.com/api/v1/work-items/${preExistingBackend.id}/review-verdicts`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${reviewerActor.token}`,
          },
          body: JSON.stringify({
            verdict: "block",
            reviewedSha: "deadbeef1234",
            summary: "Needs error handling",
            reviewLeaseId: backendVerdictLease.leaseId,
          }),
        }
      );
      expect(verdictRes.status).toBe(201);

      const changesReqTicket = await backendWorker.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "ticket_ready" }> =>
          msg.kind === "ticket_ready" &&
          msg.ticket.workItemId === preExistingBackend.id &&
          msg.ticket.status === "changes_requested",
        "ticket_ready changes_requested"
      );
      expect(changesReqTicket.reason).toBe("changes_requested");

      backendWorker.ws.send(
        JSON.stringify({
          kind: "heartbeat",
          status: "idle",
          activeJobs: [],
          completedCount: 1,
          failedCount: 0,
        })
      );

      const pongMsg = await backendWorker.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "pong" }> =>
          msg.kind === "pong" && msg.clientId === "wrk-backend-1",
        "worker pong"
      );
      expect(pongMsg.clientId).toBe("wrk-backend-1");

      const idleEvent = await viewer.waitForJson(
        ViewerBoardEventSchema,
        (ev) =>
          ev.kind === "worker_status_updated" &&
          ev.clientId === "wrk-backend-1" &&
          ev.status === "idle",
        "viewer worker_status_updated idle"
      );
      expect(idleEvent.activeJobCount).toBe(0);

      const workersAfterHbRes = await SELF.fetch(
        `https://example.com/api/v1/projects/${project.id}/workers`,
        { headers: { Authorization: `Bearer ${humanActor.token}` } }
      );
      const workersAfterHb = await parseJsonResponse(
        workersAfterHbRes,
        WorkerClientsResponseSchema
      );
      expect(workersAfterHb.idleCount).toBe(1);
      expect(workersAfterHb.busyCount).toBe(0);
      expect(workersAfterHb.workers[0]?.completedCount).toBe(1);

      backendWorker.ws.send(JSON.stringify({ kind: "sync_ready" }));
      const snapshotMsg = await backendWorker.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "ready_snapshot" }> =>
          msg.kind === "ready_snapshot",
        "worker ready_snapshot"
      );
      expect(snapshotMsg.readyTickets.every((t) => t.lane === "backend")).toBe(true);
      expect(snapshotMsg.readyTickets.some((t) => t.workItemId === preExistingFrontend.id)).toBe(
        false
      );

      backendWorker.ws.send("{not-valid-json");
      const errMsg = await backendWorker.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "error" }> =>
          msg.kind === "error",
        "worker error"
      );
      expect(errMsg.code).toBe("BAD_REQUEST");

      const reconnectedWorker = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}/worker?clientId=wrk-backend-1&name=Backend-Runner&hostname=mac-studio&lane=backend&runtime=claude&maxConcurrency=2`,
        { Authorization: `Bearer ${workerActor.token}` },
        sockets
      );

      await reconnectedWorker.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "worker_registered" }> =>
          msg.kind === "worker_registered",
        "reconnected worker_registered"
      );
      await backendWorker.waitForClose();

      const workersAfterReconnectRes = await SELF.fetch(
        `https://example.com/api/v1/projects/${project.id}/workers`,
        { headers: { Authorization: `Bearer ${humanActor.token}` } }
      );
      const workersAfterReconnect = await parseJsonResponse(
        workersAfterReconnectRes,
        WorkerClientsResponseSchema
      );
      expect(workersAfterReconnect.connectedCount).toBe(1);
      expect(workersAfterReconnect.workers[0]?.connected).toBe(true);

      const parsedViewerEvents = viewer.messages.map((raw) =>
        ViewerBoardEventSchema.parse(JSON.parse(raw))
      );
      expect(parsedViewerEvents.some((ev) => ev.kind === "worker_disconnected")).toBe(false);
      expect(parsedViewerEvents.some((ev) => ev.kind === "ticket_ready")).toBe(false);

      const workerFrames = backendWorker.messages
        .concat(reconnectedWorker.messages)
        .map((raw) => WorkerServerToClientMessageSchema.parse(JSON.parse(raw)));
      expect(
        workerFrames.some(
          (frame) => frame.kind === "ticket_ready" && frame.ticket.lane === "frontend"
        )
      ).toBe(false);

      await reconnectedWorker.closeAndWait(1000, "graceful_shutdown");

      const disconnectedEvent = await viewer.waitForJson(
        ViewerBoardEventSchema,
        (ev) => ev.kind === "worker_disconnected" && ev.clientId === "wrk-backend-1",
        "viewer worker_disconnected"
      );
      expect(disconnectedEvent.reason).toBe("graceful_shutdown");

      const activeOnlyRes = await SELF.fetch(
        `https://example.com/api/v1/projects/${project.id}/workers`,
        { headers: { Authorization: `Bearer ${humanActor.token}` } }
      );
      const activeOnly = await parseJsonResponse(activeOnlyRes, WorkerClientsResponseSchema);
      expect(activeOnly.connectedCount).toBe(0);
      expect(activeOnly.workers).toHaveLength(0);

      const withDisconnectedRes = await SELF.fetch(
        `https://example.com/api/v1/projects/${project.id}/workers?includeDisconnected=true`,
        { headers: { Authorization: `Bearer ${humanActor.token}` } }
      );
      const withDisconnected = await parseJsonResponse(
        withDisconnectedRes,
        WorkerClientsResponseSchema
      );
      expect(withDisconnected.connectedCount).toBe(0);
      expect(withDisconnected.workers).toHaveLength(1);
      expect(withDisconnected.workers[0]).toMatchObject({
        clientId: "wrk-backend-1",
        status: "disconnected",
        connected: false,
      });
      expect(withDisconnected.workers[0]?.disconnectedAt).not.toBeNull();

      const mcpWithDisconnected = await callMcpDirect(
        {
          id: humanActor.actor.id,
          displayName: "Human Operator",
          role: "human",
          scopes: ["*"],
          authSource: "bearer",
        },
        "list_connected_workers",
        { projectId: project.id, includeDisconnected: true },
        WorkerClientsResponseSchema
      );
      expect(mcpWithDisconnected.workers).toHaveLength(1);
      expect(mcpWithDisconnected.workers[0]?.connected).toBe(false);
    } finally {
      for (const s of sockets) {
        await s.closeAndWait(1000, "test_cleanup");
      }
      await stub.listWorkerClients({ projectId: project.id });
    }
  });

  it("expires timed-out worker heartbeats via DO alarm and marks them disconnected", async () => {
    const project = await seedProject({ key: "WRKTOUT" });
    const workerActor = await seedActor({
      id: "timeout-worker-actor",
      displayName: "Timeout Worker",
      role: "builder_agent",
      scopes: ["tasks:read", "tasks:claim"],
    });
    const humanActor = await seedActor({
      id: "timeout-human-actor",
      displayName: "Timeout Human",
      role: "human",
      scopes: ["*"],
    });

    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const sockets: TrackedSocket[] = [];
    try {
      const viewer = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}`,
        { Authorization: `Bearer ${humanActor.token}` },
        sockets
      );
      const worker = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}/worker?clientId=wrk-timeout-1&name=TimeoutRunner&runtime=codex`,
        { Authorization: `Bearer ${workerActor.token}` },
        sockets
      );

      await worker.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "worker_registered" }> =>
          msg.kind === "worker_registered",
        "worker_registered"
      );

      await runInDurableObject(stub, async (_instance, state) => {
        state.storage.sql.exec(
          "UPDATE worker_clients SET last_heartbeat_ms = ? WHERE client_id = ?",
          Date.now() - WORKER_HEARTBEAT_TIMEOUT_MS - 1000,
          "wrk-timeout-1"
        );
      });

      const alarmRan = await runDurableObjectAlarm(stub);
      expect(alarmRan).toBe(true);

      await worker.waitForClose();
      const timeoutEvent = await viewer.waitForJson(
        ViewerBoardEventSchema,
        (ev) => ev.kind === "worker_disconnected" && ev.clientId === "wrk-timeout-1",
        "viewer heartbeat_timeout"
      );
      expect(timeoutEvent.reason).toBe("heartbeat_timeout");

      const workersRes = await SELF.fetch(
        `https://example.com/api/v1/projects/${project.id}/workers?includeDisconnected=true`,
        { headers: { Authorization: `Bearer ${humanActor.token}` } }
      );
      const workersBody = await parseJsonResponse(workersRes, WorkerClientsResponseSchema);
      expect(workersBody.connectedCount).toBe(0);
      expect(workersBody.workers[0]?.status).toBe("disconnected");
    } finally {
      for (const s of sockets) {
        await s.closeAndWait(1000, "test_cleanup");
      }
      await stub.listWorkerClients({ projectId: project.id });
    }
  });
});

describe("Reviewer WebSocket tracking, review leases, and verdict deduplication", () => {
  beforeEach(async () => {
    await applyTestMigrations();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("enforces role, scope, and handshake parameter validation for reviewer and builder WS", async () => {
    const project = await seedProject({ key: "REVAUTH" });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);

    const builderWithoutReviewScope = await seedActor({
      id: "builder-no-review-scope",
      displayName: "Builder Only",
      role: "builder_agent",
      scopes: ["tasks:read", "tasks:claim"],
    });
    const readOnlyActor = await seedActor({
      id: "read-only-reviewer-check",
      displayName: "Read Only",
      role: "triage_agent",
      scopes: ["tasks:read"],
    });
    const reviewerActor = await seedActor({
      id: "valid-reviewer-actor",
      displayName: "Valid Reviewer",
      role: "reviewer_agent",
      scopes: ["tasks:read", "reviews:write"],
    });

    const sockets: TrackedSocket[] = [];
    try {
      const invalidRoleRes = await SELF.fetch(
        `https://example.com/ws/projects/${project.id}/worker?role=invalid`,
        {
          headers: {
            Authorization: `Bearer ${reviewerActor.token}`,
            Upgrade: "websocket",
            Connection: "Upgrade",
          },
        }
      );
      expect(invalidRoleRes.status).toBe(400);

      const builderAsReviewerRes = await SELF.fetch(
        `https://example.com/ws/projects/${project.id}/worker?role=reviewer`,
        {
          headers: {
            Authorization: `Bearer ${builderWithoutReviewScope.token}`,
            Upgrade: "websocket",
            Connection: "Upgrade",
          },
        }
      );
      expect(builderAsReviewerRes.status).toBe(403);

      const readOnlyAsReviewerRes = await SELF.fetch(
        `https://example.com/ws/projects/${project.id}/worker?role=reviewer`,
        {
          headers: {
            Authorization: `Bearer ${readOnlyActor.token}`,
            Upgrade: "websocket",
            Connection: "Upgrade",
          },
        }
      );
      expect(readOnlyAsReviewerRes.status).toBe(403);

      const reviewerAsBuilderRes = await SELF.fetch(
        `https://example.com/ws/projects/${project.id}/worker?role=builder`,
        {
          headers: {
            Authorization: `Bearer ${reviewerActor.token}`,
            Upgrade: "websocket",
            Connection: "Upgrade",
          },
        }
      );
      expect(reviewerAsBuilderRes.status).toBe(403);

      const invalidAdvisoryRes = await SELF.fetch(
        `https://example.com/ws/projects/${project.id}/worker?role=reviewer&isAdvisory=maybe`,
        {
          headers: {
            Authorization: `Bearer ${reviewerActor.token}`,
            Upgrade: "websocket",
            Connection: "Upgrade",
          },
        }
      );
      expect(invalidAdvisoryRes.status).toBe(400);

      const validReviewerWs = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}/worker?clientId=wrk-rev-auth&role=reviewer&reviewFocus=security&isAdvisory=true`,
        { Authorization: `Bearer ${reviewerActor.token}` },
        sockets
      );
      const registered = await validReviewerWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "worker_registered" }> =>
          msg.kind === "worker_registered",
        "reviewer worker_registered"
      );
      expect(registered.role).toBe("reviewer");
      expect(registered.reviewFocus).toBe("security");
      expect(registered.readyTickets).toEqual([]);
      expect(registered.reviewTickets).toEqual([]);
    } finally {
      for (const s of sockets) {
        await s.closeAndWait(1000, "test_cleanup");
      }
      await stub.listWorkerClients({ projectId: project.id });
    }
  });

  it("registers reviewer snapshots, isolates builder/reviewer traffic, pushes live review_ready across all transitions, and exposes role metadata", async () => {
    const project = await seedProject({
      key: "REVPUSH",
      trustBoundaryGlobs: ["src/auth/**"],
    });
    const repo = await addProjectRepository(env.DB, project.id, {
      owner: "acme",
      repo: "review-repo",
      installationId: 101,
    });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);

    const builderActor = await seedActor({
      id: "revpush-builder",
      displayName: "Builder One",
      role: "builder_agent",
      scopes: ["tasks:read", "tasks:claim", "tasks:write", "tasks:create"],
    });
    const reviewerActor = await seedActor({
      id: "revpush-reviewer",
      displayName: "Reviewer One",
      role: "reviewer_agent",
      scopes: ["tasks:read", "reviews:write"],
    });
    const humanActor = await seedActor({
      id: "revpush-human",
      displayName: "Human Operator",
      role: "human",
      scopes: ["*"],
    });

    const prInReview = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "PR in review snapshot",
      specMarkdown: "Has PR headSha",
      acceptanceCriteria: ["Passes"],
      targetRepoId: repo.id,
      lane: "backend",
      priority: 1,
      budget: project.defaultBudget,
      trustBoundaryGlobs: project.trustBoundaryGlobs,
      createdBy: humanActor.actor.id,
    });
    const prLease = await stub.claimTask({
      workItemId: prInReview.id,
      actorId: builderActor.actor.id,
    });
    await stub.submitForReview({
      workItemId: prInReview.id,
      actorId: builderActor.actor.id,
      fencingToken: prLease.fencingToken,
      summary: "PR ready",
      filesChanged: ["src/index.ts"],
      pullRequest: {
        repoId: repo.id,
        prNumber: 1,
        prUrl: "https://github.com/acme/review-repo/pull/1",
        branchName: "feat/rev-1",
        headSha: "prsha1111",
        ciStatus: "success",
      },
    });

    const cpInReview = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Checkpoint fallback snapshot",
      specMarkdown: "Has checkpoint gitHeadSha only",
      acceptanceCriteria: ["Passes"],
      lane: "backend",
      priority: 2,
      budget: project.defaultBudget,
      trustBoundaryGlobs: project.trustBoundaryGlobs,
      createdBy: humanActor.actor.id,
    });
    const cpLease = await stub.claimTask({
      workItemId: cpInReview.id,
      actorId: builderActor.actor.id,
    });
    await stub.saveCheckpoint({
      workItemId: cpInReview.id,
      actorId: builderActor.actor.id,
      fencingToken: cpLease.fencingToken,
      summary: "Checkpoint sha",
      nextStep: "Submit for review",
      gitBranch: "feat/rev-2",
      gitHeadSha: "cpsha2222",
    });
    await stub.submitForReview({
      workItemId: cpInReview.id,
      actorId: builderActor.actor.id,
      fencingToken: cpLease.fencingToken,
      summary: "Checkpoint only review",
      filesChanged: ["src/service.ts"],
    });

    const gateItem = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Trust boundary gated item",
      specMarkdown: "Awaiting human approval initially",
      acceptanceCriteria: ["Approved"],
      targetRepoId: repo.id,
      lane: "backend",
      budget: project.defaultBudget,
      trustBoundaryGlobs: project.trustBoundaryGlobs,
      createdBy: humanActor.actor.id,
    });
    const gateLease = await stub.claimTask({
      workItemId: gateItem.id,
      actorId: builderActor.actor.id,
    });
    const gateSubmit = await stub.submitForReview({
      workItemId: gateItem.id,
      actorId: builderActor.actor.id,
      fencingToken: gateLease.fencingToken,
      summary: "Touches auth",
      filesChanged: ["src/auth/session.ts"],
      pullRequest: {
        repoId: repo.id,
        prNumber: 3,
        prUrl: "https://github.com/acme/review-repo/pull/3",
        branchName: "feat/rev-3",
        headSha: "gatesha3333",
        ciStatus: "success",
      },
    });
    expect(gateSubmit.status).toBe("awaiting_human_approval");
    expect(gateSubmit.approvalGateId).toBeTruthy();

    const noShaInReview = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "chore",
      title: "In review without headSha",
      specMarkdown: "No PR and no checkpoint SHA",
      acceptanceCriteria: ["Excluded"],
      lane: "backend",
      budget: project.defaultBudget,
      trustBoundaryGlobs: project.trustBoundaryGlobs,
      createdBy: humanActor.actor.id,
    });
    const noShaLease = await stub.claimTask({
      workItemId: noShaInReview.id,
      actorId: builderActor.actor.id,
    });
    await stub.submitForReview({
      workItemId: noShaInReview.id,
      actorId: builderActor.actor.id,
      fencingToken: noShaLease.fencingToken,
      summary: "No SHA",
      filesChanged: ["README.md"],
    });

    const readyItem = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "bug",
      title: "Ready task for builder only",
      specMarkdown: "Should only notify builders",
      acceptanceCriteria: ["Done"],
      lane: "backend",
      budget: project.defaultBudget,
      trustBoundaryGlobs: project.trustBoundaryGlobs,
      createdBy: humanActor.actor.id,
    });

    const sockets: TrackedSocket[] = [];
    try {
      const builderWs = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}/worker?clientId=wrk-bld-push&name=BuilderPush&role=builder&lane=backend&runtime=claude`,
        { Authorization: `Bearer ${builderActor.token}` },
        sockets
      );
      const codeReviewerWs = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}/worker?clientId=wrk-rev-code&name=CodeReviewer&role=reviewer&reviewFocus=code&runtime=claude`,
        { Authorization: `Bearer ${reviewerActor.token}` },
        sockets
      );
      const secReviewerWs = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}/worker?clientId=wrk-rev-sec&name=SecReviewer&role=reviewer&reviewFocus=security&isAdvisory=true&runtime=codex`,
        { Authorization: `Bearer ${reviewerActor.token}` },
        sockets
      );

      const builderReg = await builderWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "worker_registered" }> =>
          msg.kind === "worker_registered",
        "builder worker_registered"
      );
      expect(builderReg.role).toBe("builder");
      expect(builderReg.reviewFocus).toBeNull();
      expect(builderReg.readyTickets.map((t) => t.workItemId)).toEqual([readyItem.id]);
      expect(builderReg.reviewTickets).toEqual([]);

      const codeReg = await codeReviewerWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "worker_registered" }> =>
          msg.kind === "worker_registered",
        "code reviewer worker_registered"
      );
      expect(codeReg.role).toBe("reviewer");
      expect(codeReg.reviewFocus).toBe("code");
      expect(codeReg.readyTickets).toEqual([]);
      expect(codeReg.reviewTickets.map((t) => [t.workItemId, t.headSha])).toEqual([
        [prInReview.id, "prsha1111"],
        [cpInReview.id, "cpsha2222"],
      ]);
      expect(codeReg.reviewTickets.some((t) => t.workItemId === gateItem.id)).toBe(false);
      expect(codeReg.reviewTickets.some((t) => t.workItemId === noShaInReview.id)).toBe(false);

      await secReviewerWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "worker_registered" }> =>
          msg.kind === "worker_registered",
        "sec reviewer worker_registered"
      );

      const workersRestRes = await SELF.fetch(
        `https://example.com/api/v1/projects/${project.id}/workers`,
        { headers: { Authorization: `Bearer ${humanActor.token}` } }
      );
      expect(workersRestRes.status).toBe(200);
      const workersRest = await parseJsonResponse(workersRestRes, WorkerClientsResponseSchema);
      expect(workersRest.connectedCount).toBe(3);
      const byClientId = new Map(workersRest.workers.map((w) => [w.clientId, w]));
      expect(byClientId.get("wrk-bld-push")).toMatchObject({
        role: "builder",
        reviewFocus: null,
        isAdvisory: false,
      });
      expect(byClientId.get("wrk-rev-code")).toMatchObject({
        role: "reviewer",
        reviewFocus: "code",
        isAdvisory: false,
      });
      expect(byClientId.get("wrk-rev-sec")).toMatchObject({
        role: "reviewer",
        reviewFocus: "security",
        isAdvisory: true,
      });

      const mcpWorkers = await callMcpDirect(
        {
          id: humanActor.actor.id,
          displayName: humanActor.actor.displayName,
          role: "human",
          scopes: ["*"],
          authSource: "bearer",
        },
        "list_connected_workers",
        { projectId: project.id },
        WorkerClientsResponseSchema
      );
      const mcpByClientId = new Map(mcpWorkers.workers.map((w) => [w.clientId, w]));
      expect(mcpByClientId.get("wrk-bld-push")).toMatchObject({
        role: "builder",
        reviewFocus: null,
        isAdvisory: false,
      });
      expect(mcpByClientId.get("wrk-rev-code")).toMatchObject({
        role: "reviewer",
        reviewFocus: "code",
        isAdvisory: false,
      });
      expect(mcpByClientId.get("wrk-rev-sec")).toMatchObject({
        role: "reviewer",
        reviewFocus: "security",
        isAdvisory: true,
      });

      const newReadyCreateRes = await postJson(
        `/api/v1/projects/${project.id}/work-items`,
        humanActor.token,
        {
          type: "chore",
          title: "Builder-only live task",
          specMarkdown: "Should push ticket_ready only to builder",
          acceptanceCriteria: ["Works"],
          lane: "backend",
        }
      );
      expect(newReadyCreateRes.status).toBe(201);
      const { workItem: builderOnlyLive } = await parseJsonResponse(
        newReadyCreateRes,
        z.object({ workItem: z.object({ id: z.string() }) })
      );
      await builderWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "ticket_ready" }> =>
          msg.kind === "ticket_ready" && msg.ticket.workItemId === builderOnlyLive.id,
        "builder ticket_ready"
      );

      const submitTarget = await stub.registerWorkItem({
        projectId: project.id,
        projectKey: project.key,
        type: "feature",
        title: "Submit transition item",
        specMarkdown: "Enters in_review via submitForReview",
        acceptanceCriteria: ["OK"],
        targetRepoId: repo.id,
        lane: "backend",
        budget: project.defaultBudget,
        trustBoundaryGlobs: project.trustBoundaryGlobs,
        createdBy: humanActor.actor.id,
      });
      const submitLease = await stub.claimTask({
        workItemId: submitTarget.id,
        actorId: builderActor.actor.id,
      });
      const submitRes = await postJson(
        `/api/v1/work-items/${submitTarget.id}/submit-review`,
        builderActor.token,
        {
          fencingToken: submitLease.fencingToken,
          summary: "Submitted cleanly",
          filesChanged: ["src/clean.ts"],
          pullRequest: {
            repoId: repo.id,
            prNumber: 11,
            prUrl: "https://github.com/acme/review-repo/pull/11",
            branchName: "feat/rev-11",
            headSha: "submitsha11",
            ciStatus: "success",
          },
        }
      );
      expect(submitRes.status).toBe(200);

      const submitPushCode = await codeReviewerWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "review_ready" }> =>
          msg.kind === "review_ready" && msg.ticket.workItemId === submitTarget.id,
        "review_ready submitted_for_review"
      );
      expect(submitPushCode.reason).toBe("submitted_for_review");
      expect(submitPushCode.ticket.headSha).toBe("submitsha11");
      expect(submitPushCode.ticket.focus).toBe("code");

      const decideRes = await postJson(
        `/api/v1/approval-gates/${gateSubmit.approvalGateId}/decide`,
        humanActor.token,
        {
          decision: "approved",
          decisionNote: "Trust boundary verified",
        }
      );
      expect(decideRes.status).toBe(200);

      const gatePush = await codeReviewerWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "review_ready" }> =>
          msg.kind === "review_ready" && msg.ticket.workItemId === gateItem.id,
        "review_ready approval_approved"
      );
      expect(gatePush.reason).toBe("approval_approved");
      expect(gatePush.ticket.headSha).toBe("gatesha3333");

      const updateTarget = await stub.registerWorkItem({
        projectId: project.id,
        projectKey: project.key,
        type: "feature",
        title: "Update status transition item",
        specMarkdown: "Enters in_review via PATCH work-items",
        acceptanceCriteria: ["OK"],
        lane: "backend",
        budget: project.defaultBudget,
        trustBoundaryGlobs: project.trustBoundaryGlobs,
        createdBy: humanActor.actor.id,
      });
      const updateLease = await stub.claimTask({
        workItemId: updateTarget.id,
        actorId: builderActor.actor.id,
      });
      await stub.saveCheckpoint({
        workItemId: updateTarget.id,
        actorId: builderActor.actor.id,
        fencingToken: updateLease.fencingToken,
        summary: "Saved sha before external pause",
        nextStep: "Wait for CI",
        gitBranch: "feat/rev-update",
        gitHeadSha: "updatesha44",
      });
      await stub.pauseForExternal({
        workItemId: updateTarget.id,
        actorId: builderActor.actor.id,
        fencingToken: updateLease.fencingToken,
        externalRef: "ci-run-44",
        checkCommand: "echo ok",
        remainingWork: "Resume into review",
        gitHeadSha: "updatesha44",
      });
      const patchRes = await SELF.fetch(`https://example.com/api/v1/work-items/${updateTarget.id}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${humanActor.token}`,
        },
        body: JSON.stringify({ status: "in_review" }),
      });
      expect(patchRes.status).toBe(200);

      const updatePush = await codeReviewerWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "review_ready" }> =>
          msg.kind === "review_ready" && msg.ticket.workItemId === updateTarget.id,
        "review_ready work_item_updated"
      );
      expect(updatePush.reason).toBe("work_item_updated");
      expect(updatePush.ticket.headSha).toBe("updatesha44");

      await upsertProjectVcsSettings(env, project.id, {
        provider: "github",
        enabled: true,
      });
      const passOldClaimRes = await postJson(
        `/api/v1/work-items/${prInReview.id}/claim-review`,
        reviewerActor.token,
        {
          focus: "code",
          reviewedSha: "prsha1111",
        }
      );
      expect(passOldClaimRes.status).toBe(200);
      const passOldLease = await parseJsonResponse(passOldClaimRes, ClaimReviewResponseSchema);

      const passOldRes = await postJson(
        `/api/v1/work-items/${prInReview.id}/review-verdicts`,
        reviewerActor.token,
        {
          focus: "code",
          verdict: "pass",
          reviewedSha: "prsha1111",
          summary: "First commit approved",
          reviewLeaseId: passOldLease.leaseId,
        }
      );
      expect(passOldRes.status).toBe(201);

      const syncReconcile = await reconcileVcsEvent(env, {
        kind: "pull_request_event",
        projectId: project.id,
        provider: "github",
        deliveryId: "deliv-sync-pr-1",
        installationId: 101,
        owner: "acme",
        repo: "review-repo",
        prNumber: 1,
        action: "synchronize",
        merged: false,
        headSha: "prsha9999",
        branchName: "feat/rev-1",
        prUrl: "https://github.com/acme/review-repo/pull/1",
        prState: "open",
        prBody: `Work-Item: ${prInReview.itemKey}`,
      });
      expect(syncReconcile.handled).toBe(true);

      const syncPush = await codeReviewerWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "review_ready" }> =>
          msg.kind === "review_ready" &&
          msg.ticket.workItemId === prInReview.id &&
          msg.ticket.headSha === "prsha9999",
        "review_ready pr_synchronize"
      );
      expect(syncPush.reason).toBe("pr_synchronize");
      expect(syncPush.ticket.lastReviewedSha).toBe("prsha1111");

      // Sync barriers flush any queued server frames before asserting message isolation.
      await Promise.all([
        syncReadySnapshot(builderWs),
        syncReviewSnapshot(codeReviewerWs),
        syncReviewSnapshot(secReviewerWs),
      ]);

      const builderFrames = parseWorkerMessages(builderWs);
      expect(
        builderFrames.some((f) => f.kind === "review_ready" || f.kind === "review_snapshot")
      ).toBe(false);

      for (const revFrames of [parseWorkerMessages(codeReviewerWs), parseWorkerMessages(secReviewerWs)]) {
        expect(
          revFrames.some((f) => f.kind === "ticket_ready" || f.kind === "ready_snapshot")
        ).toBe(false);
      }
    } finally {
      for (const s of sockets) {
        await s.closeAndWait(1000, "test_cleanup");
      }
      await stub.listWorkerClients({ projectId: project.id });
    }
  });

  it("manages review lease lifecycle, multi-focus isolation, verdict deduplication, and error retry cap", async () => {
    const project = await seedProject({
      key: "REVLEASE",
      defaultBudget: {
        maxAttempts: 5,
        maxFixRounds: 3,
        maxAgentTurns: 50,
        maxCostUsd: 10,
      },
    });
    const repo = await addProjectRepository(env.DB, project.id, {
      owner: "acme",
      repo: "lease-repo",
      installationId: 202,
    });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);

    const builderActor = await seedActor({
      id: "revlease-builder",
      displayName: "Lease Builder",
      role: "builder_agent",
      scopes: ["tasks:read", "tasks:claim", "tasks:write", "reviews:write"],
    });
    const codeReviewerActor = await seedActor({
      id: "revlease-code-reviewer",
      displayName: "Code Reviewer",
      role: "reviewer_agent",
      scopes: ["tasks:read", "reviews:write"],
    });
    const secReviewerActor = await seedActor({
      id: "revlease-sec-reviewer",
      displayName: "Security Reviewer",
      role: "reviewer_agent",
      scopes: ["tasks:read", "reviews:write"],
    });
    const humanActor = await seedActor({
      id: "revlease-human",
      displayName: "Human Operator",
      role: "human",
      scopes: ["*"],
    });

    const createSubmittedItem = async (
      title: string,
      prNumber: number,
      headSha: string
    ) => {
      const item = await stub.registerWorkItem({
        projectId: project.id,
        projectKey: project.key,
        type: "feature",
        title,
        specMarkdown: `Review target for ${headSha}`,
        acceptanceCriteria: ["Passes"],
        targetRepoId: repo.id,
        budget: project.defaultBudget,
        trustBoundaryGlobs: [],
        createdBy: humanActor.actor.id,
      });
      const lease = await stub.claimTask({
        workItemId: item.id,
        actorId: builderActor.actor.id,
      });
      await stub.submitForReview({
        workItemId: item.id,
        actorId: builderActor.actor.id,
        fencingToken: lease.fencingToken,
        summary: `Submitted ${headSha}`,
        filesChanged: ["src/app.ts"],
        pullRequest: {
          repoId: repo.id,
          prNumber,
          prUrl: `https://github.com/acme/lease-repo/pull/${prNumber}`,
          branchName: `feat/pr-${prNumber}`,
          headSha,
          ciStatus: "success",
        },
      });
      return item;
    };

    const itemLease = await createSubmittedItem("Lease lifecycle item", 1, "sha-lease-1");
    const itemMulti = await createSubmittedItem("Multi-focus item", 2, "sha-multi-1");
    const itemPass = await createSubmittedItem("Pass dedup item", 3, "sha-pass-1");
    const itemBlock = await createSubmittedItem("Block dedup item", 4, "sha-block-1");
    const itemError = await createSubmittedItem("Error retry item", 5, "sha-err-1");

    const sockets: TrackedSocket[] = [];
    try {
      const builderWs = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}/worker?clientId=wrk-lease-bld&role=builder`,
        { Authorization: `Bearer ${builderActor.token}` },
        sockets
      );
      const codeReviewerWs = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}/worker?clientId=wrk-lease-code&role=reviewer&reviewFocus=code`,
        { Authorization: `Bearer ${codeReviewerActor.token}` },
        sockets
      );
      const secReviewerWs = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}/worker?clientId=wrk-lease-sec&role=reviewer&reviewFocus=security&isAdvisory=true`,
        { Authorization: `Bearer ${secReviewerActor.token}` },
        sockets
      );

      await builderWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "worker_registered" }> =>
          msg.kind === "worker_registered",
        "builder registered"
      );
      const codeReg = await codeReviewerWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "worker_registered" }> =>
          msg.kind === "worker_registered",
        "code reviewer registered"
      );
      const secReg = await secReviewerWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "worker_registered" }> =>
          msg.kind === "worker_registered",
        "security reviewer registered"
      );
      expect(codeReg.reviewTickets.map((t) => t.workItemId)).toEqual([
        itemLease.id,
        itemMulti.id,
        itemPass.id,
        itemBlock.id,
        itemError.id,
      ]);
      expect(secReg.reviewTickets.map((t) => [t.workItemId, t.focus])).toEqual([
        [itemLease.id, "security"],
        [itemMulti.id, "security"],
        [itemPass.id, "security"],
        [itemBlock.id, "security"],
        [itemError.id, "security"],
      ]);

      const selfClaimRes = await postJson(
        `/api/v1/work-items/${itemLease.id}/claim-review`,
        builderActor.token,
        { focus: "code", reviewedSha: "sha-lease-1" }
      );
      expect(selfClaimRes.status).toBe(403);
      const selfClaimErr = await parseJsonResponse(selfClaimRes, ErrorEnvelopeSchema);
      expect(selfClaimErr.error.code).toBe("ACTOR_SEPARATION_VIOLATION");

      const claimRes = await postJson(
        `/api/v1/work-items/${itemLease.id}/claim-review`,
        codeReviewerActor.token,
        { focus: "code", reviewedSha: "sha-lease-1", ttlSeconds: 60 }
      );
      expect(claimRes.status).toBe(200);
      const claimed = await parseJsonResponse(claimRes, ClaimReviewResponseSchema);
      expect(claimed.workItemId).toBe(itemLease.id);
      expect(claimed.focus).toBe("code");
      expect(claimed.reviewedSha).toBe("sha-lease-1");

      const restAfterClaimRes = await SELF.fetch(
        `https://example.com/api/v1/projects/${project.id}/review-tasks?focus=code`,
        { headers: { Authorization: `Bearer ${codeReviewerActor.token}` } }
      );
      expect(restAfterClaimRes.status).toBe(200);
      const restAfterClaim = await parseJsonResponse(restAfterClaimRes, ReviewTasksResponseSchema);
      expect(restAfterClaim.items.some((t) => t.workItemId === itemLease.id)).toBe(false);

      const snapshotAfterClaim = await syncReviewSnapshot(codeReviewerWs);
      expect(snapshotAfterClaim.reviewTickets.some((t) => t.workItemId === itemLease.id)).toBe(
        false
      );

      const dupClaimRes = await postJson(
        `/api/v1/work-items/${itemLease.id}/claim-review`,
        secReviewerActor.token,
        { focus: "code", reviewedSha: "sha-lease-1" }
      );
      expect(dupClaimRes.status).toBe(409);
      const dupClaimErr = await parseJsonResponse(dupClaimRes, ErrorEnvelopeSchema);
      expect(dupClaimErr.error.code).toBe("CONFLICT");

      const renewRes = await postJson(
        `/api/v1/work-items/${itemLease.id}/renew-review`,
        codeReviewerActor.token,
        { leaseId: claimed.leaseId, ttlSeconds: 1800 }
      );
      expect(renewRes.status).toBe(200);
      const renewed = await parseJsonResponse(renewRes, RenewReviewResponseSchema);
      expect(renewed.leaseId).toBe(claimed.leaseId);
      expect(Date.parse(renewed.expiresAt)).toBeGreaterThan(Date.parse(claimed.expiresAt));

      const releaseRes = await postJson(
        `/api/v1/work-items/${itemLease.id}/release-review`,
        codeReviewerActor.token,
        { leaseId: claimed.leaseId, reason: "worker_draining" }
      );
      expect(releaseRes.status).toBe(200);
      const released = await parseJsonResponse(releaseRes, ReleaseReviewResponseSchema);
      expect(released.released).toBe(true);

      const releasedPush = await codeReviewerWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "review_ready" }> =>
          msg.kind === "review_ready" &&
          msg.ticket.workItemId === itemLease.id &&
          msg.reason === "worker_draining",
        "review_ready after release-review"
      );
      expect(releasedPush.ticket.headSha).toBe("sha-lease-1");

      const reclaimRes = await postJson(
        `/api/v1/work-items/${itemLease.id}/claim-review`,
        codeReviewerActor.token,
        { focus: "code", reviewedSha: "sha-lease-1", ttlSeconds: 60 }
      );
      expect(reclaimRes.status).toBe(200);
      const reclaimed = await parseJsonResponse(reclaimRes, ClaimReviewResponseSchema);

      await runInDurableObject(stub, async (_instance, state) => {
        state.storage.sql.exec(
          "UPDATE review_leases SET expires_at_ms = ? WHERE lease_id = ?",
          Date.now() - 1000,
          reclaimed.leaseId
        );
      });
      const alarmRan = await runDurableObjectAlarm(stub);
      expect(alarmRan).toBe(true);

      const expiredPush = await codeReviewerWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "review_ready" }> =>
          msg.kind === "review_ready" &&
          msg.ticket.workItemId === itemLease.id &&
          msg.reason === "review_lease_expired",
        "review_ready after alarm expiry"
      );
      expect(expiredPush.ticket.headSha).toBe("sha-lease-1");

      const liveMulti = await createSubmittedItem("Live multi-focus item", 6, "sha-multi-live");
      const [codeLiveMulti, secLiveMulti] = await Promise.all([
        codeReviewerWs.waitForJson(
          WorkerServerToClientMessageSchema,
          (msg): msg is Extract<WorkerServerToClientMessage, { kind: "review_ready" }> =>
            msg.kind === "review_ready" && msg.ticket.workItemId === liveMulti.id,
          "code reviewer live multi-focus review_ready"
        ),
        secReviewerWs.waitForJson(
          WorkerServerToClientMessageSchema,
          (msg): msg is Extract<WorkerServerToClientMessage, { kind: "review_ready" }> =>
            msg.kind === "review_ready" && msg.ticket.workItemId === liveMulti.id,
          "sec reviewer live multi-focus review_ready"
        ),
      ]);
      expect(codeLiveMulti.ticket.focus).toBe("code");
      expect(secLiveMulti.ticket.focus).toBe("security");

      const multiCodeClaimRes = await postJson(
        `/api/v1/work-items/${itemMulti.id}/claim-review`,
        codeReviewerActor.token,
        { focus: "code", reviewedSha: "sha-multi-1" }
      );
      expect(multiCodeClaimRes.status).toBe(200);
      const multiCodeLease = await parseJsonResponse(multiCodeClaimRes, ClaimReviewResponseSchema);

      const secTasksWhileCodeLeasedRes = await SELF.fetch(
        `https://example.com/api/v1/projects/${project.id}/review-tasks?focus=security`,
        { headers: { Authorization: `Bearer ${secReviewerActor.token}` } }
      );
      const secTasksWhileCodeLeased = await parseJsonResponse(
        secTasksWhileCodeLeasedRes,
        ReviewTasksResponseSchema
      );
      expect(secTasksWhileCodeLeased.items.some((t) => t.workItemId === itemMulti.id)).toBe(true);

      const multiSecClaimRes = await postJson(
        `/api/v1/work-items/${itemMulti.id}/claim-review`,
        secReviewerActor.token,
        { focus: "security", reviewedSha: "sha-multi-1" }
      );
      expect(multiSecClaimRes.status).toBe(200);
      const multiSecLease = await parseJsonResponse(multiSecClaimRes, ClaimReviewResponseSchema);
      expect(multiSecLease.leaseId).not.toBe(multiCodeLease.leaseId);

      const passClaimRes = await postJson(
        `/api/v1/work-items/${itemPass.id}/claim-review`,
        codeReviewerActor.token,
        { focus: "code", reviewedSha: "sha-pass-1" }
      );
      expect(passClaimRes.status).toBe(200);
      const passLease = await parseJsonResponse(passClaimRes, ClaimReviewResponseSchema);

      const passVerdictRes = await postJson(
        `/api/v1/work-items/${itemPass.id}/review-verdicts`,
        codeReviewerActor.token,
        {
          focus: "code",
          verdict: "pass",
          reviewedSha: "sha-pass-1",
          summary: "Looks good",
          reviewLeaseId: passLease.leaseId,
        }
      );
      expect(passVerdictRes.status).toBe(201);

      await assertReviewLeaseCount(stub, itemPass.id, 0);
      const renewPassAfterVerdict = await postJson(
        `/api/v1/work-items/${itemPass.id}/renew-review`,
        codeReviewerActor.token,
        { leaseId: passLease.leaseId }
      );
      expect(renewPassAfterVerdict.status).toBe(409);

      const restAfterPassRes = await SELF.fetch(
        `https://example.com/api/v1/projects/${project.id}/review-tasks?focus=code`,
        { headers: { Authorization: `Bearer ${codeReviewerActor.token}` } }
      );
      const restAfterPass = await parseJsonResponse(restAfterPassRes, ReviewTasksResponseSchema);
      expect(restAfterPass.items.some((t) => t.workItemId === itemPass.id)).toBe(false);

      const passCountBeforeRepush = countReviewReady(codeReviewerWs, itemPass.id);
      await stub.notifyReviewersForWorkItem(project.id, itemPass.id, "repush_after_pass");
      const snapAfterPass = await syncReviewSnapshot(codeReviewerWs);
      expect(snapAfterPass.reviewTickets.some((t) => t.workItemId === itemPass.id)).toBe(false);
      expect(countReviewReady(codeReviewerWs, itemPass.id)).toBe(passCountBeforeRepush);

      const claimAfterPassRes = await postJson(
        `/api/v1/work-items/${itemPass.id}/claim-review`,
        codeReviewerActor.token,
        { focus: "code", reviewedSha: "sha-pass-1" }
      );
      expect(claimAfterPassRes.status).toBe(409);

      const secBlockClaimRes = await postJson(
        `/api/v1/work-items/${itemBlock.id}/claim-review`,
        secReviewerActor.token,
        { focus: "security", reviewedSha: "sha-block-1" }
      );
      expect(secBlockClaimRes.status).toBe(200);
      const secBlockLease = await parseJsonResponse(secBlockClaimRes, ClaimReviewResponseSchema);

      const secBlockVerdictRes = await postJson(
        `/api/v1/work-items/${itemBlock.id}/review-verdicts`,
        secReviewerActor.token,
        {
          focus: "security",
          isAdvisory: true,
          verdict: "block",
          reviewedSha: "sha-block-1",
          summary: "Advisory security finding",
          reviewLeaseId: secBlockLease.leaseId,
        }
      );
      expect(secBlockVerdictRes.status).toBe(201);
      const secBlockBody = await parseJsonResponse(
        secBlockVerdictRes,
        z.object({ status: z.string() })
      );
      expect(secBlockBody.status).toBe("in_review");

      const secBlockCountBefore = countReviewReady(secReviewerWs, itemBlock.id);
      await stub.notifyReviewersForWorkItem(project.id, itemBlock.id, "repush_after_advisory_block");
      const secSnapAfterBlock = await syncReviewSnapshot(secReviewerWs);
      expect(secSnapAfterBlock.reviewTickets.some((t) => t.workItemId === itemBlock.id)).toBe(false);
      expect(countReviewReady(secReviewerWs, itemBlock.id)).toBe(secBlockCountBefore);

      const secClaimAfterBlock = await postJson(
        `/api/v1/work-items/${itemBlock.id}/claim-review`,
        secReviewerActor.token,
        { focus: "security", reviewedSha: "sha-block-1" }
      );
      expect(secClaimAfterBlock.status).toBe(409);

      const codeBlockClaimRes = await postJson(
        `/api/v1/work-items/${itemBlock.id}/claim-review`,
        codeReviewerActor.token,
        { focus: "code", reviewedSha: "sha-block-1" }
      );
      expect(codeBlockClaimRes.status).toBe(200);
      const codeBlockLease = await parseJsonResponse(codeBlockClaimRes, ClaimReviewResponseSchema);

      const codeBlockVerdictRes = await postJson(
        `/api/v1/work-items/${itemBlock.id}/review-verdicts`,
        codeReviewerActor.token,
        {
          focus: "code",
          verdict: "block",
          reviewedSha: "sha-block-1",
          summary: "Missing tests",
          reviewLeaseId: codeBlockLease.leaseId,
        }
      );
      expect(codeBlockVerdictRes.status).toBe(201);
      const codeBlockBody = await parseJsonResponse(
        codeBlockVerdictRes,
        z.object({ status: z.string() })
      );
      expect(codeBlockBody.status).toBe("changes_requested");

      await builderWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "ticket_ready" }> =>
          msg.kind === "ticket_ready" &&
          msg.ticket.workItemId === itemBlock.id &&
          msg.ticket.status === "changes_requested",
        "builder ticket_ready after block verdict"
      );

      await assertReviewLeaseCount(stub, itemBlock.id, 0);

      const codeClaimAfterBlock = await postJson(
        `/api/v1/work-items/${itemBlock.id}/claim-review`,
        codeReviewerActor.token,
        { focus: "code", reviewedSha: "sha-block-1" }
      );
      expect(codeClaimAfterBlock.status).toBe(409);

      const errClaim1Res = await postJson(
        `/api/v1/work-items/${itemError.id}/claim-review`,
        codeReviewerActor.token,
        { focus: "code", reviewedSha: "sha-err-1" }
      );
      expect(errClaim1Res.status).toBe(200);
      const errLease1 = await parseJsonResponse(errClaim1Res, ClaimReviewResponseSchema);

      const errVerdict1Res = await postJson(
        `/api/v1/work-items/${itemError.id}/review-verdicts`,
        codeReviewerActor.token,
        {
          focus: "code",
          verdict: "error",
          reviewedSha: "sha-err-1",
          errorMessage: "Transient runner crash 1",
          reviewLeaseId: errLease1.leaseId,
        }
      );
      expect(errVerdict1Res.status).toBe(201);

      const errRetryPush = await codeReviewerWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "review_ready" }> =>
          msg.kind === "review_ready" &&
          msg.ticket.workItemId === itemError.id &&
          msg.reason === "review_error_retry",
        "review_ready after 1st error"
      );
      expect(errRetryPush.ticket.headSha).toBe("sha-err-1");

      const errClaim2Res = await postJson(
        `/api/v1/work-items/${itemError.id}/claim-review`,
        codeReviewerActor.token,
        { focus: "code", reviewedSha: "sha-err-1" }
      );
      expect(errClaim2Res.status).toBe(200);
      const errLease2 = await parseJsonResponse(errClaim2Res, ClaimReviewResponseSchema);
      expect(countReviewReady(codeReviewerWs, itemError.id, "review_error_retry")).toBe(1);

      const errVerdict2Res = await postJson(
        `/api/v1/work-items/${itemError.id}/review-verdicts`,
        codeReviewerActor.token,
        {
          focus: "code",
          verdict: "error",
          reviewedSha: "sha-err-1",
          errorMessage: "Transient runner crash 2",
          reviewLeaseId: errLease2.leaseId,
        }
      );
      expect(errVerdict2Res.status).toBe(201);

      await assertReviewLeaseCount(stub, itemError.id, 0);

      const restAfterCapRes = await SELF.fetch(
        `https://example.com/api/v1/projects/${project.id}/review-tasks?focus=code`,
        { headers: { Authorization: `Bearer ${codeReviewerActor.token}` } }
      );
      const restAfterCap = await parseJsonResponse(restAfterCapRes, ReviewTasksResponseSchema);
      expect(restAfterCap.items.some((t) => t.workItemId === itemError.id)).toBe(false);

      const snapAfterCap = await syncReviewSnapshot(codeReviewerWs);
      expect(snapAfterCap.reviewTickets.some((t) => t.workItemId === itemError.id)).toBe(false);
      expect(countReviewReady(codeReviewerWs, itemError.id, "review_error_retry")).toBe(1);

      const claimAfterCapRes = await postJson(
        `/api/v1/work-items/${itemError.id}/claim-review`,
        codeReviewerActor.token,
        { focus: "code", reviewedSha: "sha-err-1" }
      );
      expect(claimAfterCapRes.status).toBe(409);
      const claimAfterCapErr = await parseJsonResponse(claimAfterCapRes, ErrorEnvelopeSchema);
      expect(claimAfterCapErr.error.code).toBe("CONFLICT");
    } finally {
      for (const s of sockets) {
        await s.closeAndWait(1000, "test_cleanup");
      }
      await stub.listWorkerClients({ projectId: project.id });
    }
  });

  it("ingests worker_logs, filters and paginates REST and MCP queries, updates lastEvent only for events, prunes retention, and truncates oversized details", async () => {
    const project = await seedProject({ key: "WRKLOG" });
    const builderActor = await seedActor({
      id: "log-builder",
      displayName: "Log Builder",
      role: "builder_agent",
      scopes: ["tasks:read", "tasks:claim", "tasks:write"],
    });
    const humanActor = await seedActor({
      id: "log-human",
      displayName: "Log Human",
      role: "human",
      scopes: ["*"],
    });

    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const workItem = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Worker log test item",
      specMarkdown: "Verify worker log visibility",
      acceptanceCriteria: ["Logs persisted"],
      lane: "backend",
      budget: project.defaultBudget,
      trustBoundaryGlobs: project.trustBoundaryGlobs,
      createdBy: humanActor.actor.id,
    });

    const sockets: TrackedSocket[] = [];
    try {
      const viewer = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}`,
        { Authorization: `Bearer ${humanActor.token}` },
        sockets
      );

      const workerA = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}/worker?clientId=wrk-log-a&name=LogWorker-A&hostname=host-a&lane=backend&runtime=codex&maxConcurrency=1`,
        { Authorization: `Bearer ${builderActor.token}` },
        sockets
      );
      await workerA.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "worker_registered" }> =>
          msg.kind === "worker_registered",
        "workerA registered"
      );

      const workerB = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}/worker?clientId=wrk-log-b&name=LogWorker-B&hostname=host-b&lane=frontend&runtime=claude&maxConcurrency=1`,
        { Authorization: `Bearer ${builderActor.token}` },
        sockets
      );
      await workerB.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "worker_registered" }> =>
          msg.kind === "worker_registered",
        "workerB registered"
      );

      const oversizedBlob = "x".repeat(5_000);
      workerA.ws.send(
        JSON.stringify({
          kind: "worker_logs",
          entries: [
            {
              kind: "event",
              level: "warn",
              stream: "daemon",
              event: "job_started",
              message: "Starting run-1",
              workItemId: workItem.id,
              itemKey: workItem.itemKey,
              runId: "run-1",
              details: { blob: oversizedBlob },
              timestamp: "2026-06-01T00:00:00.000Z",
            },
            {
              kind: "log",
              level: "info",
              stream: "stdout",
              event: "stdout",
              message: "raw stdout line 1",
              workItemId: workItem.id,
              itemKey: workItem.itemKey,
              runId: "run-1",
              timestamp: "not-a-timestamp",
            },
            {
              kind: "log",
              level: "error",
              stream: "stderr",
              event: "stderr",
              message: "raw stderr line 2",
              workItemId: workItem.id,
              itemKey: workItem.itemKey,
              runId: "run-1",
            },
          ],
        })
      );

      const appendedBatch = await viewer.waitForJson(
        WorkerLogsAppendedEventSchema,
        (ev) => ev.clientId === "wrk-log-a",
        "viewer worker_logs_appended batch"
      );
      expect(appendedBatch.entries).toHaveLength(3);
      expect(appendedBatch.entries[0]?.details).toMatchObject({ truncated: true });
      const preview = appendedBatch.entries[0]?.details?.preview;
      expect(typeof preview).toBe("string");
      expect((preview as string).length).toBe(500);
      expect(appendedBatch.entries[0]?.timestamp).toBe("2026-06-01T00:00:00.000Z");
      expect(Number.isFinite(Date.parse(appendedBatch.entries[1]?.timestamp ?? ""))).toBe(true);

      const promotedEvent = await viewer.waitForJson(
        ViewerBoardEventSchema,
        (ev) => ev.kind === "worker_event" && ev.clientId === "wrk-log-a",
        "viewer worker_event"
      );
      expect(promotedEvent.eventLine).toBe(
        `worker-client:LogWorker-A warn job_started ${workItem.itemKey} "Starting run-1"`
      );

      workerB.ws.send(
        JSON.stringify({
          kind: "worker_logs",
          entries: [
            {
              kind: "log",
              level: "info",
              stream: "stdout",
              event: "stdout",
              message: "worker B noise",
              runId: "run-b",
            },
          ],
        })
      );
      await viewer.waitForJson(
        WorkerLogsAppendedEventSchema,
        (ev) => ev.clientId === "wrk-log-b",
        "viewer worker_logs_appended workerB"
      );

      const workersRes = await SELF.fetch(
        `https://example.com/api/v1/projects/${project.id}/workers`,
        { headers: { Authorization: `Bearer ${humanActor.token}` } }
      );
      const workers = await parseJsonResponse(workersRes, WorkerClientsResponseSchema);
      const recA = workers.workers.find((w) => w.clientId === "wrk-log-a");
      const recB = workers.workers.find((w) => w.clientId === "wrk-log-b");
      expect(recA).toMatchObject({
        lastEvent: "job_started",
        lastEventLevel: "warn",
        lastEventMessage: "Starting run-1",
        lastEventAt: "2026-06-01T00:00:00.000Z",
      });
      expect(recB?.lastEvent).toBeNull();
      expect(recB?.lastEventLevel).toBeNull();
      expect(recB?.lastEventMessage).toBeNull();
      expect(recB?.lastEventAt).toBeNull();

      const detailRes = await SELF.fetch(
        `https://example.com/api/v1/work-items/${workItem.id}`,
        { headers: { Authorization: `Bearer ${humanActor.token}` } }
      );
      const detail = await parseJsonResponse(
        detailRes,
        z.object({
          events: z.array(
            z.object({
              eventType: z.string(),
              eventLine: z.string(),
            })
          ),
        })
      );
      const workerEventsOnItem = detail.events.filter((e) => e.eventType === "worker_event");
      expect(workerEventsOnItem).toHaveLength(1);
      expect(workerEventsOnItem[0]?.eventLine).toContain("job_started");

      const pollRes = await SELF.fetch(
        `https://example.com/api/v1/projects/${project.id}/events?roleId=observer&lane=backend`,
        { headers: { Authorization: `Bearer ${humanActor.token}` } }
      );
      const polled = await parseJsonResponse(
        pollRes,
        z.object({
          events: z.array(z.object({ eventType: z.string(), eventLine: z.string() })),
        })
      );
      expect(polled.events.filter((e) => e.eventType === "worker_event")).toHaveLength(1);
      expect(polled.events.some((e) => e.eventLine.includes("raw stdout line 1"))).toBe(false);
      expect(polled.events.some((e) => e.eventLine.includes("raw stderr line 2"))).toBe(false);

      const allLogsRes = await SELF.fetch(
        `https://example.com/api/v1/projects/${project.id}/worker-logs`,
        { headers: { Authorization: `Bearer ${humanActor.token}` } }
      );
      expect(allLogsRes.status).toBe(200);
      const allLogs = await parseJsonResponse(allLogsRes, WorkerLogsResponseSchema);
      expect(allLogs.entries).toHaveLength(4);
      expect(allLogs.latestId).toBe(allLogs.entries[3]?.id);
      expect(allLogs.hasMore).toBe(false);

      const filteredRes = await SELF.fetch(
        `https://example.com/api/v1/projects/${project.id}/worker-logs?clientId=wrk-log-a&workItemId=${workItem.id}&runId=run-1&kind=log&level=error&stream=stderr`,
        { headers: { Authorization: `Bearer ${humanActor.token}` } }
      );
      const filtered = await parseJsonResponse(filteredRes, WorkerLogsResponseSchema);
      expect(filtered.entries.map((e) => e.message)).toEqual(["raw stderr line 2"]);

      const afterFirstRes = await SELF.fetch(
        `https://example.com/api/v1/projects/${project.id}/worker-logs?afterId=${allLogs.entries[0]?.id}&limit=2`,
        { headers: { Authorization: `Bearer ${humanActor.token}` } }
      );
      const afterFirst = await parseJsonResponse(afterFirstRes, WorkerLogsResponseSchema);
      expect(afterFirst.hasMore).toBe(true);
      expect(afterFirst.entries.map((e) => e.id)).toEqual([
        allLogs.entries[1]?.id,
        allLogs.entries[2]?.id,
      ]);

      const beforeLastRes = await SELF.fetch(
        `https://example.com/api/v1/projects/${project.id}/worker-logs?beforeId=${allLogs.entries[3]?.id}&limit=2`,
        { headers: { Authorization: `Bearer ${humanActor.token}` } }
      );
      const beforeLast = await parseJsonResponse(beforeLastRes, WorkerLogsResponseSchema);
      expect(beforeLast.hasMore).toBe(true);
      expect(beforeLast.entries.map((e) => e.id)).toEqual([
        allLogs.entries[1]?.id,
        allLogs.entries[2]?.id,
      ]);

      const badQueryRes = await SELF.fetch(
        `https://example.com/api/v1/projects/${project.id}/worker-logs?limit=999`,
        { headers: { Authorization: `Bearer ${humanActor.token}` } }
      );
      expect(badQueryRes.status).toBe(400);

      const mcpLogs = await callMcpDirect(
        {
          id: humanActor.actor.id,
          displayName: "Log Human",
          role: "human",
          scopes: ["tasks:read"],
          authSource: "bearer",
        },
        "list_worker_logs",
        {
          projectId: project.id,
          clientId: "wrk-log-a",
          kind: "event",
          level: "warn",
        },
        WorkerLogsResponseSchema
      );
      expect(mcpLogs.entries).toHaveLength(1);
      expect(mcpLogs.entries[0]?.event).toBe("job_started");

      workerA.ws.send(
        JSON.stringify({
          kind: "worker_logs",
          entries: [],
        })
      );
      const invalidPayloadErr = await workerA.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "error" }> =>
          msg.kind === "error",
        "invalid worker_logs error"
      );
      expect(invalidPayloadErr.code).toBe("BAD_REQUEST");

      const totalToInsert = WORKER_LOG_RETENTION_PER_CLIENT + 15;
      for (let offset = 0; offset < totalToInsert; offset += 50) {
        const count = Math.min(50, totalToInsert - offset);
        const startIdx = viewer.messages.length;
        workerA.ws.send(
          JSON.stringify({
            kind: "worker_logs",
            entries: Array.from({ length: count }, (_, idx) => ({
              kind: "log",
              level: "info",
              stream: "stdout",
              event: "stdout",
              message: `prune-${offset + idx}`,
            })),
          })
        );
        await viewer.waitForJson(
          WorkerLogsAppendedEventSchema,
          (ev) => ev.clientId === "wrk-log-a",
          `prune batch ${offset}`,
          3000,
          startIdx
        );
      }

      await runInDurableObject(stub, async (_instance, state) => {
        const row = state.storage.sql
          .exec("SELECT COUNT(*) AS cnt FROM worker_logs WHERE client_id = ?", "wrk-log-a")
          .one();
        expect(ReviewLeaseCountRowSchema.parse(row).cnt).toBe(
          WORKER_LOG_RETENTION_PER_CLIENT + 15
        );
      });

      await runDurableObjectAlarm(stub);

      await runInDurableObject(stub, async (_instance, state) => {
        const row = state.storage.sql
          .exec("SELECT COUNT(*) AS cnt FROM worker_logs WHERE client_id = ?", "wrk-log-a")
          .one();
        expect(ReviewLeaseCountRowSchema.parse(row).cnt).toBe(WORKER_LOG_RETENTION_PER_CLIENT);
      });

      const retainedRes = await SELF.fetch(
        `https://example.com/api/v1/projects/${project.id}/worker-logs?clientId=wrk-log-a&limit=200`,
        { headers: { Authorization: `Bearer ${humanActor.token}` } }
      );
      const retained = await parseJsonResponse(retainedRes, WorkerLogsResponseSchema);
      expect(retained.hasMore).toBe(true);
      expect(retained.entries[retained.entries.length - 1]?.message).toBe(
        `prune-${totalToInsert - 1}`
      );
    } finally {
      for (const s of sockets) {
        await s.closeAndWait(1000, "test_cleanup");
      }
      await stub.listWorkerClients({ projectId: project.id });
    }
  });

  it("enforces active review leases on in_review mutations while preserving actor separation, human bypass, and multi-focus isolation", async () => {
    const project = await seedProject({ key: "RLSE" });
    const builder = await seedActor({
      id: "rlse-builder",
      displayName: "Builder",
      role: "builder_agent",
      scopes: ["tasks:read", "tasks:claim", "tasks:write", "reviews:write", "approvals:request"],
    });
    const reviewerA = await seedActor({
      id: "rlse-reviewer-a",
      displayName: "Reviewer A",
      role: "reviewer_agent",
      scopes: ["tasks:read", "reviews:write", "approvals:request"],
    });
    const reviewerB = await seedActor({
      id: "rlse-reviewer-b",
      displayName: "Reviewer B",
      role: "reviewer_agent",
      scopes: ["tasks:read", "reviews:write", "approvals:request"],
    });
    const human = await seedActor({
      id: "rlse-human",
      displayName: "Human",
      role: "human",
      scopes: ["*"],
    });

    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const submitItem = async (title: string) => {
      const item = await stub.registerWorkItem({
        projectId: project.id,
        projectKey: project.key,
        type: "feature",
        title,
        specMarkdown: "Enforce review lease",
        acceptanceCriteria: ["Checked"],
        createdBy: builder.actor.id,
      });
      const lease = await stub.claimTask({ workItemId: item.id, actorId: builder.actor.id });
      await stub.submitForReview({
        workItemId: item.id,
        actorId: builder.actor.id,
        fencingToken: lease.fencingToken,
        summary: "Ready for review",
        filesChanged: ["src/index.ts"],
      });
      return item;
    };

    const item1 = await submitItem("Lease checks 1");

    // Actor separation takes precedence over missing lease on claim_review, record_review_finding, and submit_review_verdict
    const selfClaimRes = await postJson(`/api/v1/work-items/${item1.id}/claim-review`, builder.token, {
      focus: "code",
      reviewedSha: "sha-rlse-1",
    });
    expect(selfClaimRes.status).toBe(403);
    expect(
      (await parseJsonResponse(selfClaimRes, z.object({ error: z.object({ code: z.string() }) })))
        .error.code
    ).toBe("ACTOR_SEPARATION_VIOLATION");

    const selfFindingRes = await postJson(
      `/api/v1/work-items/${item1.id}/review-findings`,
      builder.token,
      { verdict: "comment", severity: "info", body: "Self review" }
    );
    expect(selfFindingRes.status).toBe(403);
    expect(
      (await parseJsonResponse(selfFindingRes, z.object({ error: z.object({ code: z.string() }) })))
        .error.code
    ).toBe("ACTOR_SEPARATION_VIOLATION");

    const selfVerdictRes = await postJson(
      `/api/v1/work-items/${item1.id}/review-verdicts`,
      builder.token,
      { focus: "code", verdict: "pass", reviewedSha: "sha-rlse-1" }
    );
    expect(selfVerdictRes.status).toBe(403);
    expect(
      (await parseJsonResponse(selfVerdictRes, z.object({ error: z.object({ code: z.string() }) })))
        .error.code
    ).toBe("ACTOR_SEPARATION_VIOLATION");

    // Missing reviewLeaseId rejected with 409 CONFLICT for non-human actors
    expect(
      (
        await postJson(`/api/v1/work-items/${item1.id}/review-verdicts`, reviewerA.token, {
          focus: "code",
          verdict: "pass",
          reviewedSha: "sha-rlse-1",
        })
      ).status
    ).toBe(409);
    expect(
      (
        await postJson(`/api/v1/work-items/${item1.id}/review-findings`, reviewerA.token, {
          verdict: "comment",
          severity: "info",
          body: "No lease",
        })
      ).status
    ).toBe(409);
    expect(
      (
        await postJson(`/api/v1/work-items/${item1.id}/request-approval`, reviewerA.token, {
          gateType: "pr_merge",
          reason: "No lease",
        })
      ).status
    ).toBe(409);

    // UPDATE_STATUS in_review -> awaiting_human_approval rejected for non-human with 403 FORBIDDEN
    const bypassRes = await SELF.fetch(`https://example.com/api/v1/work-items/${item1.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${reviewerA.token}`,
      },
      body: JSON.stringify({ status: "awaiting_human_approval" }),
    });
    expect(bypassRes.status).toBe(403);

    // Human bypass allowed without reviewLeaseId, but explicit stale reviewLeaseId fails closed with 409
    const staleHumanVerdict = await postJson(
      `/api/v1/work-items/${item1.id}/review-verdicts`,
      human.token,
      {
        focus: "docs",
        verdict: "pass",
        reviewedSha: "sha-rlse-1",
        reviewLeaseId: "nonexistent-lease-id",
      }
    );
    expect(staleHumanVerdict.status).toBe(409);

    const humanFinding = await postJson(
      `/api/v1/work-items/${item1.id}/review-findings`,
      human.token,
      { verdict: "comment", severity: "info", body: "Human bypass ok" }
    );
    expect(humanFinding.status).toBe(201);

    // Multi-focus parallel review leases
    const codeLeaseRes = await postJson(
      `/api/v1/work-items/${item1.id}/claim-review`,
      reviewerA.token,
      { focus: "code", reviewedSha: "sha-rlse-1" }
    );
    expect(codeLeaseRes.status).toBe(200);
    const codeLease = await parseJsonResponse(codeLeaseRes, ClaimReviewResponseSchema);

    const secLeaseRes = await postJson(
      `/api/v1/work-items/${item1.id}/claim-review`,
      reviewerB.token,
      { focus: "security", reviewedSha: "sha-rlse-1" }
    );
    expect(secLeaseRes.status).toBe(200);
    const secLease = await parseJsonResponse(secLeaseRes, ClaimReviewResponseSchema);

    // Wrong-actor reviewLeaseId rejected with 403 FORBIDDEN
    expect(
      (
        await postJson(`/api/v1/work-items/${item1.id}/review-findings`, reviewerB.token, {
          verdict: "comment",
          severity: "info",
          body: "Wrong actor lease",
          reviewLeaseId: codeLease.leaseId,
        })
      ).status
    ).toBe(403);
    expect(
      (
        await postJson(`/api/v1/work-items/${item1.id}/review-verdicts`, reviewerB.token, {
          focus: "code",
          verdict: "pass",
          reviewedSha: "sha-rlse-1",
          reviewLeaseId: codeLease.leaseId,
        })
      ).status
    ).toBe(403);
    expect(
      (
        await postJson(`/api/v1/work-items/${item1.id}/request-approval`, reviewerB.token, {
          gateType: "pr_merge",
          reason: "Wrong actor lease",
          reviewLeaseId: codeLease.leaseId,
        })
      ).status
    ).toBe(403);

    // Mismatched focus or reviewedSha rejected with 409 CONFLICT
    expect(
      (
        await postJson(`/api/v1/work-items/${item1.id}/review-verdicts`, reviewerA.token, {
          focus: "security",
          verdict: "pass",
          reviewedSha: "sha-rlse-1",
          reviewLeaseId: codeLease.leaseId,
        })
      ).status
    ).toBe(409);
    expect(
      (
        await postJson(`/api/v1/work-items/${item1.id}/review-verdicts`, reviewerA.token, {
          focus: "code",
          verdict: "pass",
          reviewedSha: "sha-other-9",
          reviewLeaseId: codeLease.leaseId,
        })
      ).status
    ).toBe(409);

    // record_review_finding preserves active review lease
    expect(
      (
        await postJson(`/api/v1/work-items/${item1.id}/review-findings`, reviewerA.token, {
          verdict: "comment",
          severity: "info",
          body: "First finding",
          reviewLeaseId: codeLease.leaseId,
        })
      ).status
    ).toBe(201);
    expect(
      (
        await postJson(`/api/v1/work-items/${item1.id}/review-findings`, reviewerA.token, {
          verdict: "comment",
          severity: "warning",
          body: "Second finding with same lease",
          reviewLeaseId: codeLease.leaseId,
        })
      ).status
    ).toBe(201);

    // submit_review_verdict consumes only code lease; security lease stays active
    expect(
      (
        await postJson(`/api/v1/work-items/${item1.id}/review-verdicts`, reviewerA.token, {
          focus: "code",
          verdict: "pass",
          reviewedSha: "sha-rlse-1",
          reviewLeaseId: codeLease.leaseId,
        })
      ).status
    ).toBe(201);
    await assertReviewLeaseCount(stub, item1.id, 1);
    expect(
      (
        await postJson(`/api/v1/work-items/${item1.id}/renew-review`, reviewerA.token, {
          leaseId: codeLease.leaseId,
        })
      ).status
    ).toBe(409);
    expect(
      (
        await postJson(`/api/v1/work-items/${item1.id}/renew-review`, reviewerB.token, {
          leaseId: secLease.leaseId,
        })
      ).status
    ).toBe(200);

    // Expired reviewLeaseId rejected with 409 CONFLICT
    const item2 = await submitItem("Lease checks 2");
    const expiringRes = await postJson(
      `/api/v1/work-items/${item2.id}/claim-review`,
      reviewerA.token,
      { focus: "code", reviewedSha: "sha-rlse-2" }
    );
    const expiringLease = await parseJsonResponse(expiringRes, ClaimReviewResponseSchema);
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE review_leases SET expires_at_ms = ? WHERE lease_id = ?",
        Date.now() - 1000,
        expiringLease.leaseId
      );
    });
    expect(
      (
        await postJson(`/api/v1/work-items/${item2.id}/review-findings`, reviewerA.token, {
          verdict: "comment",
          severity: "info",
          body: "Expired lease",
          reviewLeaseId: expiringLease.leaseId,
        })
      ).status
    ).toBe(409);
    expect(
      (
        await postJson(`/api/v1/work-items/${item2.id}/review-verdicts`, reviewerA.token, {
          focus: "code",
          verdict: "pass",
          reviewedSha: "sha-rlse-2",
          reviewLeaseId: expiringLease.leaseId,
        })
      ).status
    ).toBe(409);
    expect(
      (
        await postJson(`/api/v1/work-items/${item2.id}/request-approval`, reviewerA.token, {
          gateType: "pr_merge",
          reason: "Expired lease",
          reviewLeaseId: expiringLease.leaseId,
        })
      ).status
    ).toBe(409);

    // request_human_approval exits in_review and clears all active review leases
    const item3 = await submitItem("Lease checks 3");
    const r3CodeLease = await parseJsonResponse(
      await postJson(`/api/v1/work-items/${item3.id}/claim-review`, reviewerA.token, {
        focus: "code",
        reviewedSha: "sha-rlse-3",
      }),
      ClaimReviewResponseSchema
    );
    const r3SecLease = await parseJsonResponse(
      await postJson(`/api/v1/work-items/${item3.id}/claim-review`, reviewerB.token, {
        focus: "security",
        reviewedSha: "sha-rlse-3",
      }),
      ClaimReviewResponseSchema
    );
    expect(
      (
        await postJson(`/api/v1/work-items/${item3.id}/request-approval`, reviewerA.token, {
          gateType: "pr_merge",
          reason: "Needs human review",
          reviewLeaseId: r3CodeLease.leaseId,
        })
      ).status
    ).toBe(201);
    await assertReviewLeaseCount(stub, item3.id, 0);
    const staleCodeRenewRes = await postJson(
      `/api/v1/work-items/${item3.id}/renew-review`,
      reviewerA.token,
      {
        leaseId: r3CodeLease.leaseId,
      }
    );
    expect(staleCodeRenewRes.status).toBe(409);
    const staleSecRenewRes = await postJson(
      `/api/v1/work-items/${item3.id}/renew-review`,
      reviewerB.token,
      {
        leaseId: r3SecLease.leaseId,
      }
    );
    expect(staleSecRenewRes.status).toBe(409);
    expect(
      (
        await parseJsonResponse(
          staleSecRenewRes,
          z.object({ error: z.object({ code: z.string() }) })
        )
      ).error.code
    ).toBe("INVALID_TRANSITION");
  });

  it("skips setAlarm on active ping/heartbeat while preserving heartbeat timeout and re-arming disconnected workers", async () => {
    const project = await seedProject({ key: "HBT" });
    const builderActor = await seedActor({
      id: "hbt-builder",
      displayName: "Heartbeat Builder",
      role: "builder_agent",
      scopes: ["tasks:read", "tasks:claim", "tasks:write"],
    });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const sockets: TrackedSocket[] = [];
    try {
      const worker = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}/worker?clientId=wrk-hbt-1&name=HbtWorker&hostname=host-hbt&runtime=codex&maxConcurrency=1`,
        { Authorization: `Bearer ${builderActor.token}` },
        sockets
      );
      await worker.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "worker_registered" }> =>
          msg.kind === "worker_registered",
        "worker registered"
      );

      let setAlarmSpy: ReturnType<typeof vi.spyOn> | undefined;
      await runInDurableObject(stub, async (_instance, state) => {
        const armed = await state.storage.getAlarm();
        expect(armed).not.toBeNull();
        expect(armed ?? 0).toBeGreaterThan(Date.now());
        setAlarmSpy = vi.spyOn(state.storage, "setAlarm");
      });

      try {
        const pingIdx = worker.messages.length;
        worker.ws.send("ping");
        await worker.waitForJson(
          WorkerServerToClientMessageSchema,
          (msg) => msg.kind === "pong",
          "ping pong",
          3000,
          pingIdx
        );

        const hbIdx = worker.messages.length;
        worker.ws.send(JSON.stringify({ kind: "heartbeat", status: "idle" }));
        await worker.waitForJson(
          WorkerServerToClientMessageSchema,
          (msg) => msg.kind === "pong",
          "json heartbeat pong",
          3000,
          hbIdx
        );

        expect(setAlarmSpy).not.toHaveBeenCalled();

        await runInDurableObject(stub, async (_instance, state) => {
          state.storage.sql.exec(
            "UPDATE worker_clients SET last_heartbeat_ms = ? WHERE client_id = ?",
            Date.now() - WORKER_HEARTBEAT_TIMEOUT_MS - 1_000,
            "wrk-hbt-1"
          );
        });

        await runDurableObjectAlarm(stub);

        await runInDurableObject(stub, async (_instance, state) => {
          const row = state.storage.sql
            .exec("SELECT status FROM worker_clients WHERE client_id = ?", "wrk-hbt-1")
            .one();
          expect(z.object({ status: z.string() }).parse(row).status).toBe("disconnected");
        });

        const reconnectWorker = await openTrackedWs(
          `https://example.com/ws/projects/${project.id}/worker?clientId=wrk-hbt-2&name=HbtWorker2&hostname=host-hbt&runtime=codex&maxConcurrency=1`,
          { Authorization: `Bearer ${builderActor.token}` },
          sockets
        );
        await reconnectWorker.waitForJson(
          WorkerServerToClientMessageSchema,
          (msg): msg is Extract<WorkerServerToClientMessage, { kind: "worker_registered" }> =>
            msg.kind === "worker_registered",
          "reconnect worker registered"
        );

        setAlarmSpy?.mockClear();
        await runInDurableObject(stub, async (_instance, state) => {
          state.storage.sql.exec(
            "UPDATE worker_clients SET status = 'disconnected', disconnected_at = ? WHERE client_id = ?",
            new Date().toISOString(),
            "wrk-hbt-2"
          );
          await state.storage.deleteAlarm();
        });

        const reactivateIdx = reconnectWorker.messages.length;
        reconnectWorker.ws.send(JSON.stringify({ kind: "heartbeat", status: "idle" }));
        await reconnectWorker.waitForJson(
          WorkerServerToClientMessageSchema,
          (msg) => msg.kind === "pong",
          "reactivate heartbeat pong",
          3000,
          reactivateIdx
        );

        expect(setAlarmSpy).toHaveBeenCalledTimes(1);
        await runInDurableObject(stub, async (_instance, state) => {
          expect(await state.storage.getAlarm()).not.toBeNull();
        });
      } finally {
        setAlarmSpy?.mockRestore();
      }
    } finally {
      for (const s of sockets) {
        await s.closeAndWait(1000, "test_cleanup");
      }
    }
  });

  it("throttles worker_logs pruning until threshold and flushes pending clients on alarm", async () => {
    const project = await seedProject({ key: "LPRN" });
    const humanActor = await seedActor({
      id: "lprn-human",
      displayName: "Log Prune Human",
      role: "human",
      scopes: ["tasks:read"],
    });
    const builderActor = await seedActor({
      id: "lprn-builder",
      displayName: "Log Prune Builder",
      role: "builder_agent",
      scopes: ["tasks:read", "tasks:claim", "tasks:write"],
    });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);

    const seedLogs = async (clientId: string, count: number) => {
      await runInDurableObject(stub, async (_instance, state) => {
        const nowIso = new Date().toISOString();
        for (let i = 0; i < count; i += 1) {
          state.storage.sql.exec(
            `INSERT INTO worker_logs (
              project_id, client_id, client_name, actor_id, kind, level, stream,
              event, message, work_item_id, item_key, run_id, details_json, timestamp
            ) VALUES (?, ?, ?, ?, 'log', 'info', 'stdout', 'stdout', ?, NULL, NULL, NULL, NULL, ?)`,
            project.id,
            clientId,
            clientId,
            builderActor.actor.id,
            `seed-${clientId}-${i}`,
            nowIso
          );
        }
      });
    };

    const getLogCount = async (clientId: string): Promise<number> => {
      let count = 0;
      await runInDurableObject(stub, async (_instance, state) => {
        const row = state.storage.sql
          .exec("SELECT COUNT(*) AS cnt FROM worker_logs WHERE client_id = ?", clientId)
          .one();
        count = ReviewLeaseCountRowSchema.parse(row).cnt;
      });
      return count;
    };

    await seedLogs("wrk-lprn-a", WORKER_LOG_RETENTION_PER_CLIENT + 5);
    await seedLogs("wrk-lprn-b", WORKER_LOG_RETENTION_PER_CLIENT + 5);

    const sockets: TrackedSocket[] = [];
    try {
      const viewer = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}`,
        { Authorization: `Bearer ${humanActor.token}` },
        sockets
      );
      const workerA = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}/worker?clientId=wrk-lprn-a&name=PruneA&hostname=host-a&runtime=codex&maxConcurrency=1`,
        { Authorization: `Bearer ${builderActor.token}` },
        sockets
      );
      await workerA.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg) => msg.kind === "worker_registered",
        "workerA registered"
      );
      const workerB = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}/worker?clientId=wrk-lprn-b&name=PruneB&hostname=host-b&runtime=codex&maxConcurrency=1`,
        { Authorization: `Bearer ${builderActor.token}` },
        sockets
      );
      await workerB.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg) => msg.kind === "worker_registered",
        "workerB registered"
      );

      const sendBatch = async (ws: WebSocket, clientId: string, count: number, prefix: string) => {
        const startIdx = viewer.messages.length;
        ws.send(
          JSON.stringify({
            kind: "worker_logs",
            entries: Array.from({ length: count }, (_, idx) => ({
              kind: "log",
              level: "info",
              stream: "stdout",
              event: "stdout",
              message: `${prefix}-${idx}`,
            })),
          })
        );
        await viewer.waitForJson(
          WorkerLogsAppendedEventSchema,
          (ev) => ev.clientId === clientId,
          `${prefix} batch`,
          3000,
          startIdx
        );
      };

      await sendBatch(workerA.ws, "wrk-lprn-a", 10, "a-small");
      expect(await getLogCount("wrk-lprn-a")).toBe(WORKER_LOG_RETENTION_PER_CLIENT + 15);

      await sendBatch(workerB.ws, "wrk-lprn-b", 40, "b-trigger");
      expect(await getLogCount("wrk-lprn-a")).toBe(WORKER_LOG_RETENTION_PER_CLIENT);
      expect(await getLogCount("wrk-lprn-b")).toBe(WORKER_LOG_RETENTION_PER_CLIENT);

      await seedLogs("wrk-lprn-a", 3);
      await seedLogs("wrk-lprn-b", 3);
      await sendBatch(workerA.ws, "wrk-lprn-a", 2, "a-pending");
      await sendBatch(workerB.ws, "wrk-lprn-b", 2, "b-pending");
      expect(await getLogCount("wrk-lprn-a")).toBe(WORKER_LOG_RETENTION_PER_CLIENT + 5);
      expect(await getLogCount("wrk-lprn-b")).toBe(WORKER_LOG_RETENTION_PER_CLIENT + 5);

      await runDurableObjectAlarm(stub);
      expect(await getLogCount("wrk-lprn-a")).toBe(WORKER_LOG_RETENTION_PER_CLIENT);
      expect(await getLogCount("wrk-lprn-b")).toBe(WORKER_LOG_RETENTION_PER_CLIENT);
    } finally {
      for (const s of sockets) {
        await s.closeAndWait(1000, "test_cleanup");
      }
    }
  });

  it("supports pm worker backlog tasks, expectedStatus conflicts, and backlog WebSocket events", async () => {
    const project = await seedProject({ key: "PMROLE" });
    const pmActor = await seedActor({
      id: "pm-agent-1",
      displayName: "PM Agent",
      role: "triage_agent",
      scopes: ["tasks:read", "tasks:create", "tasks:write"],
    });
    const humanActor = await seedActor({
      id: "pm-human-1",
      displayName: "Human",
      role: "human",
      scopes: ["*"],
    });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);

    const blocker = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Unfinished blocker",
      specMarkdown: "Blocking item",
      acceptanceCriteria: ["Done"],
      status: "ready",
      lane: "backend",
      budget: project.defaultBudget,
      trustBoundaryGlobs: [],
      createdBy: humanActor.actor.id,
    });

    const backendBacklog = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Backend backlog item",
      specMarkdown: "Needs spec",
      acceptanceCriteria: [],
      status: "backlog",
      lane: "backend",
      budget: project.defaultBudget,
      trustBoundaryGlobs: [],
      createdBy: humanActor.actor.id,
    });

    const frontendBacklog = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Frontend backlog item",
      specMarkdown: "Needs UI spec",
      acceptanceCriteria: [],
      status: "backlog",
      lane: "frontend",
      budget: project.defaultBudget,
      trustBoundaryGlobs: [],
      createdBy: humanActor.actor.id,
    });

    const blockedBacklog = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Blocked backlog item",
      specMarkdown: "Waiting on blocker",
      acceptanceCriteria: [],
      status: "backlog",
      lane: "backend",
      blockerIds: [blocker.id],
      budget: project.defaultBudget,
      trustBoundaryGlobs: [],
      createdBy: humanActor.actor.id,
    });

    const allBacklogRes = await SELF.fetch(
      `https://example.com/api/v1/projects/${project.id}/backlog-tasks`,
      { headers: { Authorization: `Bearer ${pmActor.token}` } }
    );
    expect(allBacklogRes.status).toBe(200);
    const allBacklog = await parseJsonResponse(
      allBacklogRes,
      z.object({ items: z.array(z.object({ id: z.string(), status: z.string() })) })
    );
    expect(allBacklog.items.map((item) => item.id).sort()).toEqual(
      [backendBacklog.id, frontendBacklog.id].sort()
    );
    expect(allBacklog.items.some((item) => item.id === blockedBacklog.id)).toBe(false);

    const laneBacklogRes = await SELF.fetch(
      `https://example.com/api/v1/projects/${project.id}/backlog-tasks?lane=backend`,
      { headers: { Authorization: `Bearer ${pmActor.token}` } }
    );
    expect(laneBacklogRes.status).toBe(200);
    const laneBacklog = await parseJsonResponse(
      laneBacklogRes,
      z.object({ items: z.array(z.object({ id: z.string() })) })
    );
    expect(laneBacklog.items.map((item) => item.id)).toEqual([backendBacklog.id]);

    const sockets: TrackedSocket[] = [];
    try {
      const pmWs = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}/worker?clientId=pm-backend-1&name=PMBackend&role=pm&lane=backend&runtime=claude`,
        { Authorization: `Bearer ${pmActor.token}` },
        sockets
      );

      const regMsg = await pmWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "worker_registered" }> =>
          msg.kind === "worker_registered",
        "pm worker_registered"
      );
      expect(regMsg.role).toBe("pm");
      expect(regMsg.reviewFocus).toBeNull();
      expect(regMsg.readyTickets).toEqual([]);
      expect(regMsg.reviewTickets).toEqual([]);
      expect(regMsg.backlogTickets.map((t) => t.workItemId)).toEqual([backendBacklog.id]);

      const syncStart = pmWs.messages.length;
      pmWs.ws.send(JSON.stringify({ kind: "sync_ready" }));
      const snapshotMsg = await pmWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "backlog_snapshot" }> =>
          msg.kind === "backlog_snapshot",
        "pm backlog_snapshot",
        3000,
        syncStart
      );
      expect(snapshotMsg.backlogTickets.map((t) => t.workItemId)).toEqual([backendBacklog.id]);

      const createBacklogRes = await postJson(
        `/api/v1/projects/${project.id}/work-items`,
        humanActor.token,
        {
          type: "chore",
          title: "New live backlog item",
          specMarkdown: "Initial brief",
          acceptanceCriteria: [],
          status: "backlog",
          lane: "backend",
        }
      );
      expect(createBacklogRes.status).toBe(201);
      const created = await parseJsonResponse(
        createBacklogRes,
        z.object({ workItem: z.object({ id: z.string() }) })
      );

      const createdPush = await pmWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "backlog_ready" }> =>
          msg.kind === "backlog_ready" && msg.ticket.workItemId === created.workItem.id,
        "pm backlog_ready on create"
      );
      expect(createdPush.reason).toBe("work_item_created");

      const mismatchPatch = await SELF.fetch(
        `https://example.com/api/v1/work-items/${backendBacklog.id}`,
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${pmActor.token}`,
          },
          body: JSON.stringify({ status: "specifying", expectedStatus: "ready" }),
        }
      );
      expect(mismatchPatch.status).toBe(409);
      const mismatchErr = await parseJsonResponse(mismatchPatch, ErrorEnvelopeSchema);
      expect(mismatchErr.error.code).toBe("CONFLICT");

      const claimPatch = await SELF.fetch(
        `https://example.com/api/v1/work-items/${backendBacklog.id}`,
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${pmActor.token}`,
          },
          body: JSON.stringify({ status: "specifying", expectedStatus: "backlog" }),
        }
      );
      expect(claimPatch.status).toBe(200);

      const moveBackStart = pmWs.messages.length;
      const moveBackPatch = await SELF.fetch(
        `https://example.com/api/v1/work-items/${backendBacklog.id}`,
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${pmActor.token}`,
          },
          body: JSON.stringify({ status: "backlog", expectedStatus: "specifying" }),
        }
      );
      expect(moveBackPatch.status).toBe(200);

      const moveBackPush = await pmWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "backlog_ready" }> =>
          msg.kind === "backlog_ready" && msg.ticket.workItemId === backendBacklog.id,
        "pm backlog_ready on move back to backlog",
        3000,
        moveBackStart
      );
      expect(moveBackPush.reason).toBe("work_item_updated");

      const claimBacklogRes = await postJson(
        `/api/v1/work-items/${backendBacklog.id}/claim-backlog`,
        pmActor.token,
        { ttlSeconds: 120 }
      );
      expect(claimBacklogRes.status).toBe(200);
      const claimedBacklog = await parseJsonResponse(
        claimBacklogRes,
        z.object({
          workItemId: z.string(),
          status: z.literal("specifying"),
          actorId: z.string(),
          expiresAt: z.string(),
        })
      );
      expect(claimedBacklog.workItemId).toBe(backendBacklog.id);
      expect(claimedBacklog.actorId).toBe(pmActor.actor.id);

      const renewBacklogRes = await postJson(
        `/api/v1/work-items/${backendBacklog.id}/renew-backlog`,
        pmActor.token,
        { ttlSeconds: 300 }
      );
      expect(renewBacklogRes.status).toBe(200);
      const renewedBacklog = await parseJsonResponse(
        renewBacklogRes,
        z.object({
          workItemId: z.string(),
          expiresAt: z.string(),
        })
      );
      expect(renewedBacklog.workItemId).toBe(backendBacklog.id);

      const releaseBacklogStart = pmWs.messages.length;
      const releaseBacklogRes = await postJson(
        `/api/v1/work-items/${backendBacklog.id}/release-backlog`,
        pmActor.token,
        { reason: "pm_aborted" }
      );
      expect(releaseBacklogRes.status).toBe(200);
      const releasedBacklog = await parseJsonResponse(
        releaseBacklogRes,
        z.object({ released: z.boolean() })
      );
      expect(releasedBacklog).toEqual({ released: true });

      const releaseBacklogPush = await pmWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "backlog_ready" }> =>
          msg.kind === "backlog_ready" && msg.ticket.workItemId === backendBacklog.id,
        "pm backlog_ready on release-backlog",
        3000,
        releaseBacklogStart
      );
      expect(releaseBacklogPush.reason).toBe("pm_aborted");

      const secondReleaseRes = await postJson(
        `/api/v1/work-items/${backendBacklog.id}/release-backlog`,
        pmActor.token,
        {}
      );
      expect(secondReleaseRes.status).toBe(200);
      const secondRelease = await parseJsonResponse(
        secondReleaseRes,
        z.object({ released: z.boolean() })
      );
      expect(secondRelease).toEqual({ released: false });

      const pauseRes = await postJson(
        `/api/v1/projects/${project.id}/workers/pause`,
        humanActor.token,
        { reason: "pm_pause_test" }
      );
      expect(pauseRes.status).toBe(200);

      const pausedClaimRes = await postJson(
        `/api/v1/work-items/${backendBacklog.id}/claim-backlog`,
        pmActor.token,
        { ttlSeconds: 120 }
      );
      expect(pausedClaimRes.status).toBe(409);
      const pausedClaimErr = await parseJsonResponse(pausedClaimRes, ErrorEnvelopeSchema);
      expect(pausedClaimErr.error.code).toBe("CONFLICT");

      const resumeRes = await postJson(
        `/api/v1/projects/${project.id}/workers/resume`,
        humanActor.token,
        {}
      );
      expect(resumeRes.status).toBe(200);

      // Create >100 higher-priority unblocked backlog items directly in D1 so a newly
      // created lower-priority backlog item ranks past position 100 and still pushes backlog_ready.
      const nowIso = new Date().toISOString();
      const budgetJson = JSON.stringify(project.defaultBudget);
      const fillerStmts = Array.from({ length: 105 }, (_, idx) =>
        env.DB.prepare(
          `INSERT INTO work_items (
            id, project_id, item_key, type, title, spec_markdown, acceptance_criteria_json,
            status, priority, labels_json, lane, is_brief, budget_json,
            created_by, created_at, updated_at
          ) VALUES (?, ?, ?, 'chore', ?, 'Filler spec', '[]', 'backlog', 0, '[]', 'backend', 0, ?, ?, ?, ?)`
        ).bind(
          `filler-backlog-${String(idx).padStart(3, "0")}`,
          project.id,
          `${project.key}-F${idx}`,
          `Filler backlog ${idx}`,
          budgetJson,
          humanActor.actor.id,
          nowIso,
          nowIso
        )
      );
      await env.DB.batch(fillerStmts);

      const overflowStart = pmWs.messages.length;
      const overflowRes = await postJson(
        `/api/v1/projects/${project.id}/work-items`,
        humanActor.token,
        {
          type: "chore",
          title: "Overflow backlog item past 100",
          specMarkdown: "Ranked past position 100",
          acceptanceCriteria: [],
          status: "backlog",
          priority: 3,
          lane: "backend",
        }
      );
      expect(overflowRes.status).toBe(201);
      const overflowCreated = await parseJsonResponse(
        overflowRes,
        z.object({ workItem: z.object({ id: z.string() }) })
      );

      const overflowPush = await pmWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "backlog_ready" }> =>
          msg.kind === "backlog_ready" && msg.ticket.workItemId === overflowCreated.workItem.id,
        "pm backlog_ready for item ranked past 100",
        3000,
        overflowStart
      );
      expect(overflowPush.reason).toBe("work_item_created");
    } finally {
      for (const s of sockets) {
        await s.closeAndWait(1000, "test_cleanup");
      }
      await stub.listWorkerClients({ projectId: project.id });
    }
  });

  it("acquires, renews, clears, and expires specifying leases via DO alarm", async () => {
    const project = await seedProject({ key: "SPL" });
    const humanActor = await seedActor({
      id: "human-spec-lease",
      displayName: "Human",
      role: "human",
      scopes: ["*"],
    });
    const pmActor = await seedActor({
      id: "pm-spec-lease-1",
      displayName: "PM Agent 1",
      role: "triage_agent",
      scopes: ["projects:read", "tasks:read", "tasks:write"],
    });
    const otherPmActor = await seedActor({
      id: "pm-spec-lease-2",
      displayName: "PM Agent 2",
      role: "triage_agent",
      scopes: ["projects:read", "tasks:read", "tasks:write"],
    });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);

    const createBacklog = async (title: string, acceptanceCriteria: string[] = []) => {
      return stub.registerWorkItem({
        projectId: project.id,
        projectKey: project.key,
        type: "feature",
        title,
        specMarkdown: "Initial brief spec",
        acceptanceCriteria,
        status: "backlog",
        priority: 2,
        lane: "backend",
        budget: { ...project.defaultBudget, maxAttempts: 1 },
        trustBoundaryGlobs: [],
        createdBy: humanActor.actor.id,
      });
    };

    const itemToClear = await createBacklog("Spec item cleared on ready", ["Works"]);
    const itemToExpire = await createBacklog("Spec item expires to backlog");

    const sockets: TrackedSocket[] = [];
    try {
      const pmWs = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}/worker?clientId=pm-spec-lease-client&name=PMSpecLease&role=pm&lane=backend&runtime=claude`,
        { Authorization: `Bearer ${pmActor.token}` },
        sockets
      );

      await pmWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "worker_registered" }> =>
          msg.kind === "worker_registered",
        "pm worker_registered"
      );

      // 1. backlog -> specifying sets activeLeaseActorId and leaseExpiresAt
      const enterRes = await SELF.fetch(
        `https://example.com/api/v1/work-items/${itemToClear.id}`,
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${pmActor.token}`,
          },
          body: JSON.stringify({
            status: "specifying",
            expectedStatus: "backlog",
            leaseTtlSeconds: 60,
          }),
        }
      );
      expect(enterRes.status).toBe(200);
      const entered = (
        await parseJsonResponse(enterRes, z.object({ workItem: WorkItemRecordSchema }))
      ).workItem;
      expect(entered.status).toBe("specifying");
      expect(entered.activeLeaseActorId).toBe(pmActor.actor.id);
      expect(entered.leaseExpiresAt).not.toBeNull();
      const initialExpiryMs = Date.parse(entered.leaseExpiresAt ?? "");
      expect(Number.isFinite(initialExpiryMs)).toBe(true);

      // 2. Renewing by a different actor fails with 409 CONFLICT
      const conflictRenewRes = await SELF.fetch(
        `https://example.com/api/v1/work-items/${itemToClear.id}`,
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${otherPmActor.token}`,
          },
          body: JSON.stringify({
            status: "specifying",
            leaseTtlSeconds: 120,
          }),
        }
      );
      expect(conflictRenewRes.status).toBe(409);
      const conflictErr = await parseJsonResponse(conflictRenewRes, ErrorEnvelopeSchema);
      expect(conflictErr.error.code).toBe("CONFLICT");

      // 3. Renewing by the owning actor extends leaseExpiresAt
      const renewRes = await SELF.fetch(
        `https://example.com/api/v1/work-items/${itemToClear.id}`,
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${pmActor.token}`,
          },
          body: JSON.stringify({
            status: "specifying",
            leaseTtlSeconds: 600,
          }),
        }
      );
      expect(renewRes.status).toBe(200);
      const renewed = (
        await parseJsonResponse(renewRes, z.object({ workItem: WorkItemRecordSchema }))
      ).workItem;
      expect(renewed.status).toBe("specifying");
      expect(renewed.activeLeaseActorId).toBe(pmActor.actor.id);
      expect(Date.parse(renewed.leaseExpiresAt ?? "")).toBeGreaterThan(initialExpiryMs);

      // 4. A human moving specifying -> ready clears activeLeaseActorId and leaseExpiresAt
      const readyRes = await SELF.fetch(
        `https://example.com/api/v1/work-items/${itemToClear.id}`,
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${humanActor.token}`,
          },
          body: JSON.stringify({
            status: "ready",
            expectedStatus: "specifying",
          }),
        }
      );
      expect(readyRes.status).toBe(200);
      const readyItem = (
        await parseJsonResponse(readyRes, z.object({ workItem: WorkItemRecordSchema }))
      ).workItem;
      expect(readyItem.status).toBe("ready");
      expect(readyItem.activeLeaseActorId).toBeNull();
      expect(readyItem.leaseExpiresAt).toBeNull();

      // 5. Specifying lease expiration via DO alarm transitions back to backlog without incrementing attemptsUsed
      const expireEnterRes = await SELF.fetch(
        `https://example.com/api/v1/work-items/${itemToExpire.id}`,
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${pmActor.token}`,
          },
          body: JSON.stringify({
            status: "specifying",
            expectedStatus: "backlog",
            leaseTtlSeconds: 30,
          }),
        }
      );
      expect(expireEnterRes.status).toBe(200);

      const pastMs = Date.now() - 10_000;
      const pastIso = new Date(pastMs).toISOString();
      await env.DB.prepare("UPDATE work_items SET lease_expires_at = ? WHERE id = ?")
        .bind(pastIso, itemToExpire.id)
        .run();

      await runInDurableObject(stub, async (instance) => {
        const doCtx = (instance as unknown as { ctx: DurableObjectState }).ctx;
        doCtx.storage.sql.exec(
          "UPDATE work_item_state SET lease_expires_at = ? WHERE work_item_id = ?",
          pastMs,
          itemToExpire.id
        );
      });

      // Another PM actor can take over an expired specifying lease
      const takeoverRes = await SELF.fetch(
        `https://example.com/api/v1/work-items/${itemToExpire.id}`,
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${otherPmActor.token}`,
          },
          body: JSON.stringify({
            status: "specifying",
            leaseTtlSeconds: 60,
          }),
        }
      );
      expect(takeoverRes.status).toBe(200);
      const takenOver = (
        await parseJsonResponse(takeoverRes, z.object({ workItem: WorkItemRecordSchema }))
      ).workItem;
      expect(takenOver.activeLeaseActorId).toBe(otherPmActor.actor.id);

      // Re-expire so DO alarm test below runs cleanly
      await env.DB.prepare("UPDATE work_items SET lease_expires_at = ? WHERE id = ?")
        .bind(pastIso, itemToExpire.id)
        .run();
      await runInDurableObject(stub, async (instance) => {
        const doCtx = (instance as unknown as { ctx: DurableObjectState }).ctx;
        doCtx.storage.sql.exec(
          "UPDATE work_item_state SET lease_expires_at = ? WHERE work_item_id = ?",
          pastMs,
          itemToExpire.id
        );
      });

      const alarmMsgStart = pmWs.messages.length;
      await runInDurableObject(stub, async (instance) => {
        await instance.alarm();
      });

      const expiredRow = await env.DB.prepare(
        "SELECT status, attempts_used, active_lease_actor_id, lease_expires_at FROM work_items WHERE id = ?"
      )
        .bind(itemToExpire.id)
        .first<{
          status: string;
          attempts_used: number;
          active_lease_actor_id: string | null;
          lease_expires_at: string | null;
        }>();
      expect(expiredRow).toEqual({
        status: "backlog",
        attempts_used: 0,
        active_lease_actor_id: null,
        lease_expires_at: null,
      });

      const expirePush = await pmWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "backlog_ready" }> =>
          msg.kind === "backlog_ready" && msg.ticket.workItemId === itemToExpire.id,
        "pm backlog_ready on specifying lease_expired",
        3000,
        alarmMsgStart
      );
      expect(expirePush.reason).toBe("lease_expired");
    } finally {
      for (const s of sockets) {
        await s.closeAndWait(1000, "test_cleanup");
      }
      await stub.listWorkerClients({ projectId: project.id });
    }
  });
});

describe("Worker dispatch pause and resume", () => {
  beforeEach(async () => {
    await applyTestMigrations();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("enforces projects:write on pause and resume endpoints for non-human default roles", async () => {
    const project = await seedProject({ key: "PAUSESC" });
    const roles = ["builder_agent", "reviewer_agent", "triage_agent", "system"] as const;

    for (const role of roles) {
      const seeded = await seedActor({
        id: `pause-deny-${role}`,
        displayName: `Denied ${role}`,
        role,
        scopes: [...ROLE_DEFAULT_SCOPES[role]],
      });

      const pauseRes = await SELF.fetch(
        `https://example.com/api/v1/projects/${project.id}/workers/pause`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${seeded.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ reason: "maintenance" }),
        }
      );
      expect(pauseRes.status).toBe(403);
      expect(ErrorEnvelopeSchema.parse(await pauseRes.json()).error.code).toBe("FORBIDDEN");

      const resumeRes = await SELF.fetch(
        `https://example.com/api/v1/projects/${project.id}/workers/resume`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${seeded.token}`,
          },
        }
      );
      expect(resumeRes.status).toBe(403);
      expect(ErrorEnvelopeSchema.parse(await resumeRes.json()).error.code).toBe("FORBIDDEN");
    }
  });

  it("pauses and resumes dispatch with snapshot pushes, claim gating, idempotency, event lines, and unaffected read/in-flight flows", async () => {
    const project = await seedProject({ key: "PAUSEOP" });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);

    const human = await seedActor({
      id: "pause-human",
      displayName: "Human Operator",
      role: "human",
      scopes: ["*"],
    });
    const builder = await seedActor({
      id: "pause-builder",
      displayName: "Builder Worker",
      role: "builder_agent",
      scopes: [...ROLE_DEFAULT_SCOPES.builder_agent],
    });
    const reviewer = await seedActor({
      id: "pause-reviewer",
      displayName: "Reviewer Worker",
      role: "reviewer_agent",
      scopes: [...ROLE_DEFAULT_SCOPES.reviewer_agent],
    });

    const sockets: TrackedSocket[] = [];
    try {
      const initialListRes = await SELF.fetch(
        `https://example.com/api/v1/projects/${project.id}/workers`,
        { headers: { Authorization: `Bearer ${human.token}` } }
      );
      expect(initialListRes.status).toBe(200);
      const initialList = WorkerClientsResponseSchema.parse(await initialListRes.json());
      expect(initialList.dispatchPaused).toBe(false);
      expect(initialList.dispatchPausedAt).toBeNull();
      expect(initialList.dispatchPausedBy).toBeNull();
      expect(initialList.dispatchPausedReason).toBeNull();

      const initialMcp = await callMcpDirect(
        { ...human.actor, authSource: "bearer" },
        "list_connected_workers",
        { projectId: project.id },
        WorkerClientsResponseSchema
      );
      expect(initialMcp.dispatchPaused).toBe(false);
      expect(initialMcp.dispatchPausedAt).toBeNull();
      expect(initialMcp.dispatchPausedBy).toBeNull();
      expect(initialMcp.dispatchPausedReason).toBeNull();

      const readyBackend = await stub.registerWorkItem({
        projectId: project.id,
        projectKey: project.key,
        type: "feature",
        title: "Backend ready task",
        specMarkdown: "Ready for backend builder",
        acceptanceCriteria: ["Done"],
        lane: "backend",
        priority: 1,
        budget: project.defaultBudget,
        trustBoundaryGlobs: [],
        createdBy: human.actor.id,
      });

      const readyFrontend = await stub.registerWorkItem({
        projectId: project.id,
        projectKey: project.key,
        type: "feature",
        title: "Frontend ready task",
        specMarkdown: "Ready for frontend builder",
        acceptanceCriteria: ["Done"],
        lane: "frontend",
        priority: 2,
        budget: project.defaultBudget,
        trustBoundaryGlobs: [],
        createdBy: human.actor.id,
      });

      const inFlightBuilderItem = await stub.registerWorkItem({
        projectId: project.id,
        projectKey: project.key,
        type: "feature",
        title: "In-flight builder task",
        specMarkdown: "Already leased before pause",
        acceptanceCriteria: ["Done"],
        lane: "backend",
        priority: 1,
        budget: project.defaultBudget,
        trustBoundaryGlobs: [],
        createdBy: human.actor.id,
      });
      const inFlightBuilderLease = await stub.claimTask({
        workItemId: inFlightBuilderItem.id,
        actorId: builder.actor.id,
      });
      await stub.saveCheckpoint({
        workItemId: inFlightBuilderItem.id,
        actorId: builder.actor.id,
        fencingToken: inFlightBuilderLease.fencingToken,
        summary: "Initial work",
        nextStep: "Finish during pause",
        gitBranch: "feat/inflight",
        gitHeadSha: "sha111111",
      });

      const reviewItemBackend = await stub.registerWorkItem({
        projectId: project.id,
        projectKey: project.key,
        type: "feature",
        title: "Review item backend",
        specMarkdown: "Submitted before pause",
        acceptanceCriteria: ["Reviewed"],
        lane: "backend",
        priority: 1,
        budget: project.defaultBudget,
        trustBoundaryGlobs: [],
        createdBy: human.actor.id,
      });
      const revItemLease = await stub.claimTask({
        workItemId: reviewItemBackend.id,
        actorId: builder.actor.id,
      });
      await stub.saveCheckpoint({
        workItemId: reviewItemBackend.id,
        actorId: builder.actor.id,
        fencingToken: revItemLease.fencingToken,
        summary: "Checkpoint for review",
        nextStep: "Submit",
        gitBranch: "feat/rev-backend",
        gitHeadSha: "sha222222",
      });
      await stub.submitForReview({
        workItemId: reviewItemBackend.id,
        actorId: builder.actor.id,
        fencingToken: revItemLease.fencingToken,
        summary: "Ready for review",
        filesChanged: ["src/a.ts"],
      });

      const inFlightReviewItem = await stub.registerWorkItem({
        projectId: project.id,
        projectKey: project.key,
        type: "feature",
        title: "In-flight review item",
        specMarkdown: "Review lease claimed before pause",
        acceptanceCriteria: ["Reviewed"],
        lane: "backend",
        priority: 1,
        budget: project.defaultBudget,
        trustBoundaryGlobs: [],
        createdBy: human.actor.id,
      });
      const inflightRevBuildLease = await stub.claimTask({
        workItemId: inFlightReviewItem.id,
        actorId: builder.actor.id,
      });
      await stub.saveCheckpoint({
        workItemId: inFlightReviewItem.id,
        actorId: builder.actor.id,
        fencingToken: inflightRevBuildLease.fencingToken,
        summary: "Checkpoint for inflight review",
        nextStep: "Submit",
        gitBranch: "feat/rev-inflight",
        gitHeadSha: "sha333333",
      });
      await stub.submitForReview({
        workItemId: inFlightReviewItem.id,
        actorId: builder.actor.id,
        fencingToken: inflightRevBuildLease.fencingToken,
        summary: "Submitted",
        filesChanged: ["src/b.ts"],
      });
      const inFlightReviewLease = await stub.claimReview({
        workItemId: inFlightReviewItem.id,
        actorId: reviewer.actor.id,
        actorRole: reviewer.actor.role,
        focus: "code",
        reviewedSha: "sha333333",
      });

      const viewerWs = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}`,
        { Authorization: `Bearer ${human.token}` },
        sockets
      );
      const builderWs = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}/worker?clientId=wrk-pause-builder&lane=backend&role=builder`,
        { Authorization: `Bearer ${builder.token}` },
        sockets
      );
      const reviewerWs = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}/worker?clientId=wrk-pause-reviewer&lane=backend&role=reviewer&reviewFocus=code`,
        { Authorization: `Bearer ${reviewer.token}` },
        sockets
      );
      const securityReviewerWs = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}/worker?clientId=wrk-pause-sec-reviewer&lane=backend&role=reviewer&reviewFocus=security`,
        { Authorization: `Bearer ${reviewer.token}` },
        sockets
      );

      const builderReg = await builderWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "worker_registered" }> =>
          msg.kind === "worker_registered",
        "builder initial registration"
      );
      expect(builderReg.readyTickets.map((t) => t.workItemId)).toEqual([readyBackend.id]);

      const reviewerReg = await reviewerWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "worker_registered" }> =>
          msg.kind === "worker_registered",
        "reviewer initial registration"
      );
      expect(reviewerReg.reviewTickets.map((t) => t.workItemId)).toEqual([reviewItemBackend.id]);

      await securityReviewerWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "worker_registered" }> =>
          msg.kind === "worker_registered",
        "security reviewer initial registration"
      );

      builderWs.ws.send(
        JSON.stringify({
          kind: "worker_status",
          status: "busy",
          activeJobs: [
            {
              runId: "run-inflight",
              workItemId: inFlightBuilderItem.id,
              itemKey: inFlightBuilderItem.itemKey,
              startedAt: new Date().toISOString(),
              fencingToken: inFlightBuilderLease.fencingToken,
              pid: 1234,
              branch: "feat/inflight",
            },
          ],
        })
      );
      await viewerWs.waitForJson(
        ViewerBoardEventSchema,
        (ev) => ev.kind === "worker_status_updated" && ev.status === "busy",
        "builder busy status"
      );

      const builderPauseIdx = builderWs.messages.length;
      const reviewerPauseIdx = reviewerWs.messages.length;
      const viewerPauseIdx = viewerWs.messages.length;

      const pauseRes = await SELF.fetch(
        `https://example.com/api/v1/projects/${project.id}/workers/pause`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${human.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ reason: "Deploying hotfix" }),
        }
      );
      expect(pauseRes.status).toBe(200);
      const pausedState = WorkerClientsResponseSchema.parse(await pauseRes.json());
      expect(pausedState.dispatchPaused).toBe(true);
      expect(pausedState.dispatchPausedBy).toBe(human.actor.id);
      expect(pausedState.dispatchPausedReason).toBe("Deploying hotfix");
      expect(pausedState.dispatchPausedAt).toBeTruthy();

      const pausedBuilderRecord = pausedState.workers.find((w) => w.clientId === "wrk-pause-builder");
      const pausedReviewerRecord = pausedState.workers.find(
        (w) => w.clientId === "wrk-pause-reviewer"
      );
      expect(pausedBuilderRecord?.status).toBe("busy");
      expect(pausedReviewerRecord?.status).toBe("idle");

      const pausedReadySnap = await builderWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "ready_snapshot" }> =>
          msg.kind === "ready_snapshot",
        "builder cleared ready_snapshot on pause",
        3000,
        builderPauseIdx
      );
      expect(pausedReadySnap.readyTickets).toEqual([]);

      const pausedReviewSnap = await reviewerWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "review_snapshot" }> =>
          msg.kind === "review_snapshot",
        "reviewer cleared review_snapshot on pause",
        3000,
        reviewerPauseIdx
      );
      expect(pausedReviewSnap.reviewTickets).toEqual([]);

      const pauseEvent = await viewerWs.waitForJson(
        ViewerBoardEventSchema,
        (ev) => ev.kind === "worker_dispatch_updated",
        "worker_dispatch_updated paused",
        3000,
        viewerPauseIdx
      );
      expect(pauseEvent.eventLine).toBe(`workers:paused ${human.actor.id} "Deploying hotfix"`);

      const mcpPaused = await callMcpDirect(
        { ...human.actor, authSource: "bearer" },
        "list_connected_workers",
        { projectId: project.id },
        WorkerClientsResponseSchema
      );
      expect(mcpPaused.dispatchPaused).toBe(true);
      expect(mcpPaused.dispatchPausedBy).toBe(human.actor.id);
      expect(mcpPaused.dispatchPausedReason).toBe("Deploying hotfix");

      const eventsBeforeDup = await env.DB.prepare(
        "SELECT COUNT(*) AS cnt FROM project_events WHERE project_id = ? AND event_type = 'worker_dispatch_updated'"
      )
        .bind(project.id)
        .first<{ cnt: number }>();
      expect(eventsBeforeDup?.cnt).toBe(1);

      const dupPauseRes = await SELF.fetch(
        `https://example.com/api/v1/projects/${project.id}/workers/pause`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${human.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ reason: "Deploying hotfix" }),
        }
      );
      expect(dupPauseRes.status).toBe(200);
      const dupPaused = WorkerClientsResponseSchema.parse(await dupPauseRes.json());
      expect(dupPaused.dispatchPausedAt).toBe(pausedState.dispatchPausedAt);
      expect(dupPaused.dispatchPausedBy).toBe(pausedState.dispatchPausedBy);
      const eventsAfterDup = await env.DB.prepare(
        "SELECT COUNT(*) AS cnt FROM project_events WHERE project_id = ? AND event_type = 'worker_dispatch_updated'"
      )
        .bind(project.id)
        .first<{ cnt: number }>();
      expect(eventsAfterDup?.cnt).toBe(1);

      const viewerReasonIdx = viewerWs.messages.length;
      const updateReasonRes = await SELF.fetch(
        `https://example.com/api/v1/projects/${project.id}/workers/pause`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${human.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ reason: "Extending maintenance" }),
        }
      );
      expect(updateReasonRes.status).toBe(200);
      const updatedReasonState = WorkerClientsResponseSchema.parse(await updateReasonRes.json());
      expect(updatedReasonState.dispatchPausedAt).toBe(pausedState.dispatchPausedAt);
      expect(updatedReasonState.dispatchPausedReason).toBe("Extending maintenance");
      const reasonEvent = await viewerWs.waitForJson(
        ViewerBoardEventSchema,
        (ev) => ev.kind === "worker_dispatch_updated",
        "worker_dispatch_updated reason update",
        3000,
        viewerReasonIdx
      );
      expect(reasonEvent.eventLine).toBe(
        `workers:paused ${human.actor.id} "Extending maintenance"`
      );

      const beforeClaimRow = await env.DB.prepare(
        "SELECT status, attempts_used, active_fencing_token, active_lease_actor_id FROM work_items WHERE id = ?"
      )
        .bind(readyBackend.id)
        .first<{
          status: string;
          attempts_used: number;
          active_fencing_token: number;
          active_lease_actor_id: string | null;
        }>();

      const blockedClaimRes = await SELF.fetch(
        `https://example.com/api/v1/work-items/${readyBackend.id}/claim`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${builder.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({}),
        }
      );
      expect(blockedClaimRes.status).toBe(409);
      const blockedClaimErr = ErrorEnvelopeSchema.parse(await blockedClaimRes.json());
      expect(blockedClaimErr.error.code).toBe("CONFLICT");
      expect(blockedClaimErr.error.message).toContain("Worker dispatch is paused");

      const afterClaimRow = await env.DB.prepare(
        "SELECT status, attempts_used, active_fencing_token, active_lease_actor_id FROM work_items WHERE id = ?"
      )
        .bind(readyBackend.id)
        .first<{
          status: string;
          attempts_used: number;
          active_fencing_token: number;
          active_lease_actor_id: string | null;
        }>();
      expect(afterClaimRow).toEqual(beforeClaimRow);

      const blockedReviewClaimRes = await SELF.fetch(
        `https://example.com/api/v1/work-items/${reviewItemBackend.id}/claim-review`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${reviewer.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ focus: "code", reviewedSha: "sha222222" }),
        }
      );
      expect(blockedReviewClaimRes.status).toBe(409);
      const blockedReviewErr = ErrorEnvelopeSchema.parse(await blockedReviewClaimRes.json());
      expect(blockedReviewErr.error.code).toBe("CONFLICT");
      expect(blockedReviewErr.error.message).toContain("Worker dispatch is paused");
      await assertReviewLeaseCount(stub, reviewItemBackend.id, 0);

      const lateBuilderWs = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}/worker?clientId=wrk-pause-late-builder&lane=backend&role=builder`,
        { Authorization: `Bearer ${builder.token}` },
        sockets
      );
      const lateBuilderReg = await lateBuilderWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "worker_registered" }> =>
          msg.kind === "worker_registered",
        "late builder worker_registered while paused"
      );
      expect(lateBuilderReg.readyTickets).toEqual([]);

      const lateReviewerWs = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}/worker?clientId=wrk-pause-late-reviewer&lane=backend&role=reviewer&reviewFocus=code`,
        { Authorization: `Bearer ${reviewer.token}` },
        sockets
      );
      const lateReviewerReg = await lateReviewerWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "worker_registered" }> =>
          msg.kind === "worker_registered",
        "late reviewer worker_registered while paused"
      );
      expect(lateReviewerReg.reviewTickets).toEqual([]);

      expect((await syncReadySnapshot(lateBuilderWs)).readyTickets).toEqual([]);
      expect((await syncReviewSnapshot(lateReviewerWs)).reviewTickets).toEqual([]);

      const readyTasksRes = await SELF.fetch(
        `https://example.com/api/v1/projects/${project.id}/ready-tasks`,
        { headers: { Authorization: `Bearer ${builder.token}` } }
      );
      expect(readyTasksRes.status).toBe(200);
      const readyTasksBody = z
        .object({ items: z.array(WorkItemRecordSchema) })
        .parse(await readyTasksRes.json());
      expect(readyTasksBody.items.map((item) => item.id)).toContain(readyBackend.id);

      const reviewTasksRes = await SELF.fetch(
        `https://example.com/api/v1/projects/${project.id}/review-tasks?focus=code`,
        { headers: { Authorization: `Bearer ${reviewer.token}` } }
      );
      expect(reviewTasksRes.status).toBe(200);
      const reviewTasksBody = ReviewTasksResponseSchema.parse(await reviewTasksRes.json());
      expect(reviewTasksBody.items.map((item) => item.workItemId)).toContain(reviewItemBackend.id);

      const mcpReadyTasks = await callMcpDirect(
        { ...builder.actor, authSource: "bearer" },
        "list_ready_tasks",
        { projectId: project.id },
        z.object({ items: z.array(z.object({ id: z.string() })) })
      );
      expect(mcpReadyTasks.items.map((item) => item.id)).toContain(readyBackend.id);

      const mcpReviewTasks = await callMcpDirect(
        { ...reviewer.actor, authSource: "bearer" },
        "list_review_tasks",
        { projectId: project.id, focus: "code" },
        ReviewTasksResponseSchema
      );
      expect(mcpReviewTasks.items.map((item) => item.workItemId)).toContain(reviewItemBackend.id);

      const builderMsgCountBeforePush = builderWs.messages.length;
      const reviewerMsgCountBeforePush = reviewerWs.messages.length;

      const createdWhilePaused = await stub.registerWorkItem({
        projectId: project.id,
        projectKey: project.key,
        type: "feature",
        title: "Created while paused",
        specMarkdown: "Should not push ticket_ready",
        acceptanceCriteria: ["Done"],
        lane: "backend",
        priority: 1,
        budget: project.defaultBudget,
        trustBoundaryGlobs: [],
        createdBy: human.actor.id,
      });

      const renewRes = await SELF.fetch(
        `https://example.com/api/v1/work-items/${inFlightBuilderItem.id}/renew`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${builder.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ fencingToken: inFlightBuilderLease.fencingToken }),
        }
      );
      expect(renewRes.status).toBe(200);

      const checkpointRes = await SELF.fetch(
        `https://example.com/api/v1/work-items/${inFlightBuilderItem.id}/checkpoint`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${builder.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            fencingToken: inFlightBuilderLease.fencingToken,
            summary: "Saved while paused",
            nextStep: "Submit review",
            gitBranch: "feat/inflight",
            gitHeadSha: "sha444444",
          }),
        }
      );
      expect(checkpointRes.status).toBe(200);

      const submitReviewRes = await SELF.fetch(
        `https://example.com/api/v1/work-items/${inFlightBuilderItem.id}/submit-review`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${builder.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            fencingToken: inFlightBuilderLease.fencingToken,
            summary: "Submitted while paused",
            filesChanged: ["src/inflight.ts"],
          }),
        }
      );
      expect(submitReviewRes.status).toBe(200);

      const renewReviewRes = await SELF.fetch(
        `https://example.com/api/v1/work-items/${inFlightReviewItem.id}/renew-review`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${reviewer.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ leaseId: inFlightReviewLease.leaseId }),
        }
      );
      expect(renewReviewRes.status).toBe(200);

      const verdictRes = await SELF.fetch(
        `https://example.com/api/v1/work-items/${inFlightReviewItem.id}/review-verdicts`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${reviewer.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            focus: "code",
            verdict: "pass",
            reviewedSha: "sha333333",
            summary: "Looks good",
            isAdvisory: false,
            reviewLeaseId: inFlightReviewLease.leaseId,
          }),
        }
      );
      expect(verdictRes.status).toBe(201);

      expect(
        parseWorkerMessages(builderWs)
          .slice(builderMsgCountBeforePush)
          .filter((m) => m.kind === "ticket_ready")
      ).toEqual([]);
      expect(
        parseWorkerMessages(reviewerWs)
          .slice(reviewerMsgCountBeforePush)
          .filter((m) => m.kind === "review_ready")
      ).toEqual([]);

      const builderResumeIdx = builderWs.messages.length;
      const reviewerResumeIdx = reviewerWs.messages.length;
      const secReviewerResumeIdx = securityReviewerWs.messages.length;
      const viewerResumeIdx = viewerWs.messages.length;

      const resumeRes = await SELF.fetch(
        `https://example.com/api/v1/projects/${project.id}/workers/resume`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${human.token}` },
        }
      );
      expect(resumeRes.status).toBe(200);
      const resumedState = WorkerClientsResponseSchema.parse(await resumeRes.json());
      expect(resumedState.dispatchPaused).toBe(false);
      expect(resumedState.dispatchPausedAt).toBeNull();
      expect(resumedState.dispatchPausedBy).toBeNull();
      expect(resumedState.dispatchPausedReason).toBeNull();

      const resumedBuilderSnap = await builderWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "ready_snapshot" }> =>
          msg.kind === "ready_snapshot",
        "builder refreshed ready_snapshot on resume",
        3000,
        builderResumeIdx
      );
      expect(resumedBuilderSnap.readyTickets.map((t) => t.workItemId)).toEqual(
        expect.arrayContaining([readyBackend.id, createdWhilePaused.id])
      );
      expect(resumedBuilderSnap.readyTickets.map((t) => t.workItemId)).not.toContain(
        readyFrontend.id
      );

      const resumedReviewerSnap = await reviewerWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "review_snapshot" }> =>
          msg.kind === "review_snapshot",
        "reviewer refreshed review_snapshot on resume",
        3000,
        reviewerResumeIdx
      );
      expect(resumedReviewerSnap.reviewTickets.map((t) => t.workItemId)).toEqual(
        expect.arrayContaining([reviewItemBackend.id, inFlightBuilderItem.id])
      );
      expect(resumedReviewerSnap.reviewTickets.map((t) => t.workItemId)).not.toContain(
        inFlightReviewItem.id
      );

      const resumedSecReviewerSnap = await securityReviewerWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "review_snapshot" }> =>
          msg.kind === "review_snapshot",
        "security reviewer refreshed review_snapshot on resume",
        3000,
        secReviewerResumeIdx
      );
      expect(resumedSecReviewerSnap.reviewTickets.map((t) => t.workItemId)).toEqual(
        expect.arrayContaining([reviewItemBackend.id, inFlightBuilderItem.id, inFlightReviewItem.id])
      );

      const resumeEvent = await viewerWs.waitForJson(
        ViewerBoardEventSchema,
        (ev) => ev.kind === "worker_dispatch_updated",
        "worker_dispatch_updated resumed",
        3000,
        viewerResumeIdx
      );
      expect(resumeEvent.eventLine).toBe(`workers:resumed ${human.actor.id}`);

      const unblockedClaimRes = await SELF.fetch(
        `https://example.com/api/v1/work-items/${readyBackend.id}/claim`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${builder.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({}),
        }
      );
      expect(unblockedClaimRes.status).toBe(200);

      const unblockedReviewClaimRes = await SELF.fetch(
        `https://example.com/api/v1/work-items/${reviewItemBackend.id}/claim-review`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${reviewer.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ focus: "code", reviewedSha: "sha222222" }),
        }
      );
      expect(unblockedReviewClaimRes.status).toBe(200);
    } finally {
      for (const s of sockets) {
        await s.closeAndWait(1000, "test_cleanup");
      }
      await stub.listWorkerClients({ projectId: project.id });
    }
  });

  it("persists and returns worker model and effort from WebSocket handshake", async () => {
    const project = await seedProject({ key: "WMDE" });
    const builder = await seedActor({
      displayName: "Builder Model",
      role: "builder_agent",
      scopes: [...ROLE_DEFAULT_SCOPES.builder_agent],
    });
    const human = await seedActor({
      displayName: "Human Viewer",
      role: "human",
      scopes: [...ROLE_DEFAULT_SCOPES.human],
    });

    const stub = env.PROJECT_COORDINATOR.getByName(project.id);
    const sockets: TrackedSocket[] = [];
    try {
      const withModelWs = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}/worker?clientId=wrk-model-1&name=BuilderWithModel&runtime=agy&model=gemini-2.5-pro&effort=high`,
        { Authorization: `Bearer ${builder.token}` },
        sockets
      );
      await withModelWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg) => msg.kind === "worker_registered",
        "withModelWs registered"
      );

      const withoutModelWs = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}/worker?clientId=wrk-model-2&name=BuilderPlain&runtime=claude`,
        { Authorization: `Bearer ${builder.token}` },
        sockets
      );
      await withoutModelWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg) => msg.kind === "worker_registered",
        "withoutModelWs registered"
      );

      const res = await SELF.fetch(`https://example.com/api/v1/projects/${project.id}/workers`, {
        headers: { Authorization: `Bearer ${human.token}` },
      });
      expect(res.status).toBe(200);
      const parsed = await parseJsonResponse(res, WorkerClientsResponseSchema);
      const withModel = parsed.workers.find((w) => w.clientId === "wrk-model-1");
      const withoutModel = parsed.workers.find((w) => w.clientId === "wrk-model-2");

      expect(withModel?.model).toBe("gemini-2.5-pro");
      expect(withModel?.effort).toBe("high");
      expect(withoutModel?.model).toBeNull();
      expect(withoutModel?.effort).toBeNull();

      // Reconnecting with updated model and omitted effort updates the persisted record.
      const reconnectedWs = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}/worker?clientId=wrk-model-1&name=BuilderWithModel&runtime=codex&model=gpt-5`,
        { Authorization: `Bearer ${builder.token}` },
        sockets
      );
      await reconnectedWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg) => msg.kind === "worker_registered",
        "reconnectedWs registered"
      );

      const res2 = await SELF.fetch(`https://example.com/api/v1/projects/${project.id}/workers`, {
        headers: { Authorization: `Bearer ${human.token}` },
      });
      expect(res2.status).toBe(200);
      const parsed2 = await parseJsonResponse(res2, WorkerClientsResponseSchema);
      const updated = parsed2.workers.find((w) => w.clientId === "wrk-model-1");
      expect(updated?.runtime).toBe("codex");
      expect(updated?.model).toBe("gpt-5");
      expect(updated?.effort).toBeNull();
    } finally {
      for (const s of sockets) {
        await s.closeAndWait(1000, "test_cleanup");
      }
      await stub.listWorkerClients({ projectId: project.id });
    }
  });
});

describe("Force-stop worker job", () => {
  beforeEach(async () => {
    await applyTestMigrations();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("enforces human role, scopes, Zod validation, and precondition errors without WS frames or mutations", async () => {
    const project = await seedProject({ key: "FSTOP1" });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);

    const human = await seedActor({
      id: "fstop1-human",
      displayName: "Operator",
      role: "human",
      scopes: [...ROLE_DEFAULT_SCOPES.human],
    });
    const builder = await seedActor({
      id: "fstop1-builder",
      displayName: "Builder",
      role: "builder_agent",
      scopes: ["tasks:read", "tasks:claim", "tasks:write", "projects:write"],
    });
    const reviewer = await seedActor({
      id: "fstop1-reviewer",
      displayName: "Reviewer",
      role: "reviewer_agent",
      scopes: ["tasks:read", "reviews:write", "projects:write"],
    });
    const triage = await seedActor({
      id: "fstop1-triage",
      displayName: "Triage",
      role: "triage_agent",
      scopes: ["tasks:read", "tasks:write", "projects:write"],
    });
    const system = await seedActor({
      id: "fstop1-system",
      displayName: "System",
      role: "system",
      scopes: ["*"],
    });

    const item = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Protected item",
      specMarkdown: "Do not mutate on invalid stop",
      acceptanceCriteria: ["Stays leased"],
      budget: project.defaultBudget,
      trustBoundaryGlobs: project.trustBoundaryGlobs,
      createdBy: human.actor.id,
    });
    const lease = await stub.claimTask({
      workItemId: item.id,
      actorId: builder.actor.id,
    });

    const sockets: TrackedSocket[] = [];
    try {
      const workerWs = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}/worker?clientId=wrk-fstop-auth&name=AuthBuilder&runtime=codex`,
        { Authorization: `Bearer ${builder.token}` },
        sockets
      );
      await workerWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg) => msg.kind === "worker_registered",
        "worker_registered"
      );

      workerWs.ws.send(
        JSON.stringify({
          kind: "worker_status",
          status: "busy",
          activeJobs: [
            {
              runId: "run-auth-1",
              workItemId: item.id,
              itemKey: item.itemKey,
              startedAt: new Date().toISOString(),
              fencingToken: lease.fencingToken,
              pid: 4242,
              branch: "feat/fstop1-1",
            },
          ],
        })
      );
      await workerWs.waitForJson(
        WorkerServerToClientMessageSchema,
        () => false,
        "settle",
        100
      ).catch(() => undefined);

      // Non-human roles forbidden even with projects:write / *
      for (const actor of [builder, reviewer, triage, system]) {
        const res = await postJson(
          `/api/v1/projects/${project.id}/worker-jobs/stop`,
          actor.token,
          { clientId: "wrk-fstop-auth", runId: "run-auth-1", reason: "nope" }
        );
        expect(res.status).toBe(403);
      }

      // Malformed JSON
      const badJsonRes = await SELF.fetch(
        `https://example.com/api/v1/projects/${project.id}/worker-jobs/stop`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${human.token}`,
          },
          body: "{not-json",
        }
      );
      expect(badJsonRes.status).toBe(400);

      // Missing fields
      const missingFieldsRes = await postJson(
        `/api/v1/projects/${project.id}/worker-jobs/stop`,
        human.token,
        { clientId: "wrk-fstop-auth" }
      );
      expect(missingFieldsRes.status).toBe(400);

      // Reason > 300 chars
      const longReasonRes = await postJson(
        `/api/v1/projects/${project.id}/worker-jobs/stop`,
        human.token,
        { clientId: "wrk-fstop-auth", runId: "run-auth-1", reason: "x".repeat(301) }
      );
      expect(longReasonRes.status).toBe(400);

      // Unknown clientId -> 404
      const unknownClientRes = await postJson(
        `/api/v1/projects/${project.id}/worker-jobs/stop`,
        human.token,
        { clientId: "wrk-does-not-exist", runId: "run-auth-1" }
      );
      expect(unknownClientRes.status).toBe(404);

      // Missing runId on connected worker -> 409
      const missingRunRes = await postJson(
        `/api/v1/projects/${project.id}/worker-jobs/stop`,
        human.token,
        { clientId: "wrk-fstop-auth", runId: "run-missing" }
      );
      expect(missingRunRes.status).toBe(409);

      // Disconnected worker -> 409
      const discWs = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}/worker?clientId=wrk-fstop-disc&name=DiscBuilder&runtime=codex`,
        { Authorization: `Bearer ${builder.token}` },
        sockets
      );
      await discWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg) => msg.kind === "worker_registered",
        "disc registered"
      );
      await discWs.closeAndWait(1000, "bye");
      await stub.listWorkerClients({ projectId: project.id, includeDisconnected: true });

      const discRes = await postJson(
        `/api/v1/projects/${project.id}/worker-jobs/stop`,
        human.token,
        { clientId: "wrk-fstop-disc", runId: "run-auth-1" }
      );
      expect(discRes.status).toBe(409);

      // No stop_job frames sent and item remains leased
      expect(parseWorkerMessages(workerWs).filter((m) => m.kind === "stop_job")).toHaveLength(0);
      const itemRes = await SELF.fetch(`https://example.com/api/v1/work-items/${item.id}`, {
        headers: { Authorization: `Bearer ${human.token}` },
      });
      const itemBody = await itemRes.json<{ workItem: { status: string; activeLeaseActorId: string | null } }>();
      expect(itemBody.workItem.status).toBe("leased");
      expect(itemBody.workItem.activeLeaseActorId).toBe(builder.actor.id);
    } finally {
      for (const s of sockets) {
        await s.closeAndWait(1000, "test_cleanup");
      }
      await stub.listWorkerClients({ projectId: project.id });
    }
  });

  it("stops leased and in_progress builder jobs, sends targeted WS frame only, suppresses backlog_ready, deduplicates, and emits worker_job_stopped", async () => {
    const project = await seedProject({ key: "FSTOPB" });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);

    const human = await seedActor({
      id: "fstopb-human",
      displayName: "Operator B",
      role: "human",
      scopes: [...ROLE_DEFAULT_SCOPES.human],
    });
    const builder = await seedActor({
      id: "fstopb-builder",
      displayName: "Builder B",
      role: "builder_agent",
      scopes: [...ROLE_DEFAULT_SCOPES.builder_agent],
    });
    const pm = await seedActor({
      id: "fstopb-pm",
      displayName: "PM B",
      role: "triage_agent",
      scopes: [...ROLE_DEFAULT_SCOPES.triage_agent],
    });

    const leasedItem = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Leased hung job",
      specMarkdown: "Hung right after claim",
      acceptanceCriteria: ["Stopped cleanly"],
      budget: project.defaultBudget,
      trustBoundaryGlobs: project.trustBoundaryGlobs,
      createdBy: human.actor.id,
    });
    const leasedClaim = await stub.claimTask({
      workItemId: leasedItem.id,
      actorId: builder.actor.id,
    });

    const inProgItem = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "In-progress hung job",
      specMarkdown: "Hung after checkpoint",
      acceptanceCriteria: ["Preserves checkpoint"],
      budget: project.defaultBudget,
      trustBoundaryGlobs: project.trustBoundaryGlobs,
      createdBy: human.actor.id,
    });
    const expiredClaim = await stub.claimTask({
      workItemId: inProgItem.id,
      actorId: builder.actor.id,
      ttlSeconds: 30,
    });
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE work_item_state SET lease_expires_at = ? WHERE work_item_id = ?",
        Date.now() - 1000,
        inProgItem.id
      );
    });
    expect(expiredClaim.fencingToken).toBe(1);
    const inProgClaim = await stub.claimTask({
      workItemId: inProgItem.id,
      actorId: builder.actor.id,
    });
    expect(inProgClaim.fencingToken).toBe(2);
    await stub.saveCheckpoint({
      workItemId: inProgItem.id,
      actorId: builder.actor.id,
      fencingToken: inProgClaim.fencingToken,
      summary: "Partial work before hang",
      nextStep: "Finish tests",
    });

    const sockets: TrackedSocket[] = [];
    try {
      const viewer = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}`,
        { Authorization: `Bearer ${human.token}` },
        sockets
      );
      const targetWs = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}/worker?clientId=wrk-fstop-target&name=TargetBuilder&runtime=codex`,
        { Authorization: `Bearer ${builder.token}` },
        sockets
      );
      const bystanderWs = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}/worker?clientId=wrk-fstop-other&name=OtherBuilder&runtime=codex`,
        { Authorization: `Bearer ${builder.token}` },
        sockets
      );
      const pmWs = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}/worker?clientId=wrk-fstop-pm&name=PmListener&role=pm&runtime=codex`,
        { Authorization: `Bearer ${pm.token}` },
        sockets
      );

      for (const s of [targetWs, bystanderWs, pmWs]) {
        await s.waitForJson(
          WorkerServerToClientMessageSchema,
          (msg) => msg.kind === "worker_registered",
          "worker_registered"
        );
      }

      const startedAt = new Date().toISOString();
      const jobLeased = {
        runId: "run-leased-1",
        workItemId: leasedItem.id,
        itemKey: leasedItem.itemKey,
        startedAt,
        fencingToken: leasedClaim.fencingToken,
        pid: 1001,
        branch: "feat/fstopb-1",
      };
      const jobInProg = {
        runId: "run-inprog-2",
        workItemId: inProgItem.id,
        itemKey: inProgItem.itemKey,
        startedAt,
        fencingToken: inProgClaim.fencingToken,
        pid: 1002,
        branch: "feat/fstopb-2",
      };
      targetWs.ws.send(
        JSON.stringify({
          kind: "worker_status",
          status: "busy",
          activeJobs: [jobLeased, jobInProg],
        })
      );
      await viewer.waitForJson(
        ViewerBoardEventSchema,
        (ev) =>
          ev.kind === "worker_status_updated" &&
          ev.clientId === "wrk-fstop-target" &&
          ev.activeJobCount === 2,
        "target busy 2 jobs"
      );

      // Stop leased job
      const stopLeasedRes = await postJson(
        `/api/v1/projects/${project.id}/worker-jobs/stop`,
        human.token,
        {
          clientId: "wrk-fstop-target",
          runId: "run-leased-1",
          reason: "stuck cloning",
        }
      );
      expect(stopLeasedRes.status).toBe(200);
      const stopLeasedBody = await parseJsonResponse(stopLeasedRes, StopWorkerJobResponseSchema);
      expect(stopLeasedBody.requested).toBe(true);
      expect(stopLeasedBody.previousStatus).toBe("leased");
      expect(stopLeasedBody.nextStatus).toBe("backlog");
      expect(stopLeasedBody.reason).toBe("stuck cloning");
      expect(stopLeasedBody.requestedBy).toBe(human.actor.id);
      expect(stopLeasedBody.releasedReviewLeaseId).toBeNull();

      const stopMsg1 = await targetWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg): msg is Extract<WorkerServerToClientMessage, { kind: "stop_job" }> =>
          msg.kind === "stop_job" && msg.runId === "run-leased-1",
        "stop_job leased"
      );
      expect(stopMsg1.workItemId).toBe(leasedItem.id);
      expect(stopMsg1.reason).toBe("stuck cloning");
      expect(stopMsg1.requestedBy).toBe(human.actor.id);

      const stopRequestedEv = await viewer.waitForJson(
        ViewerBoardEventSchema,
        (ev) => ev.kind === "worker_job_stop_requested" && ev["runId"] === "run-leased-1",
        "worker_job_stop_requested"
      );
      expect(stopRequestedEv["actorId"]).toBe(human.actor.id);
      expect(stopRequestedEv.reason).toBe("stuck cloning");

      const transEv1 = await viewer.waitForJson(
        ViewerBoardEventSchema,
        (ev) =>
          ev.kind === "work_item_transitioned" &&
          ev["workItemId"] === leasedItem.id &&
          ev["toStatus"] === "backlog",
        "transitioned leased->backlog"
      );
      expect(transEv1["fromStatus"]).toBe("leased");
      expect(transEv1["cause"]).toBe("force_stop");
      expect(transEv1.reason).toBe("stuck cloning");

      // Repeating stop returns 409 with no duplicate WS frame or events
      const dupRes = await postJson(
        `/api/v1/projects/${project.id}/worker-jobs/stop`,
        human.token,
        {
          clientId: "wrk-fstop-target",
          runId: "run-leased-1",
          reason: "again",
        }
      );
      expect(dupRes.status).toBe(409);

      // Stop in_progress job
      const stopInProgRes = await postJson(
        `/api/v1/projects/${project.id}/worker-jobs/stop`,
        human.token,
        {
          clientId: "wrk-fstop-target",
          runId: "run-inprog-2",
          reason: "looping tool calls",
        }
      );
      expect(stopInProgRes.status).toBe(200);
      const stopInProgBody = await parseJsonResponse(stopInProgRes, StopWorkerJobResponseSchema);
      expect(stopInProgBody.previousStatus).toBe("in_progress");
      expect(stopInProgBody.nextStatus).toBe("backlog");

      await targetWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg) => msg.kind === "stop_job" && msg.runId === "run-inprog-2",
        "stop_job in_progress"
      );

      // Verify bystander received 0 stop_job frames, PM received 0 backlog_ready frames
      expect(parseWorkerMessages(targetWs).filter((m) => m.kind === "stop_job")).toHaveLength(2);
      expect(parseWorkerMessages(bystanderWs).filter((m) => m.kind === "stop_job")).toHaveLength(0);
      expect(parseWorkerMessages(pmWs).filter((m) => m.kind === "backlog_ready")).toHaveLength(0);

      // Check D1 work item state: backlog, lease cleared, attemptsUsed & checkpoint preserved
      const inProgDetailRes = await SELF.fetch(
        `https://example.com/api/v1/work-items/${inProgItem.id}`,
        { headers: { Authorization: `Bearer ${human.token}` } }
      );
      const inProgDetail = await inProgDetailRes.json<{
        workItem: {
          status: string;
          activeLeaseActorId: string | null;
          leaseExpiresAt: string | null;
          attemptsUsed: number;
        };
        checkpoints: Array<{ summary: string }>;
      }>();
      expect(inProgDetail.workItem.status).toBe("backlog");
      expect(inProgDetail.workItem.activeLeaseActorId).toBeNull();
      expect(inProgDetail.workItem.leaseExpiresAt).toBeNull();
      expect(inProgDetail.workItem.attemptsUsed).toBe(1);
      expect(inProgDetail.checkpoints).toHaveLength(1);
      expect(inProgDetail.checkpoints[0]?.summary).toBe("Partial work before hang");

      // Subsequent worker_status omitting run-leased-1 emits worker_job_stopped ONLY for run-leased-1
      targetWs.ws.send(
        JSON.stringify({
          kind: "worker_status",
          status: "busy",
          activeJobs: [jobInProg],
        })
      );
      const stoppedEv1 = await viewer.waitForJson(
        ViewerBoardEventSchema,
        (ev) => ev.kind === "worker_job_stopped" && ev["runId"] === "run-leased-1",
        "worker_job_stopped run-leased-1"
      );
      expect(stoppedEv1["workItemId"]).toBe(leasedItem.id);
      expect(stoppedEv1["actorId"]).toBe(human.actor.id);

      // Disconnecting while run-inprog-2 still pending clears worker_job_stops and emits worker_job_stopped
      await targetWs.closeAndWait(1000, "operator_killed");
      await viewer.waitForJson(
        ViewerBoardEventSchema,
        (ev) => ev.kind === "worker_job_stopped" && ev["runId"] === "run-inprog-2",
        "worker_job_stopped on disconnect"
      );
      await runInDurableObject(stub, async (_instance, state) => {
        const count = state.storage.sql
          .exec("SELECT COUNT(*) AS cnt FROM worker_job_stops WHERE client_id = ?", "wrk-fstop-target")
          .one();
        expect(ReviewLeaseCountRowSchema.parse(count).cnt).toBe(0);
      });
    } finally {
      for (const s of sockets) {
        await s.closeAndWait(1000, "test_cleanup");
      }
      await stub.listWorkerClients({ projectId: project.id });
    }
  });

  it("stops PM job in specifying.claimed and reviewer job in in_review", async () => {
    const project = await seedProject({ key: "FSTOPS" });
    const repo = await addProjectRepository(env.DB, project.id, {
      owner: "acme",
      repo: "fstop-repo",
      installationId: 77,
    });
    const stub = env.PROJECT_COORDINATOR.getByName(project.id);

    const human = await seedActor({
      id: "fstops-human",
      displayName: "Operator S",
      role: "human",
      scopes: [...ROLE_DEFAULT_SCOPES.human],
    });
    const pm = await seedActor({
      id: "fstops-pm",
      displayName: "PM S",
      role: "triage_agent",
      scopes: [...ROLE_DEFAULT_SCOPES.triage_agent],
    });
    const builder = await seedActor({
      id: "fstops-builder",
      displayName: "Builder S",
      role: "builder_agent",
      scopes: [...ROLE_DEFAULT_SCOPES.builder_agent],
    });
    const reviewer1 = await seedActor({
      id: "fstops-reviewer-1",
      displayName: "Reviewer 1",
      role: "reviewer_agent",
      scopes: [...ROLE_DEFAULT_SCOPES.reviewer_agent],
    });
    const reviewer2 = await seedActor({
      id: "fstops-reviewer-2",
      displayName: "Reviewer 2",
      role: "reviewer_agent",
      scopes: [...ROLE_DEFAULT_SCOPES.reviewer_agent],
    });

    // PM specifying.claimed item
    const specItem = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Specifying item",
      specMarkdown: "",
      acceptanceCriteria: [],
      status: "backlog",
      budget: project.defaultBudget,
      trustBoundaryGlobs: project.trustBoundaryGlobs,
      createdBy: human.actor.id,
    });
    await stub.updateWorkItem({
      workItemId: specItem.id,
      actorId: pm.actor.id,
      actorRole: pm.actor.role,
      status: "specifying",
      expectedStatus: "backlog",
      leaseTtlSeconds: 900,
    });

    // Reviewer in_review item
    const reviewItem = await stub.registerWorkItem({
      projectId: project.id,
      projectKey: project.key,
      type: "feature",
      title: "Review item",
      specMarkdown: "Ready for review",
      acceptanceCriteria: ["Reviewed"],
      targetRepoId: repo.id,
      budget: project.defaultBudget,
      trustBoundaryGlobs: project.trustBoundaryGlobs,
      createdBy: human.actor.id,
    });
    const bLease = await stub.claimTask({
      workItemId: reviewItem.id,
      actorId: builder.actor.id,
    });
    await stub.submitForReview({
      workItemId: reviewItem.id,
      actorId: builder.actor.id,
      fencingToken: bLease.fencingToken,
      summary: "PR ready",
      filesChanged: ["src/index.ts"],
      pullRequest: {
        repoId: repo.id,
        prNumber: 9,
        prUrl: "https://github.com/acme/fstop-repo/pull/9",
        branchName: "feat/fstops-2",
        headSha: "revsha9999",
        ciStatus: "success",
      },
    });
    const rLease = await stub.claimReview({
      workItemId: reviewItem.id,
      actorId: reviewer1.actor.id,
      actorRole: reviewer1.actor.role,
      focus: "code",
      reviewedSha: "revsha9999",
    });

    const sockets: TrackedSocket[] = [];
    try {
      const viewer = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}`,
        { Authorization: `Bearer ${human.token}` },
        sockets
      );
      const pmWs = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}/worker?clientId=wrk-fstops-pm&name=PmWorker&role=pm&runtime=codex`,
        { Authorization: `Bearer ${pm.token}` },
        sockets
      );
      const revWs = await openTrackedWs(
        `https://example.com/ws/projects/${project.id}/worker?clientId=wrk-fstops-rev&name=RevWorker&role=reviewer&reviewFocus=code&runtime=codex`,
        { Authorization: `Bearer ${reviewer1.token}` },
        sockets
      );
      await pmWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg) => msg.kind === "worker_registered",
        "pm registered"
      );
      await revWs.waitForJson(
        WorkerServerToClientMessageSchema,
        (msg) => msg.kind === "worker_registered",
        "rev registered"
      );

      const nowIso = new Date().toISOString();
      pmWs.ws.send(
        JSON.stringify({
          kind: "worker_status",
          status: "busy",
          activeJobs: [
            {
              runId: "run-pm-1",
              workItemId: specItem.id,
              itemKey: specItem.itemKey,
              startedAt: nowIso,
              fencingToken: null,
              pid: 2001,
              branch: null,
            },
          ],
        })
      );
      revWs.ws.send(
        JSON.stringify({
          kind: "worker_status",
          status: "busy",
          activeJobs: [
            {
              runId: "run-rev-1",
              workItemId: reviewItem.id,
              itemKey: reviewItem.itemKey,
              startedAt: nowIso,
              fencingToken: null,
              pid: 3001,
              branch: "feat/fstops-2",
              focus: "code",
              reviewedSha: "revsha9999",
            },
          ],
        })
      );
      await viewer.waitForJson(
        ViewerBoardEventSchema,
        (ev) => ev.kind === "worker_status_updated" && ev.clientId === "wrk-fstops-pm",
        "pm busy"
      );
      await viewer.waitForJson(
        ViewerBoardEventSchema,
        (ev) => ev.kind === "worker_status_updated" && ev.clientId === "wrk-fstops-rev",
        "rev busy"
      );

      // Stop PM job -> backlog, lease cleared
      const stopPmRes = await postJson(
        `/api/v1/projects/${project.id}/worker-jobs/stop`,
        human.token,
        { clientId: "wrk-fstops-pm", runId: "run-pm-1", reason: "pm stalled" }
      );
      expect(stopPmRes.status).toBe(200);
      const stopPmBody = await parseJsonResponse(stopPmRes, StopWorkerJobResponseSchema);
      expect(stopPmBody.previousStatus).toBe("specifying");
      expect(stopPmBody.nextStatus).toBe("backlog");

      const specDetailRes = await SELF.fetch(
        `https://example.com/api/v1/work-items/${specItem.id}`,
        { headers: { Authorization: `Bearer ${human.token}` } }
      );
      const specDetail = await specDetailRes.json<{
        workItem: {
          status: string;
          activeLeaseActorId: string | null;
          leaseExpiresAt: string | null;
          attemptsUsed: number;
        };
      }>();
      expect(specDetail.workItem.status).toBe("backlog");
      expect(specDetail.workItem.activeLeaseActorId).toBeNull();
      expect(specDetail.workItem.leaseExpiresAt).toBeNull();
      expect(specDetail.workItem.attemptsUsed).toBe(0);

      // Stop Reviewer job -> review lease released with operator_force_stop, stays in_review, claimable by reviewer2
      const stopRevRes = await postJson(
        `/api/v1/projects/${project.id}/worker-jobs/stop`,
        human.token,
        { clientId: "wrk-fstops-rev", runId: "run-rev-1", reason: "reviewer hung" }
      );
      expect(stopRevRes.status).toBe(200);
      const stopRevBody = await parseJsonResponse(stopRevRes, StopWorkerJobResponseSchema);
      expect(stopRevBody.previousStatus).toBe("in_review");
      expect(stopRevBody.nextStatus).toBe("in_review");
      expect(stopRevBody.releasedReviewLeaseId).toBe(rLease.leaseId);

      const relEv = await viewer.waitForJson(
        ViewerBoardEventSchema,
        (ev) => ev.kind === "review_lease_released" && ev["leaseId"] === rLease.leaseId,
        "review_lease_released"
      );
      expect(relEv.reason).toBe("operator_force_stop");

      await assertReviewLeaseCount(stub, reviewItem.id, 0);

      const claimByRev2 = await postJson(
        `/api/v1/work-items/${reviewItem.id}/claim-review`,
        reviewer2.token,
        { focus: "code", reviewedSha: "revsha9999" }
      );
      expect(claimByRev2.status).toBe(200);
      const claim2Body = await parseJsonResponse(claimByRev2, ClaimReviewResponseSchema);
      expect(claim2Body.actorId).toBe(reviewer2.actor.id);
    } finally {
      for (const s of sockets) {
        await s.closeAndWait(1000, "test_cleanup");
      }
      await stub.listWorkerClients({ projectId: project.id });
    }
  });
});
