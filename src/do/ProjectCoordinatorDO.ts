import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import { wouldCreateCycle, type DagEdge } from "../domain/dag";
import { getTrustBoundaryMatches } from "../domain/glob";
import {
  ActorRoleSchema,
  DEFAULT_WORK_ITEM_BUDGET,
  StringArraySchema,
  WorkItemBudgetSchema,
  WorkItemStatusSchema,
  WorkItemTypeSchema,
} from "../domain/schemas";
import { canTransition, checkBudgetBreach } from "../domain/state-machine";
import type {
  ActorRole,
  AgentCheckpoint,
  ApprovalGateRecord,
  BoardEvent,
  GateType,
  ReviewFinding,
  ReviewSeverity,
  ReviewVerdict,
  VerificationPacket,
  WorkItemBudget,
  WorkItemRecord,
  WorkItemStatus,
  WorkItemType,
} from "../domain/types";
import { generateUlid } from "../domain/ulid";
import { DomainError } from "../lib/errors";
import { dispatchOptionalWebhook } from "../services/alerts";
import {
  putImmutableJsonArtifact,
  putImmutableJsonStringArtifact,
} from "../services/artifacts";

const DoWorkItemRowSchema = z.object({
  work_item_id: z.string(),
  project_id: z.string(),
  item_key: z.string(),
  type: WorkItemTypeSchema,
  status: WorkItemStatusSchema,
  priority: z.number(),
  budget_json: z.string(),
  attempts_used: z.number(),
  fix_rounds_used: z.number(),
  turns_used: z.number(),
  cost_usd_used: z.number(),
  active_lease_actor_id: z.string().nullable(),
  active_fencing_token: z.number(),
  lease_expires_at: z.number().nullable(),
  last_builder_actor_id: z.string().nullable(),
  trust_boundary_globs_json: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
});

type DoWorkItemRow = z.infer<typeof DoWorkItemRowSchema>;

const DoDagEdgeRowSchema = z.object({
  blocker_id: z.string(),
  blocked_id: z.string(),
});

const CounterRowSchema = z.object({
  value: z.number(),
});

const MinExpiryRowSchema = z.object({
  next_expiry: z.number().nullable(),
});

const BlockedIdRowSchema = z.object({
  blocked_id: z.string(),
});

const ProjectGlobsRowSchema = z.object({
  trust_boundary_globs_json: z.string(),
});

const CountRowSchema = z.object({
  cnt: z.number(),
});

const GateLookupSchema = z.object({
  id: z.string(),
  work_item_id: z.string(),
  gate_type: z.enum(["trust_boundary", "budget_override", "production_action", "pr_merge"]),
  reason: z.string(),
  requested_by: z.string(),
  status: z.enum(["pending", "approved", "rejected"]),
  decided_by: z.string().nullable(),
  decision_note: z.string().nullable(),
  created_at: z.string(),
  decided_at: z.string().nullable(),
});

export interface RegisterWorkItemInput {
  id?: string;
  projectId: string;
  projectKey?: string;
  itemKey?: string;
  parentId?: string | null;
  type: WorkItemType;
  title: string;
  specMarkdown: string;
  acceptanceCriteria: string[];
  status?: "backlog" | "ready";
  priority?: number;
  targetRepoId?: string | null;
  labels?: string[];
  budget?: Partial<WorkItemBudget>;
  trustBoundaryGlobs?: string[];
  blockerIds?: string[];
  createdBy: string;
}

export interface ClaimTaskInput {
  workItemId: string;
  actorId: string;
  ttlSeconds?: number;
}

export interface ClaimTaskResult {
  leaseId: string;
  fencingToken: number;
  expiresAt: string;
  recommendedBranch: string;
}

export interface RenewLeaseInput {
  workItemId: string;
  actorId: string;
  fencingToken: number;
  ttlSeconds?: number;
}

export interface SaveCheckpointInput {
  workItemId: string;
  actorId: string;
  fencingToken: number;
  summary: string;
  decisions?: string[];
  filesTouched?: string[];
  gitBranch?: string | null;
  gitHeadSha?: string | null;
  nextStep: string;
  turnsUsedDelta?: number;
  costUsdDelta?: number;
  artifactR2Key?: string | null;
  artifactPayloadJson?: string;
}

export type VerificationPacketInput = Omit<
  VerificationPacket,
  "workItemId" | "itemKey" | "actorId" | "fencingToken" | "createdAt"
>;

export interface SubmitForReviewInput {
  workItemId: string;
  actorId: string;
  fencingToken: number;
  summary: string;
  filesChanged?: string[];
  verificationR2Key?: string | null;
  verificationPacket?: VerificationPacketInput;
  pullRequest?: {
    repoId: string;
    prNumber: number;
    prUrl: string;
    branchName: string;
    headSha: string;
    ciStatus?: "pending" | "success" | "failure";
  };
}

export interface RecordReviewFindingInput {
  workItemId: string;
  actorId: string;
  actorRole?: ActorRole;
  verdict: ReviewVerdict;
  filePath?: string | null;
  lineNumber?: number | null;
  severity: ReviewSeverity;
  body: string;
}

export interface RequestHumanApprovalInput {
  workItemId: string;
  actorId: string;
  fencingToken?: number;
  gateType: GateType;
  reason: string;
}

export interface DecideApprovalGateInput {
  gateId: string;
  actorId: string;
  actorRole?: ActorRole;
  decision: "approved" | "rejected";
  decisionNote?: string;
}

export interface DeclareBlockerInput {
  workItemId: string;
  actorId: string;
  fencingToken: number;
  reason?: string;
}

export interface ResetQuarantineInput {
  workItemId: string;
  actorId: string;
  actorRole?: ActorRole;
  budgetOverride?: Partial<WorkItemBudget>;
}

export interface MarkMergedInput {
  workItemId: string;
  prNumber: number;
  mergedAt: string;
}

export interface TransitionFromWebhookInput {
  workItemId: string;
  toStatus: WorkItemStatus;
  reason: string;
  incrementFixRound?: boolean;
}

export interface LeaseSnapshot {
  workItemId: string;
  projectId: string;
  itemKey: string;
  status: WorkItemStatus;
  budget: WorkItemBudget;
  attemptsUsed: number;
  fixRoundsUsed: number;
  turnsUsed: number;
  costUsdUsed: number;
  activeLeaseActorId: string | null;
  activeFencingToken: number;
  leaseExpiresAt: string | null;
  lastBuilderActorId: string | null;
  updatedAt: string;
}

function clampTtlSeconds(ttlSeconds: number | undefined): number {
  const raw = ttlSeconds ?? 900;
  return Math.min(3600, Math.max(30, Math.floor(raw)));
}

function parseBudget(budgetJson: string): WorkItemBudget {
  return WorkItemBudgetSchema.parse(JSON.parse(budgetJson));
}

function parseGlobs(globsJson: string): string[] {
  return StringArraySchema.parse(JSON.parse(globsJson));
}

function roundMicroUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export class ProjectCoordinatorDO extends DurableObject<Env> {
  private d1Queue: Promise<void> = Promise.resolve();
  private alarmQueue: Promise<void> = Promise.resolve();
  private gateDecisionQueue: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS work_item_state (
          work_item_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          item_key TEXT NOT NULL,
          type TEXT NOT NULL,
          status TEXT NOT NULL,
          priority INTEGER NOT NULL DEFAULT 2,
          budget_json TEXT NOT NULL,
          attempts_used INTEGER NOT NULL DEFAULT 0,
          fix_rounds_used INTEGER NOT NULL DEFAULT 0,
          turns_used INTEGER NOT NULL DEFAULT 0,
          cost_usd_used REAL NOT NULL DEFAULT 0.0,
          active_lease_actor_id TEXT,
          active_fencing_token INTEGER NOT NULL DEFAULT 0,
          lease_expires_at INTEGER,
          last_builder_actor_id TEXT,
          trust_boundary_globs_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_do_lease_expiry
          ON work_item_state(lease_expires_at)
          WHERE lease_expires_at IS NOT NULL;

        CREATE TABLE IF NOT EXISTS dag_edges (
          blocker_id TEXT NOT NULL,
          blocked_id TEXT NOT NULL,
          PRIMARY KEY (blocker_id, blocked_id)
        );

        CREATE TABLE IF NOT EXISTS counters (
          name TEXT PRIMARY KEY,
          value INTEGER NOT NULL
        );
      `);
    });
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

  private enqueueD1Sync<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.d1Queue.then(fn, fn);
    this.d1Queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private enqueueGateDecision<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.gateDecisionQueue.then(fn, fn);
    this.gateDecisionQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private assertActiveLeaseSync(
    row: DoWorkItemRow,
    actorId: string,
    fencingToken: number | undefined,
    nowMs: number
  ): void {
    if (
      fencingToken === undefined ||
      row.active_fencing_token !== fencingToken ||
      row.lease_expires_at === null ||
      row.lease_expires_at <= nowMs
    ) {
      throw new DomainError("STALE_FENCING_TOKEN", "Stale or expired fencing token");
    }
    if (row.active_lease_actor_id !== actorId) {
      throw new DomainError("FORBIDDEN", "Lease is held by a different actor");
    }
  }

  private assertCheckpointOrSubmitReadySync(
    row: DoWorkItemRow,
    actorId: string,
    fencingToken: number,
    nowMs: number,
    actionLabel: string
  ): void {
    if (row.status !== "leased" && row.status !== "in_progress") {
      throw new DomainError(
        "INVALID_TRANSITION",
        `Cannot ${actionLabel} when work item is '${row.status}'`
      );
    }
    this.assertActiveLeaseSync(row, actorId, fencingToken, nowMs);
  }

  private supersedePendingGatesStatement(
    workItemId: string,
    actorId: string,
    reason: string,
    decidedAt: string
  ): D1PreparedStatement {
    return this.env.DB.prepare(
      `UPDATE approval_gates
       SET status = 'rejected',
           decided_by = ?,
           decision_note = ?,
           decided_at = ?
       WHERE work_item_id = ? AND status = 'pending'`
    ).bind(actorId, reason, decidedAt, workItemId);
  }

  private rescheduleAlarm(): Promise<void> {
    const run = this.alarmQueue.then(async () => {
      const row = this.ctx.storage.sql
        .exec(
          "SELECT MIN(lease_expires_at) AS next_expiry FROM work_item_state WHERE lease_expires_at IS NOT NULL AND status IN ('leased', 'in_progress')"
        )
        .one();
      const parsed = MinExpiryRowSchema.parse(row);
      if (parsed.next_expiry !== null) {
        await this.ctx.storage.setAlarm(parsed.next_expiry);
      } else {
        await this.ctx.storage.deleteAlarm();
      }
    });
    this.alarmQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private broadcast(event: BoardEvent): void {
    const serialized = JSON.stringify(event);
    for (const socket of this.ctx.getWebSockets()) {
      try {
        socket.send(serialized);
      } catch {
        // Closed or broken socket will be cleaned up by runtime.
      }
    }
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

  private async resolveActorRole(
    actorId: string,
    explicitRole?: ActorRole
  ): Promise<ActorRole> {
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

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    if (message === "ping") {
      ws.send(JSON.stringify({ kind: "pong", timestamp: new Date().toISOString() }));
    }
  }

  override webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean
  ): void {
    try {
      ws.close(code, reason);
    } catch {
      // Ignore already-closed sockets.
    }
  }

  async nextItemKey(projectKey: string): Promise<string> {
    return this.ctx.storage.transactionSync(() => this.allocateItemKeySync(projectKey));
  }

  async registerWorkItem(input: RegisterWorkItemInput): Promise<WorkItemRecord> {
    const id = input.id ?? generateUlid();
    const nowIso = new Date().toISOString();
    const priority = input.priority ?? 2;
    const acceptanceCriteria = input.acceptanceCriteria;
    const labels = input.labels ?? [];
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

      const itemKey =
        input.itemKey ?? this.allocateItemKeySync(input.projectKey ?? "TASK");
      const status: WorkItemStatus = hasUnfinishedBlocker
        ? "blocked"
        : (input.status ?? "ready");

      this.ctx.storage.sql.exec(
        `INSERT INTO work_item_state (
          work_item_id, project_id, item_key, type, status, priority, budget_json,
          attempts_used, fix_rounds_used, turns_used, cost_usd_used,
          active_lease_actor_id, active_fencing_token, lease_expires_at,
          last_builder_actor_id, trust_boundary_globs_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0.0, NULL, 0, NULL, NULL, ?, ?, ?)`,
        id,
        input.projectId,
        itemKey,
        input.type,
        status,
        priority,
        JSON.stringify(budget),
        JSON.stringify(trustBoundaryGlobs),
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

    const statements: D1PreparedStatement[] = [
      this.env.DB.prepare(
        `INSERT INTO work_items (
          id, project_id, item_key, parent_id, type, title, spec_markdown,
          acceptance_criteria_json, status, priority, target_repo_id, labels_json,
          budget_json, attempts_used, fix_rounds_used, turns_used, cost_usd_used,
          active_lease_actor_id, active_fencing_token, lease_expires_at,
          created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0.0, NULL, 0, NULL, ?, ?, ?)`
      ).bind(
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
        JSON.stringify(budget),
        input.createdBy,
        nowIso,
        nowIso
      ),
    ];

    for (const blockerId of blockerIds) {
      statements.push(
        this.env.DB.prepare(
          "INSERT OR IGNORE INTO work_item_dependencies (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)"
        ).bind(blockerId, id, nowIso)
      );
    }

    await this.enqueueD1Sync(() => this.env.DB.batch(statements));

    this.broadcast({
      kind: "work_item_created",
      projectId: input.projectId,
      workItemId: id,
      itemKey: txResult.itemKey,
      status: txResult.status,
      timestamp: nowIso,
    });

    if (txResult.status === "ready") {
      this.scheduleReadyWebhook({
        event: "work_item_ready",
        projectId: input.projectId,
        workItemId: id,
        itemKey: txResult.itemKey,
        timestamp: nowIso,
      });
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
      budget,
      attemptsUsed: 0,
      fixRoundsUsed: 0,
      turnsUsed: 0,
      costUsdUsed: 0,
      activeLeaseActorId: null,
      activeFencingToken: 0,
      leaseExpiresAt: null,
      createdBy: input.createdBy,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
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
      if (
        blockerRow.status !== "done" &&
        (blockedRow.status === "ready" || blockedRow.status === "backlog")
      ) {
        nextStatus = "blocked";
        this.ctx.storage.sql.exec(
          "UPDATE work_item_state SET status = ?, updated_at = ? WHERE work_item_id = ?",
          nextStatus,
          nowIso,
          blockedId
        );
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

    const statements: D1PreparedStatement[] = [
      this.env.DB.prepare(
        "INSERT OR IGNORE INTO work_item_dependencies (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)"
      ).bind(blockerId, blockedId, nowIso),
    ];
    if (txResult.blockedStatus !== txResult.fromStatus) {
      statements.push(
        this.env.DB.prepare(
          "UPDATE work_items SET status = ?, updated_at = ? WHERE id = ?"
        ).bind(txResult.blockedStatus, nowIso, blockedId)
      );
    }
    await this.enqueueD1Sync(() => this.env.DB.batch(statements));

    this.broadcast({
      kind: "dependency_updated",
      projectId: txResult.projectId,
      blockerId,
      blockedId,
      action: "added",
      timestamp: nowIso,
    });

    if (txResult.blockedStatus !== txResult.fromStatus) {
      this.broadcast({
        kind: "work_item_transitioned",
        projectId: txResult.projectId,
        workItemId: blockedId,
        fromStatus: txResult.fromStatus,
        toStatus: txResult.blockedStatus,
        reason: `Blocked by ${blockerId}`,
        timestamp: nowIso,
      });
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

      let nextStatus = blockedRow.status;
      let unlocked = false;
      if (blockedRow.status === "blocked") {
        const unfinished = this.ctx.storage.sql
          .exec(
            `SELECT w.work_item_id
             FROM dag_edges d
             JOIN work_item_state w ON w.work_item_id = d.blocker_id
             WHERE d.blocked_id = ? AND w.status != 'done'
             LIMIT 1`,
            blockedId
          )
          .toArray();
        if (unfinished.length === 0) {
          nextStatus = "ready";
          unlocked = true;
          this.ctx.storage.sql.exec(
            "UPDATE work_item_state SET status = ?, updated_at = ? WHERE work_item_id = ?",
            nextStatus,
            nowIso,
            blockedId
          );
        }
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

    const statements: D1PreparedStatement[] = [
      this.env.DB.prepare(
        "DELETE FROM work_item_dependencies WHERE blocker_id = ? AND blocked_id = ?"
      ).bind(blockerId, blockedId),
    ];
    if (txResult.unlocked) {
      statements.push(
        this.env.DB.prepare(
          "UPDATE work_items SET status = ?, updated_at = ? WHERE id = ?"
        ).bind(txResult.status, nowIso, blockedId)
      );
    }
    await this.enqueueD1Sync(() => this.env.DB.batch(statements));

    this.broadcast({
      kind: "dependency_updated",
      projectId: txResult.projectId,
      blockerId,
      blockedId,
      action: "removed",
      timestamp: nowIso,
    });

    if (txResult.unlocked) {
      this.broadcast({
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
      const isActiveLease =
        row.active_lease_actor_id !== null &&
        row.lease_expires_at !== null &&
        row.lease_expires_at > nowMs;

      if (isActiveLease) {
        throw new DomainError(
          "CONFLICT",
          `Work item '${input.workItemId}' already has an active lease`
        );
      }

      const isExpiredActiveStatus =
        (row.status === "leased" || row.status === "in_progress") &&
        (row.lease_expires_at === null || row.lease_expires_at <= nowMs);

      if (
        row.status !== "ready" &&
        row.status !== "changes_requested" &&
        !isExpiredActiveStatus
      ) {
        throw new DomainError(
          "CONFLICT",
          `Work item '${input.workItemId}' is in status '${row.status}' and cannot be claimed`
        );
      }

      const unfinishedBlockers = this.ctx.storage.sql
        .exec(
          `SELECT w.work_item_id
           FROM dag_edges d
           JOIN work_item_state w ON w.work_item_id = d.blocker_id
           WHERE d.blocked_id = ? AND w.status != 'done'
           LIMIT 1`,
          input.workItemId
        )
        .toArray();
      if (unfinishedBlockers.length > 0) {
        throw new DomainError(
          "CONFLICT",
          `Work item '${input.workItemId}' has unresolved blockers`
        );
      }

      const budget = parseBudget(row.budget_json);
      const nextAttempts = isExpiredActiveStatus ? row.attempts_used + 1 : row.attempts_used;

      if (nextAttempts >= budget.maxAttempts) {
        if (isExpiredActiveStatus) {
          this.ctx.storage.sql.exec(
            `UPDATE work_item_state
             SET status = 'quarantined',
                 attempts_used = ?,
                 active_lease_actor_id = NULL,
                 lease_expires_at = NULL,
                 updated_at = ?
             WHERE work_item_id = ?`,
            nextAttempts,
            nowIso,
            input.workItemId
          );
          return {
            outcome: "quarantined" as const,
            projectId: row.project_id,
            itemKey: row.item_key,
            expiredFencingToken: row.active_fencing_token,
            nextAttempts,
            maxAttempts: budget.maxAttempts,
          };
        }
        throw new DomainError(
          "BUDGET_EXCEEDED",
          `Work item '${input.workItemId}' reached max attempts (${budget.maxAttempts})`
        );
      }

      const fencingToken = row.active_fencing_token + 1;
      this.ctx.storage.sql.exec(
        `UPDATE work_item_state
         SET status = 'leased',
             attempts_used = ?,
             active_lease_actor_id = ?,
             active_fencing_token = ?,
             lease_expires_at = ?,
             updated_at = ?
         WHERE work_item_id = ?`,
        nextAttempts,
        input.actorId,
        fencingToken,
        expiresMs,
        nowIso,
        input.workItemId
      );

      const branchPrefix = row.type === "bug" ? "fix" : "feat";
      const recommendedBranch = `${branchPrefix}/${row.item_key.toLowerCase()}`;

      return {
        outcome: "claimed" as const,
        expiredInline: isExpiredActiveStatus,
        expiredFencingToken: row.active_fencing_token,
        nextAttempts,
        projectId: row.project_id,
        fencingToken,
        recommendedBranch,
      };
    });

    if (txResult.outcome === "quarantined") {
      await this.enqueueD1Sync(() =>
        this.env.DB.prepare(
          `UPDATE work_items
           SET status = 'quarantined',
               attempts_used = ?,
               active_lease_actor_id = NULL,
               lease_expires_at = NULL,
               updated_at = ?
           WHERE id = ?`
        )
          .bind(txResult.nextAttempts, nowIso, input.workItemId)
          .run()
      );
      await this.rescheduleAlarm();
      this.broadcast({
        kind: "lease_expired",
        projectId: txResult.projectId,
        workItemId: input.workItemId,
        fencingToken: txResult.expiredFencingToken,
        toStatus: "quarantined",
        attemptsUsed: txResult.nextAttempts,
        timestamp: nowIso,
      });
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

    await this.enqueueD1Sync(() =>
      this.env.DB.prepare(
        `UPDATE work_items
         SET status = 'leased',
             attempts_used = ?,
             active_lease_actor_id = ?,
             active_fencing_token = ?,
             lease_expires_at = ?,
             updated_at = ?
         WHERE id = ?`
      )
        .bind(
          txResult.nextAttempts,
          input.actorId,
          txResult.fencingToken,
          expiresIso,
          nowIso,
          input.workItemId
        )
        .run()
    );

    await this.rescheduleAlarm();

    if (txResult.expiredInline) {
      this.broadcast({
        kind: "lease_expired",
        projectId: txResult.projectId,
        workItemId: input.workItemId,
        fencingToken: txResult.expiredFencingToken,
        toStatus: "ready",
        attemptsUsed: txResult.nextAttempts,
        timestamp: nowIso,
      });
    }

    this.broadcast({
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

  async renewLease(
    input: RenewLeaseInput
  ): Promise<{ fencingToken: number; expiresAt: string }> {
    const ttlSeconds = clampTtlSeconds(input.ttlSeconds);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresMs = nowMs + ttlSeconds * 1000;
    const expiresIso = new Date(expiresMs).toISOString();

    const projectId = this.ctx.storage.transactionSync(() => {
      const row = this.getWorkItemRowSync(input.workItemId);
      if (row.status !== "leased" && row.status !== "in_progress") {
        throw new DomainError(
          "CONFLICT",
          `Work item '${input.workItemId}' has no renewable active lease in status '${row.status}'`
        );
      }
      this.assertActiveLeaseSync(row, input.actorId, input.fencingToken, nowMs);

      this.ctx.storage.sql.exec(
        "UPDATE work_item_state SET lease_expires_at = ?, updated_at = ? WHERE work_item_id = ?",
        expiresMs,
        nowIso,
        input.workItemId
      );
      return row.project_id;
    });

    await this.enqueueD1Sync(() =>
      this.env.DB.prepare(
        "UPDATE work_items SET lease_expires_at = ?, updated_at = ? WHERE id = ?"
      )
        .bind(expiresIso, nowIso, input.workItemId)
        .run()
    );

    await this.rescheduleAlarm();

    this.broadcast({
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
    if (!artifactR2Key && input.artifactPayloadJson !== undefined) {
      const preRow = this.getWorkItemRowSync(input.workItemId);
      this.assertCheckpointOrSubmitReadySync(
        preRow,
        input.actorId,
        input.fencingToken,
        Date.now(),
        "save checkpoint"
      );
      const stored = await putImmutableJsonStringArtifact(
        this.env.ARTIFACTS_BUCKET,
        input.workItemId,
        "checkpoint",
        input.artifactPayloadJson
      );
      artifactR2Key = stored.key;
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const checkpointId = generateUlid(nowMs);

    const txResult = this.ctx.storage.transactionSync(() => {
      const row = this.getWorkItemRowSync(input.workItemId);
      this.assertCheckpointOrSubmitReadySync(
        row,
        input.actorId,
        input.fencingToken,
        nowMs,
        "save checkpoint"
      );

      const budget = parseBudget(row.budget_json);
      const nextTurnsUsed = row.turns_used + turnsUsedDelta;
      const nextCostUsdUsed = roundMicroUsd(row.cost_usd_used + costUsdDelta);
      const budgetCheck = checkBudgetBreach(
        {
          attemptsUsed: row.attempts_used,
          fixRoundsUsed: row.fix_rounds_used,
          turnsUsed: nextTurnsUsed,
          costUsdUsed: nextCostUsdUsed,
        },
        budget
      );

      const budgetExceeded =
        nextTurnsUsed > budget.maxAgentTurns || nextCostUsdUsed > budget.maxCostUsd;
      const nextStatus: WorkItemStatus = budgetExceeded ? "quarantined" : "in_progress";
      const nextLeaseActor = budgetExceeded ? null : row.active_lease_actor_id;
      const nextLeaseExpiresAt = budgetExceeded ? null : row.lease_expires_at;

      this.ctx.storage.sql.exec(
        `UPDATE work_item_state
         SET status = ?,
             turns_used = ?,
             cost_usd_used = ?,
             last_builder_actor_id = ?,
             active_lease_actor_id = ?,
             lease_expires_at = ?,
             updated_at = ?
         WHERE work_item_id = ?`,
        nextStatus,
        nextTurnsUsed,
        nextCostUsdUsed,
        input.actorId,
        nextLeaseActor,
        nextLeaseExpiresAt,
        nowIso,
        input.workItemId
      );

      return {
        projectId: row.project_id,
        itemKey: row.item_key,
        fromStatus: row.status,
        nextStatus,
        nextTurnsUsed,
        nextCostUsdUsed,
        budgetExceeded,
        breachReasons: budgetCheck.reasons,
      };
    });

    await this.enqueueD1Sync(() =>
      this.env.DB.batch([
        this.env.DB.prepare(
          `INSERT INTO agent_checkpoints (
            id, work_item_id, fencing_token, actor_id, summary, decisions_json,
            files_touched_json, git_branch, git_head_sha, next_step,
            turns_used_delta, cost_usd_delta, artifact_r2_key, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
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
          nowIso
        ),
        this.env.DB.prepare(
          `UPDATE work_items
           SET status = ?,
               turns_used = ?,
               cost_usd_used = ?,
               active_lease_actor_id = CASE WHEN ? = 'quarantined' THEN NULL ELSE active_lease_actor_id END,
               lease_expires_at = CASE WHEN ? = 'quarantined' THEN NULL ELSE lease_expires_at END,
               updated_at = ?
           WHERE id = ?`
        ).bind(
          txResult.nextStatus,
          txResult.nextTurnsUsed,
          txResult.nextCostUsdUsed,
          txResult.nextStatus,
          txResult.nextStatus,
          nowIso,
          input.workItemId
        ),
      ])
    );

    if (txResult.budgetExceeded) {
      await this.rescheduleAlarm();
      this.broadcast({
        kind: "work_item_transitioned",
        projectId: txResult.projectId,
        workItemId: input.workItemId,
        fromStatus: txResult.fromStatus,
        toStatus: "quarantined",
        reason: txResult.breachReasons.join("; "),
        timestamp: nowIso,
      });
      this.scheduleAlertWebhook({
        event: "work_item_quarantined",
        projectId: txResult.projectId,
        workItemId: input.workItemId,
        itemKey: txResult.itemKey,
        reasons: txResult.breachReasons,
        timestamp: nowIso,
      });
    }

    this.broadcast({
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
    });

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

  async submitForReview(input: SubmitForReviewInput): Promise<{
    status: WorkItemStatus;
    approvalGateId: string | null;
    matchedTrustBoundaryFiles: string[];
    verificationR2Key: string | null;
  }> {
    const preRow = this.getWorkItemRowSync(input.workItemId);
    this.assertCheckpointOrSubmitReadySync(
      preRow,
      input.actorId,
      input.fencingToken,
      Date.now(),
      "submit review"
    );

    const combinedFiles = Array.from(
      new Set([
        ...(input.filesChanged ?? []),
        ...(input.verificationPacket?.filesChanged ?? []),
      ])
    );

    const projRow = await this.env.DB.prepare(
      "SELECT trust_boundary_globs_json FROM projects WHERE id = ? LIMIT 1"
    )
      .bind(preRow.project_id)
      .first();
    const d1Globs = projRow
      ? parseGlobs(ProjectGlobsRowSchema.parse(projRow).trust_boundary_globs_json)
      : null;

    let verificationR2Key = input.verificationR2Key ?? null;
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
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const txResult = this.ctx.storage.transactionSync(() => {
      const row = this.getWorkItemRowSync(input.workItemId);
      this.assertCheckpointOrSubmitReadySync(
        row,
        input.actorId,
        input.fencingToken,
        nowMs,
        "submit review"
      );

      const globs = d1Globs ?? parseGlobs(row.trust_boundary_globs_json);
      const matchedFiles = getTrustBoundaryMatches(combinedFiles, globs);
      const nextStatus: WorkItemStatus =
        matchedFiles.length > 0 ? "awaiting_human_approval" : "in_review";

      this.ctx.storage.sql.exec(
        `UPDATE work_item_state
         SET status = ?,
             active_lease_actor_id = NULL,
             lease_expires_at = NULL,
             last_builder_actor_id = ?,
             updated_at = ?
         WHERE work_item_id = ?`,
        nextStatus,
        input.actorId,
        nowIso,
        input.workItemId
      );

      return {
        projectId: row.project_id,
        itemKey: row.item_key,
        nextStatus,
        matchedFiles,
      };
    });

    const gateId = txResult.matchedFiles.length > 0 ? generateUlid(nowMs) : null;
    const statements: D1PreparedStatement[] = [
      this.env.DB.prepare(
        `UPDATE work_items
         SET status = ?,
             active_lease_actor_id = NULL,
             lease_expires_at = NULL,
             updated_at = ?
         WHERE id = ?`
      ).bind(txResult.nextStatus, nowIso, input.workItemId),
    ];

    if (input.pullRequest) {
      const prId = generateUlid(nowMs);
      statements.push(
        this.env.DB.prepare(
          `INSERT INTO pull_request_links (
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
            last_synced_at = excluded.last_synced_at`
        ).bind(
          prId,
          input.workItemId,
          input.pullRequest.repoId,
          input.pullRequest.prNumber,
          input.pullRequest.prUrl,
          input.pullRequest.branchName,
          input.pullRequest.headSha,
          input.pullRequest.ciStatus ?? "pending",
          verificationR2Key,
          nowIso
        )
      );
    }

    if (gateId) {
      statements.push(
        this.env.DB.prepare(
          `INSERT INTO approval_gates (
            id, work_item_id, gate_type, reason, requested_by, status,
            decided_by, decision_note, created_at, decided_at
          ) VALUES (?, ?, 'trust_boundary', ?, ?, 'pending', NULL, NULL, ?, NULL)`
        ).bind(
          gateId,
          input.workItemId,
          `Files matched trust boundary globs: ${txResult.matchedFiles.join(", ")}`,
          input.actorId,
          nowIso
        )
      );
    }

    await this.enqueueD1Sync(() => this.env.DB.batch(statements));
    await this.rescheduleAlarm();

    this.broadcast({
      kind: "review_submitted",
      projectId: txResult.projectId,
      workItemId: input.workItemId,
      status: txResult.nextStatus,
      gateId: gateId ?? undefined,
      timestamp: nowIso,
    });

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
    }

    return {
      status: txResult.nextStatus,
      approvalGateId: gateId,
      matchedTrustBoundaryFiles: txResult.matchedFiles,
      verificationR2Key,
    };
  }

  async recordReviewFinding(input: RecordReviewFindingInput): Promise<{
    finding: ReviewFinding;
    status: WorkItemStatus;
    fixRoundsUsed: number;
  }> {
    const effectiveRole = await this.resolveActorRole(input.actorId, input.actorRole);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const findingId = generateUlid(nowMs);

    const txResult = this.ctx.storage.transactionSync(() => {
      const row = this.getWorkItemRowSync(input.workItemId);

      if (
        effectiveRole !== "human" &&
        (row.last_builder_actor_id === input.actorId ||
          row.active_lease_actor_id === input.actorId)
      ) {
        throw new DomainError(
          "ACTOR_SEPARATION_VIOLATION",
          "Non-human actor cannot review a work item it built"
        );
      }

      if (input.verdict === "comment") {
        if (row.status === "done" || row.status === "canceled") {
          throw new DomainError(
            "INVALID_TRANSITION",
            `Cannot record review comment when work item is '${row.status}'`
          );
        }
      } else if (row.status !== "in_review" && row.status !== "awaiting_human_approval") {
        throw new DomainError(
          "INVALID_TRANSITION",
          `Cannot record review verdict '${input.verdict}' when work item is '${row.status}'`
        );
      }

      const budget = parseBudget(row.budget_json);
      let nextFixRounds = row.fix_rounds_used;
      let nextStatus = row.status;

      if (input.verdict === "changes_requested") {
        nextFixRounds += 1;
        nextStatus =
          nextFixRounds >= budget.maxFixRounds ? "quarantined" : "changes_requested";
      }

      this.ctx.storage.sql.exec(
        `UPDATE work_item_state
         SET status = ?,
             fix_rounds_used = ?,
             updated_at = ?
         WHERE work_item_id = ?`,
        nextStatus,
        nextFixRounds,
        nowIso,
        input.workItemId
      );

      return {
        projectId: row.project_id,
        itemKey: row.item_key,
        fromStatus: row.status,
        nextStatus,
        nextFixRounds,
      };
    });

    const statements: D1PreparedStatement[] = [
      this.env.DB.prepare(
        `INSERT INTO review_findings (
          id, work_item_id, actor_id, verdict, file_path, line_number,
          severity, body, is_resolved, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
      ).bind(
        findingId,
        input.workItemId,
        input.actorId,
        input.verdict,
        input.filePath ?? null,
        input.lineNumber ?? null,
        input.severity,
        input.body,
        nowIso
      ),
      this.env.DB.prepare(
        `UPDATE work_items
         SET status = ?,
             fix_rounds_used = ?,
             updated_at = ?
         WHERE id = ?`
      ).bind(txResult.nextStatus, txResult.nextFixRounds, nowIso, input.workItemId),
    ];

    if (
      txResult.fromStatus === "awaiting_human_approval" &&
      (txResult.nextStatus === "changes_requested" || txResult.nextStatus === "quarantined")
    ) {
      statements.push(
        this.supersedePendingGatesStatement(
          input.workItemId,
          input.actorId,
          `Superseded by review verdict '${txResult.nextStatus}'`,
          nowIso
        )
      );
    }

    await this.enqueueD1Sync(() => this.env.DB.batch(statements));

    this.broadcast({
      kind: "review_finding_recorded",
      projectId: txResult.projectId,
      workItemId: input.workItemId,
      findingId,
      verdict: input.verdict,
      status: txResult.nextStatus,
      timestamp: nowIso,
    });

    if (txResult.nextStatus === "quarantined") {
      this.scheduleAlertWebhook({
        event: "work_item_quarantined",
        projectId: txResult.projectId,
        workItemId: input.workItemId,
        itemKey: txResult.itemKey,
        reason: `fix_rounds_used (${txResult.nextFixRounds}) reached max_fix_rounds`,
        timestamp: nowIso,
      });
    }

    return {
      finding: {
        id: findingId,
        workItemId: input.workItemId,
        actorId: input.actorId,
        verdict: input.verdict,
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

  async requestHumanApproval(input: RequestHumanApprovalInput): Promise<{
    gate: ApprovalGateRecord;
    status: WorkItemStatus;
  }> {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const gateId = generateUlid(nowMs);

    const txResult = this.ctx.storage.transactionSync(() => {
      const row = this.getWorkItemRowSync(input.workItemId);
      if (
        row.status !== "leased" &&
        row.status !== "in_progress" &&
        row.status !== "in_review"
      ) {
        throw new DomainError(
          "INVALID_TRANSITION",
          `Cannot request approval when work item is '${row.status}'`
        );
      }

      if (row.status === "leased" || row.status === "in_progress") {
        this.assertActiveLeaseSync(row, input.actorId, input.fencingToken, nowMs);
      }

      this.ctx.storage.sql.exec(
        `UPDATE work_item_state
         SET status = 'awaiting_human_approval',
             active_lease_actor_id = NULL,
             lease_expires_at = NULL,
             updated_at = ?
         WHERE work_item_id = ?`,
        nowIso,
        input.workItemId
      );

      return {
        projectId: row.project_id,
        itemKey: row.item_key,
      };
    });

    await this.enqueueD1Sync(() =>
      this.env.DB.batch([
        this.env.DB.prepare(
          `INSERT INTO approval_gates (
            id, work_item_id, gate_type, reason, requested_by, status,
            decided_by, decision_note, created_at, decided_at
          ) VALUES (?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, NULL)`
        ).bind(
          gateId,
          input.workItemId,
          input.gateType,
          input.reason,
          input.actorId,
          nowIso
        ),
        this.env.DB.prepare(
          `UPDATE work_items
           SET status = 'awaiting_human_approval',
               active_lease_actor_id = NULL,
               lease_expires_at = NULL,
               updated_at = ?
           WHERE id = ?`
        ).bind(nowIso, input.workItemId),
      ])
    );

    await this.rescheduleAlarm();

    this.broadcast({
      kind: "approval_requested",
      projectId: txResult.projectId,
      workItemId: input.workItemId,
      gateId,
      gateType: input.gateType,
      timestamp: nowIso,
    });

    this.scheduleAlertWebhook({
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

  async decideApprovalGate(input: DecideApprovalGateInput): Promise<{
    gate: ApprovalGateRecord;
    status: WorkItemStatus;
  }> {
    const effectiveRole = await this.resolveActorRole(input.actorId, input.actorRole);
    if (effectiveRole !== "human") {
      throw new DomainError("FORBIDDEN", "Only human actors can decide approval gates");
    }

    return this.enqueueGateDecision(async () => {
      const rawGate = await this.env.DB.prepare(
        "SELECT * FROM approval_gates WHERE id = ? LIMIT 1"
      )
        .bind(input.gateId)
        .first();

      if (!rawGate) {
        throw new DomainError("NOT_FOUND", `Approval gate '${input.gateId}' not found`);
      }

      const gateRow = GateLookupSchema.parse(rawGate);
      if (gateRow.status !== "pending") {
        throw new DomainError(
          "CONFLICT",
          `Approval gate '${input.gateId}' is already '${gateRow.status}'`
        );
      }

      const nowIso = new Date().toISOString();
      const updateRes = await this.env.DB.prepare(
        `UPDATE approval_gates
         SET status = ?, decided_by = ?, decision_note = ?, decided_at = ?
         WHERE id = ? AND status = 'pending'`
      )
        .bind(
          input.decision,
          input.actorId,
          input.decisionNote ?? null,
          nowIso,
          input.gateId
        )
        .run();

      if ((updateRes.meta.changes ?? 0) !== 1) {
        throw new DomainError("CONFLICT", "Approval gate was decided concurrently");
      }

      const pendingRow = await this.env.DB.prepare(
        "SELECT COUNT(*) AS cnt FROM approval_gates WHERE work_item_id = ? AND status = 'pending'"
      )
        .bind(gateRow.work_item_id)
        .first();
      const pendingCount = pendingRow ? CountRowSchema.parse(pendingRow).cnt : 0;

      const txResult = this.ctx.storage.transactionSync(() => {
        const row = this.getWorkItemRowSync(gateRow.work_item_id);
        let nextStatus = row.status;

        if (input.decision === "rejected") {
          if (row.status === "awaiting_human_approval") {
            nextStatus = "changes_requested";
          }
        } else if (pendingCount === 0 && row.status === "awaiting_human_approval") {
          nextStatus = "in_review";
        }

        const changed = nextStatus !== row.status;
        if (changed) {
          this.ctx.storage.sql.exec(
            "UPDATE work_item_state SET status = ?, updated_at = ? WHERE work_item_id = ?",
            nextStatus,
            nowIso,
            gateRow.work_item_id
          );
        }

        return {
          projectId: row.project_id,
          nextStatus,
          changed,
        };
      });

      if (txResult.changed) {
        await this.enqueueD1Sync(() =>
          this.env.DB.prepare(
            "UPDATE work_items SET status = ?, updated_at = ? WHERE id = ?"
          )
            .bind(txResult.nextStatus, nowIso, gateRow.work_item_id)
            .run()
        );
      }

      this.broadcast({
        kind: "approval_decided",
        projectId: txResult.projectId,
        workItemId: gateRow.work_item_id,
        gateId: input.gateId,
        decision: input.decision,
        status: txResult.nextStatus,
        timestamp: nowIso,
      });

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
        status: txResult.nextStatus,
      };
    });
  }

  async declareBlocker(input: DeclareBlockerInput): Promise<{ status: WorkItemStatus }> {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const txResult = this.ctx.storage.transactionSync(() => {
      const row = this.getWorkItemRowSync(input.workItemId);
      if (row.status !== "leased" && row.status !== "in_progress") {
        throw new DomainError(
          "INVALID_TRANSITION",
          `Cannot declare blocker when work item is '${row.status}'`
        );
      }
      this.assertActiveLeaseSync(row, input.actorId, input.fencingToken, nowMs);

      this.ctx.storage.sql.exec(
        `UPDATE work_item_state
         SET status = 'blocked',
             active_lease_actor_id = NULL,
             lease_expires_at = NULL,
             updated_at = ?
         WHERE work_item_id = ?`,
        nowIso,
        input.workItemId
      );

      return {
        projectId: row.project_id,
        fromStatus: row.status,
      };
    });

    await this.enqueueD1Sync(() =>
      this.env.DB.prepare(
        `UPDATE work_items
         SET status = 'blocked',
             active_lease_actor_id = NULL,
             lease_expires_at = NULL,
             updated_at = ?
         WHERE id = ?`
      )
        .bind(nowIso, input.workItemId)
        .run()
    );

    await this.rescheduleAlarm();

    this.broadcast({
      kind: "work_item_transitioned",
      projectId: txResult.projectId,
      workItemId: input.workItemId,
      fromStatus: txResult.fromStatus,
      toStatus: "blocked",
      reason: input.reason,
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
    const overrideEntries = input.budgetOverride
      ? Object.entries(input.budgetOverride).filter(([, value]) => value !== undefined)
      : [];
    const hasBudgetOverride = overrideEntries.length > 0;

    const txResult = this.ctx.storage.transactionSync(() => {
      const row = this.getWorkItemRowSync(input.workItemId);
      if (row.status !== "quarantined") {
        throw new DomainError(
          "INVALID_TRANSITION",
          `Work item '${input.workItemId}' is in status '${row.status}', not 'quarantined'`
        );
      }

      const currentBudget = parseBudget(row.budget_json);
      const nextBudget: WorkItemBudget = hasBudgetOverride
        ? {
            ...currentBudget,
            ...input.budgetOverride,
          }
        : currentBudget;

      let nextAttempts = hasBudgetOverride ? row.attempts_used : 0;
      let nextFixRounds = hasBudgetOverride ? row.fix_rounds_used : 0;
      let nextTurns = hasBudgetOverride ? row.turns_used : 0;
      let nextCost = hasBudgetOverride ? row.cost_usd_used : 0;

      if (hasBudgetOverride) {
        const breach = checkBudgetBreach(
          {
            attemptsUsed: nextAttempts,
            fixRoundsUsed: nextFixRounds,
            turnsUsed: nextTurns,
            costUsdUsed: nextCost,
          },
          nextBudget
        );
        if (breach.breached) {
          if (nextAttempts >= nextBudget.maxAttempts && input.budgetOverride?.maxAttempts === undefined) {
            nextAttempts = 0;
          }
          if (nextFixRounds >= nextBudget.maxFixRounds && input.budgetOverride?.maxFixRounds === undefined) {
            nextFixRounds = 0;
          }
          if (nextTurns > nextBudget.maxAgentTurns && input.budgetOverride?.maxAgentTurns === undefined) {
            nextTurns = 0;
          }
          if (nextCost > nextBudget.maxCostUsd && input.budgetOverride?.maxCostUsd === undefined) {
            nextCost = 0;
          }
          const recheck = checkBudgetBreach(
            {
              attemptsUsed: nextAttempts,
              fixRoundsUsed: nextFixRounds,
              turnsUsed: nextTurns,
              costUsdUsed: nextCost,
            },
            nextBudget
          );
          if (recheck.breached) {
            throw new DomainError("BUDGET_EXCEEDED", recheck.reasons.join("; "));
          }
        }
      }

      this.ctx.storage.sql.exec(
        `UPDATE work_item_state
         SET status = 'ready',
             budget_json = ?,
             attempts_used = ?,
             fix_rounds_used = ?,
             turns_used = ?,
             cost_usd_used = ?,
             active_lease_actor_id = NULL,
             lease_expires_at = NULL,
             updated_at = ?
         WHERE work_item_id = ?`,
        JSON.stringify(nextBudget),
        nextAttempts,
        nextFixRounds,
        nextTurns,
        nextCost,
        nowIso,
        input.workItemId
      );

      return {
        projectId: row.project_id,
        itemKey: row.item_key,
        nextBudget,
        nextAttempts,
        nextFixRounds,
        nextTurns,
        nextCost,
      };
    });

    await this.enqueueD1Sync(() =>
      this.env.DB.batch([
        this.env.DB.prepare(
          `UPDATE work_items
           SET status = 'ready',
               budget_json = ?,
               attempts_used = ?,
               fix_rounds_used = ?,
               turns_used = ?,
               cost_usd_used = ?,
               active_lease_actor_id = NULL,
               lease_expires_at = NULL,
               updated_at = ?
           WHERE id = ?`
        ).bind(
          JSON.stringify(txResult.nextBudget),
          txResult.nextAttempts,
          txResult.nextFixRounds,
          txResult.nextTurns,
          txResult.nextCost,
          nowIso,
          input.workItemId
        ),
        this.supersedePendingGatesStatement(
          input.workItemId,
          input.actorId,
          "Superseded by quarantine reset",
          nowIso
        ),
      ])
    );

    this.broadcast({
      kind: "quarantine_reset",
      projectId: txResult.projectId,
      workItemId: input.workItemId,
      actorId: input.actorId,
      timestamp: nowIso,
    });

    this.scheduleReadyWebhook({
      event: "work_item_ready",
      projectId: txResult.projectId,
      workItemId: input.workItemId,
      itemKey: txResult.itemKey,
      timestamp: nowIso,
    });

    return {
      status: "ready",
      budget: txResult.nextBudget,
    };
  }

  async markMergedAndUnlock(input: MarkMergedInput): Promise<{
    status: WorkItemStatus;
    unlockedWorkItemIds: string[];
  }> {
    const txResult = this.ctx.storage.transactionSync(() => {
      const row = this.getWorkItemRowSync(input.workItemId);
      const fromStatus = row.status;

      this.ctx.storage.sql.exec(
        `UPDATE work_item_state
         SET status = 'done',
             active_lease_actor_id = NULL,
             lease_expires_at = NULL,
             updated_at = ?
         WHERE work_item_id = ?`,
        input.mergedAt,
        input.workItemId
      );

      const dependentRows = this.ctx.storage.sql
        .exec("SELECT blocked_id FROM dag_edges WHERE blocker_id = ?", input.workItemId)
        .toArray();

      const unlockedWorkItemIds: string[] = [];
      for (const rawDep of dependentRows) {
        const { blocked_id: candidateId } = BlockedIdRowSchema.parse(rawDep);
        const candidate = this.getWorkItemRowSync(candidateId);
        if (candidate.status !== "blocked") {
          continue;
        }

        const unfinished = this.ctx.storage.sql
          .exec(
            `SELECT w.work_item_id
             FROM dag_edges d
             JOIN work_item_state w ON w.work_item_id = d.blocker_id
             WHERE d.blocked_id = ? AND w.status != 'done'
             LIMIT 1`,
            candidateId
          )
          .toArray();

        if (unfinished.length === 0) {
          this.ctx.storage.sql.exec(
            "UPDATE work_item_state SET status = 'ready', updated_at = ? WHERE work_item_id = ?",
            input.mergedAt,
            candidateId
          );
          unlockedWorkItemIds.push(candidateId);
        }
      }

      return {
        projectId: row.project_id,
        fromStatus,
        unlockedWorkItemIds,
      };
    });

    const statements: D1PreparedStatement[] = [
      this.env.DB.prepare(
        `UPDATE work_items
         SET status = 'done',
             active_lease_actor_id = NULL,
             lease_expires_at = NULL,
             updated_at = ?
         WHERE id = ?`
      ).bind(input.mergedAt, input.workItemId),
      this.env.DB.prepare(
        `UPDATE pull_request_links
         SET pr_state = 'merged',
             last_synced_at = ?
         WHERE work_item_id = ? AND pr_number = ?`
      ).bind(input.mergedAt, input.workItemId, input.prNumber),
    ];

    for (const unlockedId of txResult.unlockedWorkItemIds) {
      statements.push(
        this.env.DB.prepare(
          "UPDATE work_items SET status = 'ready', updated_at = ? WHERE id = ?"
        ).bind(input.mergedAt, unlockedId)
      );
    }

    await this.enqueueD1Sync(() => this.env.DB.batch(statements));
    await this.rescheduleAlarm();

    if (txResult.fromStatus !== "done") {
      this.broadcast({
        kind: "work_item_transitioned",
        projectId: txResult.projectId,
        workItemId: input.workItemId,
        fromStatus: txResult.fromStatus,
        toStatus: "done",
        reason: `PR #${input.prNumber} merged`,
        timestamp: input.mergedAt,
      });
    }

    if (txResult.unlockedWorkItemIds.length > 0) {
      this.broadcast({
        kind: "items_unlocked",
        projectId: txResult.projectId,
        triggerWorkItemId: input.workItemId,
        unlockedWorkItemIds: txResult.unlockedWorkItemIds,
        timestamp: input.mergedAt,
      });
      this.scheduleReadyWebhook({
        event: "work_items_unlocked",
        projectId: txResult.projectId,
        workItemIds: txResult.unlockedWorkItemIds,
        timestamp: input.mergedAt,
      });
    }

    return {
      status: "done",
      unlockedWorkItemIds: txResult.unlockedWorkItemIds,
    };
  }

  async transitionFromWebhook(
    input: TransitionFromWebhookInput
  ): Promise<{ status: WorkItemStatus }> {
    const nowIso = new Date().toISOString();

    const txResult = this.ctx.storage.transactionSync(() => {
      const row = this.getWorkItemRowSync(input.workItemId);
      const budget = parseBudget(row.budget_json);
      let nextFixRounds = row.fix_rounds_used;

      if (input.incrementFixRound) {
        nextFixRounds += 1;
      }

      let targetStatus = input.toStatus;
      if (input.incrementFixRound && nextFixRounds >= budget.maxFixRounds) {
        targetStatus = "quarantined";
      }

      if (row.status !== targetStatus && !canTransition(row.status, targetStatus)) {
        throw new DomainError(
          "INVALID_TRANSITION",
          `Transition from '${row.status}' to '${targetStatus}' is not allowed`
        );
      }

      this.ctx.storage.sql.exec(
        `UPDATE work_item_state
         SET status = ?,
             fix_rounds_used = ?,
             active_lease_actor_id = NULL,
             lease_expires_at = NULL,
             updated_at = ?
         WHERE work_item_id = ?`,
        targetStatus,
        nextFixRounds,
        nowIso,
        input.workItemId
      );

      return {
        projectId: row.project_id,
        itemKey: row.item_key,
        fromStatus: row.status,
        targetStatus,
        nextFixRounds,
      };
    });

    const statements: D1PreparedStatement[] = [
      this.env.DB.prepare(
        `UPDATE work_items
         SET status = ?,
             fix_rounds_used = ?,
             active_lease_actor_id = NULL,
             lease_expires_at = NULL,
             updated_at = ?
         WHERE id = ?`
      ).bind(txResult.targetStatus, txResult.nextFixRounds, nowIso, input.workItemId),
    ];

    if (
      txResult.fromStatus === "awaiting_human_approval" &&
      (txResult.targetStatus === "changes_requested" ||
        txResult.targetStatus === "quarantined" ||
        txResult.targetStatus === "ready")
    ) {
      statements.push(
        this.supersedePendingGatesStatement(
          input.workItemId,
          "system",
          `Superseded by webhook transition to '${txResult.targetStatus}'`,
          nowIso
        )
      );
    }

    await this.enqueueD1Sync(() => this.env.DB.batch(statements));
    await this.rescheduleAlarm();

    if (txResult.fromStatus !== txResult.targetStatus) {
      this.broadcast({
        kind: "work_item_transitioned",
        projectId: txResult.projectId,
        workItemId: input.workItemId,
        fromStatus: txResult.fromStatus,
        toStatus: txResult.targetStatus,
        reason: input.reason,
        timestamp: nowIso,
      });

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
    }

    if (txResult.targetStatus === "quarantined") {
      this.scheduleAlertWebhook({
        event: "work_item_quarantined",
        projectId: txResult.projectId,
        workItemId: input.workItemId,
        itemKey: txResult.itemKey,
        reason: input.reason,
        timestamp: nowIso,
      });
    }

    return { status: txResult.targetStatus };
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

    const expiredUpdates = this.ctx.storage.transactionSync(() => {
      const rows = this.ctx.storage.sql
        .exec(
          "SELECT * FROM work_item_state WHERE lease_expires_at IS NOT NULL AND lease_expires_at <= ? AND status IN ('leased', 'in_progress')",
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
        const budget = parseBudget(row.budget_json);
        const nextAttempts = row.attempts_used + 1;
        const nextStatus: WorkItemStatus =
          nextAttempts >= budget.maxAttempts ? "quarantined" : "ready";

        this.ctx.storage.sql.exec(
          `UPDATE work_item_state
           SET status = ?,
               attempts_used = ?,
               active_lease_actor_id = NULL,
               lease_expires_at = NULL,
               updated_at = ?
           WHERE work_item_id = ?`,
          nextStatus,
          nextAttempts,
          nowIso,
          row.work_item_id
        );

        updates.push({
          workItemId: row.work_item_id,
          projectId: row.project_id,
          itemKey: row.item_key,
          fencingToken: row.active_fencing_token,
          nextAttempts,
          nextStatus,
        });
      }

      return updates;
    });

    if (expiredUpdates.length > 0) {
      const statements = expiredUpdates.map((item) =>
        this.env.DB.prepare(
          `UPDATE work_items
           SET status = ?,
               attempts_used = ?,
               active_lease_actor_id = NULL,
               lease_expires_at = NULL,
               updated_at = ?
           WHERE id = ?`
        ).bind(item.nextStatus, item.nextAttempts, nowIso, item.workItemId)
      );
      await this.enqueueD1Sync(() => this.env.DB.batch(statements));

      for (const item of expiredUpdates) {
        this.broadcast({
          kind: "lease_expired",
          projectId: item.projectId,
          workItemId: item.workItemId,
          fencingToken: item.fencingToken,
          toStatus: item.nextStatus,
          attemptsUsed: item.nextAttempts,
          timestamp: nowIso,
        });

        if (item.nextStatus === "quarantined") {
          this.scheduleAlertWebhook({
            event: "work_item_quarantined",
            projectId: item.projectId,
            workItemId: item.workItemId,
            itemKey: item.itemKey,
            reason: `Lease expired and attempts_used (${item.nextAttempts}) reached max_attempts`,
            timestamp: nowIso,
          });
        } else {
          this.scheduleReadyWebhook({
            event: "work_item_ready",
            projectId: item.projectId,
            workItemId: item.workItemId,
            itemKey: item.itemKey,
            timestamp: nowIso,
          });
        }
      }
    }

    await this.rescheduleAlarm();
  }
}
