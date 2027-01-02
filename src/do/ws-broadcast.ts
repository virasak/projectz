import type { z } from "zod";
import { ProjectEventRowSchema } from "../domain/schemas";
import {
  DEFAULT_REVIEW_FOCUS,
  type ReviewTasksResponse,
  type WorkerClientRole,
  type WorkerServerToClientMessage,
} from "../domain/worker-protocol";
import { logWarn } from "../lib/logger";
import { listBacklogTasks, listReadyTasks } from "../services/work-items";
import {
  parseWsAttachment,
  toWorkerBacklogTicket,
  toWorkerReadyTicket,
  WorkerClientIdRowSchema,
  type WsAttachment,
} from "./types";

export interface WsBroadcastDeps {
  ctx: DurableObjectState;
  env: Env;
  isDispatchPausedSync(projectId: string): boolean;
  listReviewTasks(options: {
    projectId: string;
    focus?: string;
    lane?: string;
    limit?: number;
    workItemIds?: string[];
  }): Promise<ReviewTasksResponse>;
}

export function safeSendJson(socket: WebSocket, payload: unknown): void {
  try {
    socket.send(JSON.stringify(payload));
  } catch {
    // Closed or broken socket will be cleaned up by runtime.
  }
}

export function broadcastJson(ctx: DurableObjectState, payload: Record<string, unknown>): void {
  const serialized = JSON.stringify(payload);
  for (const socket of ctx.getWebSockets("viewer")) {
    try {
      socket.send(serialized);
    } catch {
      // Closed or broken socket will be cleaned up by runtime.
    }
  }
}

export function sendWorkerError(ws: WebSocket, code: string, message: string): void {
  const errorMsg: WorkerServerToClientMessage = {
    kind: "error",
    code,
    message,
  };
  safeSendJson(ws, errorMsg);
}

export async function handleViewerWebSocketConnect(
  ctx: DurableObjectState,
  env: Env,
  url: URL
): Promise<Response> {
  const pathMatch = url.pathname.match(/\/ws\/projects\/([^/]+)\/?$/);
  let decodedProjectId: string | null = null;
  if (pathMatch?.[1]) {
    try {
      decodedProjectId = decodeURIComponent(pathMatch[1]);
    } catch {
      // Intentionally not logged: malformed percent-encoded project ID is returned as 400.
      return new Response("Invalid project ID encoding", { status: 400 });
    }
  }

  const afterSeqParam = url.searchParams.get("afterSeq");
  const laneParam = url.searchParams.get("lane");
  let replayRows: Array<z.infer<typeof ProjectEventRowSchema>> = [];
  let replayTruncated = false;
  let afterSeq: number | null = null;

  if (afterSeqParam !== null) {
    if (!/^\d+$/.test(afterSeqParam)) {
      return new Response("Invalid afterSeq", { status: 400 });
    }
    afterSeq = Number(afterSeqParam);
    let projectId = decodedProjectId;
    if (!projectId) {
      const stateRow = ctx.storage.sql
        .exec("SELECT project_id FROM work_item_state LIMIT 1")
        .toArray()[0] as { project_id?: unknown } | undefined;
      if (stateRow && typeof stateRow.project_id === "string") {
        projectId = stateRow.project_id;
      }
    }

    if (projectId) {
      const res = laneParam
        ? await env.DB.prepare(
            `SELECT * FROM project_events
             WHERE project_id = ? AND seq > ? AND (lane IS NULL OR lane = ?)
             ORDER BY seq ASC LIMIT 201`
          )
            .bind(projectId, afterSeq, laneParam)
            .all()
        : await env.DB.prepare(
            `SELECT * FROM project_events
             WHERE project_id = ? AND seq > ?
             ORDER BY seq ASC LIMIT 201`
          )
            .bind(projectId, afterSeq)
            .all();
      const parsedRows = res.results.map((r) => ProjectEventRowSchema.parse(r));
      if (parsedRows.length > 200) {
        replayTruncated = true;
        replayRows = parsedRows.slice(0, 200);
      } else {
        replayRows = parsedRows;
      }
    }
  }

  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];
  ctx.acceptWebSocket(server, ["viewer"]);
  server.serializeAttachment({ kind: "viewer" });

  for (const row of replayRows) {
    let parsedPayload: Record<string, unknown> = {};
    try {
      const raw = JSON.parse(row.payload_json);
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        parsedPayload = raw as Record<string, unknown>;
      } else {
        logWarn("ws_replay_payload_invalid_shape", { seq: row.seq });
      }
    } catch (error) {
      logWarn("ws_replay_payload_parse_failed", { seq: row.seq, error });
      parsedPayload = {};
    }
    server.send(
      JSON.stringify({
        ...parsedPayload,
        seq: row.seq,
        eventLine: row.event_line,
      })
    );
  }

  if (replayTruncated && afterSeq !== null) {
    server.send(
      JSON.stringify({
        kind: "replay_truncated",
        afterSeq,
        lastReplayedSeq: replayRows[replayRows.length - 1]?.seq ?? afterSeq,
        limit: 200,
      })
    );
  }

  return new Response(null, { status: 101, webSocket: client });
}

export function getEligibleWorkerSockets(
  ctx: DurableObjectState,
  role: WorkerClientRole
): Array<{ socket: WebSocket; attachment: Extract<WsAttachment, { kind: "worker" }> }> {
  const workerSockets = ctx.getWebSockets("worker");
  if (workerSockets.length === 0) {
    return [];
  }

  const activeRows = ctx.storage.sql
    .exec("SELECT client_id FROM worker_clients WHERE status IN ('idle', 'busy')")
    .toArray();
  const eligibleClientIds = new Set<string>();
  for (const raw of activeRows) {
    const parsed = WorkerClientIdRowSchema.safeParse(raw);
    if (parsed.success) {
      eligibleClientIds.add(parsed.data.client_id);
    }
  }
  if (eligibleClientIds.size === 0) {
    return [];
  }

  const matches: Array<{
    socket: WebSocket;
    attachment: Extract<WsAttachment, { kind: "worker" }>;
  }> = [];
  for (const socket of workerSockets) {
    const attachment = parseWsAttachment(socket);
    if (
      attachment?.kind === "worker" &&
      attachment.role === role &&
      eligibleClientIds.has(attachment.clientId)
    ) {
      matches.push({ socket, attachment });
    }
  }
  return matches;
}

export async function pushReadySnapshotsToBuilders(
  deps: WsBroadcastDeps,
  projectId: string,
  clearOnly: boolean
): Promise<void> {
  const builderSockets = getEligibleWorkerSockets(deps.ctx, "builder");
  if (builderSockets.length === 0) {
    return;
  }

  const timestamp = new Date().toISOString();
  if (clearOnly) {
    for (const { socket } of builderSockets) {
      const message: WorkerServerToClientMessage = {
        kind: "ready_snapshot",
        projectId,
        readyTickets: [],
        timestamp,
      };
      safeSendJson(socket, message);
    }
    return;
  }

  const readyItems = await listReadyTasks(deps.env.DB, { projectId, limit: 100 });
  const tickets = readyItems
    .filter((item) => item.status === "ready" || item.status === "changes_requested")
    .map(toWorkerReadyTicket);

  if (deps.isDispatchPausedSync(projectId)) {
    return;
  }

  for (const { socket, attachment } of builderSockets) {
    const readyTickets =
      attachment.lane === null
        ? tickets
        : tickets.filter((ticket) => ticket.lane === attachment.lane);
    const message: WorkerServerToClientMessage = {
      kind: "ready_snapshot",
      projectId,
      readyTickets,
      timestamp,
    };
    safeSendJson(socket, message);
  }
}

export async function pushReviewSnapshotsToReviewers(
  deps: WsBroadcastDeps,
  projectId: string,
  clearOnly: boolean
): Promise<void> {
  const reviewerSockets = getEligibleWorkerSockets(deps.ctx, "reviewer");
  if (reviewerSockets.length === 0) {
    return;
  }

  const timestamp = new Date().toISOString();
  if (clearOnly) {
    for (const { socket } of reviewerSockets) {
      const message: WorkerServerToClientMessage = {
        kind: "review_snapshot",
        projectId,
        reviewTickets: [],
        timestamp,
      };
      safeSendJson(socket, message);
    }
    return;
  }

  const socketsByFocus = new Map<
    string,
    Array<{ socket: WebSocket; attachment: Extract<WsAttachment, { kind: "worker" }> }>
  >();
  for (const entry of reviewerSockets) {
    const focus = entry.attachment.reviewFocus ?? DEFAULT_REVIEW_FOCUS;
    const list = socketsByFocus.get(focus) ?? [];
    list.push(entry);
    socketsByFocus.set(focus, list);
  }

  for (const [focus, entries] of socketsByFocus.entries()) {
    const { items } = await deps.listReviewTasks({
      projectId,
      focus,
      limit: 50,
    });
    if (deps.isDispatchPausedSync(projectId)) {
      return;
    }
    for (const { socket, attachment } of entries) {
      const reviewTickets =
        attachment.lane === null
          ? items
          : items.filter((ticket) => ticket.lane === attachment.lane);
      const message: WorkerServerToClientMessage = {
        kind: "review_snapshot",
        projectId,
        reviewTickets,
        timestamp,
      };
      safeSendJson(socket, message);
    }
  }
}

export async function notifyWorkersReady(
  deps: WsBroadcastDeps,
  projectId: string,
  workItemIds: string[],
  reason: string
): Promise<void> {
  if (workItemIds.length === 0 || deps.isDispatchPausedSync(projectId)) {
    return;
  }
  const builderSockets = getEligibleWorkerSockets(deps.ctx, "builder");
  if (builderSockets.length === 0) {
    return;
  }

  const readyItems = await listReadyTasks(deps.env.DB, { projectId, limit: 100 });
  const targetIds = new Set(workItemIds);
  const matchingTickets = readyItems
    .filter(
      (item) =>
        targetIds.has(item.id) && (item.status === "ready" || item.status === "changes_requested")
    )
    .map(toWorkerReadyTicket);

  if (matchingTickets.length === 0 || deps.isDispatchPausedSync(projectId)) {
    return;
  }

  const timestamp = new Date().toISOString();
  for (const { socket, attachment } of builderSockets) {
    for (const ticket of matchingTickets) {
      if (attachment.lane !== null && attachment.lane !== ticket.lane) {
        continue;
      }
      const message: WorkerServerToClientMessage = {
        kind: "ticket_ready",
        projectId,
        ticket,
        reason,
        timestamp,
      };
      safeSendJson(socket, message);
    }
  }
}

export async function notifyTriageWorkersBacklog(
  deps: WsBroadcastDeps,
  projectId: string,
  workItemIds: string[],
  reason: string
): Promise<void> {
  if (workItemIds.length === 0) {
    return;
  }
  const triageSockets = getEligibleWorkerSockets(deps.ctx, "triage");
  if (triageSockets.length === 0) {
    return;
  }

  const backlogItems = await listBacklogTasks(deps.env.DB, {
    projectId,
    workItemIds,
    limit: Math.min(100, workItemIds.length),
  });
  const targetIds = new Set(workItemIds);
  const matchingTickets = backlogItems
    .filter((item) => targetIds.has(item.id) && item.status === "backlog")
    .map(toWorkerBacklogTicket);

  if (matchingTickets.length === 0) {
    return;
  }

  const timestamp = new Date().toISOString();
  for (const { socket, attachment } of triageSockets) {
    for (const ticket of matchingTickets) {
      if (attachment.lane !== null && attachment.lane !== ticket.lane) {
        continue;
      }
      const message: WorkerServerToClientMessage = {
        kind: "backlog_ready",
        projectId,
        ticket,
        reason,
        timestamp,
      };
      safeSendJson(socket, message);
    }
  }
}

export async function notifyReviewersReady(
  deps: WsBroadcastDeps,
  projectId: string,
  workItemIds: string[],
  reason: string
): Promise<void> {
  if (workItemIds.length === 0 || deps.isDispatchPausedSync(projectId)) {
    return;
  }
  const reviewerSockets = getEligibleWorkerSockets(deps.ctx, "reviewer");
  if (reviewerSockets.length === 0) {
    return;
  }

  const socketsByFocus = new Map<
    string,
    Array<{ socket: WebSocket; attachment: Extract<WsAttachment, { kind: "worker" }> }>
  >();
  for (const entry of reviewerSockets) {
    const focus = entry.attachment.reviewFocus ?? DEFAULT_REVIEW_FOCUS;
    const list = socketsByFocus.get(focus) ?? [];
    list.push(entry);
    socketsByFocus.set(focus, list);
  }

  const timestamp = new Date().toISOString();
  for (const [focus, entries] of socketsByFocus.entries()) {
    const { items } = await deps.listReviewTasks({
      projectId,
      focus,
      workItemIds,
      limit: workItemIds.length,
    });
    if (items.length === 0) {
      continue;
    }
    if (deps.isDispatchPausedSync(projectId)) {
      return;
    }
    for (const { socket, attachment } of entries) {
      for (const ticket of items) {
        if (attachment.lane !== null && attachment.lane !== ticket.lane) {
          continue;
        }
        const message: WorkerServerToClientMessage = {
          kind: "review_ready",
          projectId,
          ticket,
          reason,
          timestamp,
        };
        safeSendJson(socket, message);
      }
    }
  }
}
