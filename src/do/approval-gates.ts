import type { WorkItemCommand } from "../domain/commands";
import {
  getWorkItemStatus,
  type WorkItemEmittedEvent,
  type WorkItemSnapshot,
} from "../domain/state-machine";
import type { ActorRole, ApprovalGateRecord, BoardEvent, WorkItemStatus } from "../domain/types";
import { generateUlid } from "../domain/ulid";
import { DomainError } from "../lib/errors";
import { logWarn } from "../lib/logger";
import { maybeMergeWorkItemPullRequest } from "../workflows/reconcile";
import type { CommandCaller, ResolvedCommandFacts } from "./commands";
import { assertReviewLeaseSync } from "./reviews";
import {
  CountRowSchema,
  type D1OutboxStatement,
  type DecideApprovalGateInput,
  type DoWorkItemRow,
  GateLookupSchema,
  type RequestHumanApprovalInput,
  type WorkItemActor,
} from "./types";

export interface ApprovalGateDeps {
  ctx: DurableObjectState;
  env: Env;
  enqueueD1Sync<T>(fn: () => Promise<T>): Promise<T>;
  enqueueGateDecision<T>(fn: () => Promise<T>): Promise<T>;
  resolveActorRole(actorId: string, explicitRole?: ActorRole): Promise<ActorRole>;
  getWorkItemRowSync(workItemId: string): DoWorkItemRow;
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
  notifyWorkersReady(projectId: string, workItemIds: string[], reason: string): Promise<void>;
  notifyReviewersReady(projectId: string, workItemIds: string[], reason: string): Promise<void>;
  rescheduleAlarm(): Promise<void>;
}

export function insertApprovalGateSync(sql: SqlStorage, gate: ApprovalGateRecord): void {
  sql.exec(
    `INSERT OR IGNORE INTO approval_gates (
      id, work_item_id, gate_type, reason, requested_by, status,
      decided_by, decision_note, created_at, decided_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    gate.id,
    gate.workItemId,
    gate.gateType,
    gate.reason,
    gate.requestedBy,
    gate.status,
    gate.decidedBy,
    gate.decisionNote,
    gate.createdAt,
    gate.decidedAt
  );
}

export function supersedePendingGatesSync(
  sql: SqlStorage,
  workItemId: string,
  actorId: string,
  reason: string,
  decidedAt: string
): void {
  sql.exec(
    `UPDATE approval_gates
     SET status = 'rejected',
         decided_by = ?,
         decision_note = ?,
         decided_at = ?
     WHERE work_item_id = ? AND status = 'pending'`,
    actorId,
    reason,
    decidedAt,
    workItemId
  );
}

export function hasPendingApprovalGateOutboxSync(sql: SqlStorage, workItemId: string): boolean {
  const rows = sql
    .exec(
      "SELECT 1 FROM d1_sync_outbox WHERE work_item_id = ? AND statements_json LIKE '%approval_gates%' LIMIT 1",
      workItemId
    )
    .toArray();
  return rows.length > 0;
}

export async function hydrateApprovalGatesFromD1IfSafe(
  deps: ApprovalGateDeps,
  gateId: string,
  expectedWorkItemId?: string
): Promise<void> {
  const localRows = deps.ctx.storage.sql
    .exec("SELECT * FROM approval_gates WHERE id = ? LIMIT 1", gateId)
    .toArray();
  const localRow = localRows[0];
  if (localRow) {
    const parsedLocal = GateLookupSchema.parse(localRow);
    if (expectedWorkItemId !== undefined && parsedLocal.work_item_id !== expectedWorkItemId) {
      throw new DomainError("NOT_FOUND", `Approval gate '${gateId}' not found`);
    }
    if (hasPendingApprovalGateOutboxSync(deps.ctx.storage.sql, parsedLocal.work_item_id)) {
      return;
    }
    try {
      const d1Rows = await deps.enqueueD1Sync(() =>
        deps.env.DB.prepare("SELECT * FROM approval_gates WHERE work_item_id = ?")
          .bind(parsedLocal.work_item_id)
          .all()
      );
      for (const raw of d1Rows.results) {
        const parsed = GateLookupSchema.parse(raw);
        insertApprovalGateSync(deps.ctx.storage.sql, {
          id: parsed.id,
          workItemId: parsed.work_item_id,
          gateType: parsed.gate_type,
          reason: parsed.reason,
          requestedBy: parsed.requested_by,
          status: parsed.status,
          decidedBy: parsed.decided_by,
          decisionNote: parsed.decision_note,
          createdAt: parsed.created_at,
          decidedAt: parsed.decided_at,
        });
      }
    } catch (error) {
      logWarn("approval_gates_d1_hydrate_failed", {
        workItemId: parsedLocal.work_item_id,
        error,
      });
      return;
    }
    return;
  }

  const rawGate = await deps.enqueueD1Sync(() =>
    deps.env.DB.prepare("SELECT * FROM approval_gates WHERE id = ? LIMIT 1").bind(gateId).first()
  );
  if (!rawGate) {
    throw new DomainError("NOT_FOUND", `Approval gate '${gateId}' not found`);
  }
  const parsedGate = GateLookupSchema.parse(rawGate);
  if (expectedWorkItemId !== undefined && parsedGate.work_item_id !== expectedWorkItemId) {
    throw new DomainError("NOT_FOUND", `Approval gate '${gateId}' not found`);
  }
  if (hasPendingApprovalGateOutboxSync(deps.ctx.storage.sql, parsedGate.work_item_id)) {
    throw new DomainError("CONFLICT", "Approval gate state is syncing to D1; retry shortly");
  }
  const d1Rows = await deps.enqueueD1Sync(() =>
    deps.env.DB.prepare("SELECT * FROM approval_gates WHERE work_item_id = ?")
      .bind(parsedGate.work_item_id)
      .all()
  );
  deps.ctx.storage.transactionSync(() => {
    insertApprovalGateSync(deps.ctx.storage.sql, {
      id: parsedGate.id,
      workItemId: parsedGate.work_item_id,
      gateType: parsedGate.gate_type,
      reason: parsedGate.reason,
      requestedBy: parsedGate.requested_by,
      status: parsedGate.status,
      decidedBy: parsedGate.decided_by,
      decisionNote: parsedGate.decision_note,
      createdAt: parsedGate.created_at,
      decidedAt: parsedGate.decided_at,
    });
    for (const raw of d1Rows.results) {
      const parsed = GateLookupSchema.parse(raw);
      insertApprovalGateSync(deps.ctx.storage.sql, {
        id: parsed.id,
        workItemId: parsed.work_item_id,
        gateType: parsed.gate_type,
        reason: parsed.reason,
        requestedBy: parsed.requested_by,
        status: parsed.status,
        decidedBy: parsed.decided_by,
        decisionNote: parsed.decision_note,
        createdAt: parsed.created_at,
        decidedAt: parsed.decided_at,
      });
    }
  });
}

export function supersedePendingGatesOutboxStatement(
  workItemId: string,
  actorId: string,
  reason: string,
  decidedAt: string
): D1OutboxStatement {
  return {
    sql: `UPDATE approval_gates
     SET status = 'rejected',
         decided_by = ?,
         decision_note = ?,
         decided_at = ?
     WHERE work_item_id = ? AND status = 'pending'`,
    params: [actorId, reason, decidedAt, workItemId],
  };
}

export async function requestHumanApproval(
  deps: ApprovalGateDeps,
  input: RequestHumanApprovalInput
): Promise<{
  gate: ApprovalGateRecord;
  status: WorkItemStatus;
}> {
  const effectiveRole = await deps.resolveActorRole(input.actorId, input.actorRole);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const gateId = generateUlid(nowMs);

  const txResult = deps.ctx.storage.transactionSync(() => {
    const row = deps.getWorkItemRowSync(input.workItemId);
    const { actor } = deps.hydrateActorFromRow(row);
    let hasValidReviewLease = false;
    let shouldConsumeReviewLease = false;
    if (
      row.status === "in_review" &&
      (effectiveRole !== "human" || input.reviewLeaseId !== undefined)
    ) {
      assertReviewLeaseSync(deps.ctx.storage.sql, {
        workItemId: input.workItemId,
        actorId: input.actorId,
        actorRole: effectiveRole,
        reviewLeaseId: input.reviewLeaseId,
        nowMs,
        consume: false,
      });
      hasValidReviewLease = true;
      shouldConsumeReviewLease = input.reviewLeaseId !== undefined;
    }
    const nextSnap = deps.applyCommand(
      actor,
      {
        type: "request_human_approval",
        fencingToken: input.fencingToken,
        gateType: input.gateType,
        reason: input.reason,
        reviewLeaseId: input.reviewLeaseId,
      },
      { actorId: input.actorId, actorRole: effectiveRole },
      { hasValidReviewLease, nowMs }
    );
    const nextStatus = getWorkItemStatus(nextSnap);
    const exitedInReview = row.status === "in_review" && nextStatus !== "in_review";
    if (exitedInReview) {
      deps.ctx.storage.sql.exec(
        "DELETE FROM review_leases WHERE work_item_id = ?",
        input.workItemId
      );
    } else if (shouldConsumeReviewLease && input.reviewLeaseId !== undefined) {
      deps.ctx.storage.sql.exec(
        "DELETE FROM review_leases WHERE lease_id = ? AND work_item_id = ?",
        input.reviewLeaseId,
        input.workItemId
      );
    }
    deps.persistActorRowSync(input.workItemId, actor, nowIso);
    insertApprovalGateSync(deps.ctx.storage.sql, {
      id: gateId,
      workItemId: input.workItemId,
      gateType: input.gateType,
      reason: input.reason,
      requestedBy: input.actorId,
      status: "pending",
      decidedBy: null,
      decisionNote: null,
      createdAt: nowIso,
      decidedAt: null,
    });

    return {
      projectId: row.project_id,
      itemKey: row.item_key,
      status: nextStatus,
      exitedInReview,
      consumedReviewLeaseId:
        !exitedInReview && shouldConsumeReviewLease ? (input.reviewLeaseId ?? null) : null,
    };
  });

  const statements: D1OutboxStatement[] = [
    {
      sql: `INSERT OR IGNORE INTO approval_gates (
        id, work_item_id, gate_type, reason, requested_by, status,
        decided_by, decision_note, created_at, decided_at
      ) VALUES (?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, NULL)`,
      params: [gateId, input.workItemId, input.gateType, input.reason, input.actorId, nowIso],
    },
    {
      sql: `UPDATE work_items
       SET status = 'awaiting_human_approval',
           active_lease_actor_id = NULL,
           lease_expires_at = NULL,
           updated_at = ?
       WHERE id = ?`,
      params: [nowIso, input.workItemId],
    },
  ];
  if (txResult.exitedInReview) {
    statements.push({
      sql: "DELETE FROM review_leases WHERE work_item_id = ?",
      params: [input.workItemId],
    });
  } else if (txResult.consumedReviewLeaseId) {
    statements.push({
      sql: "DELETE FROM review_leases WHERE lease_id = ? AND work_item_id = ?",
      params: [txResult.consumedReviewLeaseId, input.workItemId],
    });
  }

  await deps.syncD1Statements(statements, { workItemId: input.workItemId });

  await deps.rescheduleAlarm();

  await deps.emitProjectEvent(
    {
      kind: "approval_requested",
      projectId: txResult.projectId,
      workItemId: input.workItemId,
      gateId,
      gateType: input.gateType,
      timestamp: nowIso,
    },
    { itemKey: txResult.itemKey }
  );

  deps.scheduleAlertWebhook({
    event: "awaiting_human_approval",
    projectId: txResult.projectId,
    workItemId: input.workItemId,
    itemKey: txResult.itemKey,
    gateId,
    gateType: input.gateType,
    reason: input.reason,
    timestamp: nowIso,
  });

  return {
    gate: {
      id: gateId,
      workItemId: input.workItemId,
      gateType: input.gateType,
      reason: input.reason,
      requestedBy: input.actorId,
      status: "pending",
      decidedBy: null,
      decisionNote: null,
      createdAt: nowIso,
      decidedAt: null,
    },
    status: "awaiting_human_approval",
  };
}

export async function decideApprovalGate(
  deps: ApprovalGateDeps,
  input: DecideApprovalGateInput
): Promise<{
  gate: ApprovalGateRecord;
  status: WorkItemStatus;
}> {
  const effectiveRole = await deps.resolveActorRole(input.actorId, input.actorRole);
  if (effectiveRole !== "human") {
    throw new DomainError("FORBIDDEN", "Only human actors can decide approval gates");
  }

  return deps.enqueueGateDecision(async () => {
    await hydrateApprovalGatesFromD1IfSafe(deps, input.gateId, input.expectedWorkItemId);

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const txResult = deps.ctx.storage.transactionSync(() => {
      const localRows = deps.ctx.storage.sql
        .exec("SELECT * FROM approval_gates WHERE id = ? LIMIT 1", input.gateId)
        .toArray();
      const rawGate = localRows[0];
      if (!rawGate) {
        throw new DomainError("NOT_FOUND", `Approval gate '${input.gateId}' not found`);
      }
      const gateRow = GateLookupSchema.parse(rawGate);
      if (
        input.expectedWorkItemId !== undefined &&
        gateRow.work_item_id !== input.expectedWorkItemId
      ) {
        throw new DomainError("NOT_FOUND", `Approval gate '${input.gateId}' not found`);
      }
      if (gateRow.status !== "pending") {
        throw new DomainError(
          "CONFLICT",
          `Approval gate '${input.gateId}' is already '${gateRow.status}'`
        );
      }

      const pendingRow = deps.ctx.storage.sql
        .exec(
          "SELECT COUNT(*) AS cnt FROM approval_gates WHERE work_item_id = ? AND status = 'pending' AND id != ?",
          gateRow.work_item_id,
          gateRow.id
        )
        .one();
      const otherPendingCount = CountRowSchema.parse(pendingRow).cnt;

      const row = deps.getWorkItemRowSync(gateRow.work_item_id);
      const { actor, emitted } = deps.hydrateActorFromRow(row);
      const currentStatus = getWorkItemStatus(actor.getSnapshot());
      let nextStatus = currentStatus;

      if (currentStatus === "awaiting_human_approval") {
        const nextSnap = deps.applyCommand(
          actor,
          {
            type: "decide_approval_gate",
            gateId: input.gateId,
            decision: input.decision,
            decisionNote: input.decisionNote,
          },
          { actorId: input.actorId, actorRole: effectiveRole },
          { remainingPendingGates: otherPendingCount, nowMs }
        );
        deps.persistActorRowSync(gateRow.work_item_id, actor, nowIso);
        nextStatus = getWorkItemStatus(nextSnap);
      }

      deps.ctx.storage.sql.exec(
        `UPDATE approval_gates
         SET status = ?, decided_by = ?, decision_note = ?, decided_at = ?
         WHERE id = ? AND status = 'pending'`,
        input.decision,
        input.actorId,
        input.decisionNote ?? null,
        nowIso,
        input.gateId
      );

      const changed = nextStatus !== row.status;

      return {
        gateRow,
        projectId: row.project_id,
        nextStatus,
        changed,
        shouldCheckPrMergeable: emitted.some((e) => e.type === "CHECK_PR_MERGEABLE"),
      };
    });

    const { gateRow } = txResult;
    const statements: D1OutboxStatement[] = [
      {
        sql: `UPDATE approval_gates
       SET status = ?, decided_by = ?, decision_note = ?, decided_at = ?
       WHERE id = ? AND status = 'pending'`,
        params: [input.decision, input.actorId, input.decisionNote ?? null, nowIso, input.gateId],
      },
    ];
    if (txResult.changed) {
      statements.push({
        sql: "UPDATE work_items SET status = ?, updated_at = ? WHERE id = ?",
        params: [txResult.nextStatus, nowIso, gateRow.work_item_id],
      });
    }

    await deps.syncD1Statements(statements, {
      workItemId: gateRow.work_item_id,
    });

    await deps.emitProjectEvent({
      kind: "approval_decided",
      projectId: txResult.projectId,
      workItemId: gateRow.work_item_id,
      gateId: input.gateId,
      decision: input.decision,
      status: txResult.nextStatus,
      timestamp: nowIso,
    });

    if (txResult.changed && txResult.nextStatus === "changes_requested") {
      await deps.notifyWorkersReady(
        txResult.projectId,
        [gateRow.work_item_id],
        "approval_rejected"
      );
    } else if (txResult.changed && txResult.nextStatus === "in_review") {
      await deps.notifyReviewersReady(
        txResult.projectId,
        [gateRow.work_item_id],
        "approval_approved"
      );
    }

    let finalStatus = txResult.nextStatus;
    if (txResult.shouldCheckPrMergeable) {
      const mergeResult = await maybeMergeWorkItemPullRequest(deps.env, gateRow.work_item_id);
      if (mergeResult.merged) {
        finalStatus = "done";
      }
    }

    return {
      gate: {
        id: gateRow.id,
        workItemId: gateRow.work_item_id,
        gateType: gateRow.gate_type,
        reason: gateRow.reason,
        requestedBy: gateRow.requested_by,
        status: input.decision,
        decidedBy: input.actorId,
        decisionNote: input.decisionNote ?? null,
        createdAt: gateRow.created_at,
        decidedAt: nowIso,
      },
      status: finalStatus,
    };
  });
}
