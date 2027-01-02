import type { WorkItemCommand } from "../domain/commands";
import {
  getWorkItemStatus,
  type WorkItemEmittedEvent,
  type WorkItemSnapshot,
} from "../domain/state-machine";
import type { BoardEvent, WorkItemStatus } from "../domain/types";
import { WORKER_HEARTBEAT_TIMEOUT_MS } from "../domain/worker-protocol";
import { logError } from "../lib/logger";
import type { CommandCaller, ResolvedCommandFacts } from "./commands";
import {
  ALARM_COALESCE_WINDOW_MS,
  type D1OutboxStatement,
  D1_OUTBOX_DEAD_LETTER_RETENTION_MS,
  DEVICE_ENROLLMENT_RETENTION_MS,
  DISCONNECTED_WORKER_RETENTION_MS,
  type DoWorkItemRow,
  DoWorkItemRowSchema,
  LAST_RETENTION_SWEEP_AT_KEY,
  MinExpiryRowSchema,
  MinHeartbeatRowSchema,
  MinOutboxRetryRowSchema,
  ProjectIdRowSchema,
  RETENTION_SWEEP_INTERVAL_MS,
  WEBHOOK_DELIVERY_RETENTION_MS,
  type WorkItemActor,
} from "./types";

export interface LeaseExpiryDeps {
  ctx: DurableObjectState;
  hydrateActorFromRow(row: DoWorkItemRow): {
    actor: WorkItemActor;
    emitted: WorkItemEmittedEvent[];
  };
  applyCommand(
    actor: WorkItemActor,
    command: WorkItemCommand,
    caller: CommandCaller,
    facts: ResolvedCommandFacts
  ): WorkItemSnapshot;
  canApplyCommand(
    actor: WorkItemActor,
    command: WorkItemCommand,
    caller: CommandCaller,
    facts: ResolvedCommandFacts
  ): boolean;
  persistActorRowSync(
    workItemId: string,
    actor: WorkItemActor,
    nowIso: string,
    extra?: { priority?: number; lane?: string | null; isBrief?: number }
  ): WorkItemSnapshot;
  syncD1Statements(
    statements: D1OutboxStatement[],
    options?: {
      workItemId?: string | null;
      broadcastPayload?: Record<string, unknown> | null;
    }
  ): Promise<{ synced: boolean; outboxId: number | null; results?: D1Result[] }>;
  emitProjectEvent(
    event: BoardEvent,
    meta?: {
      lane?: string | null;
      workItemId?: string | null;
      source?: string;
      itemKey?: string | null;
    }
  ): Promise<void>;
  scheduleAlertWebhook(payload: Record<string, unknown>): void;
  scheduleReadyWebhook(payload: Record<string, unknown>): void;
  notifyWorkersReady(projectId: string, workItemIds: string[], reason: string): Promise<void>;
  notifyTriageWorkersBacklog(projectId: string, workItemIds: string[], reason: string): Promise<void>;
}

export async function expireWorkItemLeases(
  deps: LeaseExpiryDeps,
  nowMs: number,
  nowIso: string
): Promise<void> {
  const expiredUpdates = deps.ctx.storage.transactionSync(() => {
    const rows = deps.ctx.storage.sql
      .exec(
        "SELECT * FROM work_item_state WHERE lease_expires_at IS NOT NULL AND lease_expires_at <= ? AND status IN ('leased', 'in_progress', 'specifying')",
        nowMs
      )
      .toArray();

    const updates: Array<{
      workItemId: string;
      projectId: string;
      itemKey: string;
      fencingToken: number;
      nextAttempts: number;
      nextStatus: WorkItemStatus;
    }> = [];

    for (const raw of rows) {
      const row = DoWorkItemRowSchema.parse(raw);
      const { actor } = deps.hydrateActorFromRow(row);
      const expireCommand: WorkItemCommand = { type: "expire_lease", nowMs };
      const systemCaller: CommandCaller = { actorId: "system", actorRole: "human" };
      if (!deps.canApplyCommand(actor, expireCommand, systemCaller, { nowMs })) {
        continue;
      }
      const priorFencingToken = row.active_fencing_token;
      const nextSnap = deps.applyCommand(actor, expireCommand, systemCaller, { nowMs });
      deps.persistActorRowSync(row.work_item_id, actor, nowIso);

      updates.push({
        workItemId: row.work_item_id,
        projectId: row.project_id,
        itemKey: row.item_key,
        fencingToken: priorFencingToken,
        nextAttempts: nextSnap.context.attemptsUsed,
        nextStatus: getWorkItemStatus(nextSnap),
      });
    }

    return updates;
  });

  if (expiredUpdates.length === 0) {
    return;
  }

  const statements: D1OutboxStatement[] = expiredUpdates.map((item) => ({
    sql: `UPDATE work_items
       SET status = ?,
           attempts_used = ?,
           active_lease_actor_id = NULL,
           lease_expires_at = NULL,
           updated_at = ?
       WHERE id = ?`,
    params: [item.nextStatus, item.nextAttempts, nowIso, item.workItemId],
  }));
  await deps.syncD1Statements(statements);

  for (const item of expiredUpdates) {
    await deps.emitProjectEvent(
      {
        kind: "lease_expired",
        projectId: item.projectId,
        workItemId: item.workItemId,
        fencingToken: item.fencingToken,
        toStatus: item.nextStatus,
        attemptsUsed: item.nextAttempts,
        timestamp: nowIso,
      },
      { itemKey: item.itemKey }
    );

    if (item.nextStatus === "quarantined") {
      deps.scheduleAlertWebhook({
        event: "work_item_quarantined",
        projectId: item.projectId,
        workItemId: item.workItemId,
        itemKey: item.itemKey,
        reason: `Lease expired and attempts_used (${item.nextAttempts}) reached max_attempts`,
        timestamp: nowIso,
      });
    } else if (item.nextStatus === "ready") {
      deps.scheduleReadyWebhook({
        event: "work_item_ready",
        projectId: item.projectId,
        workItemId: item.workItemId,
        itemKey: item.itemKey,
        timestamp: nowIso,
      });
    }
  }

  const readyByProject = new Map<string, string[]>();
  const backlogByProject = new Map<string, string[]>();
  for (const item of expiredUpdates) {
    if (item.nextStatus === "ready") {
      const list = readyByProject.get(item.projectId) ?? [];
      list.push(item.workItemId);
      readyByProject.set(item.projectId, list);
    } else if (item.nextStatus === "backlog") {
      const list = backlogByProject.get(item.projectId) ?? [];
      list.push(item.workItemId);
      backlogByProject.set(item.projectId, list);
    }
  }
  for (const [projectId, workItemIds] of readyByProject.entries()) {
    await deps.notifyWorkersReady(projectId, workItemIds, "lease_expired");
  }
  for (const [projectId, workItemIds] of backlogByProject.entries()) {
    await deps.notifyTriageWorkersBacklog(projectId, workItemIds, "lease_expired");
  }
}

export function rescheduleAlarm(
  ctx: DurableObjectState,
  enqueueAlarm: <T>(fn: () => Promise<T>) => Promise<T>
): Promise<void> {
  return enqueueAlarm(async () => {
    const leaseRow = ctx.storage.sql
      .exec(
        "SELECT MIN(lease_expires_at) AS next_expiry FROM work_item_state WHERE lease_expires_at IS NOT NULL AND status IN ('leased', 'in_progress', 'specifying')"
      )
      .one();
    const parsedLease = MinExpiryRowSchema.parse(leaseRow);

    const workerRow = ctx.storage.sql
      .exec(
        "SELECT MIN(last_heartbeat_ms) AS next_heartbeat_ms FROM worker_clients WHERE status != 'disconnected'"
      )
      .one();
    const parsedWorker = MinHeartbeatRowSchema.parse(workerRow);

    const reviewLeaseRow = ctx.storage.sql
      .exec("SELECT MIN(expires_at_ms) AS next_expiry FROM review_leases")
      .one();
    const parsedReviewLease = MinExpiryRowSchema.parse(reviewLeaseRow);

    const outboxRows = ctx.storage.sql
      .exec("SELECT next_retry_at_ms FROM d1_sync_outbox ORDER BY id ASC LIMIT 1")
      .toArray();

    const candidates: number[] = [];
    if (parsedLease.next_expiry !== null) {
      candidates.push(parsedLease.next_expiry);
    }
    if (parsedWorker.next_heartbeat_ms !== null) {
      candidates.push(parsedWorker.next_heartbeat_ms + WORKER_HEARTBEAT_TIMEOUT_MS);
    }
    if (parsedReviewLease.next_expiry !== null) {
      candidates.push(parsedReviewLease.next_expiry);
    }
    if (outboxRows.length > 0) {
      const nextRetryAtMs = MinOutboxRetryRowSchema.parse(outboxRows[0]).next_retry_at_ms;
      if (nextRetryAtMs !== null) {
        candidates.push(nextRetryAtMs);
      }
    }

    const currentAlarm = await ctx.storage.getAlarm();
    if (candidates.length > 0) {
      const earliest = Math.max(Date.now() + 100, Math.min(...candidates));
      if (
        currentAlarm !== null &&
        earliest >= currentAlarm &&
        earliest - currentAlarm < ALARM_COALESCE_WINDOW_MS
      ) {
        return;
      }
      await ctx.storage.setAlarm(earliest);
    } else if (currentAlarm !== null) {
      await ctx.storage.deleteAlarm();
    }
  });
}

export async function ensureAlarmArmed(
  ctx: DurableObjectState,
  nowMs: number,
  reschedule: () => Promise<void>
): Promise<void> {
  const currentAlarm = await ctx.storage.getAlarm();
  if (currentAlarm === null || currentAlarm <= nowMs) {
    await reschedule();
  }
}

export function resolveProjectIdSync(sql: SqlStorage): string | null {
  const queries = [
    "SELECT project_id FROM work_item_state LIMIT 1",
    "SELECT project_id FROM worker_clients LIMIT 1",
    "SELECT project_id FROM worker_logs LIMIT 1",
    "SELECT project_id FROM review_leases LIMIT 1",
    "SELECT project_id FROM agent_usage_events LIMIT 1",
  ];
  for (const query of queries) {
    const rows = sql.exec(query).toArray();
    if (rows.length > 0) {
      return ProjectIdRowSchema.parse(rows[0]).project_id;
    }
  }
  return null;
}

export async function runRetentionSweep(
  ctx: DurableObjectState,
  env: Env,
  nowMs: number
): Promise<void> {
  const lastSweepAt = await ctx.storage.get<number>(LAST_RETENTION_SWEEP_AT_KEY);
  if (typeof lastSweepAt === "number" && nowMs - lastSweepAt < RETENTION_SWEEP_INTERVAL_MS) {
    return;
  }

  const projectId = resolveProjectIdSync(ctx.storage.sql);
  const workerCutoffIso = new Date(nowMs - DISCONNECTED_WORKER_RETENTION_MS).toISOString();
  const deadLetterCutoffIso = new Date(nowMs - D1_OUTBOX_DEAD_LETTER_RETENTION_MS).toISOString();
  ctx.storage.transactionSync(() => {
    ctx.storage.sql.exec(
      `DELETE FROM worker_clients
       WHERE status = 'disconnected'
         AND disconnected_at IS NOT NULL
         AND disconnected_at < ?`,
      workerCutoffIso
    );
    ctx.storage.sql.exec(
      "DELETE FROM d1_sync_outbox_dead_letter WHERE dead_lettered_at < ?",
      deadLetterCutoffIso
    );
  });

  const webhookCutoffIso = new Date(nowMs - WEBHOOK_DELIVERY_RETENTION_MS).toISOString();
  const enrollmentCutoffIso = new Date(nowMs - DEVICE_ENROLLMENT_RETENTION_MS).toISOString();
  try {
    if (projectId) {
      await env.DB.prepare(
        "DELETE FROM vcs_webhook_deliveries WHERE project_id = ? AND received_at < ?"
      )
        .bind(projectId, webhookCutoffIso)
        .run();
    }
    await env.DB.prepare(
      `DELETE FROM worker_device_enrollments
       WHERE status IN ('expired', 'denied', 'consumed')
         AND updated_at < ?`
    )
      .bind(enrollmentCutoffIso)
      .run();
  } catch (error) {
    logError("retention_sweep_d1_error", { projectId, error });
  }

  await ctx.storage.put(LAST_RETENTION_SWEEP_AT_KEY, nowMs);
}
