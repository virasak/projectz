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
import type { AuthenticatedActor } from "../src/domain/types";
import {
  WORKER_HEARTBEAT_TIMEOUT_MS,
  WorkerClientsResponseSchema,
  type WorkerServerToClientMessage,
  WorkerServerToClientMessageSchema,
} from "../src/domain/worker-protocol";
import { handleMcpRequest } from "../src/mcp/server";
import { applyTestMigrations, parseJsonResponse, seedActor, seedProject } from "./helpers";

interface WaitForJsonFn {
  <T, U extends T>(
    schema: z.ZodType<T>,
    predicate: (value: T) => value is U,
    label: string,
    timeoutMs?: number
  ): Promise<U>;
  <T>(
    schema: z.ZodType<T>,
    predicate: (value: T) => boolean,
    label: string,
    timeoutMs?: number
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
    timeoutMs = 3000
  ): Promise<T> => {
    const findMatch = (): T | null => {
      for (const raw of messages) {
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
