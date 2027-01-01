import { z } from "zod";
import { formatBoardEventLine } from "../domain/event-lines";
import { resolveRoleMessageFromRole } from "../domain/roles";
import {
  RoleCursorRowSchema,
  RoleMessageRowSchema,
  WorkItemStatusSchema,
} from "../domain/schemas";
import type {
  AuthenticatedActor,
  BootReport,
  ProjectEventRecord,
  RoleMessageRecord,
  RoleMessageStatus,
  WorkItemRecord,
  WorkItemStatus,
} from "../domain/types";
import { generateUlid } from "../domain/ulid";
import { DomainError } from "../lib/errors";
import { mapProjectEventRow, mapRoleMessageRow } from "./event-mappers";
import {
  WORK_ITEM_SUMMARY_COLUMNS,
  chunkIds,
  createEmptyStatusCounts,
  getApprovalInbox,
  getProjectById,
  getWorkItemById,
  mapPullRequestRow,
  mapWorkItemSummaryRow,
} from "./work-items";

const MaxSeqRowSchema = z.object({
  max_seq: z.number(),
});

const MinSeqRowSchema = z.object({
  min_seq: z.number().nullable(),
});

const MessageStatusRowSchema = z.object({
  id: z.string(),
  status: RoleMessageRowSchema.shape.status,
});

const StatusCountRowSchema = z.object({
  status: WorkItemStatusSchema,
  count: z.number().int().nonnegative(),
});

const BOOT_REPORT_BUCKET_LIMIT = 50;

async function queryBootReportBucket(
  db: D1Database,
  projectId: string,
  statuses: readonly WorkItemStatus[],
  lane: string | null
): Promise<WorkItemRecord[]> {
  const placeholders = statuses.map(() => "?").join(", ");
  const orderBy = lane
    ? "CASE WHEN lane = ? THEN 0 ELSE 1 END, priority ASC, created_at ASC"
    : "priority ASC, created_at ASC";
  const bindings: Array<string | number> = [projectId, ...statuses];
  if (lane) {
    bindings.push(lane);
  }
  bindings.push(BOOT_REPORT_BUCKET_LIMIT);
  const res = await db
    .prepare(
      `SELECT ${WORK_ITEM_SUMMARY_COLUMNS}
       FROM work_items
       WHERE project_id = ? AND status IN (${placeholders})
       ORDER BY ${orderBy}
       LIMIT ?`
    )
    .bind(...bindings)
    .all();
  return res.results.map((r) => mapWorkItemSummaryRow(r));
}

function prioritizeByLane(items: WorkItemRecord[], lane?: string | null): WorkItemRecord[] {
  if (!lane) {
    return items;
  }
  const matched: WorkItemRecord[] = [];
  const rest: WorkItemRecord[] = [];
  for (const item of items) {
    if (item.lane === lane) {
      matched.push(item);
    } else {
      rest.push(item);
    }
  }
  return [...matched, ...rest];
}

export async function buildBootReport(
  db: D1Database,
  options: {
    projectId: string;
    roleId: string;
    lane?: string | null;
    /** Any value other than false, including omitted, marks unread mail seen. */
    markSeen?: boolean;
  }
): Promise<BootReport> {
  await getProjectById(db, options.projectId);
  const lane = options.lane ?? null;

  const [
    countsRes,
    readyItems,
    activeItems,
    awaitingExternalItems,
    inbox,
    openPrsRes,
    unreadRes,
    maxSeqRaw,
  ] = await Promise.all([
    db
      .prepare("SELECT status, COUNT(*) AS count FROM work_items WHERE project_id = ? GROUP BY status")
      .bind(options.projectId)
      .all(),
    queryBootReportBucket(db, options.projectId, ["ready", "changes_requested"], lane),
    queryBootReportBucket(
      db,
      options.projectId,
      ["leased", "in_progress", "in_review", "awaiting_human_approval"],
      lane
    ),
    queryBootReportBucket(db, options.projectId, ["awaiting_external"], lane),
    getApprovalInbox(db, options.projectId),
    db
      .prepare(
        `SELECT p.*
         FROM pull_request_links p
         JOIN work_items w ON w.id = p.work_item_id
         WHERE w.project_id = ? AND p.pr_state = 'open'
         ORDER BY p.last_synced_at DESC`
      )
      .bind(options.projectId)
      .all(),
    db
      .prepare(
        `SELECT * FROM role_messages
         WHERE project_id = ? AND to_role = ? AND status = 'unread'
         ORDER BY created_at ASC`
      )
      .bind(options.projectId, options.roleId)
      .all(),
    db
      .prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM project_events WHERE project_id = ?")
      .bind(options.projectId)
      .first(),
  ]);

  const countsByStatus = createEmptyStatusCounts();
  for (const rawRow of countsRes.results) {
    const row = StatusCountRowSchema.parse(rawRow);
    countsByStatus[row.status] = row.count;
  }

  const unreadMessages = unreadRes.results.map((r) => mapRoleMessageRow(r));
  const shouldMarkSeen = options.markSeen !== false;
  if (shouldMarkSeen && unreadMessages.length > 0) {
    const seenAt = new Date().toISOString();
    const statements = unreadMessages.map((msg) =>
      db
        .prepare("UPDATE role_messages SET status = 'seen', updated_at = ? WHERE id = ?")
        .bind(seenAt, msg.id)
    );
    await db.batch(statements);
  }

  const latestEventSeq = maxSeqRaw ? MaxSeqRowSchema.parse(maxSeqRaw).max_seq : 0;

  return {
    projectId: options.projectId,
    roleId: options.roleId,
    lane,
    latestEventSeq,
    countsByStatus,
    readyItems,
    activeItems,
    awaitingExternalItems,
    openPullRequests: openPrsRes.results.map((r) => mapPullRequestRow(r)),
    pendingGates: inbox.pendingGates,
    quarantinedItems: prioritizeByLane(inbox.quarantinedItems, lane),
    awaitingSpecApprovalItems: prioritizeByLane(inbox.awaitingSpecApprovalItems, lane),
    unreadMessages,
  };
}

export async function pollLaneEvents(
  db: D1Database,
  options: {
    projectId: string;
    roleId: string;
    lane?: string | null;
    afterSeq?: number;
    limit?: number;
    advanceCursor?: boolean;
    /** Only the exact value true returns seen and archived bus lines. */
    includeHandledBus?: boolean;
  }
): Promise<{
  cursor: number;
  events: ProjectEventRecord[];
  eventLines: string[];
}> {
  await getProjectById(db, options.projectId);
  const limit = Math.min(500, Math.max(1, options.limit ?? 100));
  const shouldAdvance = options.advanceCursor !== false;

  const cursorRowRaw = await db
    .prepare("SELECT * FROM role_cursors WHERE project_id = ? AND role_id = ? LIMIT 1")
    .bind(options.projectId, options.roleId)
    .first();
  const currentCursor = cursorRowRaw ? RoleCursorRowSchema.parse(cursorRowRaw).last_seq : 0;
  const effectiveAfterSeq = options.afterSeq ?? currentCursor;

  const [eventsRes, maxSeqRaw, skippedRowRaw] = await Promise.all([
    options.lane
      ? db
          .prepare(
            `SELECT * FROM project_events
             WHERE project_id = ? AND seq > ? AND (lane IS NULL OR lane = ?)
             ORDER BY seq ASC LIMIT ?`
          )
          .bind(options.projectId, effectiveAfterSeq, options.lane, limit)
          .all()
      : db
          .prepare(
            `SELECT * FROM project_events
             WHERE project_id = ? AND seq > ?
             ORDER BY seq ASC LIMIT ?`
          )
          .bind(options.projectId, effectiveAfterSeq, limit)
          .all(),
    db
      .prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM project_events WHERE project_id = ?")
      .bind(options.projectId)
      .first(),
    options.lane && shouldAdvance
      ? db
          .prepare(
            `SELECT MIN(seq) AS min_seq FROM project_events
             WHERE project_id = ? AND seq > ? AND lane IS NOT NULL AND lane != ?`
          )
          .bind(options.projectId, currentCursor, options.lane)
          .first()
      : Promise.resolve(null),
  ]);

  const rawEvents = eventsRes.results.map((r) => mapProjectEventRow(r));
  const latestSeq = maxSeqRaw ? MaxSeqRowSchema.parse(maxSeqRaw).max_seq : 0;
  const firstSkippedOtherLaneSeq = skippedRowRaw
    ? MinSeqRowSchema.parse(skippedRowRaw).min_seq
    : null;

  const busMessageIds = new Set<string>();
  for (const ev of rawEvents) {
    if (ev.source === "bus" && typeof ev.payload.messageId === "string") {
      busMessageIds.add(ev.payload.messageId);
    }
  }

  const messageStatusById = new Map<string, RoleMessageStatus>();
  const includeHandledBus = options.includeHandledBus === true;
  if (!includeHandledBus && busMessageIds.size > 0) {
    const msgResults = await Promise.all(
      chunkIds([...busMessageIds]).map((ids) => {
        const placeholders = ids.map(() => "?").join(", ");
        return db
          .prepare(`SELECT id, status FROM role_messages WHERE id IN (${placeholders})`)
          .bind(...ids)
          .all();
      })
    );
    for (const msgRes of msgResults) {
      for (const rawMsg of msgRes.results) {
        const parsed = MessageStatusRowSchema.parse(rawMsg);
        messageStatusById.set(parsed.id, parsed.status);
      }
    }
  }

  const events = includeHandledBus
    ? rawEvents
    : rawEvents.filter((ev) => {
        if (ev.source !== "bus" || typeof ev.payload.messageId !== "string") {
          return true;
        }
        const status = messageStatusById.get(ev.payload.messageId);
        return status !== "seen" && status !== "archived";
      });

  const maxFetchedSeq = rawEvents.at(-1)?.seq ?? effectiveAfterSeq;

  let nextCursor = currentCursor;
  if (shouldAdvance) {
    let targetSeq: number;
    if (!options.lane) {
      targetSeq =
        rawEvents.length >= limit
          ? maxFetchedSeq
          : Math.max(maxFetchedSeq, latestSeq);
    } else if (options.afterSeq !== undefined && options.afterSeq > currentCursor) {
      targetSeq = currentCursor;
    } else if (firstSkippedOtherLaneSeq !== null) {
      let contiguousSeq = currentCursor;
      for (const ev of rawEvents) {
        if (ev.seq >= firstSkippedOtherLaneSeq) {
          break;
        }
        contiguousSeq = Math.max(contiguousSeq, ev.seq);
      }
      targetSeq = contiguousSeq;
    } else {
      targetSeq = maxFetchedSeq;
    }
    if (targetSeq > currentCursor) {
      nextCursor = targetSeq;
      const nowIso = new Date().toISOString();
      await db
        .prepare(
          `INSERT INTO role_cursors (project_id, role_id, last_seq, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(project_id, role_id) DO UPDATE SET
             last_seq = MAX(role_cursors.last_seq, excluded.last_seq),
             updated_at = CASE
               WHEN excluded.last_seq > role_cursors.last_seq THEN excluded.updated_at
               ELSE role_cursors.updated_at
             END`
        )
        .bind(options.projectId, options.roleId, nextCursor, nowIso)
        .run();
    }
  } else {
    nextCursor = rawEvents.length > 0 ? maxFetchedSeq : effectiveAfterSeq;
  }

  return {
    cursor: nextCursor,
    events,
    eventLines: events.map((ev) => ev.eventLine),
  };
}

export async function sendRoleMessage(
  db: D1Database,
  env: Env,
  input: {
    projectId: string;
    actor: Pick<AuthenticatedActor, "role">;
    fromRole?: string | null;
    toRole: string;
    lane?: string | null;
    workItemId?: string | null;
    subject: string;
    body: string;
  }
): Promise<RoleMessageRecord> {
  const resolved = resolveRoleMessageFromRole(input.actor, input.fromRole);
  if (!resolved.ok) {
    throw new DomainError(resolved.code, resolved.message);
  }
  const fromRole = resolved.fromRole;

  await getProjectById(db, input.projectId);
  if (input.workItemId) {
    const item = await getWorkItemById(db, input.workItemId);
    if (item.projectId !== input.projectId) {
      throw new DomainError(
        "BAD_REQUEST",
        "Work item belongs to a different project"
      );
    }
  }

  const id = generateUlid();
  const nowIso = new Date().toISOString();
  const lane = input.lane ?? null;
  const workItemId = input.workItemId ?? null;

  await db
    .prepare(
      `INSERT INTO role_messages (
        id, project_id, from_role, to_role, lane, work_item_id,
        subject, body, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unread', ?, ?)`
    )
    .bind(
      id,
      input.projectId,
      fromRole,
      input.toRole,
      lane,
      workItemId,
      input.subject,
      input.body,
      nowIso,
      nowIso
    )
    .run();

  const stub = env.PROJECT_COORDINATOR.getByName(input.projectId);
  const formatted = formatBoardEventLine(
    {
      kind: "role_message_created",
      projectId: input.projectId,
      messageId: id,
      fromRole,
      toRole: input.toRole,
      subject: input.subject,
      lane,
      workItemId,
      timestamp: nowIso,
    },
    { lane, source: "bus" }
  );

  await stub.recordProjectEvent({
    projectId: input.projectId,
    lane: formatted.lane,
    source: formatted.source,
    workItemId: formatted.workItemId,
    eventType: formatted.eventType,
    eventLine: formatted.eventLine,
    payload: {
      messageId: id,
      fromRole,
      toRole: input.toRole,
      subject: input.subject,
    },
    timestamp: nowIso,
  });

  return {
    id,
    projectId: input.projectId,
    fromRole,
    toRole: input.toRole,
    lane,
    workItemId,
    subject: input.subject,
    body: input.body,
    status: "unread",
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

export async function listRoleMessages(
  db: D1Database,
  options: {
    projectId: string;
    toRole?: string;
    status?: RoleMessageStatus;
    lane?: string;
    limit?: number;
  }
): Promise<RoleMessageRecord[]> {
  await getProjectById(db, options.projectId);
  const limit = Math.min(200, Math.max(1, options.limit ?? 50));

  const clauses = ["project_id = ?"];
  const params: Array<string | number> = [options.projectId];

  if (options.toRole) {
    clauses.push("to_role = ?");
    params.push(options.toRole);
  }
  if (options.status) {
    clauses.push("status = ?");
    params.push(options.status);
  }
  if (options.lane) {
    clauses.push("lane = ?");
    params.push(options.lane);
  }
  params.push(limit);

  const res = await db
    .prepare(
      `SELECT * FROM role_messages WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC LIMIT ?`
    )
    .bind(...params)
    .all();

  return res.results.map((r) => mapRoleMessageRow(r));
}

export async function ackRoleMessage(
  db: D1Database,
  options: {
    messageId: string;
    status?: "seen" | "archived";
  }
): Promise<RoleMessageRecord> {
  const existing = await db
    .prepare("SELECT * FROM role_messages WHERE id = ? LIMIT 1")
    .bind(options.messageId)
    .first();
  if (!existing) {
    throw new DomainError("NOT_FOUND", `Role message '${options.messageId}' not found`);
  }

  const nextStatus = options.status ?? "seen";
  const nowIso = new Date().toISOString();

  await db
    .prepare("UPDATE role_messages SET status = ?, updated_at = ? WHERE id = ?")
    .bind(nextStatus, nowIso, options.messageId)
    .run();

  const updated = await db
    .prepare("SELECT * FROM role_messages WHERE id = ? LIMIT 1")
    .bind(options.messageId)
    .first();
  if (!updated) {
    throw new DomainError("NOT_FOUND", `Role message '${options.messageId}' not found`);
  }

  return mapRoleMessageRow(updated);
}
