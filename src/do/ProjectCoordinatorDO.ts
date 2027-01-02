import { DurableObject } from "cloudflare:workers";
import { createActor } from "xstate";
import { restoreActor } from "xstate/persist";
import { z } from "zod";
import type {
  ProjectCommandResponse,
  PublicItemCommand,
  PublicProjectCommand,
  WorkItemCommand,
  WorkItemCommandResponse,
} from "../domain/commands";
import { type DagEdge, wouldCreateCycle } from "../domain/dag";
import { formatBoardEventLine } from "../domain/event-lines";
import { getTrustBoundaryMatches } from "../domain/glob";
import {
  ActorRoleSchema,
  DEFAULT_WORK_ITEM_BUDGET,
  UsageEventSourceSchema,
  UsageReportInputSchema,
} from "../domain/schemas";
import {
  type ActiveReviewLeaseContext,
  createSnapshotFromWorkItem,
  getWorkItemStatus,
  isSpecComplete,
  reconcilePersistedSnapshot,
  type WorkItemEmittedEvent,
  type WorkItemSnapshot,
  workItemMachine,
} from "../domain/state-machine";
import {
  type ActiveReviewLease,
  type ActorRole,
  type AgentCheckpoint,
  type ApprovalGateRecord,
  type BoardEvent,
  type CostSource,
  DECLARE_BLOCKER_EVENT_CAUSE,
  type ExternalWaitInfo,
  FORCE_STOP_EVENT_CAUSE,
  RELEASE_LEASE_EVENT_CAUSE,
  type ProjectEventRecord,
  type ReviewFinding,
  type ReviewVerdictRecord,
  type UsageReportResponse,
  type VerificationPacket,
  type WorkItemBudget,
  type WorkItemRecord,
  type WorkItemStatus,
} from "../domain/types";
import { generateUlid } from "../domain/ulid";
import type {
  ClaimBacklogResponse,
  ClaimReviewResponse,
  ReleaseBacklogResponse,
  ReleaseReviewResponse,
  RenewBacklogResponse,
  RenewReviewResponse,
  ReviewTasksResponse,
  StopWorkerJobResponse,
  WorkerClientsResponse,
  WorkerLogKind,
  WorkerLogLevel,
  WorkerLogStream,
  WorkerLogsResponse,
  WorkerServerToClientMessage,
} from "../domain/worker-protocol";
import { DomainError } from "../lib/errors";
import { parseJsonWithSchema } from "../lib/json";
import { logError, logWarn } from "../lib/logger";
import { buildWorkItemPermalink } from "../lib/urls";
import { classifyBoardEventForNotification } from "../domain/notifications";
import { dispatchOptionalWebhook } from "../services/alerts";
import { maybeMergeWorkItemPullRequest } from "../workflows/reconcile";
import { putImmutableJsonArtifact, putImmutableJsonStringArtifact } from "../services/artifacts";
import { dispatchPushForProjectEvent } from "../services/push-subscriptions";
import { getVapidConfig } from "../services/web-push";
import { mapWorkItemRow } from "../services/work-items";
import {
  type ApprovalGateDeps,
  decideApprovalGate as decideApprovalGateImpl,
  insertApprovalGateSync,
  requestHumanApproval as requestHumanApprovalImpl,
  supersedePendingGatesOutboxStatement,
  supersedePendingGatesSync,
} from "./approval-gates";
import {
  applyWorkItemCommand,
  canApplyWorkItemCommand,
  type CommandCaller,
  dispatchItemCommand,
  dispatchProjectCommand,
  explainCommandRejection,
  type ResolvedCommandFacts,
  splitUpdateWorkItemPatch,
} from "./commands";
import {
  type D1OutboxDeps,
  flushD1SyncOutbox as flushD1SyncOutboxImpl,
  syncD1Statements as syncD1StatementsImpl,
} from "./d1-outbox";
import {
  ensureAlarmArmed as ensureAlarmArmedImpl,
  expireWorkItemLeases,
  rescheduleAlarm as rescheduleAlarmImpl,
  resolveProjectIdSync as resolveProjectIdSyncImpl,
  runRetentionSweep as runRetentionSweepImpl,
} from "./retention";
import {
  claimReview as claimReviewImpl,
  expireReviewLeases,
  listReviewTasks as listReviewTasksImpl,
  type ReviewDeps,
  recordReviewFinding as recordReviewFindingImpl,
  releaseReview as releaseReviewImpl,
  renewReview as renewReviewImpl,
  submitReviewVerdict as submitReviewVerdictImpl,
} from "./reviews";
import { initializeProjectCoordinatorSchema } from "./schema";
import {
  BlockedIdRowSchema,
  type ClaimTaskInput,
  type ClaimTaskResult,
  CounterRowSchema,
  CountRowSchema,
  clampTtlSeconds,
  type D1OutboxStatement,
  DEFAULT_SPECIFYING_LEASE_TTL_SECONDS,
  type DecideApprovalGateInput,
  type DeclareBlockerInput,
  DoDagEdgeRowSchema,
  DoUsageEventIdRowSchema,
  DoWorkerClientRowSchema,
  DoWorkerJobStopRowSchema,
  type DoWorkItemRow,
  DoWorkItemRowSchema,
  type LeaseSnapshot,
  type MarkMergedInput,
  type PauseForExternalInput,
  ProjectGlobsRowSchema,
  parseBudget,
  parseExternalWait,
  parseGlobs,
  parseWorkerActiveJobs,
  parseWsAttachment,
  type RecordProjectEventInput,
  type RecordReviewFindingInput,
  type RecordUsageInput,
  type RegisterWorkItemInput,
  type ReleaseLeaseInput,
  type RenewLeaseInput,
  type RequestHumanApprovalInput,
  type ResetQuarantineInput,
  type ResumeFromExternalInput,
  ReviewLeaseRowSchema,
  type SaveCheckpointInput,
  type SubmitForReviewInput,
  type SubmitReviewVerdictInput,
  type TransitionFromWebhookInput,
  type UpdateWorkItemInput,
  type WorkItemActor,
} from "./types";
import {
  expireTimedOutWorkers,
  flushPendingWorkerLogPrunes,
  handleWebSocketClosed as handleWebSocketClosedImpl,
  handleWorkerWebSocketConnect as handleWorkerWebSocketConnectImpl,
  handleWorkerWebSocketMessage as handleWorkerWebSocketMessageImpl,
  isDispatchPausedSync as isDispatchPausedSyncImpl,
  listWorkerClients as listWorkerClientsImpl,
  listWorkerLogs as listWorkerLogsImpl,
  pauseWorkerDispatch as pauseWorkerDispatchImpl,
  resumeWorkerDispatch as resumeWorkerDispatchImpl,
  type WorkerRegistryDeps,
} from "./worker-registry";
import {
  broadcastJson,
  handleViewerWebSocketConnect,
  notifyTriageWorkersBacklog as notifyTriageWorkersBacklogImpl,
  notifyReviewersReady as notifyReviewersReadyImpl,
  notifyWorkersReady as notifyWorkersReadyImpl,
  pushReadySnapshotsToBuilders as pushReadySnapshotsToBuildersImpl,
  pushReviewSnapshotsToReviewers as pushReviewSnapshotsToReviewersImpl,
  type WsBroadcastDeps,
} from "./ws-broadcast";

export type {
  ClaimTaskInput,
  ClaimTaskResult,
  DecideApprovalGateInput,
  DeclareBlockerInput,
  LeaseSnapshot,
  MarkMergedInput,
  PauseForExternalInput,
  RecordProjectEventInput,
  RecordReviewFindingInput,
  RecordUsageInput,
  RegisterWorkItemInput,
  ReleaseLeaseInput,
  RenewLeaseInput,
  RequestHumanApprovalInput,
  ResetQuarantineInput,
  ResumeFromExternalInput,
  SaveCheckpointInput,
  SubmitForReviewInput,
  SubmitReviewVerdictFindingInput,
  SubmitReviewVerdictInput,
  TransitionFromWebhookInput,
  UpdateWorkItemInput,
  WebhookReviewFindingInput,
  VerificationPacketInput,
} from "./types";

const PrEventPushPayloadSchema = z.object({
  prNumber: z.number().int(),
  action: z.string().min(1),
  headSha: z.string().nullable().optional(),
  authorLogin: z.string().nullable().optional(),
  detail: z.string().nullable().optional(),
  itemKey: z.string().nullable().optional(),
});

const ProjectKeyRowSchema = z.object({
  key: z.string().min(1),
});

export class ProjectCoordinatorDO extends DurableObject<Env> {
  private d1Queue: Promise<void> = Promise.resolve();
  private alarmQueue: Promise<void> = Promise.resolve();
  private gateDecisionQueue: Promise<void> = Promise.resolve();
  private logsSincePrune = 0;
  private pendingLogPruneClients = new Set<string>();
  private pendingLogPruneProjects = new Set<string>();
  private projectKeyCache: string | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      initializeProjectCoordinatorSchema(this.ctx.storage.sql);
    });
  }

  private d1OutboxDeps(): D1OutboxDeps {
    return {
      ctx: this.ctx,
      env: this.env,
      enqueueD1Sync: (fn) => this.enqueueD1Sync(fn),
      rescheduleAlarm: () => this.rescheduleAlarm(),
      broadcast: (payload) => broadcastJson(this.ctx, payload),
    };
  }

  private wsBroadcastDeps(): WsBroadcastDeps {
    return {
      ctx: this.ctx,
      env: this.env,
      isDispatchPausedSync: (projectId) =>
        isDispatchPausedSyncImpl(this.ctx.storage.sql, projectId),
      listReviewTasks: (options) => this.listReviewTasks(options),
    };
  }

  private workerRegistryDeps(): WorkerRegistryDeps {
    const self = this;
    return {
      ctx: this.ctx,
      env: this.env,
      logPruneState: {
        get logsSincePrune() {
          return self.logsSincePrune;
        },
        set logsSincePrune(value: number) {
          self.logsSincePrune = value;
        },
        pendingLogPruneClients: this.pendingLogPruneClients,
        pendingLogPruneProjects: this.pendingLogPruneProjects,
      },
      broadcast: (payload) => broadcastJson(this.ctx, payload),
      emitProjectEvent: (event, meta) => this.emitProjectEvent(event, meta),
      ensureAlarmArmed: (nowMs) =>
        ensureAlarmArmedImpl(this.ctx, nowMs, () => this.rescheduleAlarm()),
      rescheduleAlarm: () => this.rescheduleAlarm(),
      pushReadySnapshotsToBuilders: (projectId, clearOnly) =>
        pushReadySnapshotsToBuildersImpl(this.wsBroadcastDeps(), projectId, clearOnly),
      pushReviewSnapshotsToReviewers: (projectId, clearOnly) =>
        pushReviewSnapshotsToReviewersImpl(this.wsBroadcastDeps(), projectId, clearOnly),
      listReviewTasks: (options) => this.listReviewTasks(options),
    };
  }

  private coreWorkflowDeps() {
    return {
      ctx: this.ctx,
      env: this.env,
      getWorkItemRowSync: (workItemId: string) => this.getWorkItemRowSync(workItemId),
      hydrateActorFromRow: (row: DoWorkItemRow) => this.hydrateActorFromRow(row),
      applyCommand: (
        actor: WorkItemActor,
        command: WorkItemCommand,
        caller: CommandCaller,
        facts: ResolvedCommandFacts
      ) => applyWorkItemCommand(actor, command, caller, facts),
      canApplyCommand: (
        actor: WorkItemActor,
        command: WorkItemCommand,
        caller: CommandCaller,
        facts: ResolvedCommandFacts
      ) => canApplyWorkItemCommand(actor, command, caller, facts),
      persistActorRowSync: (
        workItemId: string,
        actor: WorkItemActor,
        nowIso: string,
        extra?: { priority?: number; lane?: string | null; isBrief?: number }
      ) => this.persistActorRowSync(workItemId, actor, nowIso, extra),
      syncD1Statements: (
        statements: D1OutboxStatement[],
        options?: { workItemId?: string | null; broadcastPayload?: Record<string, unknown> | null }
      ) => this.syncD1Statements(statements, options),
      emitProjectEvent: (
        event: BoardEvent,
        meta?: {
          lane?: string | null;
          workItemId?: string | null;
          source?: string;
          itemKey?: string | null;
        }
      ) => this.emitProjectEvent(event, meta),
      rescheduleAlarm: () => this.rescheduleAlarm(),
      resolveActorRole: (actorId: string, explicitRole?: ActorRole) =>
        this.resolveActorRole(actorId, explicitRole),
      notifyWorkersReady: (projectId: string, workItemIds: string[], reason: string) =>
        this.notifyWorkersReady(projectId, workItemIds, reason),
      notifyReviewersReady: (projectId: string, workItemIds: string[], reason: string) =>
        this.notifyReviewersReady(projectId, workItemIds, reason),
      scheduleAlertWebhook: (payload: Record<string, unknown>) =>
        this.scheduleAlertWebhook(payload),
    };
  }

  private reviewDeps(): ReviewDeps {
    return {
      ...this.coreWorkflowDeps(),
      isDispatchPausedSync: (projectId) =>
        isDispatchPausedSyncImpl(this.ctx.storage.sql, projectId),
      supersedePendingGatesSync: (workItemId, actorId, reason, decidedAt) =>
        supersedePendingGatesSync(this.ctx.storage.sql, workItemId, actorId, reason, decidedAt),
      supersedePendingGatesOutboxStatement,
    };
  }

  private approvalGateDeps(): ApprovalGateDeps {
    return {
      ...this.coreWorkflowDeps(),
      enqueueD1Sync: (fn) => this.enqueueD1Sync(fn),
      enqueueGateDecision: (fn) => this.enqueueGateDecision(fn),
    };
  }

  private getWorkItemRowSync(workItemId: string): DoWorkItemRow {
    const rows = this.ctx.storage.sql
      .exec("SELECT * FROM work_item_state WHERE work_item_id = ? LIMIT 1", workItemId)
      .toArray();
    const first = rows[0];
    if (!first) {
      throw new DomainError("NOT_FOUND", `Work item '${workItemId}' not found`);
    }
    return DoWorkItemRowSchema.parse(first);
  }

  private getAllDagEdgesSync(): DagEdge[] {
    const rows = this.ctx.storage.sql
      .exec("SELECT blocker_id, blocked_id FROM dag_edges")
      .toArray();
    return rows.map((raw) => {
      const row = DoDagEdgeRowSchema.parse(raw);
      return {
        blockerId: row.blocker_id,
        blockedId: row.blocked_id,
      };
    });
  }

  private allocateItemKeySync(projectKey: string): string {
    const rows = this.ctx.storage.sql
      .exec("SELECT value FROM counters WHERE name = 'item_seq' LIMIT 1")
      .toArray();
    const current = rows[0] ? CounterRowSchema.parse(rows[0]).value : 0;
    const next = current + 1;
    this.ctx.storage.sql.exec(
      "INSERT INTO counters (name, value) VALUES ('item_seq', ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value",
      next
    );
    return `${projectKey.toUpperCase()}-${next}`;
  }

  private allocateEventSeqSync(): number {
    const rows = this.ctx.storage.sql
      .exec("SELECT value FROM counters WHERE name = 'event_seq' LIMIT 1")
      .toArray();
    const current = rows[0] ? CounterRowSchema.parse(rows[0]).value : 0;
    const next = current + 1;
    this.ctx.storage.sql.exec(
      "INSERT INTO counters (name, value) VALUES ('event_seq', ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value",
      next
    );
    return next;
  }

  private getWorkItemMetaSync(workItemId: string | null | undefined): {
    itemKey: string | null;
    lane: string | null;
  } {
    if (!workItemId) {
      return { itemKey: null, lane: null };
    }
    const rows = this.ctx.storage.sql
      .exec("SELECT item_key, lane FROM work_item_state WHERE work_item_id = ? LIMIT 1", workItemId)
      .toArray();
    const row = rows[0] as { item_key?: unknown; lane?: unknown } | undefined;
    if (!row) {
      return { itemKey: null, lane: null };
    }
    return {
      itemKey: typeof row.item_key === "string" ? row.item_key : null,
      lane: typeof row.lane === "string" ? row.lane : null,
    };
  }

  private enqueueD1Sync<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.d1Queue.then(fn, fn);
    this.d1Queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async deleteArtifactBestEffort(key: string): Promise<void> {
    try {
      await this.env.ARTIFACTS_BUCKET.delete(key);
    } catch {
      // Best-effort cleanup; avoid masking the primary error.
    }
  }

  private enqueueGateDecision<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.gateDecisionQueue.then(fn, fn);
    this.gateDecisionQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private loadReviewLeasesSync(workItemId: string): ActiveReviewLeaseContext[] {
    const rows = this.ctx.storage.sql
      .exec(
        "SELECT * FROM review_leases WHERE work_item_id = ? ORDER BY focus ASC, expires_at_ms ASC",
        workItemId
      )
      .toArray();
    return rows.map((raw) => {
      const parsed = ReviewLeaseRowSchema.parse(raw);
      return {
        leaseId: parsed.lease_id,
        focus: parsed.focus,
        reviewedSha: parsed.reviewed_sha,
        actorId: parsed.actor_id,
        expiresAtMs: parsed.expires_at_ms,
      };
    });
  }

  private hydrateActorFromRow(row: DoWorkItemRow): {
    actor: WorkItemActor;
    emitted: WorkItemEmittedEvent[];
  } {
    const externalWait = parseExternalWait(row.external_wait_json, row.work_item_id);
    const activeReviewLeases = this.loadReviewLeasesSync(row.work_item_id);
    const snapshot =
      row.snapshot_json && row.snapshot_json.length > 0
        ? reconcilePersistedSnapshot(row.snapshot_json, {
            leaseExpiresAt: row.lease_expires_at,
            activeLeaseActorId: row.active_lease_actor_id,
            activeReviewLeases,
            externalWait,
            lastBlockedReviewSha: row.last_blocked_review_sha ?? null,
          })
        : createSnapshotFromWorkItem({
            workItemId: row.work_item_id,
            projectId: row.project_id,
            itemKey: row.item_key,
            type: row.type,
            status: row.status,
            budget: parseBudget(row.budget_json),
            attemptsUsed: row.attempts_used,
            fixRoundsUsed: row.fix_rounds_used,
            turnsUsed: row.turns_used,
            costUsdUsed: row.cost_usd_used,
            activeLeaseActorId: row.active_lease_actor_id,
            activeFencingToken: row.active_fencing_token,
            leaseExpiresAt: row.lease_expires_at,
            activeReviewLeases,
            lastBuilderActorId: row.last_builder_actor_id,
            lastBlockedReviewSha: row.last_blocked_review_sha ?? null,
            externalWait,
            trustBoundaryGlobs: parseGlobs(row.trust_boundary_globs_json),
          });

    const actor = restoreActor(workItemMachine, snapshot);
    const emitted: WorkItemEmittedEvent[] = [];
    actor.on("*", (ev) => {
      emitted.push(ev);
    });
    actor.start();
    return { actor, emitted };
  }

  private persistActorRowSync(
    workItemId: string,
    actor: WorkItemActor,
    nowIso: string,
    extra?: { priority?: number; lane?: string | null; isBrief?: number }
  ): WorkItemSnapshot {
    const snap = actor.getSnapshot();
    const status = getWorkItemStatus(snap);
    const ctx = snap.context;
    const snapshotJson = JSON.stringify(actor.getPersistedSnapshot());

    const sets = [
      "status = ?",
      "budget_json = ?",
      "attempts_used = ?",
      "fix_rounds_used = ?",
      "turns_used = ?",
      "cost_usd_used = ?",
      "active_lease_actor_id = ?",
      "active_fencing_token = ?",
      "lease_expires_at = ?",
      "last_builder_actor_id = ?",
      "external_wait_json = ?",
      "last_blocked_review_sha = ?",
      "snapshot_json = ?",
      "updated_at = ?",
    ];
    const params: Array<string | number | null> = [
      status,
      JSON.stringify(ctx.budget),
      ctx.attemptsUsed,
      ctx.fixRoundsUsed,
      ctx.turnsUsed,
      ctx.costUsdUsed,
      ctx.activeLeaseActorId,
      ctx.activeFencingToken,
      ctx.leaseExpiresAt,
      ctx.lastBuilderActorId,
      ctx.externalWait ? JSON.stringify(ctx.externalWait) : null,
      ctx.lastBlockedReviewSha,
      snapshotJson,
      nowIso,
    ];

    if (extra?.priority !== undefined) {
      sets.push("priority = ?");
      params.push(extra.priority);
    }
    if (extra?.lane !== undefined) {
      sets.push("lane = ?");
      params.push(extra.lane);
    }
    if (extra?.isBrief !== undefined) {
      sets.push("is_brief = ?");
      params.push(extra.isBrief);
    }

    params.push(workItemId);
    this.ctx.storage.sql.exec(
      `UPDATE work_item_state SET ${sets.join(", ")} WHERE work_item_id = ?`,
      ...params
    );
    return snap;
  }

  private unlockEligibleDependentsSync(blockerId: string, nowIso: string): string[] {
    const dependentRows = this.ctx.storage.sql
      .exec("SELECT blocked_id FROM dag_edges WHERE blocker_id = ?", blockerId)
      .toArray();

    const unlockedWorkItemIds: string[] = [];
    for (const rawDep of dependentRows) {
      const { blocked_id: candidateId } = BlockedIdRowSchema.parse(rawDep);
      const candidate = this.getWorkItemRowSync(candidateId);
      if (candidate.status !== "blocked") {
        continue;
      }

      const unfinishedRow = this.ctx.storage.sql
        .exec(
          `SELECT COUNT(*) AS cnt
           FROM dag_edges d
           JOIN work_item_state w ON w.work_item_id = d.blocker_id
           WHERE d.blocked_id = ? AND w.status != 'done'`,
          candidateId
        )
        .one();
      const unfinishedCount = CountRowSchema.parse(unfinishedRow).cnt;

      if (unfinishedCount === 0) {
        const { actor: depActor } = this.hydrateActorFromRow(candidate);
        const depCommand: WorkItemCommand = { type: "remove_dependency", blockerId };
        const systemCaller: CommandCaller = { actorId: "system", actorRole: "human" };
        const depFacts: ResolvedCommandFacts = {
          unfinishedBlockersCount: 0,
          nowMs: Date.now(),
        };
        if (canApplyWorkItemCommand(depActor, depCommand, systemCaller, depFacts)) {
          applyWorkItemCommand(depActor, depCommand, systemCaller, depFacts);
          this.persistActorRowSync(candidateId, depActor, nowIso);
          unlockedWorkItemIds.push(candidateId);
        }
      }
    }

    return unlockedWorkItemIds;
  }

  private async emitUnlockedDependents(
    projectId: string,
    triggerWorkItemId: string,
    unlockedWorkItemIds: string[],
    nowIso: string
  ): Promise<void> {
    if (unlockedWorkItemIds.length === 0) {
      return;
    }
    for (const unlockedWorkItemId of unlockedWorkItemIds) {
      await this.emitProjectEvent({
        kind: "work_item_transitioned",
        projectId,
        workItemId: unlockedWorkItemId,
        fromStatus: "blocked",
        toStatus: "ready",
        reason: "dependency_unlocked",
        suppressNotification: true,
        timestamp: nowIso,
      });
    }
    await this.emitProjectEvent({
      kind: "items_unlocked",
      projectId,
      triggerWorkItemId,
      unlockedWorkItemIds,
      timestamp: nowIso,
    });
    this.scheduleReadyWebhook({
      event: "work_items_unlocked",
      projectId,
      workItemIds: unlockedWorkItemIds,
      timestamp: nowIso,
    });
    await this.notifyWorkersReady(projectId, unlockedWorkItemIds, "dependency_unlocked");
  }

  private async emitProjectEvent(
    event: BoardEvent,
    meta?: {
      lane?: string | null;
      workItemId?: string | null;
      source?: string;
      itemKey?: string | null;
      fromStatus?: WorkItemStatus | null;
    }
  ): Promise<void> {
    const workItemId =
      meta?.workItemId !== undefined
        ? meta.workItemId
        : "workItemId" in event
          ? (event.workItemId ?? null)
          : null;

    const { seq, itemKey, lane } = this.ctx.storage.transactionSync(() => {
      const nextSeq = this.allocateEventSeqSync();
      const needsLookup = meta?.lane === undefined || meta?.itemKey === undefined;
      const lookedUp = needsLookup
        ? this.getWorkItemMetaSync(workItemId)
        : { itemKey: null, lane: null };
      return {
        seq: nextSeq,
        itemKey: meta?.itemKey !== undefined ? meta.itemKey : lookedUp.itemKey,
        lane: meta?.lane !== undefined ? meta.lane : lookedUp.lane,
      };
    });

    const formatted = formatBoardEventLine(event, {
      itemKey,
      lane,
      source: meta?.source,
    });

    const broadcastPayload: Record<string, unknown> = {
      seq,
      eventLine: formatted.eventLine,
      ...event,
      ...(itemKey !== null && !("itemKey" in event) ? { itemKey } : {}),
      ...(meta?.fromStatus !== undefined && !("fromStatus" in event)
        ? { fromStatus: meta.fromStatus }
        : {}),
    };

    const syncRes = await this.syncD1Statements(
      [
        {
          sql: `INSERT OR IGNORE INTO project_events (
            project_id, seq, lane, source, work_item_id, event_type, event_line, payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          params: [
            event.projectId,
            seq,
            formatted.lane,
            formatted.source,
            formatted.workItemId,
            formatted.eventType,
            formatted.eventLine,
            JSON.stringify(event),
            event.timestamp,
          ],
        },
      ],
      { workItemId: formatted.workItemId, broadcastPayload }
    );

    if (syncRes.synced) {
      this.broadcast(broadcastPayload);
      this.schedulePushNotifications(event, {
        seq,
        itemKey,
        fromStatus: meta?.fromStatus,
      });
    }
  }

  async recordProjectEvent(input: RecordProjectEventInput): Promise<ProjectEventRecord> {
    const createdAt = input.timestamp ?? new Date().toISOString();
    const { seq, resolvedLane, resolvedItemKey } = this.ctx.storage.transactionSync(() => {
      const nextSeq = this.allocateEventSeqSync();
      const meta =
        input.lane !== undefined ? null : this.getWorkItemMetaSync(input.workItemId);
      const itemKeyFromState =
        input.eventType === "pr_event"
          ? this.getWorkItemMetaSync(input.workItemId).itemKey
          : null;
      return {
        seq: nextSeq,
        resolvedLane: input.lane !== undefined ? (input.lane ?? null) : (meta?.lane ?? null),
        resolvedItemKey: itemKeyFromState,
      };
    });

    const workItemId = input.workItemId ?? null;
    const payloadJson = JSON.stringify(input.payload);
    const broadcastPayload: Record<string, unknown> = {
      seq,
      eventLine: input.eventLine,
      kind: input.eventType,
      projectId: input.projectId,
      workItemId,
      timestamp: createdAt,
      ...input.payload,
    };

    const syncRes = await this.syncD1Statements(
      [
        {
          sql: `INSERT OR IGNORE INTO project_events (
            project_id, seq, lane, source, work_item_id, event_type, event_line, payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          params: [
            input.projectId,
            seq,
            resolvedLane,
            input.source,
            workItemId,
            input.eventType,
            input.eventLine,
            payloadJson,
            createdAt,
          ],
        },
      ],
      { workItemId, broadcastPayload }
    );

    if (syncRes.synced) {
      this.broadcast(broadcastPayload);
      if (input.eventType === "pr_event") {
        const parsedPr = PrEventPushPayloadSchema.safeParse(input.payload);
        if (parsedPr.success) {
          const itemKey = parsedPr.data.itemKey ?? resolvedItemKey ?? null;
          this.schedulePushNotifications(
            {
              kind: "pr_event",
              projectId: input.projectId,
              workItemId,
              itemKey,
              prNumber: parsedPr.data.prNumber,
              action: parsedPr.data.action,
              headSha: parsedPr.data.headSha ?? null,
              authorLogin: parsedPr.data.authorLogin ?? null,
              detail: parsedPr.data.detail ?? null,
              lane: resolvedLane,
              timestamp: createdAt,
            },
            { seq, itemKey }
          );
        }
      }
    }

    return {
      projectId: input.projectId,
      seq,
      lane: resolvedLane,
      source: input.source,
      workItemId,
      eventType: input.eventType,
      eventLine: input.eventLine,
      payload: input.payload,
      createdAt,
    };
  }

  private async resolveProjectKey(projectId: string): Promise<string> {
    if (this.projectKeyCache) {
      return this.projectKeyCache;
    }
    try {
      const raw = await this.env.DB.prepare("SELECT key FROM projects WHERE id = ? LIMIT 1")
        .bind(projectId)
        .first();
      const parsed = ProjectKeyRowSchema.safeParse(raw);
      if (parsed.success) {
        this.projectKeyCache = parsed.data.key;
        return parsed.data.key;
      }
    } catch (error) {
      logWarn("push_resolve_project_key_failed", { projectId, error });
    }
    return projectId;
  }

  private schedulePushNotifications(
    event: BoardEvent,
    meta: { seq: number; itemKey?: string | null; fromStatus?: WorkItemStatus | null }
  ): void {
    if (!getVapidConfig(this.env)) {
      return;
    }
    const preview = classifyBoardEventForNotification(event, {
      projectKey: "PROJ",
      itemKey: meta.itemKey,
      fromStatus: meta.fromStatus,
    });
    if (!preview) {
      return;
    }
    this.ctx.waitUntil(
      (async () => {
        try {
          const projectKey = await this.resolveProjectKey(event.projectId);
          await dispatchPushForProjectEvent(this.env, {
            event,
            seq: meta.seq,
            projectKey,
            itemKey: meta.itemKey,
            fromStatus: meta.fromStatus,
          });
        } catch (error) {
          logWarn("push_wait_until_failed", {
            projectId: event.projectId,
            eventKind: event.kind,
            seq: meta.seq,
            error,
          });
        }
      })()
    );
  }

  private scheduleAlertWebhook(payload: Record<string, unknown>): void {
    const url = this.env.ALERT_WEBHOOK_URL?.trim();
    if (!url) {
      return;
    }
    this.ctx.waitUntil(dispatchOptionalWebhook(url, payload));
  }

  private scheduleReadyWebhook(payload: Record<string, unknown>): void {
    const url = this.env.READY_TASK_WEBHOOK_URL?.trim();
    if (!url) {
      return;
    }
    this.ctx.waitUntil(dispatchOptionalWebhook(url, payload));
  }

  private async resolveActorRole(actorId: string, explicitRole?: ActorRole): Promise<ActorRole> {
    if (explicitRole) {
      return explicitRole;
    }
    const row = await this.env.DB.prepare("SELECT role FROM actors WHERE id = ? LIMIT 1")
      .bind(actorId)
      .first();
    if (!row || typeof row !== "object" || !("role" in row)) {
      return "builder_agent";
    }
    const parsed = ActorRoleSchema.safeParse(row.role);
    return parsed.success ? parsed.data : "builder_agent";
  }

  async notifyReviewersForWorkItem(
    projectId: string,
    workItemId: string,
    reason: string
  ): Promise<void> {
    await this.notifyReviewersReady(projectId, [workItemId], reason);
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }
    const url = new URL(request.url);
    if (/\/ws\/projects\/[^/]+\/worker\/?$/.test(url.pathname)) {
      return this.handleWorkerWebSocketConnect(request, url);
    }
    return handleViewerWebSocketConnect(this.ctx, this.env, url);
  }

  override async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean
  ): Promise<void> {
    const normalizedReason = reason.trim().length > 0 ? reason.trim() : "closed";
    await this.handleWebSocketClosed(ws, normalizedReason);
    try {
      ws.close(code, reason);
    } catch {
      // Ignore already-closed sockets.
    }
  }

  override async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    const reason = error instanceof Error ? `error:${error.message}` : "socket_error";
    await this.handleWebSocketClosed(ws, reason);
    try {
      ws.close(1011, "WebSocket error");
    } catch {
      // Ignore already-closed sockets.
    }
  }

  private enqueueAlarm<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.alarmQueue.then(fn, fn);
    this.alarmQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }
  private syncD1Statements(
    statements: D1OutboxStatement[],
    options?: { workItemId?: string | null; broadcastPayload?: Record<string, unknown> | null }
  ) {
    return syncD1StatementsImpl(this.d1OutboxDeps(), statements, options);
  }
  private rescheduleAlarm(): Promise<void> {
    return rescheduleAlarmImpl(this.ctx, (fn) => this.enqueueAlarm(fn));
  }
  private broadcast(payload: Record<string, unknown>): void {
    broadcastJson(this.ctx, payload);
  }
  private isDispatchPausedSync(projectId: string): boolean {
    return isDispatchPausedSyncImpl(this.ctx.storage.sql, projectId);
  }
  private notifyWorkersReady(
    projectId: string,
    workItemIds: string[],
    reason: string
  ): Promise<void> {
    return notifyWorkersReadyImpl(this.wsBroadcastDeps(), projectId, workItemIds, reason);
  }
  private notifyTriageWorkersBacklog(
    projectId: string,
    workItemIds: string[],
    reason: string
  ): Promise<void> {
    return notifyTriageWorkersBacklogImpl(this.wsBroadcastDeps(), projectId, workItemIds, reason);
  }
  private notifyReviewersReady(
    projectId: string,
    workItemIds: string[],
    reason: string
  ): Promise<void> {
    return notifyReviewersReadyImpl(this.wsBroadcastDeps(), projectId, workItemIds, reason);
  }
  private handleWorkerWebSocketConnect(request: Request, url: URL): Promise<Response> {
    return handleWorkerWebSocketConnectImpl(this.workerRegistryDeps(), request, url);
  }
  private handleWebSocketClosed(ws: WebSocket, reason: string): Promise<void> {
    return handleWebSocketClosedImpl(this.workerRegistryDeps(), ws, reason);
  }
  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const attachment = parseWsAttachment(ws);
    if (!attachment || attachment.kind === "viewer") {
      if (message === "ping") {
        ws.send(JSON.stringify({ kind: "pong", timestamp: new Date().toISOString() }));
      }
      return;
    }
    await handleWorkerWebSocketMessageImpl(this.workerRegistryDeps(), ws, message);
  }
  listWorkerClients(options?: {
    projectId?: string;
    includeDisconnected?: boolean;
  }): Promise<WorkerClientsResponse> {
    return listWorkerClientsImpl(this.workerRegistryDeps(), options);
  }
  pauseWorkerDispatch(input: {
    projectId: string;
    actorId: string;
    reason?: string | null;
    includeDisconnected?: boolean;
  }): Promise<WorkerClientsResponse> {
    return pauseWorkerDispatchImpl(this.workerRegistryDeps(), input);
  }
  resumeWorkerDispatch(input: {
    projectId: string;
    actorId: string;
    includeDisconnected?: boolean;
  }): Promise<WorkerClientsResponse> {
    return resumeWorkerDispatchImpl(this.workerRegistryDeps(), input);
  }
  async stopWorkerJob(input: {
    projectId: string;
    clientId: string;
    runId: string;
    actorId: string;
    actorRole: ActorRole;
    reason?: string;
  }): Promise<StopWorkerJobResponse> {
    const effectiveRole = await this.resolveActorRole(input.actorId, input.actorRole);
    if (effectiveRole !== "human") {
      throw new DomainError("FORBIDDEN", "Only a human actor can force-stop a worker job.");
    }

    const reason = input.reason?.trim() || null;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const sockets = this.ctx.getWebSockets(`worker:${input.clientId}`);

    const txResult = this.ctx.storage.transactionSync(() => {
      const workerRaw = this.ctx.storage.sql
        .exec(
          "SELECT * FROM worker_clients WHERE client_id = ? AND project_id = ? LIMIT 1",
          input.clientId,
          input.projectId
        )
        .toArray()[0];
      if (!workerRaw) {
        throw new DomainError(
          "NOT_FOUND",
          `Worker client '${input.clientId}' not found in project '${input.projectId}'`
        );
      }
      const workerRow = DoWorkerClientRowSchema.parse(workerRaw);
      if (workerRow.status === "disconnected" || sockets.length === 0) {
        throw new DomainError(
          "CONFLICT",
          `Worker client '${input.clientId}' is not connected`
        );
      }

      const activeJobs = parseWorkerActiveJobs(workerRow.active_jobs_json, workerRow.client_id);
      const job = activeJobs.find((entry) => entry.runId === input.runId);
      if (!job) {
        throw new DomainError(
          "CONFLICT",
          `Job '${input.runId}' is not active on worker '${input.clientId}'`
        );
      }

      const existingStopRaw = this.ctx.storage.sql
        .exec(
          "SELECT * FROM worker_job_stops WHERE client_id = ? AND run_id = ? LIMIT 1",
          input.clientId,
          input.runId
        )
        .toArray()[0];
      if (existingStopRaw) {
        DoWorkerJobStopRowSchema.parse(existingStopRaw);
        throw new DomainError("CONFLICT", "Stop already requested for this job");
      }

      const workItemRaw = this.ctx.storage.sql
        .exec("SELECT * FROM work_item_state WHERE work_item_id = ? LIMIT 1", job.workItemId)
        .toArray()[0];
      const workItemRow = workItemRaw ? DoWorkItemRowSchema.parse(workItemRaw) : null;
      const lane = workItemRow?.lane ?? workerRow.lane ?? null;

      this.ctx.storage.sql.exec(
        `INSERT INTO worker_job_stops (
          client_id, run_id, project_id, client_name, work_item_id, item_key,
          actor_id, reason, lane, requested_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        input.clientId,
        input.runId,
        input.projectId,
        workerRow.client_name,
        job.workItemId,
        job.itemKey,
        input.actorId,
        reason,
        lane,
        nowIso
      );

      let previousStatus: WorkItemStatus | null = workItemRow?.status ?? null;
      let nextStatus: WorkItemStatus | null = workItemRow?.status ?? null;
      let transitionedToBacklog = false;
      let releasedReviewLease: {
        leaseId: string;
        focus: string;
        reviewedSha: string;
        actorId: string;
      } | null = null;

      if (workItemRow) {
        if (workerRow.role === "reviewer" && workItemRow.status === "in_review") {
          const clauses = ["work_item_id = ?", "actor_id = ?"];
          const params: Array<string> = [job.workItemId, workerRow.actor_id];
          if (job.focus) {
            clauses.push("focus = ?");
            params.push(job.focus);
          }
          if (job.reviewedSha) {
            clauses.push("reviewed_sha = ?");
            params.push(job.reviewedSha);
          }
          const leaseRaw = this.ctx.storage.sql
            .exec(`SELECT * FROM review_leases WHERE ${clauses.join(" AND ")} LIMIT 1`, ...params)
            .toArray()[0];
          if (leaseRaw) {
            const lease = ReviewLeaseRowSchema.parse(leaseRaw);
            const { actor } = this.hydrateActorFromRow(workItemRow);
            applyWorkItemCommand(
              actor,
              { type: "release_review", leaseId: lease.lease_id },
              { actorId: input.actorId, actorRole: effectiveRole },
              { nowMs }
            );
            this.persistActorRowSync(job.workItemId, actor, nowIso);
            this.ctx.storage.sql.exec(
              "DELETE FROM review_leases WHERE lease_id = ? AND work_item_id = ?",
              lease.lease_id,
              job.workItemId
            );
            releasedReviewLease = {
              leaseId: lease.lease_id,
              focus: lease.focus,
              reviewedSha: lease.reviewed_sha,
              actorId: lease.actor_id,
            };
          }
        } else if (
          workerRow.role !== "reviewer" &&
          workItemRow.active_lease_actor_id === workerRow.actor_id &&
          (job.fencingToken === null ||
            workItemRow.active_fencing_token === job.fencingToken) &&
          (workItemRow.status === "leased" ||
            workItemRow.status === "in_progress" ||
            (workItemRow.status === "specifying" &&
              workItemRow.lease_expires_at !== null &&
              workItemRow.lease_expires_at > nowMs))
        ) {
          previousStatus = workItemRow.status;
          const { actor } = this.hydrateActorFromRow(workItemRow);
          applyWorkItemCommand(
            actor,
            { type: "force_stop_lease", reason: reason ?? undefined },
            { actorId: input.actorId, actorRole: effectiveRole },
            { nowMs }
          );
          this.persistActorRowSync(job.workItemId, actor, nowIso);
          nextStatus = "backlog";
          transitionedToBacklog = true;
        }
      }

      return {
        clientName: workerRow.client_name,
        role: workerRow.role,
        job,
        lane,
        previousStatus,
        nextStatus,
        transitionedToBacklog,
        releasedReviewLease,
      };
    });

    const d1Statements: D1OutboxStatement[] = [];
    if (txResult.transitionedToBacklog) {
      d1Statements.push({
        sql: `UPDATE work_items
              SET status = 'backlog',
                  active_lease_actor_id = NULL,
                  lease_expires_at = NULL,
                  updated_at = ?
              WHERE id = ?`,
        params: [nowIso, txResult.job.workItemId],
      });
    }
    if (txResult.releasedReviewLease) {
      d1Statements.push({
        sql: "DELETE FROM review_leases WHERE lease_id = ? AND work_item_id = ?",
        params: [txResult.releasedReviewLease.leaseId, txResult.job.workItemId],
      });
    }
    if (d1Statements.length > 0) {
      await this.syncD1Statements(d1Statements, { workItemId: txResult.job.workItemId });
    }

    await this.rescheduleAlarm();

    const targetSocket = sockets[sockets.length - 1];
    if (targetSocket) {
      const stopMsg: WorkerServerToClientMessage = {
        kind: "stop_job",
        projectId: input.projectId,
        clientId: input.clientId,
        runId: input.runId,
        workItemId: txResult.job.workItemId,
        itemKey: txResult.job.itemKey,
        reason,
        requestedBy: input.actorId,
        timestamp: nowIso,
      };
      try {
        targetSocket.send(JSON.stringify(stopMsg));
      } catch (error) {
        logWarn("worker_stop_job_send_failed", {
          projectId: input.projectId,
          clientId: input.clientId,
          runId: input.runId,
          error,
        });
      }
    }

    await this.emitProjectEvent(
      {
        kind: "worker_job_stop_requested",
        projectId: input.projectId,
        clientId: input.clientId,
        clientName: txResult.clientName,
        runId: input.runId,
        workItemId: txResult.job.workItemId,
        itemKey: txResult.job.itemKey,
        actorId: input.actorId,
        reason,
        lane: txResult.lane,
        timestamp: nowIso,
      },
      { lane: txResult.lane, workItemId: txResult.job.workItemId, itemKey: txResult.job.itemKey }
    );

    if (txResult.transitionedToBacklog && txResult.previousStatus) {
      await this.emitProjectEvent(
        {
          kind: "work_item_transitioned",
          projectId: input.projectId,
          workItemId: txResult.job.workItemId,
          fromStatus: txResult.previousStatus,
          toStatus: "backlog",
          reason: reason ?? undefined,
          cause: FORCE_STOP_EVENT_CAUSE,
          timestamp: nowIso,
        },
        { lane: txResult.lane, workItemId: txResult.job.workItemId, itemKey: txResult.job.itemKey }
      );
    }

    if (txResult.releasedReviewLease) {
      await this.emitProjectEvent(
        {
          kind: "review_lease_released",
          projectId: input.projectId,
          workItemId: txResult.job.workItemId,
          leaseId: txResult.releasedReviewLease.leaseId,
          focus: txResult.releasedReviewLease.focus,
          reviewedSha: txResult.releasedReviewLease.reviewedSha,
          actorId: txResult.releasedReviewLease.actorId,
          reason: "operator_force_stop",
          itemKey: txResult.job.itemKey,
          lane: txResult.lane,
          timestamp: nowIso,
        },
        {
          lane: txResult.lane,
          workItemId: txResult.job.workItemId,
          itemKey: txResult.job.itemKey,
          source: "reviewer",
        }
      );
      await this.notifyReviewersReady(
        input.projectId,
        [txResult.job.workItemId],
        "operator_force_stop"
      );
    }

    return {
      requested: true,
      clientId: input.clientId,
      runId: input.runId,
      workItemId: txResult.job.workItemId,
      itemKey: txResult.job.itemKey,
      role: txResult.role,
      previousStatus: txResult.previousStatus,
      nextStatus: txResult.nextStatus,
      releasedReviewLeaseId: txResult.releasedReviewLease?.leaseId ?? null,
      reason,
      requestedBy: input.actorId,
      timestamp: nowIso,
    };
  }
  listWorkerLogs(options: {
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
  }): Promise<WorkerLogsResponse> {
    return listWorkerLogsImpl(this.workerRegistryDeps(), options);
  }
  listReviewTasks(options: {
    projectId: string;
    focus?: string;
    lane?: string;
    limit?: number;
    workItemIds?: string[];
  }): Promise<ReviewTasksResponse> {
    return listReviewTasksImpl(this.reviewDeps(), options);
  }
  claimReview(input: {
    workItemId: string;
    actorId: string;
    actorRole?: ActorRole;
    focus?: string;
    reviewedSha: string;
    ttlSeconds?: number;
  }): Promise<ClaimReviewResponse> {
    return claimReviewImpl(this.reviewDeps(), input);
  }
  renewReview(input: {
    workItemId: string;
    actorId: string;
    actorRole?: ActorRole;
    leaseId: string;
    ttlSeconds?: number;
  }): Promise<RenewReviewResponse> {
    return renewReviewImpl(this.reviewDeps(), input);
  }
  releaseReview(input: {
    workItemId: string;
    actorId: string;
    actorRole?: ActorRole;
    leaseId: string;
    reason?: string;
  }): Promise<ReleaseReviewResponse> {
    return releaseReviewImpl(this.reviewDeps(), input);
  }
  submitReviewVerdict(input: SubmitReviewVerdictInput): Promise<{
    verdict: ReviewVerdictRecord;
    status: WorkItemStatus;
    fixRoundsUsed: number;
    findingIds: string[];
  }> {
    return submitReviewVerdictImpl(this.reviewDeps(), input);
  }
  recordReviewFinding(input: RecordReviewFindingInput): Promise<{
    finding: ReviewFinding;
    status: WorkItemStatus;
    fixRoundsUsed: number;
  }> {
    return recordReviewFindingImpl(this.reviewDeps(), input);
  }
  requestHumanApproval(input: RequestHumanApprovalInput): Promise<{
    gate: ApprovalGateRecord;
    status: WorkItemStatus;
  }> {
    return requestHumanApprovalImpl(this.approvalGateDeps(), input);
  }
  decideApprovalGate(input: DecideApprovalGateInput): Promise<{
    gate: ApprovalGateRecord;
    status: WorkItemStatus;
  }> {
    return decideApprovalGateImpl(this.approvalGateDeps(), input);
  }

  async nextItemKey(projectKey: string): Promise<string> {
    return this.ctx.storage.transactionSync(() => this.allocateItemKeySync(projectKey));
  }

  async registerWorkItem(input: RegisterWorkItemInput): Promise<WorkItemRecord> {
    if (input.targetRepoId !== null && input.targetRepoId !== undefined) {
      const repoRow = await this.env.DB.prepare(
        "SELECT id FROM project_repositories WHERE id = ? AND project_id = ? LIMIT 1"
      )
        .bind(input.targetRepoId, input.projectId)
        .first();
      if (!repoRow) {
        throw new DomainError(
          "BAD_REQUEST",
          `Target repository '${input.targetRepoId}' does not belong to project '${input.projectId}'`
        );
      }
    }

    const id = input.id ?? generateUlid();
    const nowIso = new Date().toISOString();
    const priority = input.priority ?? 2;
    const acceptanceCriteria = input.acceptanceCriteria;
    const labels = input.labels ?? [];
    const lane = input.lane ?? null;
    const isBrief = input.isBrief ?? false;
    const budget: WorkItemBudget = {
      ...DEFAULT_WORK_ITEM_BUDGET,
      ...input.budget,
    };
    const trustBoundaryGlobs = input.trustBoundaryGlobs ?? [];
    const blockerIds = Array.from(new Set(input.blockerIds ?? []));

    const txResult = this.ctx.storage.transactionSync(() => {
      const existing = this.ctx.storage.sql
        .exec("SELECT work_item_id FROM work_item_state WHERE work_item_id = ? LIMIT 1", id)
        .toArray();
      if (existing.length > 0) {
        throw new DomainError("CONFLICT", `Work item '${id}' already exists`);
      }

      const edges = this.getAllDagEdgesSync();
      let hasUnfinishedBlocker = false;
      for (const blockerId of blockerIds) {
        const blockerRow = this.getWorkItemRowSync(blockerId);
        if (wouldCreateCycle(edges, blockerId, id)) {
          throw new DomainError("CYCLE_DETECTED", "Dependency would create a cycle");
        }
        edges.push({ blockerId, blockedId: id });
        if (blockerRow.status !== "done") {
          hasUnfinishedBlocker = true;
        }
      }

      const itemKey = input.itemKey ?? this.allocateItemKeySync(input.projectKey ?? "TASK");
      const initialStatus:
        | "backlog"
        | "specifying"
        | "awaiting_spec_approval"
        | "ready"
        | "blocked" =
        input.status === "awaiting_spec_approval"
          ? "awaiting_spec_approval"
          : hasUnfinishedBlocker
            ? "blocked"
            : (input.status ?? "ready");
      if (
        (initialStatus === "ready" || initialStatus === "awaiting_spec_approval") &&
        !isSpecComplete({
          specMarkdown: input.specMarkdown,
          acceptanceCriteria: input.acceptanceCriteria,
        })
      ) {
        throw new DomainError(
          "BAD_REQUEST",
          initialStatus === "awaiting_spec_approval"
            ? "Work item needs a non-empty spec and at least one acceptance criterion to be created as awaiting_spec_approval; create it as backlog or specifying instead"
            : "Work item needs a non-empty spec and at least one acceptance criterion to be created as ready; create it as backlog or specifying instead"
        );
      }

      const actor = createActor(workItemMachine, {
        input: {
          workItemId: id,
          projectId: input.projectId,
          itemKey,
          type: input.type,
          budget,
          trustBoundaryGlobs,
          initialStatus,
        },
      });
      actor.start();

      const status = getWorkItemStatus(actor.getSnapshot());
      const snapshotJson = JSON.stringify(actor.getPersistedSnapshot());

      this.ctx.storage.sql.exec(
        `INSERT INTO work_item_state (
          work_item_id, project_id, item_key, type, status, priority, budget_json,
          attempts_used, fix_rounds_used, turns_used, cost_usd_used,
          active_lease_actor_id, active_fencing_token, lease_expires_at,
          last_builder_actor_id, trust_boundary_globs_json,
          lane, is_brief, external_wait_json, last_blocked_review_sha,
          snapshot_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0.0, NULL, 0, NULL, NULL, ?, ?, ?, NULL, NULL, ?, ?, ?)`,
        id,
        input.projectId,
        itemKey,
        input.type,
        status,
        priority,
        JSON.stringify(budget),
        JSON.stringify(trustBoundaryGlobs),
        lane,
        isBrief ? 1 : 0,
        snapshotJson,
        nowIso,
        nowIso
      );

      for (const blockerId of blockerIds) {
        this.ctx.storage.sql.exec(
          "INSERT INTO dag_edges (blocker_id, blocked_id) VALUES (?, ?)",
          blockerId,
          id
        );
      }

      return { itemKey, status };
    });

    const statements: D1OutboxStatement[] = [
      {
        sql: `INSERT OR IGNORE INTO work_items (
          id, project_id, item_key, parent_id, type, title, spec_markdown,
          acceptance_criteria_json, status, priority, target_repo_id, labels_json,
          lane, is_brief, external_wait_json,
          budget_json, attempts_used, fix_rounds_used, turns_used, cost_usd_used,
          active_lease_actor_id, active_fencing_token, lease_expires_at,
          created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 0, 0, 0, 0.0, NULL, 0, NULL, ?, ?, ?)`,
        params: [
          id,
          input.projectId,
          txResult.itemKey,
          input.parentId ?? null,
          input.type,
          input.title,
          input.specMarkdown,
          JSON.stringify(acceptanceCriteria),
          txResult.status,
          priority,
          input.targetRepoId ?? null,
          JSON.stringify(labels),
          lane,
          isBrief ? 1 : 0,
          JSON.stringify(budget),
          input.createdBy,
          nowIso,
          nowIso,
        ],
      },
    ];

    for (const blockerId of blockerIds) {
      statements.push({
        sql: "INSERT OR IGNORE INTO work_item_dependencies (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)",
        params: [blockerId, id, nowIso],
      });
    }

    await this.syncD1Statements(statements, { workItemId: id });

    await this.emitProjectEvent(
      {
        kind: "work_item_created",
        projectId: input.projectId,
        workItemId: id,
        itemKey: txResult.itemKey,
        status: txResult.status,
        timestamp: nowIso,
      },
      { lane, itemKey: txResult.itemKey }
    );

    if (txResult.status === "ready") {
      this.scheduleReadyWebhook({
        event: "work_item_ready",
        projectId: input.projectId,
        workItemId: id,
        itemKey: txResult.itemKey,
        timestamp: nowIso,
      });
      await this.notifyWorkersReady(input.projectId, [id], "work_item_created");
    } else if (txResult.status === "backlog") {
      await this.notifyTriageWorkersBacklog(input.projectId, [id], "work_item_created");
    }

    return {
      id,
      projectId: input.projectId,
      itemKey: txResult.itemKey,
      parentId: input.parentId ?? null,
      type: input.type,
      title: input.title,
      specMarkdown: input.specMarkdown,
      acceptanceCriteria,
      status: txResult.status,
      priority,
      targetRepoId: input.targetRepoId ?? null,
      labels,
      lane,
      isBrief,
      externalWait: null,
      budget,
      attemptsUsed: 0,
      fixRoundsUsed: 0,
      turnsUsed: 0,
      costUsdUsed: 0,
      activeLeaseActorId: null,
      activeFencingToken: 0,
      leaseExpiresAt: null,
      reviewLeases: [],
      specFeedback: null,
      createdBy: input.createdBy,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
  }

  async updateWorkItem(input: UpdateWorkItemInput): Promise<WorkItemRecord> {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    let specComplete = false;
    if (input.status === "ready" || input.status === "awaiting_spec_approval") {
      const stored = await this.enqueueD1Sync(() =>
        this.env.DB.prepare(
          "SELECT spec_markdown, acceptance_criteria_json FROM work_items WHERE id = ? LIMIT 1"
        )
          .bind(input.workItemId)
          .first<{ spec_markdown: string; acceptance_criteria_json: string }>()
      );
      if (!stored) {
        throw new DomainError("NOT_FOUND", `Work item '${input.workItemId}' not found`);
      }
      specComplete = isSpecComplete({
        specMarkdown: input.specMarkdown ?? stored.spec_markdown,
        acceptanceCriteria:
          input.acceptanceCriteria ??
          parseJsonWithSchema(
            stored.acceptance_criteria_json,
            z.array(z.string()),
            "work_items.acceptance_criteria_json"
          ),
      });
    }

    const txResult = this.ctx.storage.transactionSync(() => {
      const row = this.getWorkItemRowSync(input.workItemId);
      if (input.expectedStatus !== undefined && row.status !== input.expectedStatus) {
        throw new DomainError(
          "CONFLICT",
          `Work item '${row.item_key}' is in status '${row.status}', expected '${input.expectedStatus}'`
        );
      }
      const editsContent =
        input.title !== undefined ||
        input.specMarkdown !== undefined ||
        input.acceptanceCriteria !== undefined ||
        input.priority !== undefined ||
        input.lane !== undefined ||
        input.labels !== undefined ||
        input.isBrief !== undefined;
      if (
        row.status === "awaiting_spec_approval" &&
        input.actorRole !== "human" &&
        editsContent
      ) {
        throw new DomainError(
          "FORBIDDEN",
          "Only a human actor can edit a work item while it is awaiting spec approval."
        );
      }
      if (
        input.specChangeReason === undefined &&
        ((row.status === "specifying" &&
          (input.status === "ready" || input.status === "awaiting_spec_approval")) ||
          (row.status === "awaiting_spec_approval" && input.status === "ready")) &&
        !specComplete
      ) {
        throw new DomainError(
          "BAD_REQUEST",
          `Work item needs a non-empty spec and at least one acceptance criterion before moving from '${row.status}' to '${input.status}'`
        );
      }
      const nextPriority = input.priority ?? row.priority;
      const nextLane = input.lane !== undefined ? input.lane : (row.lane ?? null);
      const nextIsBrief =
        input.isBrief !== undefined ? (input.isBrief ? 1 : 0) : (row.is_brief ?? 0);
      let nextStatus = row.status;
      let shouldRescheduleAlarm = false;
      let specifyingLeaseUpdated = false;
      let clearedReviewLeases = false;
      let supersedeReason: string | null = null;
      let unlockedWorkItemIds: string[] = [];
      let transitionReason: string | null = null;
      let specFeedback: string | null | undefined;

      const split = splitUpdateWorkItemPatch(input, row.status);
      const caller: CommandCaller = { actorId: input.actorId, actorRole: input.actorRole };

      if (split.command.type === "request_spec_changes") {
        const { actor } = this.hydrateActorFromRow(row);
        const nextSnap = applyWorkItemCommand(actor, split.command, caller, { nowMs });
        nextStatus = getWorkItemStatus(nextSnap);
        this.persistActorRowSync(input.workItemId, actor, nowIso, {
          priority: nextPriority,
          lane: nextLane,
          isBrief: nextIsBrief,
        });
        specFeedback = split.command.reason;
        transitionReason = split.command.reason;
      } else if (split.command.type === "approve_spec" || split.command.type === "change_status") {
        const { actor, emitted } = this.hydrateActorFromRow(row);
        const expiresMs =
          split.command.type === "change_status" && split.command.toStatus === "specifying"
            ? nowMs + (split.command.leaseTtlSeconds ?? DEFAULT_SPECIFYING_LEASE_TTL_SECONDS) * 1000
            : undefined;
        let unfinishedBlockersCount = 0;
        if (split.command.type === "approve_spec") {
          const unfinishedRow = this.ctx.storage.sql
            .exec(
              `SELECT COUNT(*) AS cnt
               FROM dag_edges d
               JOIN work_item_state w ON w.work_item_id = d.blocker_id
               WHERE d.blocked_id = ? AND w.status != 'done'`,
              input.workItemId
            )
            .one();
          unfinishedBlockersCount = CountRowSchema.parse(unfinishedRow).cnt;
        }
        const nextSnap = applyWorkItemCommand(actor, split.command, caller, {
          nowMs,
          specComplete,
          unfinishedBlockersCount,
          ...(expiresMs !== undefined ? { expiresMs } : {}),
        });
        nextStatus = getWorkItemStatus(nextSnap);
        transitionReason = nextSnap.context.lastTransitionReason;
        if (
          nextStatus !== row.status &&
          (nextStatus === "ready" || nextStatus === "awaiting_spec_approval")
        ) {
          specFeedback = null;
        }
        if (row.status === "in_review" && nextStatus !== "in_review") {
          this.ctx.storage.sql.exec(
            "DELETE FROM review_leases WHERE work_item_id = ?",
            input.workItemId
          );
          clearedReviewLeases = true;
          shouldRescheduleAlarm = true;
        }
        this.persistActorRowSync(input.workItemId, actor, nowIso, {
          priority: nextPriority,
          lane: nextLane,
          isBrief: nextIsBrief,
        });
        shouldRescheduleAlarm =
          shouldRescheduleAlarm || emitted.some((e) => e.type === "RESCHEDULE_ALARM");
        if (nextStatus === "specifying" || row.status === "specifying") {
          shouldRescheduleAlarm = true;
          specifyingLeaseUpdated = true;
        }
        const supersedeEvent = emitted.find(
          (e): e is Extract<WorkItemEmittedEvent, { type: "SUPERSEDE_PENDING_GATES" }> =>
            e.type === "SUPERSEDE_PENDING_GATES"
        );
        supersedeReason = supersedeEvent?.reason ?? null;
        if (supersedeReason) {
          supersedePendingGatesSync(
            this.ctx.storage.sql,
            input.workItemId,
            input.actorId,
            supersedeReason,
            nowIso
          );
        }
        if (nextStatus === "done" && row.status !== "done") {
          unlockedWorkItemIds = this.unlockEligibleDependentsSync(input.workItemId, nowIso);
        }
      } else if (split.command.type === "renew_specifying_lease") {
        const expiresMs = nowMs + split.command.ttlSeconds * 1000;
        const { actor } = this.hydrateActorFromRow(row);
        applyWorkItemCommand(actor, split.command, caller, { expiresMs, nowMs });
        this.persistActorRowSync(input.workItemId, actor, nowIso, {
          priority: nextPriority,
          lane: nextLane,
          isBrief: nextIsBrief,
        });
        shouldRescheduleAlarm = true;
        specifyingLeaseUpdated = true;
      } else {
        this.ctx.storage.sql.exec(
          `UPDATE work_item_state
           SET priority = ?,
               lane = ?,
               is_brief = ?,
               updated_at = ?
           WHERE work_item_id = ?`,
          nextPriority,
          nextLane,
          nextIsBrief,
          nowIso,
          input.workItemId
        );
      }

      const doRow = this.getWorkItemRowSync(input.workItemId);
      const reviewLeases: ActiveReviewLease[] =
        nextStatus === "in_review"
          ? this.loadReviewLeasesSync(input.workItemId)
              .filter((lease) => lease.expiresAtMs > nowMs)
              .map((lease) => ({
                leaseId: lease.leaseId,
                workItemId: input.workItemId,
                focus: lease.focus,
                reviewedSha: lease.reviewedSha,
                actorId: lease.actorId,
                expiresAt: new Date(lease.expiresAtMs).toISOString(),
              }))
          : [];
      return {
        projectId: row.project_id,
        itemKey: row.item_key,
        fromStatus: row.status,
        nextStatus,
        nextPriority,
        nextLane,
        nextIsBrief,
        shouldRescheduleAlarm,
        specifyingLeaseUpdated,
        clearedReviewLeases,
        supersedeReason,
        unlockedWorkItemIds,
        reviewLeases,
        doRow,
        transitionReason,
        specFeedback,
      };
    });

    const sets: string[] = [
      "status = ?",
      "priority = ?",
      "lane = ?",
      "is_brief = ?",
      "updated_at = ?",
    ];
    const params: Array<string | number | null> = [
      txResult.nextStatus,
      txResult.nextPriority,
      txResult.nextLane,
      txResult.nextIsBrief,
      nowIso,
    ];

    if (input.title !== undefined) {
      sets.push("title = ?");
      params.push(input.title);
    }
    if (input.specMarkdown !== undefined) {
      sets.push("spec_markdown = ?");
      params.push(input.specMarkdown);
    }
    if (input.acceptanceCriteria !== undefined) {
      sets.push("acceptance_criteria_json = ?");
      params.push(JSON.stringify(input.acceptanceCriteria));
    }
    if (input.labels !== undefined) {
      sets.push("labels_json = ?");
      params.push(JSON.stringify(input.labels));
    }
    if (txResult.specFeedback !== undefined) {
      sets.push("spec_feedback = ?");
      params.push(txResult.specFeedback);
    }
    if (txResult.specifyingLeaseUpdated) {
      sets.push("active_lease_actor_id = ?");
      params.push(txResult.doRow.active_lease_actor_id);
      sets.push("lease_expires_at = ?");
      params.push(
        txResult.doRow.lease_expires_at !== null
          ? new Date(txResult.doRow.lease_expires_at).toISOString()
          : null
      );
    }
    params.push(input.workItemId);

    const statements: D1OutboxStatement[] = [
      {
        sql: `UPDATE work_items SET ${sets.join(", ")} WHERE id = ?`,
        params,
      },
    ];

    if (txResult.clearedReviewLeases) {
      statements.push({
        sql: "DELETE FROM review_leases WHERE work_item_id = ?",
        params: [input.workItemId],
      });
    }

    if (txResult.supersedeReason) {
      statements.push(
        supersedePendingGatesOutboxStatement(
          input.workItemId,
          input.actorId,
          txResult.supersedeReason,
          nowIso
        )
      );
    }

    for (const unlockedId of txResult.unlockedWorkItemIds) {
      statements.push({
        sql: "UPDATE work_items SET status = 'ready', updated_at = ? WHERE id = ?",
        params: [nowIso, unlockedId],
      });
    }

    const syncRes = await this.syncD1Statements(statements, { workItemId: input.workItemId });

    let updatedRaw: unknown = null;
    let d1ReadFailed = false;
    try {
      updatedRaw = await this.enqueueD1Sync(() =>
        this.env.DB.prepare("SELECT * FROM work_items WHERE id = ? LIMIT 1")
          .bind(input.workItemId)
          .first()
      );
    } catch (error) {
      logWarn("work_item_post_sync_read_failed", {
        workItemId: input.workItemId,
        synced: syncRes.synced,
        error,
      });
      d1ReadFailed = true;
      updatedRaw = null;
    }

    if (syncRes.synced && !d1ReadFailed && !updatedRaw) {
      throw new DomainError("NOT_FOUND", `Work item '${input.workItemId}' not found`);
    }

    const workItem: WorkItemRecord = updatedRaw
      ? {
          ...mapWorkItemRow(
            syncRes.synced
              ? updatedRaw
              : {
                  ...updatedRaw,
                  status: txResult.nextStatus,
                  priority: txResult.nextPriority,
                  lane: txResult.nextLane,
                  is_brief: txResult.nextIsBrief,
                  attempts_used: txResult.doRow.attempts_used,
                  fix_rounds_used: txResult.doRow.fix_rounds_used,
                  turns_used: txResult.doRow.turns_used,
                  cost_usd_used: txResult.doRow.cost_usd_used,
                  active_lease_actor_id: txResult.doRow.active_lease_actor_id,
                  active_fencing_token: txResult.doRow.active_fencing_token,
                  lease_expires_at:
                    txResult.doRow.lease_expires_at !== null
                      ? new Date(txResult.doRow.lease_expires_at).toISOString()
                      : null,
                  external_wait_json: txResult.doRow.external_wait_json ?? null,
                  updated_at: nowIso,
                  ...(input.title !== undefined ? { title: input.title } : {}),
                  ...(input.specMarkdown !== undefined ? { spec_markdown: input.specMarkdown } : {}),
                  ...(input.acceptanceCriteria !== undefined
                    ? { acceptance_criteria_json: JSON.stringify(input.acceptanceCriteria) }
                    : {}),
                  ...(input.labels !== undefined
                    ? { labels_json: JSON.stringify(input.labels) }
                    : {}),
                  ...(txResult.specFeedback !== undefined
                    ? { spec_feedback: txResult.specFeedback }
                    : {}),
                }
          ),
          reviewLeases: txResult.reviewLeases,
        }
      : {
          id: txResult.doRow.work_item_id,
          projectId: txResult.doRow.project_id,
          itemKey: txResult.doRow.item_key,
          parentId: null,
          type: txResult.doRow.type,
          title: input.title ?? "",
          specMarkdown: input.specMarkdown ?? "",
          acceptanceCriteria: input.acceptanceCriteria ?? [],
          status: txResult.nextStatus,
          priority: txResult.nextPriority,
          targetRepoId: null,
          labels: input.labels ?? [],
          lane: txResult.nextLane,
          isBrief: txResult.nextIsBrief === 1,
          externalWait: parseExternalWait(
            txResult.doRow.external_wait_json,
            txResult.doRow.work_item_id
          ),
          budget: parseBudget(txResult.doRow.budget_json),
          attemptsUsed: txResult.doRow.attempts_used,
          fixRoundsUsed: txResult.doRow.fix_rounds_used,
          turnsUsed: txResult.doRow.turns_used,
          costUsdUsed: txResult.doRow.cost_usd_used,
          activeLeaseActorId: txResult.doRow.active_lease_actor_id,
          activeFencingToken: txResult.doRow.active_fencing_token,
          leaseExpiresAt:
            txResult.doRow.lease_expires_at !== null
              ? new Date(txResult.doRow.lease_expires_at).toISOString()
              : null,
          reviewLeases: txResult.reviewLeases,
          specFeedback: txResult.specFeedback ?? null,
          createdBy: "",
          createdAt: txResult.doRow.created_at,
          updatedAt: nowIso,
        };

    if (txResult.shouldRescheduleAlarm) {
      await this.rescheduleAlarm();
    }

    if (txResult.fromStatus !== txResult.nextStatus) {
      await this.emitProjectEvent(
        {
          kind: "work_item_transitioned",
          projectId: txResult.projectId,
          workItemId: input.workItemId,
          fromStatus: txResult.fromStatus,
          toStatus: txResult.nextStatus,
          reason: txResult.transitionReason ?? "work_item_updated",
          suppressNotification: true,
          timestamp: nowIso,
        },
        { lane: txResult.nextLane, itemKey: txResult.itemKey }
      );
    }

    await this.emitProjectEvent(
      {
        kind: "work_item_updated",
        projectId: txResult.projectId,
        workItemId: input.workItemId,
        itemKey: txResult.itemKey,
        status: txResult.nextStatus,
        lane: txResult.nextLane,
        timestamp: nowIso,
      },
      { lane: txResult.nextLane, itemKey: txResult.itemKey, fromStatus: txResult.fromStatus }
    );

    if (txResult.fromStatus !== "ready" && txResult.nextStatus === "ready") {
      this.scheduleReadyWebhook({
        event: "work_item_ready",
        projectId: txResult.projectId,
        workItemId: input.workItemId,
        itemKey: txResult.itemKey,
        timestamp: nowIso,
      });
    }

    if (
      txResult.fromStatus !== txResult.nextStatus &&
      (txResult.nextStatus === "ready" || txResult.nextStatus === "changes_requested")
    ) {
      await this.notifyWorkersReady(txResult.projectId, [input.workItemId], "work_item_updated");
    } else if (txResult.fromStatus !== txResult.nextStatus && txResult.nextStatus === "backlog") {
      await this.notifyTriageWorkersBacklog(
        txResult.projectId,
        [input.workItemId],
        "work_item_updated"
      );
    }

    if (txResult.fromStatus !== "in_review" && txResult.nextStatus === "in_review") {
      await this.notifyReviewersReady(txResult.projectId, [input.workItemId], "work_item_updated");
    }

    await this.emitUnlockedDependents(
      txResult.projectId,
      input.workItemId,
      txResult.unlockedWorkItemIds,
      nowIso
    );

    return workItem;
  }

  async pauseForExternal(input: PauseForExternalInput): Promise<{
    status: WorkItemStatus;
    externalWait: ExternalWaitInfo;
  }> {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const externalWait: ExternalWaitInfo = {
      externalRef: input.externalRef,
      checkCommand: input.checkCommand,
      remainingWork: input.remainingWork,
      gitHeadSha: input.gitHeadSha ?? null,
      pausedAt: nowIso,
      actorId: input.actorId,
    };
    const externalWaitJson = JSON.stringify(externalWait);

    const txResult = this.ctx.storage.transactionSync(() => {
      const row = this.getWorkItemRowSync(input.workItemId);
      const { actor } = this.hydrateActorFromRow(row);
      const nextSnap = applyWorkItemCommand(
        actor,
        {
          type: "pause_for_external",
          fencingToken: input.fencingToken,
          externalRef: input.externalRef,
          checkCommand: input.checkCommand,
          remainingWork: input.remainingWork,
          gitHeadSha: input.gitHeadSha,
        },
        { actorId: input.actorId, actorRole: "builder_agent" },
        { externalWait, nowMs }
      );
      this.persistActorRowSync(input.workItemId, actor, nowIso);

      return {
        projectId: row.project_id,
        itemKey: row.item_key,
        lane: row.lane ?? null,
        status: getWorkItemStatus(nextSnap),
      };
    });

    await this.syncD1Statements(
      [
        {
          sql: `UPDATE work_items
         SET status = 'awaiting_external',
             active_lease_actor_id = NULL,
             lease_expires_at = NULL,
             external_wait_json = ?,
             updated_at = ?
         WHERE id = ?`,
          params: [externalWaitJson, nowIso, input.workItemId],
        },
      ],
      { workItemId: input.workItemId }
    );

    await this.rescheduleAlarm();

    await this.emitProjectEvent(
      {
        kind: "external_wait_paused",
        projectId: txResult.projectId,
        workItemId: input.workItemId,
        itemKey: txResult.itemKey,
        actorId: input.actorId,
        externalRef: input.externalRef,
        checkCommand: input.checkCommand,
        lane: txResult.lane,
        timestamp: nowIso,
      },
      { lane: txResult.lane, itemKey: txResult.itemKey }
    );

    return {
      status: txResult.status,
      externalWait,
    };
  }

  async resumeFromExternal(input: ResumeFromExternalInput): Promise<{
    status: WorkItemStatus;
  }> {
    const nowIso = new Date().toISOString();
    const outcome = input.outcome ?? "resumed";

    const txResult = this.ctx.storage.transactionSync(() => {
      const row = this.getWorkItemRowSync(input.workItemId);
      const { actor } = this.hydrateActorFromRow(row);
      const externalRef = actor.getSnapshot().context.externalWait?.externalRef ?? "external";
      const nextSnap = applyWorkItemCommand(
        actor,
        { type: "resume_from_external", outcome: input.outcome, reason: input.reason },
        { actorId: input.actorId, actorRole: "builder_agent" },
        { nowMs: Date.now() }
      );
      this.persistActorRowSync(input.workItemId, actor, nowIso);

      return {
        projectId: row.project_id,
        itemKey: row.item_key,
        lane: row.lane ?? null,
        externalRef,
        status: getWorkItemStatus(nextSnap),
      };
    });

    await this.syncD1Statements(
      [
        {
          sql: `UPDATE work_items
         SET status = 'ready',
             external_wait_json = NULL,
             updated_at = ?
         WHERE id = ?`,
          params: [nowIso, input.workItemId],
        },
      ],
      { workItemId: input.workItemId }
    );

    await this.emitProjectEvent(
      {
        kind: "external_wait_resumed",
        projectId: txResult.projectId,
        workItemId: input.workItemId,
        itemKey: txResult.itemKey,
        actorId: input.actorId,
        externalRef: txResult.externalRef,
        outcome,
        lane: txResult.lane,
        timestamp: nowIso,
      },
      { lane: txResult.lane, itemKey: txResult.itemKey }
    );

    this.scheduleReadyWebhook({
      event: "work_item_ready",
      projectId: txResult.projectId,
      workItemId: input.workItemId,
      itemKey: txResult.itemKey,
      reason: input.reason ?? `External wait '${txResult.externalRef}' resolved (${outcome})`,
      timestamp: nowIso,
    });

    if (txResult.status === "ready") {
      await this.notifyWorkersReady(
        txResult.projectId,
        [input.workItemId],
        "external_wait_resumed"
      );
    }

    return { status: txResult.status };
  }

  async addDependency(
    blockerId: string,
    blockedId: string
  ): Promise<{ added: boolean; blockedStatus: WorkItemStatus }> {
    const nowIso = new Date().toISOString();

    const txResult = this.ctx.storage.transactionSync(() => {
      if (blockerId === blockedId) {
        throw new DomainError("CYCLE_DETECTED", "A work item cannot depend on itself");
      }

      const blockerRow = this.getWorkItemRowSync(blockerId);
      const blockedRow = this.getWorkItemRowSync(blockedId);
      const edges = this.getAllDagEdgesSync();

      const alreadyExists = edges.some(
        (edge) => edge.blockerId === blockerId && edge.blockedId === blockedId
      );
      if (alreadyExists) {
        return {
          added: false,
          projectId: blockedRow.project_id,
          fromStatus: blockedRow.status,
          blockedStatus: blockedRow.status,
        };
      }

      if (wouldCreateCycle(edges, blockerId, blockedId)) {
        throw new DomainError("CYCLE_DETECTED", "Dependency would introduce a cycle");
      }

      this.ctx.storage.sql.exec(
        "INSERT INTO dag_edges (blocker_id, blocked_id) VALUES (?, ?)",
        blockerId,
        blockedId
      );

      let nextStatus = blockedRow.status;
      const { actor } = this.hydrateActorFromRow(blockedRow);
      const depCommand: WorkItemCommand = { type: "add_dependency", blockerId };
      const systemCaller: CommandCaller = { actorId: "system", actorRole: "human" };
      const depFacts: ResolvedCommandFacts = {
        blockerStatus: blockerRow.status,
        blockerId,
        nowMs: Date.now(),
      };
      if (canApplyWorkItemCommand(actor, depCommand, systemCaller, depFacts)) {
        const nextSnap = applyWorkItemCommand(actor, depCommand, systemCaller, depFacts);
        this.persistActorRowSync(blockedId, actor, nowIso);
        nextStatus = getWorkItemStatus(nextSnap);
      }

      return {
        added: true,
        projectId: blockedRow.project_id,
        fromStatus: blockedRow.status,
        blockedStatus: nextStatus,
      };
    });

    if (!txResult.added) {
      return { added: false, blockedStatus: txResult.blockedStatus };
    }

    const statements: D1OutboxStatement[] = [
      {
        sql: "INSERT OR IGNORE INTO work_item_dependencies (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)",
        params: [blockerId, blockedId, nowIso],
      },
    ];
    if (txResult.blockedStatus !== txResult.fromStatus) {
      statements.push({
        sql: "UPDATE work_items SET status = ?, updated_at = ? WHERE id = ?",
        params: [txResult.blockedStatus, nowIso, blockedId],
      });
    }
    await this.syncD1Statements(statements, { workItemId: blockedId });

    await this.emitProjectEvent({
      kind: "dependency_updated",
      projectId: txResult.projectId,
      blockerId,
      blockedId,
      action: "added",
      timestamp: nowIso,
    });

    if (txResult.blockedStatus !== txResult.fromStatus) {
      await this.emitProjectEvent(
        {
          kind: "work_item_transitioned",
          projectId: txResult.projectId,
          workItemId: blockedId,
          fromStatus: txResult.fromStatus,
          toStatus: txResult.blockedStatus,
          reason: `Blocked by ${blockerId}`,
          timestamp: nowIso,
        },
        { workItemId: blockedId }
      );
    }

    return { added: true, blockedStatus: txResult.blockedStatus };
  }

  async removeDependency(
    blockerId: string,
    blockedId: string
  ): Promise<{ removed: boolean; unlocked: boolean; status: WorkItemStatus }> {
    const nowIso = new Date().toISOString();

    const txResult = this.ctx.storage.transactionSync(() => {
      const blockedRow = this.getWorkItemRowSync(blockedId);
      const existingEdge = this.ctx.storage.sql
        .exec(
          "SELECT blocker_id FROM dag_edges WHERE blocker_id = ? AND blocked_id = ? LIMIT 1",
          blockerId,
          blockedId
        )
        .toArray();

      if (existingEdge.length === 0) {
        return {
          removed: false,
          unlocked: false,
          projectId: blockedRow.project_id,
          fromStatus: blockedRow.status,
          status: blockedRow.status,
        };
      }

      this.ctx.storage.sql.exec(
        "DELETE FROM dag_edges WHERE blocker_id = ? AND blocked_id = ?",
        blockerId,
        blockedId
      );

      const unfinishedRow = this.ctx.storage.sql
        .exec(
          `SELECT COUNT(*) AS cnt
           FROM dag_edges d
           JOIN work_item_state w ON w.work_item_id = d.blocker_id
           WHERE d.blocked_id = ? AND w.status != 'done'`,
          blockedId
        )
        .one();
      const unfinishedCount = CountRowSchema.parse(unfinishedRow).cnt;

      let nextStatus = blockedRow.status;
      let unlocked = false;
      const { actor } = this.hydrateActorFromRow(blockedRow);
      const depRemovedCommand: WorkItemCommand = { type: "remove_dependency", blockerId };
      const systemCaller: CommandCaller = { actorId: "system", actorRole: "human" };
      const depRemovedFacts: ResolvedCommandFacts = {
        unfinishedBlockersCount: unfinishedCount,
        nowMs: Date.now(),
      };
      if (canApplyWorkItemCommand(actor, depRemovedCommand, systemCaller, depRemovedFacts)) {
        const nextSnap = applyWorkItemCommand(actor, depRemovedCommand, systemCaller, depRemovedFacts);
        this.persistActorRowSync(blockedId, actor, nowIso);
        nextStatus = getWorkItemStatus(nextSnap);
        unlocked = nextStatus !== blockedRow.status;
      }

      return {
        removed: true,
        unlocked,
        projectId: blockedRow.project_id,
        fromStatus: blockedRow.status,
        status: nextStatus,
      };
    });

    if (!txResult.removed) {
      return {
        removed: false,
        unlocked: false,
        status: txResult.status,
      };
    }

    const statements: D1OutboxStatement[] = [
      {
        sql: "DELETE FROM work_item_dependencies WHERE blocker_id = ? AND blocked_id = ?",
        params: [blockerId, blockedId],
      },
    ];
    if (txResult.unlocked) {
      statements.push({
        sql: "UPDATE work_items SET status = ?, updated_at = ? WHERE id = ?",
        params: [txResult.status, nowIso, blockedId],
      });
    }
    await this.syncD1Statements(statements, { workItemId: blockedId });

    await this.emitProjectEvent({
      kind: "dependency_updated",
      projectId: txResult.projectId,
      blockerId,
      blockedId,
      action: "removed",
      timestamp: nowIso,
    });

    if (txResult.unlocked) {
      await this.emitProjectEvent({
        kind: "work_item_transitioned",
        projectId: txResult.projectId,
        workItemId: blockedId,
        fromStatus: txResult.fromStatus,
        toStatus: txResult.status,
        reason: "dependency_removed",
        suppressNotification: true,
        timestamp: nowIso,
      });
      await this.emitProjectEvent({
        kind: "items_unlocked",
        projectId: txResult.projectId,
        triggerWorkItemId: blockerId,
        unlockedWorkItemIds: [blockedId],
        timestamp: nowIso,
      });
      this.scheduleReadyWebhook({
        event: "work_item_unlocked",
        projectId: txResult.projectId,
        workItemIds: [blockedId],
        timestamp: nowIso,
      });
      await this.notifyWorkersReady(txResult.projectId, [blockedId], "dependency_removed");
    }

    return {
      removed: true,
      unlocked: txResult.unlocked,
      status: txResult.status,
    };
  }

  async claimTask(input: ClaimTaskInput): Promise<ClaimTaskResult> {
    const ttlSeconds = clampTtlSeconds(input.ttlSeconds);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresMs = nowMs + ttlSeconds * 1000;
    const expiresIso = new Date(expiresMs).toISOString();

    const txResult = this.ctx.storage.transactionSync(() => {
      const row = this.getWorkItemRowSync(input.workItemId);
      if (this.isDispatchPausedSync(row.project_id)) {
        throw new DomainError(
          "CONFLICT",
          "Worker dispatch is paused for this project. Resume workers to claim new work items."
        );
      }
      const unfinishedRow = this.ctx.storage.sql
        .exec(
          `SELECT COUNT(*) AS cnt
           FROM dag_edges d
           JOIN work_item_state w ON w.work_item_id = d.blocker_id
           WHERE d.blocked_id = ? AND w.status != 'done'`,
          input.workItemId
        )
        .one();
      const unfinishedBlockersCount = CountRowSchema.parse(unfinishedRow).cnt;

      const { actor, emitted } = this.hydrateActorFromRow(row);
      const nextSnap = applyWorkItemCommand(
        actor,
        { type: "claim_task", ttlSeconds },
        { actorId: input.actorId, actorRole: "builder_agent" },
        { expiresMs, nowMs, unfinishedBlockersCount }
      );
      this.persistActorRowSync(input.workItemId, actor, nowIso);

      const nextStatus = getWorkItemStatus(nextSnap);
      const expiredEffect = emitted.find(
        (e): e is Extract<WorkItemEmittedEvent, { type: "LEASE_EXPIRED_EFFECT" }> =>
          e.type === "LEASE_EXPIRED_EFFECT"
      );

      if (nextStatus === "quarantined") {
        return {
          outcome: "quarantined" as const,
          projectId: row.project_id,
          itemKey: row.item_key,
          expiredFencingToken: expiredEffect?.fencingToken ?? row.active_fencing_token,
          nextAttempts: nextSnap.context.attemptsUsed,
          maxAttempts: nextSnap.context.budget.maxAttempts,
        };
      }

      const branchPrefix = row.type === "bug" ? "fix" : "feat";
      const recommendedBranch = `${branchPrefix}/${row.item_key.toLowerCase()}`;

      return {
        outcome: "claimed" as const,
        expiredInline: Boolean(expiredEffect),
        expiredFencingToken: expiredEffect?.fencingToken ?? row.active_fencing_token,
        nextAttempts: nextSnap.context.attemptsUsed,
        projectId: row.project_id,
        fencingToken: nextSnap.context.activeFencingToken,
        recommendedBranch,
      };
    });

    if (txResult.outcome === "quarantined") {
      await this.syncD1Statements(
        [
          {
            sql: `UPDATE work_items
           SET status = 'quarantined',
               attempts_used = ?,
               active_lease_actor_id = NULL,
               lease_expires_at = NULL,
               updated_at = ?
           WHERE id = ?`,
            params: [txResult.nextAttempts, nowIso, input.workItemId],
          },
        ],
        { workItemId: input.workItemId }
      );
      await this.rescheduleAlarm();
      await this.emitProjectEvent(
        {
          kind: "lease_expired",
          projectId: txResult.projectId,
          workItemId: input.workItemId,
          fencingToken: txResult.expiredFencingToken,
          toStatus: "quarantined",
          attemptsUsed: txResult.nextAttempts,
          timestamp: nowIso,
        },
        { itemKey: txResult.itemKey }
      );
      this.scheduleAlertWebhook({
        event: "work_item_quarantined",
        projectId: txResult.projectId,
        workItemId: input.workItemId,
        itemKey: txResult.itemKey,
        reason: `Lease expired and attempts_used (${txResult.nextAttempts}) reached max_attempts`,
        timestamp: nowIso,
      });
      throw new DomainError(
        "BUDGET_EXCEEDED",
        `Work item '${input.workItemId}' reached max attempts (${txResult.maxAttempts})`
      );
    }

    await this.syncD1Statements(
      [
        {
          sql: `UPDATE work_items
         SET status = 'leased',
             attempts_used = ?,
             active_lease_actor_id = ?,
             active_fencing_token = ?,
             lease_expires_at = ?,
             updated_at = ?
         WHERE id = ?`,
          params: [
            txResult.nextAttempts,
            input.actorId,
            txResult.fencingToken,
            expiresIso,
            nowIso,
            input.workItemId,
          ],
        },
      ],
      { workItemId: input.workItemId }
    );

    await this.rescheduleAlarm();

    if (txResult.expiredInline) {
      await this.emitProjectEvent({
        kind: "lease_expired",
        projectId: txResult.projectId,
        workItemId: input.workItemId,
        fencingToken: txResult.expiredFencingToken,
        toStatus: "ready",
        attemptsUsed: txResult.nextAttempts,
        timestamp: nowIso,
      });
    }

    await this.emitProjectEvent({
      kind: "lease_claimed",
      projectId: txResult.projectId,
      workItemId: input.workItemId,
      actorId: input.actorId,
      fencingToken: txResult.fencingToken,
      expiresAt: expiresIso,
      timestamp: nowIso,
    });

    return {
      leaseId: `${input.workItemId}:${txResult.fencingToken}`,
      fencingToken: txResult.fencingToken,
      expiresAt: expiresIso,
      recommendedBranch: txResult.recommendedBranch,
    };
  }

  async renewLease(input: RenewLeaseInput): Promise<{ fencingToken: number; expiresAt: string }> {
    const ttlSeconds = clampTtlSeconds(input.ttlSeconds);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresMs = nowMs + ttlSeconds * 1000;
    const expiresIso = new Date(expiresMs).toISOString();

    const projectId = this.ctx.storage.transactionSync(() => {
      const row = this.getWorkItemRowSync(input.workItemId);
      const { actor } = this.hydrateActorFromRow(row);
      applyWorkItemCommand(
        actor,
        { type: "renew_lease", fencingToken: input.fencingToken, ttlSeconds },
        { actorId: input.actorId, actorRole: "builder_agent" },
        { expiresMs, nowMs }
      );
      this.persistActorRowSync(input.workItemId, actor, nowIso);
      return row.project_id;
    });

    await this.syncD1Statements(
      [
        {
          sql: "UPDATE work_items SET lease_expires_at = ?, updated_at = ? WHERE id = ?",
          params: [expiresIso, nowIso, input.workItemId],
        },
      ],
      { workItemId: input.workItemId }
    );

    await this.rescheduleAlarm();

    await this.emitProjectEvent({
      kind: "lease_renewed",
      projectId,
      workItemId: input.workItemId,
      actorId: input.actorId,
      fencingToken: input.fencingToken,
      expiresAt: expiresIso,
      timestamp: nowIso,
    });

    return {
      fencingToken: input.fencingToken,
      expiresAt: expiresIso,
    };
  }

  async releaseLease(input: ReleaseLeaseInput): Promise<{ status: WorkItemStatus }> {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const txResult = this.ctx.storage.transactionSync(() => {
      const row = this.getWorkItemRowSync(input.workItemId);
      const { actor } = this.hydrateActorFromRow(row);
      applyWorkItemCommand(
        actor,
        {
          type: "release_lease",
          fencingToken: input.fencingToken,
          reason: input.reason,
        },
        { actorId: input.actorId, actorRole: "builder_agent" },
        { nowMs }
      );
      this.persistActorRowSync(input.workItemId, actor, nowIso);
      return {
        projectId: row.project_id,
        itemKey: row.item_key,
        lane: row.lane ?? null,
      };
    });

    await this.syncD1Statements(
      [
        {
          sql: `UPDATE work_items
         SET status = 'ready',
             active_lease_actor_id = NULL,
             lease_expires_at = NULL,
             updated_at = ?
         WHERE id = ?`,
          params: [nowIso, input.workItemId],
        },
      ],
      { workItemId: input.workItemId }
    );

    await this.rescheduleAlarm();

    await this.emitProjectEvent(
      {
        kind: "work_item_transitioned",
        projectId: txResult.projectId,
        workItemId: input.workItemId,
        fromStatus: "leased",
        toStatus: "ready",
        reason: input.reason ?? "worker_draining",
        cause: RELEASE_LEASE_EVENT_CAUSE,
        suppressNotification: true,
        timestamp: nowIso,
      },
      { lane: txResult.lane, itemKey: txResult.itemKey }
    );

    await this.notifyWorkersReady(txResult.projectId, [input.workItemId], "lease_released");

    return { status: "ready" };
  }

  async saveCheckpoint(input: SaveCheckpointInput): Promise<{
    checkpoint: AgentCheckpoint;
    status: WorkItemStatus;
    budgetExceeded: boolean;
  }> {
    const decisions = input.decisions ?? [];
    const filesTouched = input.filesTouched ?? [];
    const turnsUsedDelta = input.turnsUsedDelta ?? 0;
    const costUsdDelta = input.costUsdDelta ?? 0;
    if (!Number.isInteger(turnsUsedDelta) || turnsUsedDelta < 0) {
      throw new DomainError("BAD_REQUEST", "turnsUsedDelta must be a non-negative integer");
    }
    if (!Number.isFinite(costUsdDelta) || costUsdDelta < 0) {
      throw new DomainError("BAD_REQUEST", "costUsdDelta must be a non-negative finite number");
    }

    let artifactR2Key = input.artifactR2Key ?? null;
    let uploadedArtifactKey: string | null = null;
    if (!artifactR2Key && input.artifactPayloadJson !== undefined) {
      const preRow = this.getWorkItemRowSync(input.workItemId);
      const { actor: preActor } = this.hydrateActorFromRow(preRow);
      const checkpointCommand: WorkItemCommand = {
        type: "save_checkpoint",
        fencingToken: input.fencingToken,
        summary: input.summary,
        decisions,
        filesTouched,
        gitBranch: input.gitBranch,
        gitHeadSha: input.gitHeadSha,
        nextStep: input.nextStep,
        turnsUsedDelta,
        costUsdDelta,
      };
      const checkpointCaller: CommandCaller = {
        actorId: input.actorId,
        actorRole: input.actorRole ?? "builder_agent",
      };
      const checkpointPreFacts: ResolvedCommandFacts = {
        turnsUsedDelta,
        costUsdDelta,
        nowMs: Date.now(),
      };
      if (!canApplyWorkItemCommand(preActor, checkpointCommand, checkpointCaller, checkpointPreFacts)) {
        const rejection = explainCommandRejection(
          preActor,
          checkpointCommand,
          checkpointCaller,
          checkpointPreFacts
        );
        throw new DomainError(rejection.code, rejection.message);
      }
      const stored = await putImmutableJsonStringArtifact(
        this.env.ARTIFACTS_BUCKET,
        input.workItemId,
        "checkpoint",
        input.artifactPayloadJson
      );
      artifactR2Key = stored.key;
      uploadedArtifactKey = stored.key;
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const checkpointId = generateUlid(nowMs);
    const shouldRecordUsage = turnsUsedDelta > 0 || costUsdDelta > 0;
    const usageEventId = shouldRecordUsage ? generateUlid(nowMs) : null;
    const usageRunId = shouldRecordUsage ? `checkpoint:${checkpointId}` : null;
    const usageRole: ActorRole = input.actorRole ?? "builder_agent";
    const usageCostSource: CostSource = costUsdDelta > 0 ? "reported" : "unpriced";

    let txResult: {
      projectId: string;
      itemKey: string;
      fromStatus: WorkItemStatus;
      nextStatus: WorkItemStatus;
      nextTurnsUsed: number;
      nextCostUsdUsed: number;
      budgetExceeded: boolean;
      breachReasons: string[];
      shouldRescheduleAlarm: boolean;
    };
    try {
      txResult = this.ctx.storage.transactionSync(() => {
        const row = this.getWorkItemRowSync(input.workItemId);
        const { actor, emitted } = this.hydrateActorFromRow(row);
        const nextSnap = applyWorkItemCommand(
          actor,
          {
            type: "save_checkpoint",
            fencingToken: input.fencingToken,
            summary: input.summary,
            decisions,
            filesTouched,
            gitBranch: input.gitBranch,
            gitHeadSha: input.gitHeadSha,
            nextStep: input.nextStep,
            turnsUsedDelta,
            costUsdDelta,
          },
          { actorId: input.actorId, actorRole: usageRole },
          { turnsUsedDelta, costUsdDelta, nowMs }
        );
        this.persistActorRowSync(input.workItemId, actor, nowIso);

        if (usageEventId && usageRunId) {
          this.ctx.storage.sql.exec(
            `INSERT OR IGNORE INTO agent_usage_events (
              id, project_id, work_item_id, run_id, actor_id, role, runtime,
              model, effort, review_focus, turns_delta, input_tokens, output_tokens,
              cached_tokens, cost_usd_delta, cost_source, source, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'mcp', NULL, NULL, NULL, ?, 0, 0, 0, ?, ?, 'checkpoint', ?)`,
            usageEventId,
            row.project_id,
            input.workItemId,
            usageRunId,
            input.actorId,
            usageRole,
            turnsUsedDelta,
            costUsdDelta,
            usageCostSource,
            nowIso
          );
        }

        const nextStatus = getWorkItemStatus(nextSnap);
        const budgetExceeded = nextStatus === "quarantined";
        const quarantinedEvent = emitted.find(
          (e): e is Extract<WorkItemEmittedEvent, { type: "QUARANTINED" }> =>
            e.type === "QUARANTINED"
        );
        const breachReasons =
          quarantinedEvent?.reasons ?? (quarantinedEvent ? [quarantinedEvent.reason] : []);

        return {
          projectId: row.project_id,
          itemKey: row.item_key,
          fromStatus: row.status,
          nextStatus,
          nextTurnsUsed: nextSnap.context.turnsUsed,
          nextCostUsdUsed: nextSnap.context.costUsdUsed,
          budgetExceeded,
          breachReasons,
          shouldRescheduleAlarm: emitted.some((e) => e.type === "RESCHEDULE_ALARM"),
        };
      });
    } catch (error) {
      if (uploadedArtifactKey) {
        await this.deleteArtifactBestEffort(uploadedArtifactKey);
      }
      throw error;
    }

    const d1Statements: D1OutboxStatement[] = [
      {
        sql: `INSERT OR IGNORE INTO agent_checkpoints (
          id, work_item_id, fencing_token, actor_id, summary, decisions_json,
          files_touched_json, git_branch, git_head_sha, next_step,
          turns_used_delta, cost_usd_delta, artifact_r2_key, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          checkpointId,
          input.workItemId,
          input.fencingToken,
          input.actorId,
          input.summary,
          JSON.stringify(decisions),
          JSON.stringify(filesTouched),
          input.gitBranch ?? null,
          input.gitHeadSha ?? null,
          input.nextStep,
          turnsUsedDelta,
          costUsdDelta,
          artifactR2Key,
          nowIso,
        ],
      },
      {
        sql: `UPDATE work_items
         SET status = ?,
             turns_used = ?,
             cost_usd_used = ?,
             active_lease_actor_id = CASE WHEN ? = 'quarantined' THEN NULL ELSE active_lease_actor_id END,
             lease_expires_at = CASE WHEN ? = 'quarantined' THEN NULL ELSE lease_expires_at END,
             updated_at = ?
         WHERE id = ?`,
        params: [
          txResult.nextStatus,
          txResult.nextTurnsUsed,
          txResult.nextCostUsdUsed,
          txResult.nextStatus,
          txResult.nextStatus,
          nowIso,
          input.workItemId,
        ],
      },
    ];

    if (usageEventId && usageRunId) {
      d1Statements.push({
        sql: `INSERT OR IGNORE INTO agent_usage_events (
            id, project_id, work_item_id, run_id, actor_id, role, runtime,
            model, effort, review_focus, turns_delta, input_tokens, output_tokens,
            cached_tokens, cost_usd_delta, cost_source, source, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'mcp', NULL, NULL, NULL, ?, 0, 0, 0, ?, ?, 'checkpoint', ?)`,
        params: [
          usageEventId,
          txResult.projectId,
          input.workItemId,
          usageRunId,
          input.actorId,
          usageRole,
          turnsUsedDelta,
          costUsdDelta,
          usageCostSource,
          nowIso,
        ],
      });
    }

    await this.syncD1Statements(d1Statements, { workItemId: input.workItemId });

    if (txResult.shouldRescheduleAlarm || txResult.budgetExceeded) {
      await this.rescheduleAlarm();
    }

    if (txResult.budgetExceeded) {
      await this.emitProjectEvent(
        {
          kind: "work_item_transitioned",
          projectId: txResult.projectId,
          workItemId: input.workItemId,
          fromStatus: txResult.fromStatus,
          toStatus: "quarantined",
          reason: txResult.breachReasons.join("; "),
          timestamp: nowIso,
        },
        { itemKey: txResult.itemKey }
      );
      this.scheduleAlertWebhook({
        event: "work_item_quarantined",
        projectId: txResult.projectId,
        workItemId: input.workItemId,
        itemKey: txResult.itemKey,
        reasons: txResult.breachReasons,
        timestamp: nowIso,
      });
    }

    await this.emitProjectEvent(
      {
        kind: "checkpoint_saved",
        projectId: txResult.projectId,
        workItemId: input.workItemId,
        checkpointId,
        actorId: input.actorId,
        fencingToken: input.fencingToken,
        turnsUsed: txResult.nextTurnsUsed,
        costUsdUsed: txResult.nextCostUsdUsed,
        status: txResult.nextStatus,
        timestamp: nowIso,
      },
      { itemKey: txResult.itemKey }
    );

    return {
      checkpoint: {
        id: checkpointId,
        workItemId: input.workItemId,
        fencingToken: input.fencingToken,
        actorId: input.actorId,
        summary: input.summary,
        decisions,
        filesTouched,
        gitBranch: input.gitBranch ?? null,
        gitHeadSha: input.gitHeadSha ?? null,
        nextStep: input.nextStep,
        turnsUsedDelta,
        costUsdDelta,
        artifactR2Key,
        createdAt: nowIso,
      },
      status: txResult.nextStatus,
      budgetExceeded: txResult.budgetExceeded,
    };
  }

  async recordUsage(input: RecordUsageInput): Promise<UsageReportResponse> {
    const parsedInput = UsageReportInputSchema.safeParse({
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
    });
    if (!parsedInput.success) {
      throw new DomainError(
        "BAD_REQUEST",
        parsedInput.error.issues.map((i) => i.message).join("; ")
      );
    }
    const parsedSource = UsageEventSourceSchema.safeParse(input.source ?? "daemon");
    if (!parsedSource.success) {
      throw new DomainError("BAD_REQUEST", "Invalid usage event source");
    }
    const validated = parsedInput.data;
    const source = parsedSource.data;
    const model = validated.model ?? null;
    const effort = validated.effort ?? null;
    const reviewFocus = validated.reviewFocus ?? null;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const txResult = this.ctx.storage.transactionSync(() => {
      const row = this.getWorkItemRowSync(input.workItemId);
      const existingRows = this.ctx.storage.sql
        .exec(
          "SELECT id FROM agent_usage_events WHERE work_item_id = ? AND run_id = ? LIMIT 1",
          input.workItemId,
          validated.runId
        )
        .toArray();
      if (existingRows[0]) {
        const existing = DoUsageEventIdRowSchema.parse(existingRows[0]);
        return {
          deduplicated: true,
          id: existing.id,
          projectId: row.project_id,
          itemKey: row.item_key,
          fromStatus: row.status,
          nextStatus: row.status,
          nextTurnsUsed: row.turns_used,
          nextCostUsdUsed: row.cost_usd_used,
          nextExternalWaitJson: row.external_wait_json ?? null,
          terminal: row.status === "done" || row.status === "canceled",
          newlyQuarantined: false,
          clearedReviewLeases: false,
          breachReasons: [] as string[],
          supersedeReason: null as string | null,
          shouldRescheduleAlarm: false,
        };
      }

      const usageEventId = generateUlid(nowMs);
      this.ctx.storage.sql.exec(
        `INSERT INTO agent_usage_events (
          id, project_id, work_item_id, run_id, actor_id, role, runtime,
          model, effort, review_focus, turns_delta, input_tokens, output_tokens,
          cached_tokens, cost_usd_delta, cost_source, source, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        usageEventId,
        row.project_id,
        input.workItemId,
        validated.runId,
        input.actorId,
        input.actorRole,
        validated.runtime,
        model,
        effort,
        reviewFocus,
        validated.turnsDelta,
        validated.inputTokens,
        validated.outputTokens,
        validated.cachedTokens,
        validated.costUsdDelta,
        validated.costSource,
        source,
        nowIso
      );

      const isTerminal = row.status === "done" || row.status === "canceled";
      if (isTerminal) {
        return {
          deduplicated: false,
          id: usageEventId,
          projectId: row.project_id,
          itemKey: row.item_key,
          fromStatus: row.status,
          nextStatus: row.status,
          nextTurnsUsed: row.turns_used,
          nextCostUsdUsed: row.cost_usd_used,
          nextExternalWaitJson: row.external_wait_json ?? null,
          terminal: true,
          newlyQuarantined: false,
          clearedReviewLeases: false,
          breachReasons: [] as string[],
          supersedeReason: null as string | null,
          shouldRescheduleAlarm: false,
        };
      }

      const { actor, emitted } = this.hydrateActorFromRow(row);
      const nextSnap = applyWorkItemCommand(
        actor,
        {
          type: "record_usage",
          runId: validated.runId,
          runtime: validated.runtime,
          model,
          effort,
          turnsDelta: validated.turnsDelta,
          inputTokens: validated.inputTokens,
          outputTokens: validated.outputTokens,
          cachedTokens: validated.cachedTokens,
          costUsdDelta: validated.costUsdDelta,
          costSource: validated.costSource,
          reviewFocus,
        },
        { actorId: input.actorId, actorRole: input.actorRole },
        { nowMs }
      );
      const nextStatus = getWorkItemStatus(nextSnap);
      const clearedReviewLeases = row.status === "in_review" && nextStatus !== "in_review";
      if (clearedReviewLeases) {
        this.ctx.storage.sql.exec(
          "DELETE FROM review_leases WHERE work_item_id = ?",
          input.workItemId
        );
      }
      this.persistActorRowSync(input.workItemId, actor, nowIso);
      const quarantinedEvent = emitted.find(
        (e): e is Extract<WorkItemEmittedEvent, { type: "QUARANTINED" }> => e.type === "QUARANTINED"
      );
      const supersedeEvent = emitted.find(
        (e): e is Extract<WorkItemEmittedEvent, { type: "SUPERSEDE_PENDING_GATES" }> =>
          e.type === "SUPERSEDE_PENDING_GATES"
      );
      if (supersedeEvent?.reason) {
        supersedePendingGatesSync(
          this.ctx.storage.sql,
          input.workItemId,
          "system",
          supersedeEvent.reason,
          nowIso
        );
      }
      const breachReasons =
        quarantinedEvent?.reasons ?? (quarantinedEvent ? [quarantinedEvent.reason] : []);

      return {
        deduplicated: false,
        id: usageEventId,
        projectId: row.project_id,
        itemKey: row.item_key,
        fromStatus: row.status,
        nextStatus,
        nextTurnsUsed: nextSnap.context.turnsUsed,
        nextCostUsdUsed: nextSnap.context.costUsdUsed,
        nextExternalWaitJson: nextSnap.context.externalWait
          ? JSON.stringify(nextSnap.context.externalWait)
          : null,
        terminal: false,
        newlyQuarantined: row.status !== "quarantined" && nextStatus === "quarantined",
        clearedReviewLeases,
        breachReasons,
        supersedeReason: supersedeEvent?.reason ?? null,
        shouldRescheduleAlarm:
          clearedReviewLeases || emitted.some((e) => e.type === "RESCHEDULE_ALARM"),
      };
    });

    if (!txResult.deduplicated) {
      const statements: D1OutboxStatement[] = [
        {
          sql: `INSERT OR IGNORE INTO agent_usage_events (
            id, project_id, work_item_id, run_id, actor_id, role, runtime,
            model, effort, review_focus, turns_delta, input_tokens, output_tokens,
            cached_tokens, cost_usd_delta, cost_source, source, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          params: [
            txResult.id,
            txResult.projectId,
            input.workItemId,
            validated.runId,
            input.actorId,
            input.actorRole,
            validated.runtime,
            model,
            effort,
            reviewFocus,
            validated.turnsDelta,
            validated.inputTokens,
            validated.outputTokens,
            validated.cachedTokens,
            validated.costUsdDelta,
            validated.costSource,
            source,
            nowIso,
          ],
        },
      ];

      if (!txResult.terminal) {
        statements.push({
          sql: `UPDATE work_items
             SET status = ?,
                 turns_used = ?,
                 cost_usd_used = ?,
                 active_lease_actor_id = CASE WHEN ? = 'quarantined' THEN NULL ELSE active_lease_actor_id END,
                 lease_expires_at = CASE WHEN ? = 'quarantined' THEN NULL ELSE lease_expires_at END,
                 external_wait_json = ?,
                 updated_at = ?
             WHERE id = ?`,
          params: [
            txResult.nextStatus,
            txResult.nextTurnsUsed,
            txResult.nextCostUsdUsed,
            txResult.nextStatus,
            txResult.nextStatus,
            txResult.nextExternalWaitJson,
            nowIso,
            input.workItemId,
          ],
        });
      }

      if (txResult.clearedReviewLeases) {
        statements.push({
          sql: "DELETE FROM review_leases WHERE work_item_id = ?",
          params: [input.workItemId],
        });
      }

      if (txResult.supersedeReason) {
        statements.push(
          supersedePendingGatesOutboxStatement(
            input.workItemId,
            "system",
            txResult.supersedeReason,
            nowIso
          )
        );
      }

      await this.syncD1Statements(statements, { workItemId: input.workItemId });
    }

    if (txResult.shouldRescheduleAlarm || txResult.newlyQuarantined) {
      await this.rescheduleAlarm();
    }

    if (txResult.newlyQuarantined) {
      await this.emitProjectEvent(
        {
          kind: "work_item_transitioned",
          projectId: txResult.projectId,
          workItemId: input.workItemId,
          fromStatus: txResult.fromStatus,
          toStatus: "quarantined",
          reason: txResult.breachReasons.join("; "),
          timestamp: nowIso,
        },
        { itemKey: txResult.itemKey }
      );
      this.scheduleAlertWebhook({
        event: "work_item_quarantined",
        projectId: txResult.projectId,
        workItemId: input.workItemId,
        itemKey: txResult.itemKey,
        reasons: txResult.breachReasons,
        timestamp: nowIso,
      });
    }

    if (!txResult.deduplicated) {
      await this.emitProjectEvent(
        {
          kind: "usage_recorded",
          projectId: txResult.projectId,
          workItemId: input.workItemId,
          usageEventId: txResult.id,
          runId: validated.runId,
          actorId: input.actorId,
          actorRole: input.actorRole,
          runtime: validated.runtime,
          model,
          effort,
          inputTokens: validated.inputTokens,
          outputTokens: validated.outputTokens,
          cachedTokens: validated.cachedTokens,
          turnsUsed: txResult.nextTurnsUsed,
          costUsdUsed: txResult.nextCostUsdUsed,
          costSource: validated.costSource,
          status: txResult.nextStatus,
          timestamp: nowIso,
        },
        { itemKey: txResult.itemKey }
      );
    }

    return {
      id: txResult.id,
      workItemId: input.workItemId,
      runId: validated.runId,
      deduplicated: txResult.deduplicated,
      status: txResult.nextStatus,
      turnsUsed: txResult.nextTurnsUsed,
      costUsdUsed: txResult.nextCostUsdUsed,
      budgetExceeded: txResult.nextStatus === "quarantined",
      terminal: txResult.terminal,
    };
  }

  async submitForReview(input: SubmitForReviewInput): Promise<{
    status: WorkItemStatus;
    approvalGateId: string | null;
    matchedTrustBoundaryFiles: string[];
    verificationR2Key: string | null;
  }> {
    const preRow = this.getWorkItemRowSync(input.workItemId);
    const combinedFiles = Array.from(
      new Set([...(input.filesChanged ?? []), ...(input.verificationPacket?.filesChanged ?? [])])
    );

    const projRow = await this.env.DB.prepare(
      "SELECT trust_boundary_globs_json FROM projects WHERE id = ? LIMIT 1"
    )
      .bind(preRow.project_id)
      .first();
    const d1Globs = projRow
      ? parseGlobs(ProjectGlobsRowSchema.parse(projRow).trust_boundary_globs_json)
      : null;

    const { actor: preActor } = this.hydrateActorFromRow(preRow);
    const submitCommand: WorkItemCommand = {
      type: "submit_for_review",
      fencingToken: input.fencingToken,
      summary: input.summary,
      filesChanged: combinedFiles,
    };
    const submitCaller: CommandCaller = {
      actorId: input.actorId,
      actorRole: "builder_agent",
    };
    const submitPreFacts: ResolvedCommandFacts = {
      filesChanged: combinedFiles,
      trustBoundaryGlobs: d1Globs ?? parseGlobs(preRow.trust_boundary_globs_json),
      nowMs: Date.now(),
    };
    if (!canApplyWorkItemCommand(preActor, submitCommand, submitCaller, submitPreFacts)) {
      const rejection = explainCommandRejection(
        preActor,
        submitCommand,
        submitCaller,
        submitPreFacts
      );
      throw new DomainError(rejection.code, rejection.message);
    }

    if (input.pullRequest) {
      const prRepoRow = await this.env.DB.prepare(
        "SELECT id FROM project_repositories WHERE id = ? AND project_id = ? LIMIT 1"
      )
        .bind(input.pullRequest.repoId, preRow.project_id)
        .first();
      if (!prRepoRow) {
        throw new DomainError(
          "BAD_REQUEST",
          `Pull request repository '${input.pullRequest.repoId}' does not belong to project '${preRow.project_id}'`
        );
      }
    }

    let verificationR2Key = input.verificationR2Key ?? null;
    let uploadedVerificationKey: string | null = null;
    if (!verificationR2Key && input.verificationPacket) {
      const packet: VerificationPacket = {
        workItemId: preRow.work_item_id,
        itemKey: preRow.item_key,
        actorId: input.actorId,
        fencingToken: input.fencingToken,
        summary: input.verificationPacket.summary,
        testsRun: input.verificationPacket.testsRun,
        filesChanged: combinedFiles,
        diffSummary: input.verificationPacket.diffSummary,
        artifacts: input.verificationPacket.artifacts,
        createdAt: new Date().toISOString(),
      };
      const stored = await putImmutableJsonArtifact(
        this.env.ARTIFACTS_BUCKET,
        preRow.work_item_id,
        "verification",
        packet
      );
      verificationR2Key = stored.key;
      uploadedVerificationKey = stored.key;
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    let txResult: {
      projectId: string;
      itemKey: string;
      nextStatus: WorkItemStatus;
      matchedFiles: string[];
      gateId: string | null;
    };
    try {
      txResult = this.ctx.storage.transactionSync(() => {
        const row = this.getWorkItemRowSync(input.workItemId);
        const globs = d1Globs ?? parseGlobs(row.trust_boundary_globs_json);
        const { actor } = this.hydrateActorFromRow(row);
        const nextSnap = applyWorkItemCommand(
          actor,
          submitCommand,
          submitCaller,
          { filesChanged: combinedFiles, trustBoundaryGlobs: globs, nowMs }
        );
        this.persistActorRowSync(input.workItemId, actor, nowIso);

        const nextStatus = getWorkItemStatus(nextSnap);
        const matchedFiles = getTrustBoundaryMatches(combinedFiles, globs);
        const gateId = matchedFiles.length > 0 ? generateUlid(nowMs) : null;
        if (gateId) {
          insertApprovalGateSync(this.ctx.storage.sql, {
            id: gateId,
            workItemId: input.workItemId,
            gateType: "trust_boundary",
            reason: `Files matched trust boundary globs: ${matchedFiles.join(", ")}`,
            requestedBy: input.actorId,
            status: "pending",
            decidedBy: null,
            decisionNote: null,
            createdAt: nowIso,
            decidedAt: null,
          });
        }

        return {
          projectId: row.project_id,
          itemKey: row.item_key,
          nextStatus,
          matchedFiles,
          gateId,
        };
      });
    } catch (error) {
      if (uploadedVerificationKey) {
        await this.deleteArtifactBestEffort(uploadedVerificationKey);
      }
      throw error;
    }

    const gateId = txResult.gateId;
    const statements: D1OutboxStatement[] = [
      {
        sql: `UPDATE work_items
         SET status = ?,
             active_lease_actor_id = NULL,
             lease_expires_at = NULL,
             updated_at = ?
         WHERE id = ?`,
        params: [txResult.nextStatus, nowIso, input.workItemId],
      },
    ];

    if (input.pullRequest) {
      const prId = generateUlid(nowMs);
      statements.push({
        sql: `INSERT INTO pull_request_links (
            id, work_item_id, repo_id, pr_number, pr_url, branch_name, head_sha,
            pr_state, ci_status, verification_r2_key, last_synced_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)
          ON CONFLICT(repo_id, pr_number) DO UPDATE SET
            work_item_id = excluded.work_item_id,
            pr_url = excluded.pr_url,
            branch_name = excluded.branch_name,
            head_sha = excluded.head_sha,
            pr_state = 'open',
            ci_status = excluded.ci_status,
            verification_r2_key = COALESCE(excluded.verification_r2_key, pull_request_links.verification_r2_key),
            last_synced_at = excluded.last_synced_at`,
        params: [
          prId,
          input.workItemId,
          input.pullRequest.repoId,
          input.pullRequest.prNumber,
          input.pullRequest.prUrl,
          input.pullRequest.branchName,
          input.pullRequest.headSha,
          input.pullRequest.ciStatus ?? "pending",
          verificationR2Key,
          nowIso,
        ],
      });
    }

    if (gateId) {
      statements.push({
        sql: `INSERT OR IGNORE INTO approval_gates (
            id, work_item_id, gate_type, reason, requested_by, status,
            decided_by, decision_note, created_at, decided_at
          ) VALUES (?, ?, 'trust_boundary', ?, ?, 'pending', NULL, NULL, ?, NULL)`,
        params: [
          gateId,
          input.workItemId,
          `Files matched trust boundary globs: ${txResult.matchedFiles.join(", ")}`,
          input.actorId,
          nowIso,
        ],
      });
    }

    await this.syncD1Statements(statements, { workItemId: input.workItemId });
    await this.rescheduleAlarm();

    await this.emitProjectEvent(
      {
        kind: "review_submitted",
        projectId: txResult.projectId,
        workItemId: input.workItemId,
        status: txResult.nextStatus,
        gateId: gateId ?? undefined,
        timestamp: nowIso,
      },
      { itemKey: txResult.itemKey }
    );

    if (txResult.nextStatus === "awaiting_human_approval") {
      this.scheduleAlertWebhook({
        event: "awaiting_human_approval",
        projectId: txResult.projectId,
        workItemId: input.workItemId,
        itemKey: txResult.itemKey,
        gateId,
        matchedFiles: txResult.matchedFiles,
        verificationR2Key,
        timestamp: nowIso,
      });
    } else if (txResult.nextStatus === "in_review") {
      await this.notifyReviewersReady(
        txResult.projectId,
        [input.workItemId],
        "submitted_for_review"
      );
    }

    return {
      status: txResult.nextStatus,
      approvalGateId: gateId,
      matchedTrustBoundaryFiles: txResult.matchedFiles,
      verificationR2Key,
    };
  }

  async declareBlocker(input: DeclareBlockerInput): Promise<{ status: WorkItemStatus }> {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const txResult = this.ctx.storage.transactionSync(() => {
      const row = this.getWorkItemRowSync(input.workItemId);
      const { actor } = this.hydrateActorFromRow(row);
      const nextSnap = applyWorkItemCommand(
        actor,
        {
          type: "declare_blocker",
          fencingToken: input.fencingToken,
          reason: input.reason,
        },
        { actorId: input.actorId, actorRole: "builder_agent" },
        { nowMs }
      );
      this.persistActorRowSync(input.workItemId, actor, nowIso);

      return {
        projectId: row.project_id,
        fromStatus: row.status,
        status: getWorkItemStatus(nextSnap),
      };
    });

    await this.syncD1Statements(
      [
        {
          sql: `UPDATE work_items
         SET status = 'blocked',
             active_lease_actor_id = NULL,
             lease_expires_at = NULL,
             updated_at = ?
         WHERE id = ?`,
          params: [nowIso, input.workItemId],
        },
      ],
      { workItemId: input.workItemId }
    );

    await this.rescheduleAlarm();

    await this.emitProjectEvent({
      kind: "work_item_transitioned",
      projectId: txResult.projectId,
      workItemId: input.workItemId,
      fromStatus: txResult.fromStatus,
      toStatus: "blocked",
      reason: input.reason,
      cause: DECLARE_BLOCKER_EVENT_CAUSE,
      timestamp: nowIso,
    });

    return { status: "blocked" };
  }

  async resetQuarantine(input: ResetQuarantineInput): Promise<{
    status: WorkItemStatus;
    budget: WorkItemBudget;
  }> {
    const effectiveRole = await this.resolveActorRole(input.actorId, input.actorRole);
    if (effectiveRole !== "human") {
      throw new DomainError("FORBIDDEN", "Only human actors can reset quarantined work items");
    }

    const nowIso = new Date().toISOString();

    const txResult = this.ctx.storage.transactionSync(() => {
      const row = this.getWorkItemRowSync(input.workItemId);
      const { actor, emitted } = this.hydrateActorFromRow(row);
      const nextSnap = applyWorkItemCommand(
        actor,
        { type: "reset_quarantine", budgetOverride: input.budgetOverride },
        { actorId: input.actorId, actorRole: effectiveRole },
        { nowMs: Date.now() }
      );
      this.persistActorRowSync(input.workItemId, actor, nowIso);

      const supersedeEvent = emitted.find(
        (e): e is Extract<WorkItemEmittedEvent, { type: "SUPERSEDE_PENDING_GATES" }> =>
          e.type === "SUPERSEDE_PENDING_GATES"
      );
      const supersedeReason = supersedeEvent?.reason ?? "Superseded by quarantine reset";
      supersedePendingGatesSync(
        this.ctx.storage.sql,
        input.workItemId,
        input.actorId,
        supersedeReason,
        nowIso
      );
      const ctx = nextSnap.context;

      return {
        projectId: row.project_id,
        itemKey: row.item_key,
        status: getWorkItemStatus(nextSnap),
        nextBudget: ctx.budget,
        nextAttempts: ctx.attemptsUsed,
        nextFixRounds: ctx.fixRoundsUsed,
        nextTurns: ctx.turnsUsed,
        nextCost: ctx.costUsdUsed,
        supersedeReason,
      };
    });

    await this.syncD1Statements(
      [
        {
          sql: `UPDATE work_items
           SET status = 'ready',
               budget_json = ?,
               attempts_used = ?,
               fix_rounds_used = ?,
               turns_used = ?,
               cost_usd_used = ?,
               active_lease_actor_id = NULL,
               lease_expires_at = NULL,
               updated_at = ?
           WHERE id = ?`,
          params: [
            JSON.stringify(txResult.nextBudget),
            txResult.nextAttempts,
            txResult.nextFixRounds,
            txResult.nextTurns,
            txResult.nextCost,
            nowIso,
            input.workItemId,
          ],
        },
        supersedePendingGatesOutboxStatement(
          input.workItemId,
          input.actorId,
          txResult.supersedeReason,
          nowIso
        ),
      ],
      { workItemId: input.workItemId }
    );

    await this.emitProjectEvent(
      {
        kind: "quarantine_reset",
        projectId: txResult.projectId,
        workItemId: input.workItemId,
        actorId: input.actorId,
        timestamp: nowIso,
      },
      { itemKey: txResult.itemKey }
    );

    this.scheduleReadyWebhook({
      event: "work_item_ready",
      projectId: txResult.projectId,
      workItemId: input.workItemId,
      itemKey: txResult.itemKey,
      timestamp: nowIso,
    });

    await this.notifyWorkersReady(txResult.projectId, [input.workItemId], "quarantine_reset");

    return {
      status: txResult.status,
      budget: txResult.nextBudget,
    };
  }

  async markMergedAndUnlock(input: MarkMergedInput): Promise<{
    status: WorkItemStatus;
    unlockedWorkItemIds: string[];
  }> {
    const txResult = this.ctx.storage.transactionSync(() => {
      const row = this.getWorkItemRowSync(input.workItemId);
      const { actor } = this.hydrateActorFromRow(row);
      const fromStatus = getWorkItemStatus(actor.getSnapshot());
      const clearedReviewLeases = fromStatus === "in_review";

      if (fromStatus !== "done") {
        if (clearedReviewLeases) {
          this.ctx.storage.sql.exec(
            "DELETE FROM review_leases WHERE work_item_id = ?",
            input.workItemId
          );
        }
        const markMergedCommand: WorkItemCommand = {
          type: "mark_merged",
          prNumber: input.prNumber,
          mergedAt: input.mergedAt,
        };
        const systemCaller: CommandCaller = { actorId: "system", actorRole: "human" };
        const markMergedFacts: ResolvedCommandFacts = { nowMs: Date.now() };
        if (canApplyWorkItemCommand(actor, markMergedCommand, systemCaller, markMergedFacts)) {
          applyWorkItemCommand(actor, markMergedCommand, systemCaller, markMergedFacts);
          this.persistActorRowSync(input.workItemId, actor, input.mergedAt);
        } else {
          const doneSnapshot = createSnapshotFromWorkItem({
            workItemId: row.work_item_id,
            projectId: row.project_id,
            itemKey: row.item_key,
            type: row.type,
            status: "done",
            budget: parseBudget(row.budget_json),
            attemptsUsed: row.attempts_used,
            fixRoundsUsed: row.fix_rounds_used,
            turnsUsed: row.turns_used,
            costUsdUsed: row.cost_usd_used,
            activeLeaseActorId: null,
            activeFencingToken: row.active_fencing_token,
            leaseExpiresAt: null,
            lastBuilderActorId: row.last_builder_actor_id,
            lastBlockedReviewSha: row.last_blocked_review_sha ?? null,
            externalWait: null,
            trustBoundaryGlobs: parseGlobs(row.trust_boundary_globs_json),
          });
          const fallbackActor = restoreActor(workItemMachine, doneSnapshot);
          fallbackActor.start();
          this.persistActorRowSync(input.workItemId, fallbackActor, input.mergedAt);
        }
      }

      const unlockedWorkItemIds = this.unlockEligibleDependentsSync(
        input.workItemId,
        input.mergedAt
      );

      return {
        projectId: row.project_id,
        fromStatus,
        clearedReviewLeases,
        unlockedWorkItemIds,
      };
    });

    const statements: D1OutboxStatement[] = [
      {
        sql: `UPDATE work_items
         SET status = 'done',
             active_lease_actor_id = NULL,
             lease_expires_at = NULL,
             updated_at = ?
         WHERE id = ?`,
        params: [input.mergedAt, input.workItemId],
      },
      {
        sql: `UPDATE pull_request_links
         SET pr_state = 'merged',
             last_synced_at = ?
         WHERE work_item_id = ? AND pr_number = ?`,
        params: [input.mergedAt, input.workItemId, input.prNumber],
      },
    ];

    if (txResult.clearedReviewLeases) {
      statements.push({
        sql: "DELETE FROM review_leases WHERE work_item_id = ?",
        params: [input.workItemId],
      });
    }

    for (const unlockedId of txResult.unlockedWorkItemIds) {
      statements.push({
        sql: "UPDATE work_items SET status = 'ready', updated_at = ? WHERE id = ?",
        params: [input.mergedAt, unlockedId],
      });
    }

    await this.syncD1Statements(statements, { workItemId: input.workItemId });
    await this.rescheduleAlarm();

    if (txResult.fromStatus !== "done") {
      await this.emitProjectEvent({
        kind: "work_item_transitioned",
        projectId: txResult.projectId,
        workItemId: input.workItemId,
        fromStatus: txResult.fromStatus,
        toStatus: "done",
        reason: `PR #${input.prNumber} merged`,
        timestamp: input.mergedAt,
      });
    }

    await this.emitUnlockedDependents(
      txResult.projectId,
      input.workItemId,
      txResult.unlockedWorkItemIds,
      input.mergedAt
    );

    return {
      status: "done",
      unlockedWorkItemIds: txResult.unlockedWorkItemIds,
    };
  }

  async notifyCiPassed(input: {
    workItemId: string;
    headSha: string;
    skipAutoMergeEffect?: boolean;
  }): Promise<{ status: WorkItemStatus; merged: boolean }> {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const txResult = this.ctx.storage.transactionSync(() => {
      const row = this.getWorkItemRowSync(input.workItemId);
      const { actor, emitted } = this.hydrateActorFromRow(row);
      const currentStatus = getWorkItemStatus(actor.getSnapshot());
      if (currentStatus !== "in_review") {
        return {
          status: currentStatus,
          shouldCheckPrMergeable: false,
        };
      }
      const nextSnap = applyWorkItemCommand(
        actor,
        { type: "ci_passed", headSha: input.headSha },
        { actorId: "system", actorRole: "human" },
        { nowMs }
      );
      this.persistActorRowSync(input.workItemId, actor, nowIso);
      return {
        status: getWorkItemStatus(nextSnap),
        shouldCheckPrMergeable: emitted.some((e) => e.type === "CHECK_PR_MERGEABLE"),
      };
    });

    if (!input.skipAutoMergeEffect && txResult.shouldCheckPrMergeable) {
      const mergeResult = await maybeMergeWorkItemPullRequest(this.env, input.workItemId);
      if (mergeResult.merged) {
        return { status: "done", merged: true };
      }
    }

    return {
      status: txResult.status,
      merged: false,
    };
  }

  async transitionFromWebhook(
    input: TransitionFromWebhookInput
  ): Promise<{ status: WorkItemStatus }> {
    const nowIso = new Date().toISOString();

    const txResult = this.ctx.storage.transactionSync(() => {
      const row = this.getWorkItemRowSync(input.workItemId);
      if (input.expectedStatus !== undefined && row.status !== input.expectedStatus) {
        throw new DomainError(
          "CONFLICT",
          `Work item '${row.item_key}' is in status '${row.status}', expected '${input.expectedStatus}'`
        );
      }
      const { actor, emitted } = this.hydrateActorFromRow(row);
      const nextSnap = applyWorkItemCommand(
        actor,
        {
          type: "webhook_transition",
          toStatus: input.toStatus,
          reason: input.reason,
          incrementFixRound: input.incrementFixRound,
        },
        { actorId: "system", actorRole: "human" },
        { nowMs: Date.now() }
      );
      this.persistActorRowSync(input.workItemId, actor, nowIso);

      const targetStatus = getWorkItemStatus(nextSnap);
      const clearedReviewLeases = row.status === "in_review" && targetStatus !== "in_review";
      if (clearedReviewLeases) {
        this.ctx.storage.sql.exec(
          "DELETE FROM review_leases WHERE work_item_id = ?",
          input.workItemId
        );
      }
      const supersedeEvent = emitted.find(
        (e): e is Extract<WorkItemEmittedEvent, { type: "SUPERSEDE_PENDING_GATES" }> =>
          e.type === "SUPERSEDE_PENDING_GATES"
      );
      if (supersedeEvent?.reason) {
        supersedePendingGatesSync(
          this.ctx.storage.sql,
          input.workItemId,
          "system",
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
        targetStatus,
        nextFixRounds: nextSnap.context.fixRoundsUsed,
        clearedReviewLeases,
        supersedeReason: supersedeEvent?.reason ?? null,
        quarantineReason: quarantinedEvent?.reason ?? null,
      };
    });

    const statements: D1OutboxStatement[] = [
      {
        sql: `UPDATE work_items
         SET status = ?,
             fix_rounds_used = ?,
             active_lease_actor_id = NULL,
             lease_expires_at = NULL,
             updated_at = ?
         WHERE id = ?`,
        params: [txResult.targetStatus, txResult.nextFixRounds, nowIso, input.workItemId],
      },
    ];

    if (txResult.clearedReviewLeases) {
      statements.push({
        sql: "DELETE FROM review_leases WHERE work_item_id = ?",
        params: [input.workItemId],
      });
    }

    if (txResult.supersedeReason) {
      statements.push(
        supersedePendingGatesOutboxStatement(
          input.workItemId,
          "system",
          txResult.supersedeReason,
          nowIso
        )
      );
    }

    if (input.reviewFinding) {
      statements.push({
        sql: `INSERT OR IGNORE INTO review_findings (
          id, work_item_id, actor_id, verdict, file_path, line_number,
          severity, body, is_resolved, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
        params: [
          input.reviewFinding.id,
          input.workItemId,
          input.reviewFinding.actorId,
          input.reviewFinding.verdict,
          input.reviewFinding.filePath ?? null,
          input.reviewFinding.lineNumber ?? null,
          input.reviewFinding.severity,
          input.reviewFinding.body,
          input.reviewFinding.createdAt ?? nowIso,
        ],
      });
    }

    await this.syncD1Statements(statements, { workItemId: input.workItemId });
    await this.rescheduleAlarm();

    if (txResult.fromStatus !== txResult.targetStatus) {
      await this.emitProjectEvent(
        {
          kind: "work_item_transitioned",
          projectId: txResult.projectId,
          workItemId: input.workItemId,
          fromStatus: txResult.fromStatus,
          toStatus: txResult.targetStatus,
          reason: input.reason,
          timestamp: nowIso,
        },
        { itemKey: txResult.itemKey }
      );

      if (txResult.targetStatus === "ready") {
        this.scheduleReadyWebhook({
          event: "work_item_ready",
          projectId: txResult.projectId,
          workItemId: input.workItemId,
          itemKey: txResult.itemKey,
          timestamp: nowIso,
        });
      } else if (txResult.targetStatus === "awaiting_human_approval") {
        this.scheduleAlertWebhook({
          event: "awaiting_human_approval",
          projectId: txResult.projectId,
          workItemId: input.workItemId,
          itemKey: txResult.itemKey,
          reason: input.reason,
          timestamp: nowIso,
        });
      }

      if (txResult.targetStatus === "ready" || txResult.targetStatus === "changes_requested") {
        await this.notifyWorkersReady(txResult.projectId, [input.workItemId], "webhook_transition");
      } else if (txResult.targetStatus === "backlog") {
        await this.notifyTriageWorkersBacklog(
          txResult.projectId,
          [input.workItemId],
          "webhook_transition"
        );
      } else if (txResult.targetStatus === "in_review") {
        await this.notifyReviewersReady(
          txResult.projectId,
          [input.workItemId],
          "webhook_transition"
        );
      }
    }

    if (txResult.quarantineReason) {
      this.scheduleAlertWebhook({
        event: "work_item_quarantined",
        projectId: txResult.projectId,
        workItemId: input.workItemId,
        itemKey: txResult.itemKey,
        reason: txResult.quarantineReason,
        timestamp: nowIso,
      });
    }

    return { status: txResult.targetStatus };
  }

  private async claimSpecifying(input: {
    workItemId: string;
    actorId: string;
    actorRole: ActorRole;
    ttlSeconds?: number;
  }): Promise<WorkItemRecord> {
    const ttlSeconds = clampTtlSeconds(input.ttlSeconds);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresMs = nowMs + ttlSeconds * 1000;

    const txResult = this.ctx.storage.transactionSync(() => {
      const row = this.getWorkItemRowSync(input.workItemId);
      if (row.status !== "specifying") {
        return { delegated: true as const };
      }
      const { actor } = this.hydrateActorFromRow(row);
      applyWorkItemCommand(
        actor,
        { type: "claim_specifying", ttlSeconds },
        { actorId: input.actorId, actorRole: input.actorRole },
        { expiresMs, nowMs }
      );
      this.persistActorRowSync(input.workItemId, actor, nowIso);
      const doRow = this.getWorkItemRowSync(input.workItemId);
      return {
        delegated: false as const,
        projectId: row.project_id,
        itemKey: row.item_key,
        lane: row.lane ?? null,
        doRow,
      };
    });

    if (txResult.delegated) {
      return this.updateWorkItem({
        workItemId: input.workItemId,
        actorId: input.actorId,
        actorRole: input.actorRole,
        status: "specifying",
        leaseTtlSeconds: ttlSeconds,
      });
    }

    let priorRaw: unknown = null;
    try {
      priorRaw = await this.enqueueD1Sync(() =>
        this.env.DB.prepare("SELECT * FROM work_items WHERE id = ? LIMIT 1")
          .bind(input.workItemId)
          .first()
      );
    } catch (error) {
      logWarn("work_item_pre_sync_read_failed", {
        workItemId: input.workItemId,
        error,
      });
      priorRaw = null;
    }

    const leaseExpiresIso =
      txResult.doRow.lease_expires_at !== null
        ? new Date(txResult.doRow.lease_expires_at).toISOString()
        : null;

    const syncRes = await this.syncD1Statements(
      [
        {
          sql: "UPDATE work_items SET active_lease_actor_id = ?, lease_expires_at = ?, updated_at = ? WHERE id = ?",
          params: [txResult.doRow.active_lease_actor_id, leaseExpiresIso, nowIso, input.workItemId],
        },
      ],
      { workItemId: input.workItemId }
    );

    let updatedRaw: unknown = null;
    let d1ReadFailed = false;
    try {
      updatedRaw = await this.enqueueD1Sync(() =>
        this.env.DB.prepare("SELECT * FROM work_items WHERE id = ? LIMIT 1")
          .bind(input.workItemId)
          .first()
      );
    } catch (error) {
      logWarn("work_item_post_sync_read_failed", {
        workItemId: input.workItemId,
        synced: syncRes.synced,
        error,
      });
      d1ReadFailed = true;
      updatedRaw = null;
    }

    if (syncRes.synced && !d1ReadFailed && !updatedRaw) {
      throw new DomainError("NOT_FOUND", `Work item '${input.workItemId}' not found`);
    }

    const priorRecord =
      typeof priorRaw === "object" && priorRaw !== null
        ? {
            ...priorRaw,
            active_lease_actor_id: txResult.doRow.active_lease_actor_id,
            lease_expires_at: leaseExpiresIso,
            status: txResult.doRow.status,
            updated_at: nowIso,
          }
        : null;
    const workItem: WorkItemRecord = updatedRaw
      ? {
          ...mapWorkItemRow(
            syncRes.synced
              ? updatedRaw
              : {
                  ...updatedRaw,
                  active_lease_actor_id: txResult.doRow.active_lease_actor_id,
                  lease_expires_at: leaseExpiresIso,
                  updated_at: nowIso,
                }
          ),
          reviewLeases: [],
        }
      : priorRecord
        ? {
            ...mapWorkItemRow(priorRecord),
            reviewLeases: [],
          }
        : {
            id: txResult.doRow.work_item_id,
            projectId: txResult.doRow.project_id,
            itemKey: txResult.doRow.item_key,
            parentId: null,
            type: txResult.doRow.type,
            title: "",
            specMarkdown: "",
            acceptanceCriteria: [],
            status: txResult.doRow.status,
            priority: txResult.doRow.priority,
            targetRepoId: null,
            labels: [],
            lane: txResult.lane,
            isBrief: (txResult.doRow.is_brief ?? 0) === 1,
            externalWait: parseExternalWait(
              txResult.doRow.external_wait_json,
              txResult.doRow.work_item_id
            ),
            budget: parseBudget(txResult.doRow.budget_json),
            attemptsUsed: txResult.doRow.attempts_used,
            fixRoundsUsed: txResult.doRow.fix_rounds_used,
            turnsUsed: txResult.doRow.turns_used,
            costUsdUsed: txResult.doRow.cost_usd_used,
            activeLeaseActorId: txResult.doRow.active_lease_actor_id,
            activeFencingToken: txResult.doRow.active_fencing_token,
            leaseExpiresAt: leaseExpiresIso,
            reviewLeases: [],
            specFeedback: null,
            createdBy: "",
            createdAt: txResult.doRow.created_at,
            updatedAt: nowIso,
          };

    await this.rescheduleAlarm();

    await this.emitProjectEvent(
      {
        kind: "work_item_updated",
        projectId: txResult.projectId,
        workItemId: input.workItemId,
        itemKey: txResult.itemKey,
        status: txResult.doRow.status,
        lane: txResult.lane,
        timestamp: nowIso,
      },
      { lane: txResult.lane, itemKey: txResult.itemKey, fromStatus: txResult.doRow.status }
    );

    return workItem;
  }

  async claimBacklog(input: {
    workItemId: string;
    actorId: string;
    actorRole?: ActorRole;
    ttlSeconds?: number;
  }): Promise<ClaimBacklogResponse> {
    const effectiveRole = await this.resolveActorRole(input.actorId, input.actorRole);
    const ttlSeconds = clampTtlSeconds(input.ttlSeconds);
    const status = this.ctx.storage.transactionSync(() => {
      const row = this.getWorkItemRowSync(input.workItemId);
      if (this.isDispatchPausedSync(row.project_id)) {
        throw new DomainError(
          "CONFLICT",
          "Worker dispatch is paused for this project. Resume workers to claim new backlog items."
        );
      }
      return row.status;
    });
    let item: WorkItemRecord;
    if (status === "specifying") {
      item = await this.claimSpecifying({
        workItemId: input.workItemId,
        actorId: input.actorId,
        actorRole: effectiveRole,
        ttlSeconds,
      });
    } else if (status === "backlog") {
      item = await this.updateWorkItem({
        workItemId: input.workItemId,
        actorId: input.actorId,
        actorRole: effectiveRole,
        expectedStatus: "backlog",
        status: "specifying",
        leaseTtlSeconds: ttlSeconds,
      });
    } else {
      throw new DomainError(
        "CONFLICT",
        `Cannot claim backlog task when work item is '${status}'`
      );
    }
    return {
      workItemId: item.id,
      status: "specifying",
      actorId: item.activeLeaseActorId ?? input.actorId,
      expiresAt: item.leaseExpiresAt ?? new Date(Date.now() + ttlSeconds * 1000).toISOString(),
    };
  }

  async renewBacklog(input: {
    workItemId: string;
    actorId: string;
    actorRole?: ActorRole;
    ttlSeconds?: number;
  }): Promise<RenewBacklogResponse> {
    const effectiveRole = await this.resolveActorRole(input.actorId, input.actorRole);
    const ttlSeconds = clampTtlSeconds(input.ttlSeconds);
    const item = await this.updateWorkItem({
      workItemId: input.workItemId,
      actorId: input.actorId,
      actorRole: effectiveRole,
      expectedStatus: "specifying",
      status: "specifying",
      leaseTtlSeconds: ttlSeconds,
    });
    return {
      workItemId: item.id,
      expiresAt: item.leaseExpiresAt ?? new Date(Date.now() + ttlSeconds * 1000).toISOString(),
    };
  }

  async releaseBacklog(input: {
    workItemId: string;
    actorId: string;
    actorRole?: ActorRole;
    reason?: string;
  }): Promise<ReleaseBacklogResponse> {
    const effectiveRole = await this.resolveActorRole(input.actorId, input.actorRole);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const txResult = this.ctx.storage.transactionSync(() => {
      const row = this.getWorkItemRowSync(input.workItemId);
      if (row.status !== "specifying") {
        return { released: false as const };
      }
      if (
        effectiveRole !== "human" &&
        row.active_lease_actor_id !== null &&
        row.active_lease_actor_id !== input.actorId &&
        row.lease_expires_at !== null &&
        row.lease_expires_at > nowMs
      ) {
        throw new DomainError(
          "FORBIDDEN",
          `Work item '${input.workItemId}' specifying lease is held by '${row.active_lease_actor_id}'`
        );
      }
      const { actor } = this.hydrateActorFromRow(row);
      applyWorkItemCommand(
        actor,
        {
          type: "change_status",
          toStatus: "backlog",
          expectedStatus: "specifying",
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
        },
        { actorId: input.actorId, actorRole: effectiveRole },
        { nowMs }
      );
      this.persistActorRowSync(input.workItemId, actor, nowIso);
      return {
        released: true as const,
        projectId: row.project_id,
        itemKey: row.item_key,
        lane: row.lane ?? null,
      };
    });

    if (!txResult.released) {
      return { released: false };
    }

    await this.syncD1Statements(
      [
        {
          sql: "UPDATE work_items SET status = 'backlog', active_lease_actor_id = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ?",
          params: [nowIso, input.workItemId],
        },
      ],
      { workItemId: input.workItemId }
    );

    await this.rescheduleAlarm();

    await this.emitProjectEvent(
      {
        kind: "work_item_transitioned",
        projectId: txResult.projectId,
        workItemId: input.workItemId,
        fromStatus: "specifying",
        toStatus: "backlog",
        reason: input.reason ?? "work_item_updated",
        suppressNotification: true,
        timestamp: nowIso,
      },
      { lane: txResult.lane, itemKey: txResult.itemKey }
    );

    await this.emitProjectEvent(
      {
        kind: "work_item_updated",
        projectId: txResult.projectId,
        workItemId: input.workItemId,
        itemKey: txResult.itemKey,
        status: "backlog",
        lane: txResult.lane,
        timestamp: nowIso,
      },
      { lane: txResult.lane, itemKey: txResult.itemKey, fromStatus: "specifying" }
    );

    await this.notifyTriageWorkersBacklog(
      txResult.projectId,
      [input.workItemId],
      input.reason ?? "work_item_updated"
    );

    return { released: true };
  }

  async executeProjectCommand(input: {
    projectId: string;
    projectKey: string;
    defaultBudget: WorkItemBudget;
    trustBoundaryGlobs: string[];
    actorId: string;
    actorRole: ActorRole;
    command: PublicProjectCommand;
  }): Promise<ProjectCommandResponse> {
    return dispatchProjectCommand(input.command, {
      createWorkItem: async (command) => {
        const workItem = await this.registerWorkItem({
          projectId: input.projectId,
          projectKey: input.projectKey,
          parentId: command.parentId,
          type: command.itemType,
          title: command.title,
          specMarkdown: command.specMarkdown,
          acceptanceCriteria: command.acceptanceCriteria ?? [],
          status: command.status,
          priority: command.priority,
          targetRepoId: command.targetRepoId,
          labels: command.labels,
          lane: command.lane,
          isBrief: command.isBrief,
          budget: { ...input.defaultBudget, ...command.budget },
          trustBoundaryGlobs: input.trustBoundaryGlobs,
          blockerIds: command.blockerIds,
          createdBy: input.actorId,
        });
        return {
          workItem,
          permalink: buildWorkItemPermalink(this.env, workItem.itemKey),
        };
      },
    });
  }

  async executeItemCommand(input: {
    workItemId: string;
    actorId: string;
    actorRole: ActorRole;
    command: PublicItemCommand;
    permalink: string;
  }): Promise<WorkItemCommandResponse> {
    const { workItemId, actorId, actorRole, permalink } = input;
    return dispatchItemCommand(input.command, {
      workItemId,
      permalink,
      updateWorkItem: (patch) =>
        this.updateWorkItem({
          workItemId,
          actorId,
          actorRole,
          ...patch,
        }),
      claimSpecifying: (command) =>
        this.claimSpecifying({
          workItemId,
          actorId,
          actorRole,
          ttlSeconds: command.ttlSeconds,
        }),
      claimTask: (command) =>
        this.claimTask({
          workItemId,
          actorId,
          ttlSeconds: command.ttlSeconds,
        }),
      renewLease: (command) =>
        this.renewLease({
          workItemId,
          actorId,
          fencingToken: command.fencingToken,
          ttlSeconds: command.ttlSeconds,
        }),
      releaseLease: (command) =>
        this.releaseLease({
          workItemId,
          actorId,
          fencingToken: command.fencingToken,
          reason: command.reason,
        }),
      saveCheckpoint: (command) =>
        this.saveCheckpoint({
          workItemId,
          actorId,
          actorRole,
          fencingToken: command.fencingToken,
          summary: command.summary,
          decisions: command.decisions,
          filesTouched: command.filesTouched,
          gitBranch: command.gitBranch,
          gitHeadSha: command.gitHeadSha,
          nextStep: command.nextStep,
          turnsUsedDelta: command.turnsUsedDelta,
          costUsdDelta: command.costUsdDelta,
          artifactPayloadJson:
            command.artifactPayload !== undefined
              ? JSON.stringify(command.artifactPayload)
              : undefined,
        }),
      recordUsage: (command) =>
        this.recordUsage({
          workItemId,
          actorId,
          actorRole,
          runId: command.runId,
          runtime: command.runtime,
          model: command.model,
          effort: command.effort,
          turnsDelta: command.turnsDelta,
          inputTokens: command.inputTokens,
          outputTokens: command.outputTokens,
          cachedTokens: command.cachedTokens,
          costUsdDelta: command.costUsdDelta,
          costSource: command.costSource,
          reviewFocus: command.reviewFocus,
          source: "daemon",
        }),
      pauseForExternal: (command) =>
        this.pauseForExternal({
          workItemId,
          actorId,
          fencingToken: command.fencingToken,
          externalRef: command.externalRef,
          checkCommand: command.checkCommand,
          remainingWork: command.remainingWork,
          gitHeadSha: command.gitHeadSha,
        }),
      resumeFromExternal: (command) =>
        this.resumeFromExternal({
          workItemId,
          actorId,
          outcome: command.outcome,
          reason: command.reason,
        }),
      submitForReview: (command) =>
        this.submitForReview({
          workItemId,
          actorId,
          fencingToken: command.fencingToken,
          summary: command.summary,
          filesChanged: command.filesChanged,
          verificationPacket: command.verificationPacket,
          pullRequest: command.pullRequest,
        }),
      claimReview: (command) =>
        this.claimReview({
          workItemId,
          actorId,
          actorRole,
          focus: command.focus,
          reviewedSha: command.reviewedSha,
          ttlSeconds: command.ttlSeconds,
        }),
      renewReview: (command) =>
        this.renewReview({
          workItemId,
          actorId,
          actorRole,
          leaseId: command.leaseId,
          ttlSeconds: command.ttlSeconds,
        }),
      releaseReview: (command) =>
        this.releaseReview({
          workItemId,
          actorId,
          actorRole,
          leaseId: command.leaseId,
          reason: command.reason,
        }),
      recordReviewFinding: (command) =>
        this.recordReviewFinding({
          workItemId,
          actorId,
          actorRole,
          verdict: command.verdict,
          filePath: command.filePath,
          lineNumber: command.lineNumber,
          severity: command.severity,
          body: command.body,
          reviewLeaseId: command.reviewLeaseId,
        }),
      submitReviewVerdict: (command) =>
        this.submitReviewVerdict({
          workItemId,
          actorId,
          actorRole,
          focus: command.focus,
          isAdvisory: command.isAdvisory,
          verdict: command.verdict,
          reviewedSha: command.reviewedSha,
          baseSha: command.baseSha,
          frozenDefaultSha: command.frozenDefaultSha,
          provider: command.provider,
          model: command.model,
          summary: command.summary,
          errorMessage: command.errorMessage,
          findings: command.findings,
          reviewLeaseId: command.reviewLeaseId,
        }),
      requestHumanApproval: (command) =>
        this.requestHumanApproval({
          workItemId,
          actorId,
          actorRole,
          fencingToken: command.fencingToken,
          gateType: command.gateType,
          reason: command.reason,
          reviewLeaseId: command.reviewLeaseId,
        }),
      decideApprovalGate: (command) =>
        this.decideApprovalGate({
          gateId: command.gateId,
          actorId,
          actorRole,
          decision: command.decision,
          decisionNote: command.decisionNote,
          expectedWorkItemId: workItemId,
        }),
      declareBlocker: (command) =>
        this.declareBlocker({
          workItemId,
          actorId,
          fencingToken: command.fencingToken,
          reason: command.reason,
        }),
      resetQuarantine: (command) =>
        this.resetQuarantine({
          workItemId,
          actorId,
          actorRole,
          budgetOverride: command.budgetOverride,
        }),
      addDependency: (command) => this.addDependency(command.blockerId, workItemId),
      removeDependency: (command) => this.removeDependency(command.blockerId, workItemId),
      markMerged: () => {
        throw new DomainError(
          "FORBIDDEN",
          "Command 'mark_merged' is restricted to internal system callers"
        );
      },
      webhookTransition: () => {
        throw new DomainError(
          "FORBIDDEN",
          "Command 'webhook_transition' is restricted to internal system callers"
        );
      },
      forceStopLease: () => {
        throw new DomainError(
          "FORBIDDEN",
          "Command 'force_stop_lease' is restricted to internal system callers"
        );
      },
      expireLease: () => {
        throw new DomainError(
          "FORBIDDEN",
          "Command 'expire_lease' is restricted to internal system callers"
        );
      },
      expireReviewLease: () => {
        throw new DomainError(
          "FORBIDDEN",
          "Command 'expire_review_lease' is restricted to internal system callers"
        );
      },
      ciPassed: () => {
        throw new DomainError(
          "FORBIDDEN",
          "Command 'ci_passed' is restricted to internal system callers"
        );
      },
    });
  }

  async getLeaseSnapshot(workItemId: string): Promise<LeaseSnapshot | null> {
    const rows = this.ctx.storage.sql
      .exec("SELECT * FROM work_item_state WHERE work_item_id = ? LIMIT 1", workItemId)
      .toArray();
    const first = rows[0];
    if (!first) {
      return null;
    }
    const row = DoWorkItemRowSchema.parse(first);
    return {
      workItemId: row.work_item_id,
      projectId: row.project_id,
      itemKey: row.item_key,
      status: row.status,
      budget: parseBudget(row.budget_json),
      attemptsUsed: row.attempts_used,
      fixRoundsUsed: row.fix_rounds_used,
      turnsUsed: row.turns_used,
      costUsdUsed: row.cost_usd_used,
      activeLeaseActorId: row.active_lease_actor_id,
      activeFencingToken: row.active_fencing_token,
      leaseExpiresAt:
        row.lease_expires_at !== null ? new Date(row.lease_expires_at).toISOString() : null,
      lastBuilderActorId: row.last_builder_actor_id,
      updatedAt: row.updated_at,
    };
  }

  override async alarm(): Promise<void> {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    try {
      try {
        await flushD1SyncOutboxImpl(this.d1OutboxDeps(), nowMs);
      } catch (error) {
        logError("do_alarm_outbox_flush_failed", {
          projectId: resolveProjectIdSyncImpl(this.ctx.storage.sql),
          error,
        });
      }
      await expireWorkItemLeases(
        {
          ...this.coreWorkflowDeps(),
          scheduleReadyWebhook: (payload) => this.scheduleReadyWebhook(payload),
          notifyTriageWorkersBacklog: (projectId, workItemIds, reason) =>
            this.notifyTriageWorkersBacklog(projectId, workItemIds, reason),
        },
        nowMs,
        nowIso
      );
      await expireTimedOutWorkers(this.workerRegistryDeps(), nowMs, nowIso);
      await expireReviewLeases(this.reviewDeps(), nowMs);
      const self = this;
      flushPendingWorkerLogPrunes(
        this.ctx,
        {
          get logsSincePrune() {
            return self.logsSincePrune;
          },
          set logsSincePrune(value: number) {
            self.logsSincePrune = value;
          },
          pendingLogPruneClients: this.pendingLogPruneClients,
          pendingLogPruneProjects: this.pendingLogPruneProjects,
        },
        () => resolveProjectIdSyncImpl(this.ctx.storage.sql)
      );
      await runRetentionSweepImpl(this.ctx, this.env, nowMs);
    } finally {
      await this.rescheduleAlarm();
    }
  }
}
