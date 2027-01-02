import type { BoardEvent } from "../domain/types";
import { generateUlid } from "../domain/ulid";
import {
  DEFAULT_REVIEW_FOCUS,
  type ReviewTasksResponse,
  WORKER_HEARTBEAT_INTERVAL_MS,
  WORKER_HEARTBEAT_TIMEOUT_MS,
  WORKER_LOG_MAX_MESSAGE_LENGTH,
  WORKER_LOG_RETENTION_PER_CLIENT,
  WORKER_LOG_RETENTION_PER_PROJECT,
  type WorkerClientRecord,
  type WorkerClientRole,
  type WorkerClientsResponse,
  WorkerClientToServerMessageSchema,
  WorkerHandshakeParamsSchema,
  type WorkerLogEntry,
  type WorkerLogInput,
  type WorkerLogKind,
  type WorkerLogLevel,
  type WorkerLogStream,
  type WorkerLogsAppendedEvent,
  type WorkerLogsResponse,
  type WorkerServerToClientMessage,
} from "../domain/worker-protocol";
import { listBacklogTasks, listReadyTasks } from "../services/work-items";
import {
  compareIsoDesc,
  DoWorkerClientRowSchema,
  DoWorkerDispatchStateRowSchema,
  type DoWorkerJobStopRow,
  DoWorkerJobStopRowSchema,
  DoWorkerLogRowSchema,
  LastInsertRowIdSchema,
  MaxLogIdRowSchema,
  ProjectIdRowSchema,
  parseDetailsJson,
  parseWorkerActiveJobs,
  parseWsAttachment,
  serializeDetailsJson,
  toWorkerBacklogTicket,
  toWorkerReadyTicket,
  WORKER_LOG_PRUNE_EVERY,
  type WsAttachment,
} from "./types";
import { sendWorkerError } from "./ws-broadcast";

export interface WorkerLogPruneState {
  logsSincePrune: number;
  pendingLogPruneClients: Set<string>;
  pendingLogPruneProjects: Set<string>;
}

export interface WorkerRegistryDeps {
  ctx: DurableObjectState;
  env: Env;
  logPruneState: WorkerLogPruneState;
  broadcast(payload: Record<string, unknown>): void;
  emitProjectEvent(
    event: BoardEvent,
    meta?: {
      lane?: string | null;
      workItemId?: string | null;
      source?: string;
      itemKey?: string | null;
    }
  ): Promise<void>;
  ensureAlarmArmed(nowMs: number): Promise<void>;
  rescheduleAlarm(): Promise<void>;
  pushReadySnapshotsToBuilders(projectId: string, clearOnly: boolean): Promise<void>;
  pushReviewSnapshotsToReviewers(projectId: string, clearOnly: boolean): Promise<void>;
  listReviewTasks(options: {
    projectId: string;
    focus?: string;
    lane?: string;
    limit?: number;
    workItemIds?: string[];
  }): Promise<ReviewTasksResponse>;
}

export function pruneWorkerLogsSync(
  sql: SqlStorage,
  projectIds: Iterable<string>,
  clientIds: Iterable<string>
): void {
  for (const clientId of clientIds) {
    sql.exec(
      `DELETE FROM worker_logs
       WHERE client_id = ?
         AND id NOT IN (
           SELECT id FROM worker_logs WHERE client_id = ? ORDER BY id DESC LIMIT ?
         )`,
      clientId,
      clientId,
      WORKER_LOG_RETENTION_PER_CLIENT
    );
  }

  for (const projectId of projectIds) {
    sql.exec(
      `DELETE FROM worker_logs
       WHERE project_id = ?
         AND id NOT IN (
           SELECT id FROM worker_logs WHERE project_id = ? ORDER BY id DESC LIMIT ?
         )`,
      projectId,
      projectId,
      WORKER_LOG_RETENTION_PER_PROJECT
    );
  }
}

export function getWorkerDispatchStateSync(
  sql: SqlStorage,
  projectId: string
): {
  dispatchPaused: boolean;
  dispatchPausedAt: string | null;
  dispatchPausedBy: string | null;
  dispatchPausedReason: string | null;
} {
  const raw = sql
    .exec("SELECT * FROM worker_dispatch_state WHERE project_id = ? LIMIT 1", projectId)
    .toArray()[0];
  if (!raw) {
    return {
      dispatchPaused: false,
      dispatchPausedAt: null,
      dispatchPausedBy: null,
      dispatchPausedReason: null,
    };
  }
  const row = DoWorkerDispatchStateRowSchema.parse(raw);
  return {
    dispatchPaused: row.paused !== 0,
    dispatchPausedAt: row.paused_at,
    dispatchPausedBy: row.paused_by,
    dispatchPausedReason: row.paused_reason,
  };
}

export function isDispatchPausedSync(sql: SqlStorage, projectId: string): boolean {
  return getWorkerDispatchStateSync(sql, projectId).dispatchPaused;
}

export function flushPendingWorkerLogPrunes(
  ctx: DurableObjectState,
  logPruneState: WorkerLogPruneState,
  resolveProjectId: () => string | null
): void {
  if (logPruneState.logsSincePrune > 0) {
    ctx.storage.transactionSync(() => {
      const projectIds = new Set(logPruneState.pendingLogPruneProjects);
      if (projectIds.size === 0) {
        const fallbackProjectId = resolveProjectId();
        if (fallbackProjectId) {
          projectIds.add(fallbackProjectId);
        }
      }
      pruneWorkerLogsSync(ctx.storage.sql, projectIds, logPruneState.pendingLogPruneClients);
    });
    logPruneState.logsSincePrune = 0;
    logPruneState.pendingLogPruneClients.clear();
    logPruneState.pendingLogPruneProjects.clear();
  }
}

export async function handleWorkerWebSocketConnect(
  deps: WorkerRegistryDeps,
  request: Request,
  url: URL
): Promise<Response> {
  const actorId = request.headers.get("X-Projectz-Actor-Id")?.trim();
  const actorDisplayName = request.headers.get("X-Projectz-Actor-Name")?.trim();
  if (!actorId || !actorDisplayName) {
    return Response.json(
      { error: { code: "UNAUTHORIZED", message: "Missing actor identity headers" } },
      { status: 401 }
    );
  }

  const projectId = request.headers.get("X-Projectz-Project-Id")?.trim();
  if (!projectId) {
    return Response.json(
      { error: { code: "BAD_REQUEST", message: "Missing project identity header" } },
      { status: 400 }
    );
  }

  const parsedParams = WorkerHandshakeParamsSchema.safeParse(
    Object.fromEntries(url.searchParams.entries())
  );
  if (!parsedParams.success) {
    return Response.json(
      {
        error: {
          code: "BAD_REQUEST",
          message: "Invalid worker handshake parameters",
          issues: parsedParams.error.issues,
        },
      },
      { status: 400 }
    );
  }

  const params = parsedParams.data;
  const clientId = params.clientId ?? `wrk_${generateUlid()}`;
  const hostname = params.hostname ?? "unknown";
  const clientName = params.name ?? clientId;
  const lane = params.lane ?? null;
  const runtime = params.runtime;
  const model = params.model ?? null;
  const effort = params.effort ?? null;
  const maxConcurrency = params.maxConcurrency;
  const version = params.version ?? null;
  const role: WorkerClientRole = params.role;
  const reviewFocus: string | null =
    role === "reviewer" ? (params.reviewFocus ?? DEFAULT_REVIEW_FOCUS) : null;
  const isAdvisory: boolean = role === "reviewer" ? params.isAdvisory : false;

  for (const existing of deps.ctx.getWebSockets(`worker:${clientId}`)) {
    try {
      existing.close(1000, "replaced");
    } catch {
      // Ignore already-closed sockets.
    }
  }

  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];
  deps.ctx.acceptWebSocket(server, ["worker", `worker:${clientId}`]);
  server.serializeAttachment({
    kind: "worker",
    clientId,
    projectId,
    actorId,
    actorDisplayName,
    clientName,
    hostname,
    lane,
    runtime,
    model,
    effort,
    maxConcurrency,
    version,
    role,
    reviewFocus,
    isAdvisory,
  });

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  deps.ctx.storage.sql.exec(
    `INSERT INTO worker_clients (
      client_id, project_id, actor_id, actor_display_name, client_name, hostname,
      lane, runtime, model, effort, max_concurrency, role, review_focus, is_advisory,
      status, active_jobs_json,
      completed_count, failed_count, version, connected_at, last_heartbeat_at,
      last_heartbeat_ms, disconnected_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'idle', '[]', 0, 0, ?, ?, ?, ?, NULL)
    ON CONFLICT(client_id) DO UPDATE SET
      project_id = excluded.project_id,
      actor_id = excluded.actor_id,
      actor_display_name = excluded.actor_display_name,
      client_name = excluded.client_name,
      hostname = excluded.hostname,
      lane = excluded.lane,
      runtime = excluded.runtime,
      model = excluded.model,
      effort = excluded.effort,
      max_concurrency = excluded.max_concurrency,
      role = excluded.role,
      review_focus = excluded.review_focus,
      is_advisory = excluded.is_advisory,
      status = 'idle',
      active_jobs_json = '[]',
      version = excluded.version,
      connected_at = excluded.connected_at,
      last_heartbeat_at = excluded.last_heartbeat_at,
      last_heartbeat_ms = excluded.last_heartbeat_ms,
      disconnected_at = NULL`,
    clientId,
    projectId,
    actorId,
    actorDisplayName,
    clientName,
    hostname,
    lane,
    runtime,
    model,
    effort,
    maxConcurrency,
    role,
    reviewFocus,
    isAdvisory ? 1 : 0,
    version,
    nowIso,
    nowIso,
    nowMs
  );

  try {
    let registeredMsg: WorkerServerToClientMessage;
    if (role === "reviewer") {
      const reviewTickets = isDispatchPausedSync(deps.ctx.storage.sql, projectId)
        ? []
        : (
            await deps.listReviewTasks({
              projectId,
              focus: reviewFocus ?? DEFAULT_REVIEW_FOCUS,
              lane: lane ?? undefined,
              limit: 50,
            })
          ).items;
      registeredMsg = {
        kind: "worker_registered",
        projectId,
        clientId,
        actorId,
        serverTime: nowIso,
        heartbeatIntervalMs: WORKER_HEARTBEAT_INTERVAL_MS,
        heartbeatTimeoutMs: WORKER_HEARTBEAT_TIMEOUT_MS,
        role,
        reviewFocus,
        readyTickets: [],
        reviewTickets,
        backlogTickets: [],
      };
    } else if (role === "triage") {
      const backlogItems = await listBacklogTasks(deps.env.DB, {
        projectId,
        lane: lane ?? undefined,
        limit: 50,
      });
      const backlogTickets = backlogItems
        .filter((item) => item.status === "backlog")
        .map(toWorkerBacklogTicket);
      registeredMsg = {
        kind: "worker_registered",
        projectId,
        clientId,
        actorId,
        serverTime: nowIso,
        heartbeatIntervalMs: WORKER_HEARTBEAT_INTERVAL_MS,
        heartbeatTimeoutMs: WORKER_HEARTBEAT_TIMEOUT_MS,
        role: "triage",
        reviewFocus: null,
        readyTickets: [],
        reviewTickets: [],
        backlogTickets,
      };
    } else {
      const readyTickets = isDispatchPausedSync(deps.ctx.storage.sql, projectId)
        ? []
        : (
            await listReadyTasks(deps.env.DB, {
              projectId,
              lane: lane ?? undefined,
              limit: 50,
            })
          )
            .filter((item) => item.status === "ready" || item.status === "changes_requested")
            .map(toWorkerReadyTicket);
      registeredMsg = {
        kind: "worker_registered",
        projectId,
        clientId,
        actorId,
        serverTime: nowIso,
        heartbeatIntervalMs: WORKER_HEARTBEAT_INTERVAL_MS,
        heartbeatTimeoutMs: WORKER_HEARTBEAT_TIMEOUT_MS,
        role: "builder",
        reviewFocus: null,
        readyTickets,
        reviewTickets: [],
        backlogTickets: [],
      };
    }
    server.send(JSON.stringify(registeredMsg));

    await deps.emitProjectEvent(
      {
        kind: "worker_connected",
        projectId,
        clientId,
        clientName,
        actorId,
        hostname,
        lane,
        runtime,
        maxConcurrency,
        role,
        reviewFocus,
        timestamp: nowIso,
      },
      { lane, workItemId: null }
    );

    await deps.rescheduleAlarm();
  } catch (error) {
    try {
      server.close(1011, "registration_failed");
    } catch {
      // Ignore already-closed sockets.
    }
    throw error;
  }

  return new Response(null, { status: 101, webSocket: client });
}

export async function handleWorkerLogs(
  deps: WorkerRegistryDeps,
  attachment: Extract<WsAttachment, { kind: "worker" }>,
  entries: WorkerLogInput[],
  nowIso: string
): Promise<void> {
  const { insertedEntries, pruned, nextLogsSincePrune } = deps.ctx.storage.transactionSync(() => {
    const inserted: WorkerLogEntry[] = [];
    let lastEventEntry: WorkerLogEntry | null = null;

    for (const entry of entries) {
      const timestamp =
        entry.timestamp && Number.isFinite(Date.parse(entry.timestamp)) ? entry.timestamp : nowIso;
      const message = entry.message.slice(0, WORKER_LOG_MAX_MESSAGE_LENGTH);
      const workItemId = entry.workItemId ?? null;
      const itemKey = entry.itemKey ?? null;
      const runId = entry.runId ?? null;
      const { details, detailsJson } = serializeDetailsJson(entry.details);

      deps.ctx.storage.sql.exec(
        `INSERT INTO worker_logs (
          project_id, client_id, client_name, actor_id, kind, level, stream,
          event, message, work_item_id, item_key, run_id, details_json, timestamp
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        attachment.projectId,
        attachment.clientId,
        attachment.clientName,
        attachment.actorId,
        entry.kind,
        entry.level,
        entry.stream,
        entry.event,
        message,
        workItemId,
        itemKey,
        runId,
        detailsJson,
        timestamp
      );

      const rowId = LastInsertRowIdSchema.parse(
        deps.ctx.storage.sql.exec("SELECT last_insert_rowid() AS id").one()
      ).id;

      const record: WorkerLogEntry = {
        id: rowId,
        projectId: attachment.projectId,
        clientId: attachment.clientId,
        clientName: attachment.clientName,
        actorId: attachment.actorId,
        kind: entry.kind,
        level: entry.level,
        stream: entry.stream,
        event: entry.event,
        message,
        workItemId,
        itemKey,
        runId,
        details,
        timestamp,
      };
      inserted.push(record);
      if (record.kind === "event") {
        lastEventEntry = record;
      }
    }

    if (lastEventEntry) {
      deps.ctx.storage.sql.exec(
        `UPDATE worker_clients
         SET last_event = ?,
             last_event_level = ?,
             last_event_message = ?,
             last_event_at = ?
         WHERE client_id = ?`,
        lastEventEntry.event,
        lastEventEntry.level,
        lastEventEntry.message,
        lastEventEntry.timestamp,
        attachment.clientId
      );
    }

    const nextCount = deps.logPruneState.logsSincePrune + inserted.length;
    const shouldPrune = nextCount >= WORKER_LOG_PRUNE_EVERY;
    if (shouldPrune) {
      const projectIds = new Set(deps.logPruneState.pendingLogPruneProjects);
      projectIds.add(attachment.projectId);
      const clientIds = new Set(deps.logPruneState.pendingLogPruneClients);
      clientIds.add(attachment.clientId);
      pruneWorkerLogsSync(deps.ctx.storage.sql, projectIds, clientIds);
    }

    return {
      insertedEntries: inserted,
      pruned: shouldPrune,
      nextLogsSincePrune: nextCount,
    };
  });

  if (pruned) {
    deps.logPruneState.logsSincePrune = 0;
    deps.logPruneState.pendingLogPruneClients.clear();
    deps.logPruneState.pendingLogPruneProjects.clear();
  } else {
    deps.logPruneState.logsSincePrune = nextLogsSincePrune;
    deps.logPruneState.pendingLogPruneClients.add(attachment.clientId);
    deps.logPruneState.pendingLogPruneProjects.add(attachment.projectId);
  }

  const appendedEvent: WorkerLogsAppendedEvent = {
    kind: "worker_logs_appended",
    projectId: attachment.projectId,
    clientId: attachment.clientId,
    clientName: attachment.clientName,
    entries: insertedEntries,
    timestamp: nowIso,
  };
  deps.broadcast({ ...appendedEvent });

  const eventEntries = insertedEntries.filter((entry) => entry.kind === "event").slice(0, 20);
  for (const entry of eventEntries) {
    await deps.emitProjectEvent(
      {
        kind: "worker_event",
        projectId: attachment.projectId,
        clientId: attachment.clientId,
        clientName: attachment.clientName,
        actorId: attachment.actorId,
        level: entry.level,
        event: entry.event,
        message: entry.message,
        workItemId: entry.workItemId,
        itemKey: entry.itemKey,
        runId: entry.runId,
        lane: attachment.lane,
        timestamp: entry.timestamp,
      },
      {
        lane: attachment.lane ?? undefined,
        workItemId: entry.workItemId,
        itemKey: entry.itemKey ?? undefined,
        source: "worker-client",
      }
    );
  }
}

function consumeClearedJobStopsSync(
  sql: SqlStorage,
  clientId: string,
  activeRunIds?: ReadonlySet<string>
): DoWorkerJobStopRow[] {
  const rawRows = sql
    .exec("SELECT * FROM worker_job_stops WHERE client_id = ?", clientId)
    .toArray();
  if (rawRows.length === 0) {
    return [];
  }
  const stopped: DoWorkerJobStopRow[] = [];
  for (const raw of rawRows) {
    const row = DoWorkerJobStopRowSchema.parse(raw);
    if (!activeRunIds || !activeRunIds.has(row.run_id)) {
      sql.exec(
        "DELETE FROM worker_job_stops WHERE client_id = ? AND run_id = ?",
        row.client_id,
        row.run_id
      );
      stopped.push(row);
    }
  }
  return stopped;
}

export async function handleWorkerWebSocketMessage(
  deps: WorkerRegistryDeps,
  ws: WebSocket,
  message: string | ArrayBuffer
): Promise<void> {
  const attachment = parseWsAttachment(ws);
  if (!attachment || attachment.kind === "viewer") {
    if (message === "ping") {
      ws.send(JSON.stringify({ kind: "pong", timestamp: new Date().toISOString() }));
    }
    return;
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  if (message === "ping") {
    deps.ctx.storage.sql.exec(
      `UPDATE worker_clients
       SET last_heartbeat_at = ?,
           last_heartbeat_ms = ?
       WHERE client_id = ?`,
      nowIso,
      nowMs,
      attachment.clientId
    );
    const pongMsg: WorkerServerToClientMessage = {
      kind: "pong",
      serverTime: nowIso,
      clientId: attachment.clientId,
    };
    ws.send(JSON.stringify(pongMsg));
    await deps.ensureAlarmArmed(nowMs);
    return;
  }

  if (typeof message !== "string") {
    sendWorkerError(ws, "BAD_REQUEST", "Worker messages must be JSON text frames");
    return;
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(message);
  } catch {
    // Intentionally not logged: malformed client frame is rejected with BAD_REQUEST.
    sendWorkerError(ws, "BAD_REQUEST", "Invalid JSON message");
    return;
  }

  const parsed = WorkerClientToServerMessageSchema.safeParse(decoded);
  if (!parsed.success) {
    sendWorkerError(ws, "BAD_REQUEST", "Invalid worker message schema");
    return;
  }

  const payload = parsed.data;
  if (payload.kind === "sync_ready") {
    if (attachment.role === "reviewer") {
      if (isDispatchPausedSync(deps.ctx.storage.sql, attachment.projectId)) {
        const snapshotMsg: WorkerServerToClientMessage = {
          kind: "review_snapshot",
          projectId: attachment.projectId,
          reviewTickets: [],
          timestamp: nowIso,
        };
        ws.send(JSON.stringify(snapshotMsg));
        return;
      }
      const { items: reviewTickets } = await deps.listReviewTasks({
        projectId: attachment.projectId,
        focus: attachment.reviewFocus ?? DEFAULT_REVIEW_FOCUS,
        lane: attachment.lane ?? undefined,
        limit: 50,
      });
      const snapshotMsg: WorkerServerToClientMessage = {
        kind: "review_snapshot",
        projectId: attachment.projectId,
        reviewTickets,
        timestamp: nowIso,
      };
      ws.send(JSON.stringify(snapshotMsg));
      return;
    }

    if (attachment.role === "triage") {
      const backlogItems = await listBacklogTasks(deps.env.DB, {
        projectId: attachment.projectId,
        lane: attachment.lane ?? undefined,
        limit: 50,
      });
      const backlogTickets = backlogItems
        .filter((item) => item.status === "backlog")
        .map(toWorkerBacklogTicket);
      const snapshotMsg: WorkerServerToClientMessage = {
        kind: "backlog_snapshot",
        projectId: attachment.projectId,
        backlogTickets,
        timestamp: nowIso,
      };
      ws.send(JSON.stringify(snapshotMsg));
      return;
    }

    if (isDispatchPausedSync(deps.ctx.storage.sql, attachment.projectId)) {
      const snapshotMsg: WorkerServerToClientMessage = {
        kind: "ready_snapshot",
        projectId: attachment.projectId,
        readyTickets: [],
        timestamp: nowIso,
      };
      ws.send(JSON.stringify(snapshotMsg));
      return;
    }
    const readyItems = await listReadyTasks(deps.env.DB, {
      projectId: attachment.projectId,
      lane: attachment.lane ?? undefined,
      limit: 50,
    });
    const readyTickets = readyItems
      .filter((item) => item.status === "ready" || item.status === "changes_requested")
      .map(toWorkerReadyTicket);
    const snapshotMsg: WorkerServerToClientMessage = {
      kind: "ready_snapshot",
      projectId: attachment.projectId,
      readyTickets,
      timestamp: nowIso,
    };
    ws.send(JSON.stringify(snapshotMsg));
    return;
  }

  if (payload.kind === "worker_logs") {
    await handleWorkerLogs(deps, attachment, payload.entries, nowIso);
    return;
  }

  const updateResult = deps.ctx.storage.transactionSync(() => {
    const rows = deps.ctx.storage.sql
      .exec("SELECT * FROM worker_clients WHERE client_id = ? LIMIT 1", attachment.clientId)
      .toArray();
    const first = rows[0];
    if (!first) {
      const nextStatus = payload.status ?? "idle";
      const nextJobs = payload.activeJobs ?? [];
      const nextJobsJson = JSON.stringify(nextJobs);
      const completedCount = payload.completedCount ?? 0;
      const failedCount = payload.failedCount ?? 0;
      deps.ctx.storage.sql.exec(
        `INSERT INTO worker_clients (
          client_id, project_id, actor_id, actor_display_name, client_name, hostname,
          lane, runtime, model, effort, max_concurrency, role, review_focus, is_advisory,
          status, active_jobs_json,
          completed_count, failed_count, version, connected_at, last_heartbeat_at,
          last_heartbeat_ms, disconnected_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        attachment.clientId,
        attachment.projectId,
        attachment.actorId,
        attachment.actorDisplayName,
        attachment.clientName,
        attachment.hostname,
        attachment.lane,
        attachment.runtime,
        attachment.model ?? null,
        attachment.effort ?? null,
        attachment.maxConcurrency,
        attachment.role,
        attachment.reviewFocus,
        attachment.isAdvisory ? 1 : 0,
        nextStatus,
        nextJobsJson,
        completedCount,
        failedCount,
        attachment.version,
        nowIso,
        nowIso,
        nowMs
      );
      const stoppedJobs =
        payload.activeJobs !== undefined
          ? consumeClearedJobStopsSync(
              deps.ctx.storage.sql,
              attachment.clientId,
              new Set(nextJobs.map((job) => job.runId))
            )
          : [];
      return {
        statusChanged: true,
        wasInactive: true,
        nextStatus,
        nextJobs,
        stoppedJobs,
      };
    }

    const existing = DoWorkerClientRowSchema.parse(first);
    const existingJobs = parseWorkerActiveJobs(existing.active_jobs_json, existing.client_id);
    const existingJobsJson = JSON.stringify(existingJobs);
    const fallbackStatus = existing.status === "disconnected" ? "idle" : existing.status;
    const nextStatus = payload.status ?? fallbackStatus;
    const nextJobs = payload.activeJobs ?? existingJobs;
    const nextJobsJson = JSON.stringify(nextJobs);
    const nextCompleted = payload.completedCount ?? existing.completed_count;
    const nextFailed = payload.failedCount ?? existing.failed_count;

    deps.ctx.storage.sql.exec(
      `UPDATE worker_clients
       SET status = ?,
           active_jobs_json = ?,
           completed_count = ?,
           failed_count = ?,
           last_heartbeat_at = ?,
           last_heartbeat_ms = ?,
           disconnected_at = NULL
       WHERE client_id = ?`,
      nextStatus,
      nextJobsJson,
      nextCompleted,
      nextFailed,
      nowIso,
      nowMs,
      attachment.clientId
    );

    const stoppedJobs =
      payload.activeJobs !== undefined
        ? consumeClearedJobStopsSync(
            deps.ctx.storage.sql,
            attachment.clientId,
            new Set(nextJobs.map((job) => job.runId))
          )
        : [];

    return {
      statusChanged: nextStatus !== existing.status || nextJobsJson !== existingJobsJson,
      wasInactive: existing.status === "disconnected",
      nextStatus,
      nextJobs,
      stoppedJobs,
    };
  });

  if (updateResult.statusChanged) {
    await deps.emitProjectEvent(
      {
        kind: "worker_status_updated",
        projectId: attachment.projectId,
        clientId: attachment.clientId,
        clientName: attachment.clientName,
        status: updateResult.nextStatus,
        activeJobCount: updateResult.nextJobs.length,
        activeItemKeys: updateResult.nextJobs.map((job) => job.itemKey),
        timestamp: nowIso,
      },
      { lane: attachment.lane, workItemId: null }
    );
  }

  for (const stop of updateResult.stoppedJobs) {
    await deps.emitProjectEvent(
      {
        kind: "worker_job_stopped",
        projectId: stop.project_id,
        clientId: stop.client_id,
        clientName: stop.client_name,
        runId: stop.run_id,
        workItemId: stop.work_item_id,
        itemKey: stop.item_key,
        actorId: stop.actor_id,
        reason: stop.reason,
        lane: stop.lane,
        timestamp: nowIso,
      },
      { lane: stop.lane, workItemId: stop.work_item_id, itemKey: stop.item_key }
    );
  }

  if (payload.kind === "heartbeat") {
    const pongMsg: WorkerServerToClientMessage = {
      kind: "pong",
      serverTime: nowIso,
      clientId: attachment.clientId,
    };
    ws.send(JSON.stringify(pongMsg));
  }

  if (updateResult.wasInactive) {
    await deps.rescheduleAlarm();
  } else {
    await deps.ensureAlarmArmed(nowMs);
  }
}

export async function handleWebSocketClosed(
  deps: WorkerRegistryDeps,
  ws: WebSocket,
  reason: string
): Promise<void> {
  const attachment = parseWsAttachment(ws);
  if (attachment?.kind !== "worker") {
    return;
  }

  const remaining = deps.ctx.getWebSockets(`worker:${attachment.clientId}`).filter((s) => s !== ws);
  if (remaining.length > 0) {
    return;
  }

  const nowIso = new Date().toISOString();
  const { disconnectedRow, stoppedJobs } = deps.ctx.storage.transactionSync(() => {
    const clearedStops = consumeClearedJobStopsSync(deps.ctx.storage.sql, attachment.clientId);
    const rows = deps.ctx.storage.sql
      .exec("SELECT * FROM worker_clients WHERE client_id = ? LIMIT 1", attachment.clientId)
      .toArray();
    const first = rows[0];
    if (!first) {
      return { disconnectedRow: null, stoppedJobs: clearedStops };
    }
    const row = DoWorkerClientRowSchema.parse(first);
    if (row.status === "disconnected") {
      return { disconnectedRow: null, stoppedJobs: clearedStops };
    }
    deps.ctx.storage.sql.exec(
      `UPDATE worker_clients
       SET status = 'disconnected',
           active_jobs_json = '[]',
           disconnected_at = ?
       WHERE client_id = ? AND status != 'disconnected'`,
      nowIso,
      attachment.clientId
    );
    return { disconnectedRow: row, stoppedJobs: clearedStops };
  });

  for (const stop of stoppedJobs) {
    await deps.emitProjectEvent(
      {
        kind: "worker_job_stopped",
        projectId: stop.project_id,
        clientId: stop.client_id,
        clientName: stop.client_name,
        runId: stop.run_id,
        workItemId: stop.work_item_id,
        itemKey: stop.item_key,
        actorId: stop.actor_id,
        reason: stop.reason ?? "worker_disconnected",
        lane: stop.lane,
        timestamp: nowIso,
      },
      { lane: stop.lane, workItemId: stop.work_item_id, itemKey: stop.item_key }
    );
  }

  if (disconnectedRow) {
    await deps.emitProjectEvent(
      {
        kind: "worker_disconnected",
        projectId: disconnectedRow.project_id,
        clientId: disconnectedRow.client_id,
        clientName: disconnectedRow.client_name,
        actorId: disconnectedRow.actor_id,
        reason,
        timestamp: nowIso,
      },
      { lane: disconnectedRow.lane, workItemId: null }
    );
    await deps.rescheduleAlarm();
  }
}

export async function listWorkerClients(
  deps: WorkerRegistryDeps,
  options?: {
    projectId?: string;
    includeDisconnected?: boolean;
  }
): Promise<WorkerClientsResponse> {
  const liveClientIds = new Set<string>();
  for (const socket of deps.ctx.getWebSockets("worker")) {
    const attachment = parseWsAttachment(socket);
    if (attachment && attachment.kind === "worker") {
      liveClientIds.add(attachment.clientId);
    }
  }

  const nowIso = new Date().toISOString();
  const { rows, reconciledCount, inferredProjectId } = deps.ctx.storage.transactionSync(() => {
    const rawRows = deps.ctx.storage.sql.exec("SELECT * FROM worker_clients").toArray();
    const parsedRows = rawRows.map((raw) => DoWorkerClientRowSchema.parse(raw));
    let reconciled = 0;

    for (const row of parsedRows) {
      if (row.status !== "disconnected" && !liveClientIds.has(row.client_id)) {
        deps.ctx.storage.sql.exec(
          `UPDATE worker_clients
           SET status = 'disconnected',
               active_jobs_json = '[]',
               disconnected_at = ?
           WHERE client_id = ? AND status != 'disconnected'`,
          nowIso,
          row.client_id
        );
        row.status = "disconnected";
        row.active_jobs_json = "[]";
        row.disconnected_at = nowIso;
        reconciled += 1;
      }
    }

    let projectIdFromState = parsedRows[0]?.project_id ?? null;
    if (!projectIdFromState) {
      const stateRow = deps.ctx.storage.sql
        .exec("SELECT project_id FROM work_item_state LIMIT 1")
        .toArray()[0];
      if (stateRow) {
        const parsedProject = ProjectIdRowSchema.safeParse(stateRow);
        if (parsedProject.success) {
          projectIdFromState = parsedProject.data.project_id;
        }
      }
    }

    return {
      rows: parsedRows,
      reconciledCount: reconciled,
      inferredProjectId: projectIdFromState,
    };
  });

  if (reconciledCount > 0) {
    await deps.rescheduleAlarm();
  }

  const resolvedProjectId = options?.projectId ?? inferredProjectId ?? deps.ctx.id.name ?? "";

  const connectedWorkers: WorkerClientRecord[] = [];
  const disconnectedWorkers: WorkerClientRecord[] = [];
  let idleCount = 0;
  let busyCount = 0;
  let drainingCount = 0;

  for (const row of rows) {
    const isConnected = row.status !== "disconnected" && liveClientIds.has(row.client_id);
    const record: WorkerClientRecord = {
      clientId: row.client_id,
      projectId: row.project_id,
      actorId: row.actor_id,
      actorDisplayName: row.actor_display_name,
      clientName: row.client_name,
      hostname: row.hostname,
      lane: row.lane,
      runtime: row.runtime,
      model: row.model ?? null,
      effort: row.effort ?? null,
      maxConcurrency: row.max_concurrency,
      role: row.role,
      reviewFocus: row.review_focus,
      isAdvisory: row.is_advisory !== 0,
      status: row.status,
      connected: isConnected,
      activeJobs: parseWorkerActiveJobs(row.active_jobs_json, row.client_id),
      completedCount: row.completed_count,
      failedCount: row.failed_count,
      version: row.version,
      connectedAt: row.connected_at,
      lastHeartbeatAt: row.last_heartbeat_at,
      disconnectedAt: row.disconnected_at,
      lastEvent: row.last_event ?? null,
      lastEventLevel: row.last_event_level ?? null,
      lastEventMessage: row.last_event_message ?? null,
      lastEventAt: row.last_event_at ?? null,
    };
    if (isConnected) {
      connectedWorkers.push(record);
      if (record.status === "idle") {
        idleCount += 1;
      } else if (record.status === "busy") {
        busyCount += 1;
      } else if (record.status === "draining") {
        drainingCount += 1;
      }
    } else {
      disconnectedWorkers.push(record);
    }
  }

  connectedWorkers.sort((a, b) => compareIsoDesc(a.connectedAt, b.connectedAt));
  disconnectedWorkers.sort((a, b) => compareIsoDesc(a.disconnectedAt, b.disconnectedAt));

  const workers = options?.includeDisconnected
    ? [...connectedWorkers, ...disconnectedWorkers.slice(0, 50)]
    : connectedWorkers;

  const dispatchState = getWorkerDispatchStateSync(deps.ctx.storage.sql, resolvedProjectId);

  return {
    projectId: resolvedProjectId,
    connectedCount: connectedWorkers.length,
    idleCount,
    busyCount,
    drainingCount,
    ...dispatchState,
    workers,
  };
}

export async function pauseWorkerDispatch(
  deps: WorkerRegistryDeps,
  input: {
    projectId: string;
    actorId: string;
    reason?: string | null;
    includeDisconnected?: boolean;
  }
): Promise<WorkerClientsResponse> {
  const nowIso = new Date().toISOString();
  const { changed, nextReason } = deps.ctx.storage.transactionSync(() => {
    const prev = getWorkerDispatchStateSync(deps.ctx.storage.sql, input.projectId);
    const hasReason = input.reason !== undefined;
    const normalizedReason = hasReason
      ? input.reason?.trim() || null
      : prev.dispatchPaused
        ? prev.dispatchPausedReason
        : null;
    const pausedAt = prev.dispatchPaused ? (prev.dispatchPausedAt ?? nowIso) : nowIso;
    const pausedBy = prev.dispatchPaused ? (prev.dispatchPausedBy ?? input.actorId) : input.actorId;
    deps.ctx.storage.sql.exec(
      `INSERT INTO worker_dispatch_state (
        project_id, paused, paused_at, paused_by, paused_reason, updated_at
      ) VALUES (?, 1, ?, ?, ?, ?)
      ON CONFLICT(project_id) DO UPDATE SET
        paused = 1,
        paused_at = excluded.paused_at,
        paused_by = excluded.paused_by,
        paused_reason = excluded.paused_reason,
        updated_at = excluded.updated_at`,
      input.projectId,
      pausedAt,
      pausedBy,
      normalizedReason,
      nowIso
    );
    return {
      changed: !prev.dispatchPaused || prev.dispatchPausedReason !== normalizedReason,
      nextReason: normalizedReason,
    };
  });

  await deps.pushReadySnapshotsToBuilders(input.projectId, true);
  await deps.pushReviewSnapshotsToReviewers(input.projectId, true);

  if (changed) {
    await deps.emitProjectEvent(
      {
        kind: "worker_dispatch_updated",
        projectId: input.projectId,
        paused: true,
        actorId: input.actorId,
        reason: nextReason,
        timestamp: nowIso,
      },
      { lane: null, workItemId: null }
    );
  }

  return listWorkerClients(deps, {
    projectId: input.projectId,
    includeDisconnected: input.includeDisconnected,
  });
}

export async function resumeWorkerDispatch(
  deps: WorkerRegistryDeps,
  input: {
    projectId: string;
    actorId: string;
    includeDisconnected?: boolean;
  }
): Promise<WorkerClientsResponse> {
  const nowIso = new Date().toISOString();
  const { changed } = deps.ctx.storage.transactionSync(() => {
    const prev = getWorkerDispatchStateSync(deps.ctx.storage.sql, input.projectId);
    deps.ctx.storage.sql.exec(
      `INSERT INTO worker_dispatch_state (
        project_id, paused, paused_at, paused_by, paused_reason, updated_at
      ) VALUES (?, 0, NULL, NULL, NULL, ?)
      ON CONFLICT(project_id) DO UPDATE SET
        paused = 0,
        paused_at = NULL,
        paused_by = NULL,
        paused_reason = NULL,
        updated_at = excluded.updated_at`,
      input.projectId,
      nowIso
    );
    return { changed: prev.dispatchPaused };
  });

  await deps.pushReadySnapshotsToBuilders(input.projectId, false);
  await deps.pushReviewSnapshotsToReviewers(input.projectId, false);

  if (changed) {
    await deps.emitProjectEvent(
      {
        kind: "worker_dispatch_updated",
        projectId: input.projectId,
        paused: false,
        actorId: input.actorId,
        reason: null,
        timestamp: nowIso,
      },
      { lane: null, workItemId: null }
    );
  }

  return listWorkerClients(deps, {
    projectId: input.projectId,
    includeDisconnected: input.includeDisconnected,
  });
}

export async function listWorkerLogs(
  deps: WorkerRegistryDeps,
  options: {
    projectId: string;
    clientId?: string;
    workItemId?: string;
    runId?: string;
    kind?: WorkerLogKind;
    level?: WorkerLogLevel;
    stream?: WorkerLogStream;
    afterId?: number;
    beforeId?: number;
    limit?: number;
  }
): Promise<WorkerLogsResponse> {
  const effectiveLimit = Math.min(200, Math.max(1, Math.floor(options.limit ?? 100)));
  const clauses: string[] = ["project_id = ?"];
  const params: Array<string | number> = [options.projectId];

  if (options.clientId !== undefined) {
    clauses.push("client_id = ?");
    params.push(options.clientId);
  }
  if (options.workItemId !== undefined) {
    clauses.push("work_item_id = ?");
    params.push(options.workItemId);
  }
  if (options.runId !== undefined) {
    clauses.push("run_id = ?");
    params.push(options.runId);
  }
  if (options.kind !== undefined) {
    clauses.push("kind = ?");
    params.push(options.kind);
  }
  if (options.level !== undefined) {
    clauses.push("level = ?");
    params.push(options.level);
  }
  if (options.stream !== undefined) {
    clauses.push("stream = ?");
    params.push(options.stream);
  }

  let orderDir: "ASC" | "DESC";
  if (options.afterId !== undefined) {
    clauses.push("id > ?");
    params.push(options.afterId);
    orderDir = "ASC";
  } else {
    if (options.beforeId !== undefined) {
      clauses.push("id < ?");
      params.push(options.beforeId);
    }
    orderDir = "DESC";
  }

  const rawRows = deps.ctx.storage.sql
    .exec(
      `SELECT * FROM worker_logs WHERE ${clauses.join(" AND ")} ORDER BY id ${orderDir} LIMIT ?`,
      ...params,
      effectiveLimit + 1
    )
    .toArray();

  const hasMore = rawRows.length > effectiveLimit;
  const slicedRows =
    orderDir === "ASC"
      ? rawRows.slice(0, effectiveLimit)
      : rawRows.slice(0, effectiveLimit).reverse();

  const maxRow = MaxLogIdRowSchema.parse(
    deps.ctx.storage.sql
      .exec("SELECT MAX(id) AS max_id FROM worker_logs WHERE project_id = ?", options.projectId)
      .one()
  );

  const entries: WorkerLogEntry[] = slicedRows.map((raw) => {
    const row = DoWorkerLogRowSchema.parse(raw);
    return {
      id: row.id,
      projectId: row.project_id,
      clientId: row.client_id,
      clientName: row.client_name,
      actorId: row.actor_id,
      kind: row.kind,
      level: row.level,
      stream: row.stream,
      event: row.event,
      message: row.message,
      workItemId: row.work_item_id,
      itemKey: row.item_key,
      runId: row.run_id,
      details: parseDetailsJson(row.details_json, row.id),
      timestamp: row.timestamp,
    };
  });

  return {
    projectId: options.projectId,
    entries,
    latestId: maxRow.max_id ?? 0,
    hasMore,
  };
}

export async function expireTimedOutWorkers(
  deps: WorkerRegistryDeps,
  nowMs: number,
  nowIso: string
): Promise<void> {
  const timedOutWorkers = deps.ctx.storage.transactionSync(() => {
    const cutoffMs = nowMs - WORKER_HEARTBEAT_TIMEOUT_MS;
    const rows = deps.ctx.storage.sql
      .exec(
        "SELECT * FROM worker_clients WHERE status != 'disconnected' AND last_heartbeat_ms <= ?",
        cutoffMs
      )
      .toArray();

    const expired: Array<{
      clientId: string;
      projectId: string;
      clientName: string;
      actorId: string;
      lane: string | null;
      stoppedJobs: ReturnType<typeof consumeClearedJobStopsSync>;
    }> = [];

    for (const raw of rows) {
      const row = DoWorkerClientRowSchema.parse(raw);
      deps.ctx.storage.sql.exec(
        `UPDATE worker_clients
         SET status = 'disconnected',
             active_jobs_json = '[]',
             disconnected_at = ?
         WHERE client_id = ? AND status != 'disconnected'`,
        nowIso,
        row.client_id
      );
      const stoppedJobs = consumeClearedJobStopsSync(deps.ctx.storage.sql, row.client_id);
      expired.push({
        clientId: row.client_id,
        projectId: row.project_id,
        clientName: row.client_name,
        actorId: row.actor_id,
        lane: row.lane,
        stoppedJobs,
      });
    }

    return expired;
  });

  for (const worker of timedOutWorkers) {
    for (const socket of deps.ctx.getWebSockets(`worker:${worker.clientId}`)) {
      try {
        socket.close(1001, "heartbeat_timeout");
      } catch {
        // Ignore already-closed sockets.
      }
    }
    for (const stop of worker.stoppedJobs) {
      await deps.emitProjectEvent(
        {
          kind: "worker_job_stopped",
          projectId: stop.project_id,
          clientId: stop.client_id,
          clientName: stop.client_name,
          runId: stop.run_id,
          workItemId: stop.work_item_id,
          itemKey: stop.item_key,
          actorId: stop.actor_id,
          reason: stop.reason ?? "worker_disconnected",
          lane: stop.lane,
          timestamp: nowIso,
        },
        { lane: stop.lane, workItemId: stop.work_item_id, itemKey: stop.item_key }
      );
    }
    await deps.emitProjectEvent(
      {
        kind: "worker_disconnected",
        projectId: worker.projectId,
        clientId: worker.clientId,
        clientName: worker.clientName,
        actorId: worker.actorId,
        reason: "heartbeat_timeout",
        timestamp: nowIso,
      },
      { lane: worker.lane, workItemId: null }
    );
  }
}
