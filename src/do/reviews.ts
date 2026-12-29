import {
  getWorkItemStatus,
  type WorkItemEmittedEvent,
  type WorkItemMachineEvent,
  type WorkItemSnapshot,
} from "../domain/state-machine";
import type {
  ActorRole,
  BoardEvent,
  ReviewFinding,
  ReviewSeverity,
  ReviewVerdict,
  ReviewVerdictRecord,
  WorkItemStatus,
} from "../domain/types";
import { generateUlid } from "../domain/ulid";
import {
  type ClaimReviewResponse,
  DEFAULT_REVIEW_FOCUS,
  DEFAULT_REVIEW_LEASE_TTL_SECONDS,
  DEFAULT_REVIEW_MAX_ERROR_RETRIES,
  type ReleaseReviewResponse,
  type RenewReviewResponse,
  type ReviewTasksResponse,
  type WorkerReviewTicket,
} from "../domain/worker-protocol";
import { DomainError } from "../lib/errors";
import { listCandidateReviewItems } from "../services/work-items";
import {
  ActiveReviewLeaseKeyRowSchema,
  type D1OutboxStatement,
  type DoWorkItemRow,
  ExpiredReviewLeaseRowSchema,
  type RecordReviewFindingInput,
  ReviewLeaseRowSchema,
  ReviewVerdictCheckRowSchema,
  type SubmitReviewVerdictInput,
  type WorkItemActor,
} from "./types";

export interface ReviewDeps {
  ctx: DurableObjectState;
  env: Env;
  getWorkItemRowSync(workItemId: string): DoWorkItemRow;
  hydrateActorFromRow(row: DoWorkItemRow): {
    actor: WorkItemActor;
    emitted: WorkItemEmittedEvent[];
  };
  sendEventOrThrow(actor: WorkItemActor, event: WorkItemMachineEvent): WorkItemSnapshot;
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
  rescheduleAlarm(): Promise<void>;
  resolveActorRole(actorId: string, explicitRole?: ActorRole): Promise<ActorRole>;
  isDispatchPausedSync(projectId: string): boolean;
  notifyWorkersReady(projectId: string, workItemIds: string[], reason: string): Promise<void>;
  notifyReviewersReady(projectId: string, workItemIds: string[], reason: string): Promise<void>;
  scheduleAlertWebhook(payload: Record<string, unknown>): void;
  supersedePendingGatesSync(
    workItemId: string,
    actorId: string,
    reason: string,
    decidedAt: string
  ): void;
  supersedePendingGatesOutboxStatement(
    workItemId: string,
    actorId: string,
    reason: string,
    decidedAt: string
  ): D1OutboxStatement;
}

export async function listReviewTasks(
  deps: ReviewDeps,
  options: {
    projectId: string;
    focus?: string;
    lane?: string;
    limit?: number;
    workItemIds?: string[];
  }
): Promise<ReviewTasksResponse> {
  const focus = options.focus?.trim() || DEFAULT_REVIEW_FOCUS;
  const effectiveLimit = Math.min(100, Math.max(1, options.limit ?? 50));
  const candidateLimit = options.workItemIds
    ? options.workItemIds.length
    : Math.min(100, effectiveLimit * 2);

  const candidates = await listCandidateReviewItems(deps.env.DB, {
    projectId: options.projectId,
    focus,
    lane: options.lane,
    limit: candidateLimit,
    workItemIds: options.workItemIds,
  });

  if (candidates.length === 0) {
    return { projectId: options.projectId, focus, items: [] };
  }

  const nowMs = Date.now();
  const activeRows = deps.ctx.storage.sql
    .exec(
      "SELECT work_item_id, reviewed_sha FROM review_leases WHERE focus = ? AND expires_at_ms > ?",
      focus,
      nowMs
    )
    .toArray();
  const leasedKeys = new Set<string>();
  for (const raw of activeRows) {
    const parsed = ActiveReviewLeaseKeyRowSchema.parse(raw);
    leasedKeys.add(`${parsed.work_item_id}:${parsed.reviewed_sha}`);
  }

  const items: WorkerReviewTicket[] = candidates
    .filter((ticket) => !leasedKeys.has(`${ticket.workItemId}:${ticket.headSha}`))
    .slice(0, effectiveLimit);

  return {
    projectId: options.projectId,
    focus,
    items,
  };
}

export function assertReviewLeaseSync(
  sql: SqlStorage,
  params: {
    workItemId: string;
    actorId: string;
    actorRole: ActorRole;
    reviewLeaseId?: string;
    focus?: string;
    reviewedSha?: string;
    nowMs: number;
    consume?: boolean;
  }
): { consumed: boolean } {
  if (params.reviewLeaseId !== undefined) {
    const rows = sql
      .exec(
        "SELECT * FROM review_leases WHERE lease_id = ? AND work_item_id = ? LIMIT 1",
        params.reviewLeaseId,
        params.workItemId
      )
      .toArray();
    const first = rows[0];
    if (!first) {
      throw new DomainError(
        "CONFLICT",
        "Active review lease required; review lease not found or expired"
      );
    }
    const lease = ReviewLeaseRowSchema.parse(first);
    if (lease.expires_at_ms <= params.nowMs) {
      throw new DomainError(
        "CONFLICT",
        "Active review lease required; review lease not found or expired"
      );
    }
    if (params.actorRole !== "human" && lease.actor_id !== params.actorId) {
      throw new DomainError("FORBIDDEN", "Review lease is held by a different actor");
    }
    if (params.focus !== undefined && lease.focus !== params.focus) {
      throw new DomainError(
        "CONFLICT",
        `Review lease focus '${lease.focus}' does not match '${params.focus}'`
      );
    }
    if (params.reviewedSha !== undefined && lease.reviewed_sha !== params.reviewedSha) {
      throw new DomainError(
        "CONFLICT",
        `Review lease reviewedSha '${lease.reviewed_sha}' does not match '${params.reviewedSha}'`
      );
    }
    if (params.consume) {
      sql.exec(
        "DELETE FROM review_leases WHERE lease_id = ? AND work_item_id = ?",
        params.reviewLeaseId,
        params.workItemId
      );
      return { consumed: true };
    }
    return { consumed: false };
  }

  if (params.actorRole === "human") {
    if (params.consume && params.focus !== undefined && params.reviewedSha !== undefined) {
      const existing = sql
        .exec(
          "SELECT lease_id FROM review_leases WHERE work_item_id = ? AND focus = ? AND reviewed_sha = ? LIMIT 1",
          params.workItemId,
          params.focus,
          params.reviewedSha
        )
        .toArray();
      if (existing.length > 0) {
        sql.exec(
          "DELETE FROM review_leases WHERE work_item_id = ? AND focus = ? AND reviewed_sha = ?",
          params.workItemId,
          params.focus,
          params.reviewedSha
        );
        return { consumed: true };
      }
    }
    return { consumed: false };
  }

  throw new DomainError(
    "CONFLICT",
    "Active review lease (reviewLeaseId) is required to act on an in_review work item"
  );
}

export async function assertReviewVerdictEligible(
  deps: ReviewDeps,
  workItemId: string,
  focus: string,
  reviewedSha: string
): Promise<void> {
  const verdictsRes = await deps.env.DB.prepare(
    "SELECT verdict FROM review_verdicts WHERE work_item_id = ? AND focus = ? AND reviewed_sha = ?"
  )
    .bind(workItemId, focus, reviewedSha)
    .all();

  let errorCount = 0;
  for (const rawVerdict of verdictsRes.results) {
    const { verdict } = ReviewVerdictCheckRowSchema.parse(rawVerdict);
    if (verdict === "pass" || verdict === "block") {
      throw new DomainError(
        "CONFLICT",
        `Review already finalized with '${verdict}' for focus '${focus}' at ${reviewedSha}`
      );
    }
    if (verdict === "error") {
      errorCount += 1;
    }
  }
  if (errorCount >= DEFAULT_REVIEW_MAX_ERROR_RETRIES) {
    throw new DomainError(
      "CONFLICT",
      `Review error retry limit (${DEFAULT_REVIEW_MAX_ERROR_RETRIES}) reached for focus '${focus}' at ${reviewedSha}`
    );
  }
}

export async function claimReview(
  deps: ReviewDeps,
  input: {
    workItemId: string;
    actorId: string;
    actorRole?: ActorRole;
    focus?: string;
    reviewedSha: string;
    ttlSeconds?: number;
  }
): Promise<ClaimReviewResponse> {
  const focus = input.focus?.trim() || DEFAULT_REVIEW_FOCUS;
  const reviewedSha = input.reviewedSha.trim();
  const ttlSeconds = input.ttlSeconds ?? DEFAULT_REVIEW_LEASE_TTL_SECONDS;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresMs = nowMs + ttlSeconds * 1000;
  const expiresAt = new Date(expiresMs).toISOString();

  const effectiveRole = await deps.resolveActorRole(input.actorId, input.actorRole);

  await assertReviewVerdictEligible(deps, input.workItemId, focus, reviewedSha);

  const leaseId = deps.ctx.storage.transactionSync(() => {
    const row = deps.getWorkItemRowSync(input.workItemId);
    if (deps.isDispatchPausedSync(row.project_id)) {
      throw new DomainError(
        "CONFLICT",
        "Worker dispatch is paused for this project. Resume workers to claim new review tasks."
      );
    }
    if (row.status !== "in_review") {
      throw new DomainError(
        "INVALID_TRANSITION",
        `Cannot claim review when work item is '${row.status}'`
      );
    }
    if (
      effectiveRole !== "human" &&
      (row.last_builder_actor_id === input.actorId || row.active_lease_actor_id === input.actorId)
    ) {
      throw new DomainError(
        "ACTOR_SEPARATION_VIOLATION",
        `Actor '${input.actorId}' cannot review its own work item`
      );
    }

    const existingRows = deps.ctx.storage.sql
      .exec(
        "SELECT * FROM review_leases WHERE work_item_id = ? AND focus = ? AND reviewed_sha = ? LIMIT 1",
        input.workItemId,
        focus,
        reviewedSha
      )
      .toArray();
    const existingRaw = existingRows[0];
    if (existingRaw) {
      const existing = ReviewLeaseRowSchema.parse(existingRaw);
      if (existing.expires_at_ms > nowMs) {
        throw new DomainError(
          "CONFLICT",
          `Review lease already active for ${row.item_key} (${focus}) at ${reviewedSha}`
        );
      }
      deps.ctx.storage.sql.exec(
        "DELETE FROM review_leases WHERE work_item_id = ? AND focus = ? AND reviewed_sha = ?",
        input.workItemId,
        focus,
        reviewedSha
      );
    }

    const nextLeaseId = generateUlid(nowMs);
    deps.ctx.storage.sql.exec(
      `INSERT INTO review_leases (
        work_item_id, focus, reviewed_sha, lease_id, project_id, actor_id,
        expires_at_ms, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.workItemId,
      focus,
      reviewedSha,
      nextLeaseId,
      row.project_id,
      input.actorId,
      expiresMs,
      nowIso,
      nowIso
    );
    return nextLeaseId;
  });

  try {
    await assertReviewVerdictEligible(deps, input.workItemId, focus, reviewedSha);
  } catch (error) {
    deps.ctx.storage.sql.exec(
      "DELETE FROM review_leases WHERE lease_id = ? AND work_item_id = ?",
      leaseId,
      input.workItemId
    );
    throw error;
  }

  await deps.rescheduleAlarm();

  return {
    leaseId,
    workItemId: input.workItemId,
    focus,
    reviewedSha,
    actorId: input.actorId,
    expiresAt,
  };
}

export async function renewReview(
  deps: ReviewDeps,
  input: {
    workItemId: string;
    actorId: string;
    actorRole?: ActorRole;
    leaseId: string;
    ttlSeconds?: number;
  }
): Promise<RenewReviewResponse> {
  const ttlSeconds = input.ttlSeconds ?? DEFAULT_REVIEW_LEASE_TTL_SECONDS;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresMs = nowMs + ttlSeconds * 1000;
  const expiresAt = new Date(expiresMs).toISOString();

  deps.ctx.storage.transactionSync(() => {
    const row = deps.getWorkItemRowSync(input.workItemId);
    if (row.status !== "in_review") {
      throw new DomainError(
        "INVALID_TRANSITION",
        `Cannot renew review lease when work item is '${row.status}'`
      );
    }
    const rows = deps.ctx.storage.sql
      .exec(
        "SELECT * FROM review_leases WHERE lease_id = ? AND work_item_id = ? LIMIT 1",
        input.leaseId,
        input.workItemId
      )
      .toArray();
    const first = rows[0];
    if (!first) {
      throw new DomainError("CONFLICT", "Review lease not found or expired");
    }
    const lease = ReviewLeaseRowSchema.parse(first);
    if (lease.expires_at_ms <= nowMs) {
      throw new DomainError("CONFLICT", "Review lease not found or expired");
    }
    if (lease.actor_id !== input.actorId) {
      throw new DomainError("FORBIDDEN", "Review lease is held by a different actor");
    }
    deps.ctx.storage.sql.exec(
      `UPDATE review_leases
       SET expires_at_ms = ?,
           updated_at = ?
       WHERE lease_id = ? AND work_item_id = ?`,
      expiresMs,
      nowIso,
      input.leaseId,
      input.workItemId
    );
  });

  await deps.rescheduleAlarm();

  return {
    leaseId: input.leaseId,
    expiresAt,
  };
}

export async function releaseReview(
  deps: ReviewDeps,
  input: {
    workItemId: string;
    actorId: string;
    actorRole?: ActorRole;
    leaseId: string;
    reason?: string;
  }
): Promise<ReleaseReviewResponse> {
  const effectiveRole = await deps.resolveActorRole(input.actorId, input.actorRole);

  const txResult = deps.ctx.storage.transactionSync(() => {
    const rows = deps.ctx.storage.sql
      .exec(
        "SELECT * FROM review_leases WHERE lease_id = ? AND work_item_id = ? LIMIT 1",
        input.leaseId,
        input.workItemId
      )
      .toArray();
    const first = rows[0];
    if (!first) {
      return { released: false as const, projectId: null };
    }
    const lease = ReviewLeaseRowSchema.parse(first);
    if (effectiveRole !== "human" && lease.actor_id !== input.actorId) {
      throw new DomainError("FORBIDDEN", "Review lease is held by a different actor");
    }
    deps.ctx.storage.sql.exec(
      "DELETE FROM review_leases WHERE lease_id = ? AND work_item_id = ?",
      input.leaseId,
      input.workItemId
    );
    return { released: true as const, projectId: lease.project_id };
  });

  if (txResult.released && txResult.projectId) {
    await deps.rescheduleAlarm();
    await deps.notifyReviewersReady(
      txResult.projectId,
      [input.workItemId],
      input.reason ?? "review_lease_released"
    );
  }

  return { released: txResult.released };
}

export async function submitReviewVerdict(
  deps: ReviewDeps,
  input: SubmitReviewVerdictInput
): Promise<{
  verdict: ReviewVerdictRecord;
  status: WorkItemStatus;
  fixRoundsUsed: number;
  findingIds: string[];
}> {
  const effectiveRole = await deps.resolveActorRole(input.actorId, input.actorRole);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const verdictId = generateUlid(nowMs);
  const focus = input.focus?.trim() || DEFAULT_REVIEW_FOCUS;
  const isAdvisory = input.isAdvisory ?? false;
  const summary = input.summary ?? "";
  const findings = input.findings ?? [];

  const txResult = deps.ctx.storage.transactionSync(() => {
    const row = deps.getWorkItemRowSync(input.workItemId);
    const { actor, emitted } = deps.hydrateActorFromRow(row);
    const nextSnap = deps.sendEventOrThrow(actor, {
      type: "SUBMIT_REVIEW_VERDICT",
      actorId: input.actorId,
      actorRole: effectiveRole,
      verdict: input.verdict,
      isAdvisory,
      reviewedSha: input.reviewedSha,
    });
    let deletedReviewLease = false;
    if (row.status === "in_review" || input.reviewLeaseId !== undefined) {
      const leaseResult = assertReviewLeaseSync(deps.ctx.storage.sql, {
        workItemId: input.workItemId,
        actorId: input.actorId,
        actorRole: effectiveRole,
        reviewLeaseId: input.reviewLeaseId,
        focus,
        reviewedSha: input.reviewedSha.trim(),
        nowMs,
        consume: true,
      });
      deletedReviewLease = leaseResult.consumed;
    }
    deps.persistActorRowSync(input.workItemId, actor, nowIso);

    const nextStatus = getWorkItemStatus(nextSnap);
    const supersedeEvent = emitted.find(
      (e): e is Extract<WorkItemEmittedEvent, { type: "SUPERSEDE_PENDING_GATES" }> =>
        e.type === "SUPERSEDE_PENDING_GATES"
    );
    if (supersedeEvent?.reason) {
      deps.supersedePendingGatesSync(
        input.workItemId,
        input.actorId,
        supersedeEvent.reason,
        nowIso
      );
    }
    const quarantinedEvent = emitted.find(
      (e): e is Extract<WorkItemEmittedEvent, { type: "QUARANTINED" }> => e.type === "QUARANTINED"
    );

    return {
      projectId: row.project_id,
      itemKey: row.item_key,
      lane: row.lane ?? null,
      fromStatus: row.status,
      nextStatus,
      nextFixRounds: nextSnap.context.fixRoundsUsed,
      supersedeReason: supersedeEvent?.reason ?? null,
      quarantineReason: quarantinedEvent?.reason ?? null,
      deletedReviewLease,
    };
  });

  const childVerdict: ReviewVerdict =
    input.verdict === "pass"
      ? "approved"
      : input.verdict === "block"
        ? "changes_requested"
        : "comment";
  const defaultSeverity: ReviewSeverity = input.verdict === "block" ? "error" : "info";

  const statements: D1OutboxStatement[] = [
    {
      sql: `INSERT OR IGNORE INTO review_verdicts (
        id, work_item_id, actor_id, focus, is_advisory, verdict,
        reviewed_sha, base_sha, frozen_default_sha, provider, model,
        summary, error_message, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        verdictId,
        input.workItemId,
        input.actorId,
        focus,
        isAdvisory ? 1 : 0,
        input.verdict,
        input.reviewedSha,
        input.baseSha ?? null,
        input.frozenDefaultSha ?? null,
        input.provider ?? null,
        input.model ?? null,
        summary,
        input.errorMessage ?? null,
        nowIso,
      ],
    },
    {
      sql: `UPDATE work_items
       SET status = ?,
           fix_rounds_used = ?,
           updated_at = ?
       WHERE id = ?`,
      params: [txResult.nextStatus, txResult.nextFixRounds, nowIso, input.workItemId],
    },
  ];

  const findingIds: string[] = [];
  for (const f of findings) {
    const findingId = generateUlid();
    findingIds.push(findingId);
    statements.push({
      sql: `INSERT OR IGNORE INTO review_findings (
          id, work_item_id, actor_id, verdict, verdict_id, rule_name,
          file_path, line_number, severity, body, is_resolved, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      params: [
        findingId,
        input.workItemId,
        input.actorId,
        childVerdict,
        verdictId,
        f.ruleName ?? null,
        f.filePath ?? null,
        f.lineNumber ?? null,
        f.severity ?? defaultSeverity,
        f.body,
        nowIso,
      ],
    });
  }

  if (txResult.supersedeReason) {
    statements.push(
      deps.supersedePendingGatesOutboxStatement(
        input.workItemId,
        input.actorId,
        txResult.supersedeReason,
        nowIso
      )
    );
  }

  await deps.syncD1Statements(statements, { workItemId: input.workItemId });

  if (txResult.deletedReviewLease) {
    await deps.rescheduleAlarm();
  }

  await deps.emitProjectEvent(
    {
      kind: "review_verdict_recorded",
      projectId: txResult.projectId,
      workItemId: input.workItemId,
      itemKey: txResult.itemKey,
      verdictId,
      actorId: input.actorId,
      focus,
      isAdvisory,
      verdict: input.verdict,
      reviewedSha: input.reviewedSha,
      status: txResult.nextStatus,
      lane: txResult.lane,
      timestamp: nowIso,
    },
    { lane: txResult.lane, itemKey: txResult.itemKey }
  );

  if (txResult.nextStatus === "quarantined" && txResult.fromStatus !== "quarantined") {
    deps.scheduleAlertWebhook({
      event: "work_item_quarantined",
      projectId: txResult.projectId,
      workItemId: input.workItemId,
      itemKey: txResult.itemKey,
      reason:
        txResult.quarantineReason ??
        `fix_rounds_used (${txResult.nextFixRounds}) reached max_fix_rounds`,
      timestamp: nowIso,
    });
  }

  if (txResult.fromStatus !== "changes_requested" && txResult.nextStatus === "changes_requested") {
    await deps.notifyWorkersReady(txResult.projectId, [input.workItemId], "changes_requested");
  }

  if (input.verdict === "error" && txResult.nextStatus === "in_review") {
    await deps.notifyReviewersReady(txResult.projectId, [input.workItemId], "review_error_retry");
  }

  return {
    verdict: {
      id: verdictId,
      workItemId: input.workItemId,
      actorId: input.actorId,
      focus,
      isAdvisory,
      verdict: input.verdict,
      reviewedSha: input.reviewedSha,
      baseSha: input.baseSha ?? null,
      frozenDefaultSha: input.frozenDefaultSha ?? null,
      provider: input.provider ?? null,
      model: input.model ?? null,
      summary,
      errorMessage: input.errorMessage ?? null,
      createdAt: nowIso,
    },
    status: txResult.nextStatus,
    fixRoundsUsed: txResult.nextFixRounds,
    findingIds,
  };
}

export async function recordReviewFinding(
  deps: ReviewDeps,
  input: RecordReviewFindingInput
): Promise<{
  finding: ReviewFinding;
  status: WorkItemStatus;
  fixRoundsUsed: number;
}> {
  const effectiveRole = await deps.resolveActorRole(input.actorId, input.actorRole);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const findingId = generateUlid(nowMs);

  const txResult = deps.ctx.storage.transactionSync(() => {
    const row = deps.getWorkItemRowSync(input.workItemId);
    const { actor, emitted } = deps.hydrateActorFromRow(row);
    const nextSnap = deps.sendEventOrThrow(actor, {
      type: "RECORD_REVIEW_FINDING",
      actorId: input.actorId,
      actorRole: effectiveRole,
      verdict: input.verdict,
    });
    if (row.status === "in_review" || input.reviewLeaseId !== undefined) {
      assertReviewLeaseSync(deps.ctx.storage.sql, {
        workItemId: input.workItemId,
        actorId: input.actorId,
        actorRole: effectiveRole,
        reviewLeaseId: input.reviewLeaseId,
        nowMs,
        consume: false,
      });
    }
    deps.persistActorRowSync(input.workItemId, actor, nowIso);

    const nextStatus = getWorkItemStatus(nextSnap);
    const supersedeEvent = emitted.find(
      (e): e is Extract<WorkItemEmittedEvent, { type: "SUPERSEDE_PENDING_GATES" }> =>
        e.type === "SUPERSEDE_PENDING_GATES"
    );
    if (supersedeEvent?.reason) {
      deps.supersedePendingGatesSync(
        input.workItemId,
        input.actorId,
        supersedeEvent.reason,
        nowIso
      );
    }
    const quarantinedEvent = emitted.find(
      (e): e is Extract<WorkItemEmittedEvent, { type: "QUARANTINED" }> => e.type === "QUARANTINED"
    );

    return {
      projectId: row.project_id,
      itemKey: row.item_key,
      fromStatus: row.status,
      nextStatus,
      nextFixRounds: nextSnap.context.fixRoundsUsed,
      supersedeReason: supersedeEvent?.reason ?? null,
      quarantineReason: quarantinedEvent?.reason ?? null,
    };
  });

  const statements: D1OutboxStatement[] = [
    {
      sql: `INSERT OR IGNORE INTO review_findings (
        id, work_item_id, actor_id, verdict, file_path, line_number,
        severity, body, is_resolved, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      params: [
        findingId,
        input.workItemId,
        input.actorId,
        input.verdict,
        input.filePath ?? null,
        input.lineNumber ?? null,
        input.severity,
        input.body,
        nowIso,
      ],
    },
    {
      sql: `UPDATE work_items
       SET status = ?,
           fix_rounds_used = ?,
           updated_at = ?
       WHERE id = ?`,
      params: [txResult.nextStatus, txResult.nextFixRounds, nowIso, input.workItemId],
    },
  ];

  if (txResult.supersedeReason) {
    statements.push(
      deps.supersedePendingGatesOutboxStatement(
        input.workItemId,
        input.actorId,
        txResult.supersedeReason,
        nowIso
      )
    );
  }

  await deps.syncD1Statements(statements, { workItemId: input.workItemId });

  await deps.emitProjectEvent(
    {
      kind: "review_finding_recorded",
      projectId: txResult.projectId,
      workItemId: input.workItemId,
      findingId,
      verdict: input.verdict,
      status: txResult.nextStatus,
      timestamp: nowIso,
    },
    { itemKey: txResult.itemKey }
  );

  if (txResult.nextStatus === "quarantined" && txResult.fromStatus !== "quarantined") {
    deps.scheduleAlertWebhook({
      event: "work_item_quarantined",
      projectId: txResult.projectId,
      workItemId: input.workItemId,
      itemKey: txResult.itemKey,
      reason:
        txResult.quarantineReason ??
        `fix_rounds_used (${txResult.nextFixRounds}) reached max_fix_rounds`,
      timestamp: nowIso,
    });
  }

  if (txResult.fromStatus !== "changes_requested" && txResult.nextStatus === "changes_requested") {
    await deps.notifyWorkersReady(txResult.projectId, [input.workItemId], "changes_requested");
  }

  return {
    finding: {
      id: findingId,
      workItemId: input.workItemId,
      actorId: input.actorId,
      verdict: input.verdict,
      verdictId: null,
      ruleName: null,
      filePath: input.filePath ?? null,
      lineNumber: input.lineNumber ?? null,
      severity: input.severity,
      body: input.body,
      isResolved: false,
      createdAt: nowIso,
    },
    status: txResult.nextStatus,
    fixRoundsUsed: txResult.nextFixRounds,
  };
}

export async function expireReviewLeases(deps: ReviewDeps, nowMs: number): Promise<void> {
  const expiredReviewLeases = deps.ctx.storage.transactionSync(() => {
    const rows = deps.ctx.storage.sql
      .exec("SELECT work_item_id, project_id FROM review_leases WHERE expires_at_ms <= ?", nowMs)
      .toArray();
    if (rows.length > 0) {
      deps.ctx.storage.sql.exec("DELETE FROM review_leases WHERE expires_at_ms <= ?", nowMs);
    }
    return rows.map((raw) => ExpiredReviewLeaseRowSchema.parse(raw));
  });

  if (expiredReviewLeases.length > 0) {
    const reviewByProject = new Map<string, Set<string>>();
    for (const row of expiredReviewLeases) {
      const set = reviewByProject.get(row.project_id) ?? new Set<string>();
      set.add(row.work_item_id);
      reviewByProject.set(row.project_id, set);
    }
    for (const [projectId, workItemIdSet] of reviewByProject.entries()) {
      await deps.notifyReviewersReady(projectId, Array.from(workItemIdSet), "review_lease_expired");
    }
  }
}
