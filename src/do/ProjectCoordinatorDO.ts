import { DurableObject } from "cloudflare:workers";
import { createActor, type Actor } from "xstate";
import { restoreActor } from "xstate/persist";
import { z } from "zod";
import { wouldCreateCycle, type DagEdge } from "../domain/dag";
import { formatBoardEventLine } from "../domain/event-lines";
import { getTrustBoundaryMatches } from "../domain/glob";
import {
  ActorRoleSchema,
  DEFAULT_WORK_ITEM_BUDGET,
  ExternalWaitInfoSchema,
  ProjectEventRowSchema,
  ReviewGateVerdictSchema,
  StringArraySchema,
  UsageEventSourceSchema,
  UsageReportInputSchema,
  WorkItemBudgetSchema,
  WorkItemStatusSchema,
  WorkItemTypeSchema,
} from "../domain/schemas";
import {
  createSnapshotFromWorkItem,
  explainTransitionRejection,
  getWorkItemStatus,
  isSpecComplete,
  reconcilePersistedSnapshot,
  workItemMachine,
  type WorkItemEmittedEvent,
  type WorkItemMachineEvent,
  type WorkItemSnapshot,
} from "../domain/state-machine";
import type {
  ActorRole,
  AgentCheckpoint,
  ApprovalGateRecord,
  BoardEvent,
  CostSource,
  ExternalWaitInfo,
  GateType,
  ProjectEventRecord,
  ReviewFinding,
  ReviewGateVerdict,
  ReviewSeverity,
  ReviewVerdict,
  ReviewVerdictRecord,
  UsageEventSource,
  UsageReportResponse,
  VerificationPacket,
  WorkItemBudget,
  WorkItemRecord,
  WorkItemStatus,
  WorkItemType,
} from "../domain/types";
import {
  DEFAULT_REVIEW_FOCUS,
  DEFAULT_REVIEW_LEASE_TTL_SECONDS,
  DEFAULT_REVIEW_MAX_ERROR_RETRIES,
  WORKER_HEARTBEAT_INTERVAL_MS,
  WORKER_HEARTBEAT_TIMEOUT_MS,
  WORKER_LOG_MAX_DETAILS_JSON_LENGTH,
  WORKER_LOG_MAX_MESSAGE_LENGTH,
  WORKER_LOG_RETENTION_PER_CLIENT,
  WORKER_LOG_RETENTION_PER_PROJECT,
  WorkerActiveJobSchema,
  WorkerAgentRuntimeSchema,
  WorkerClientRoleSchema,
  WorkerClientStatusSchema,
  WorkerClientToServerMessageSchema,
  WorkerHandshakeParamsSchema,
  WorkerLogKindSchema,
  WorkerLogLevelSchema,
  WorkerLogStreamSchema,
  type ClaimReviewResponse,
  type ReleaseReviewResponse,
  type RenewReviewResponse,
  type ReviewTasksResponse,
  type WorkerActiveJob,
  type WorkerClientRecord,
  type WorkerClientRole,
  type WorkerClientsResponse,
  type WorkerLogEntry,
  type WorkerLogInput,
  type WorkerLogKind,
  type WorkerLogLevel,
  type WorkerLogsAppendedEvent,
  type WorkerLogsResponse,
  type WorkerLogStream,
  type WorkerBacklogTicket,
  type WorkerReadyTicket,
  type WorkerReviewTicket,
  type WorkerServerToClientMessage,
} from "../domain/worker-protocol";
import { generateUlid } from "../domain/ulid";
import { DomainError } from "../lib/errors";
import { parseJsonWithSchema } from "../lib/json";
import { logError, logWarn } from "../lib/logger";
import { dispatchOptionalWebhook } from "../services/alerts";
import {
  putImmutableJsonArtifact,
  putImmutableJsonStringArtifact,
} from "../services/artifacts";
import {
  listBacklogTasks,
  listCandidateReviewItems,
  listReadyTasks,
  mapWorkItemRow,
} from "../services/work-items";

const ALARM_COALESCE_WINDOW_MS = 5_000;
const DEFAULT_SPECIFYING_LEASE_TTL_SECONDS = 900;
const WORKER_LOG_PRUNE_EVERY = 50;
const RETENTION_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const DISCONNECTED_WORKER_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const WEBHOOK_DELIVERY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const DEVICE_ENROLLMENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const LAST_RETENTION_SWEEP_AT_KEY = "last_retention_sweep_at";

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
  lane: z.string().nullable().optional(),
  is_brief: z.number().optional(),
  external_wait_json: z.string().nullable().optional(),
  last_blocked_review_sha: z.string().nullable().optional(),
  snapshot_json: z.string().nullable().optional(),
  created_at: z.string(),
  updated_at: z.string(),
});

type DoWorkItemRow = z.infer<typeof DoWorkItemRowSchema>;
type WorkItemActor = Actor<typeof workItemMachine>;

const DoUsageEventIdRowSchema = z.object({
  id: z.string(),
});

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

const MinHeartbeatRowSchema = z.object({
  next_heartbeat_ms: z.number().nullable(),
});

const MinOutboxRetryRowSchema = z.object({
  next_retry_at_ms: z.number().nullable(),
});

const D1OutboxParamSchema = z.union([z.string(), z.number(), z.null()]);

const D1OutboxStatementSchema = z.object({
  sql: z.string(),
  params: z.array(D1OutboxParamSchema),
});

const D1OutboxStatementsSchema = z.array(D1OutboxStatementSchema);

const D1OutboxRowSchema = z.object({
  id: z.number().int(),
  work_item_id: z.string().nullable(),
  statements_json: z.string(),
  broadcast_json: z.string().nullable(),
  attempts: z.number().int(),
  next_retry_at_ms: z.number(),
  last_error: z.string().nullable(),
  created_at: z.string(),
});

type D1OutboxStatement = z.infer<typeof D1OutboxStatementSchema>;

function computeD1OutboxBackoffMs(attempts: number): number {
  return Math.min(300_000, 1000 * 2 ** Math.min(Math.max(0, attempts - 1), 9));
}

function formatOutboxError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 500);
}

const DoWorkerClientRowSchema = z.object({
  client_id: z.string(),
  project_id: z.string(),
  actor_id: z.string(),
  actor_display_name: z.string(),
  client_name: z.string(),
  hostname: z.string(),
  lane: z.string().nullable(),
  runtime: WorkerAgentRuntimeSchema,
  max_concurrency: z.number().int(),
  role: WorkerClientRoleSchema.default("builder"),
  review_focus: z.string().nullable().default(null),
  is_advisory: z.number().int().default(0),
  status: WorkerClientStatusSchema,
  active_jobs_json: z.string(),
  completed_count: z.number().int(),
  failed_count: z.number().int(),
  version: z.string().nullable(),
  connected_at: z.string(),
  last_heartbeat_at: z.string(),
  last_heartbeat_ms: z.number(),
  disconnected_at: z.string().nullable(),
  last_event: z.string().nullable().optional(),
  last_event_level: WorkerLogLevelSchema.nullable().optional(),
  last_event_message: z.string().nullable().optional(),
  last_event_at: z.string().nullable().optional(),
});

const DoWorkerLogRowSchema = z.object({
  id: z.number().int(),
  project_id: z.string(),
  client_id: z.string(),
  client_name: z.string(),
  actor_id: z.string(),
  kind: WorkerLogKindSchema,
  level: WorkerLogLevelSchema,
  stream: WorkerLogStreamSchema,
  event: z.string(),
  message: z.string(),
  work_item_id: z.string().nullable(),
  item_key: z.string().nullable(),
  run_id: z.string().nullable(),
  details_json: z.string().nullable(),
  timestamp: z.string(),
});

const LastInsertRowIdSchema = z.object({
  id: z.number().int(),
});

const MaxLogIdRowSchema = z.object({
  max_id: z.number().int().nullable(),
});

const DetailsRecordSchema = z.record(z.string(), z.unknown());

const WorkerClientIdRowSchema = z.object({
  client_id: z.string(),
});

const ProjectIdRowSchema = z.object({
  project_id: z.string(),
});

const DoWorkerDispatchStateRowSchema = z.object({
  project_id: z.string(),
  paused: z.number().int(),
  paused_at: z.string().nullable(),
  paused_by: z.string().nullable(),
  paused_reason: z.string().nullable(),
  updated_at: z.string(),
});

const PragmaColumnRowSchema = z.object({
  name: z.string(),
});

const ReviewLeaseRowSchema = z.object({
  work_item_id: z.string(),
  focus: z.string(),
  reviewed_sha: z.string(),
  lease_id: z.string(),
  project_id: z.string(),
  actor_id: z.string(),
  expires_at_ms: z.number(),
  created_at: z.string(),
  updated_at: z.string(),
});

const ActiveReviewLeaseKeyRowSchema = z.object({
  work_item_id: z.string(),
  reviewed_sha: z.string(),
});

const ExpiredReviewLeaseRowSchema = z.object({
  work_item_id: z.string(),
  project_id: z.string(),
});

const ReviewVerdictCheckRowSchema = z.object({
  verdict: ReviewGateVerdictSchema,
});

const WsAttachmentSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("viewer"),
  }),
  z.object({
    kind: z.literal("worker"),
    clientId: z.string(),
    projectId: z.string(),
    actorId: z.string(),
    actorDisplayName: z.string(),
    clientName: z.string(),
    hostname: z.string(),
    lane: z.string().nullable(),
    runtime: WorkerAgentRuntimeSchema,
    maxConcurrency: z.number().int(),
    version: z.string().nullable(),
    role: WorkerClientRoleSchema.default("builder"),
    reviewFocus: z.string().nullable().default(null),
    isAdvisory: z.boolean().default(false),
  }),
]);

type WsAttachment = z.infer<typeof WsAttachmentSchema>;

const WorkerActiveJobsArraySchema = z.array(WorkerActiveJobSchema);

function parseWsAttachment(ws: WebSocket): WsAttachment | null {
  try {
    const raw: unknown = ws.deserializeAttachment();
    const parsed = WsAttachmentSchema.safeParse(raw);
    if (!parsed.success) {
      if (raw !== null && raw !== undefined) {
        logWarn("ws_attachment_invalid_schema", {
          issueCount: parsed.error.issues.length,
        });
      }
      return null;
    }
    return parsed.data;
  } catch (error) {
    logWarn("ws_attachment_parse_failed", { error });
    return null;
  }
}

function parseWorkerActiveJobs(rawJson: string, clientId: string): WorkerActiveJob[] {
  try {
    const decoded: unknown = JSON.parse(rawJson);
    const parsed = WorkerActiveJobsArraySchema.safeParse(decoded);
    if (!parsed.success) {
      logWarn("worker_active_jobs_invalid_schema", {
        clientId,
        issueCount: parsed.error.issues.length,
      });
      return [];
    }
    return parsed.data;
  } catch (error) {
    logWarn("worker_active_jobs_parse_failed", { clientId, error });
    return [];
  }
}

function parseDetailsJson(rawJson: string | null, logId: number): Record<string, unknown> | null {
  if (!rawJson) {
    return null;
  }
  try {
    const parsed = DetailsRecordSchema.safeParse(JSON.parse(rawJson));
    if (!parsed.success) {
      logWarn("worker_log_details_invalid_schema", {
        logId,
        issueCount: parsed.error.issues.length,
      });
      return null;
    }
    return parsed.data;
  } catch (error) {
    logWarn("worker_log_details_parse_failed", { logId, error });
    return null;
  }
}

function serializeDetailsJson(details: Record<string, unknown> | null | undefined): {
  details: Record<string, unknown> | null;
  detailsJson: string | null;
} {
  if (!details) {
    return { details: null, detailsJson: null };
  }
  let raw: string;
  try {
    raw = JSON.stringify(details);
  } catch (error) {
    logWarn("worker_log_details_serialize_failed", { error });
    const fallback = { unserializable: true };
    return { details: fallback, detailsJson: JSON.stringify(fallback) };
  }
  if (raw.length <= WORKER_LOG_MAX_DETAILS_JSON_LENGTH) {
    return { details, detailsJson: raw };
  }
  const truncated: Record<string, unknown> = {
    truncated: true,
    preview: raw.slice(0, 500),
  };
  return { details: truncated, detailsJson: JSON.stringify(truncated) };
}

function toWorkerReadyTicket(item: WorkItemRecord): WorkerReadyTicket {
  return {
    workItemId: item.id,
    itemKey: item.itemKey,
    title: item.title,
    type: item.type,
    status: item.status === "changes_requested" ? "changes_requested" : "ready",
    priority: Math.trunc(item.priority),
    lane: item.lane,
    targetRepoId: item.targetRepoId,
    labels: item.labels,
  };
}

function toWorkerBacklogTicket(item: WorkItemRecord): WorkerBacklogTicket {
  return {
    workItemId: item.id,
    itemKey: item.itemKey,
    title: item.title,
    type: item.type,
    status: "backlog",
    priority: Math.trunc(item.priority),
    lane: item.lane,
    targetRepoId: item.targetRepoId,
    labels: item.labels,
  };
}

function compareIsoDesc(a: string | null, b: string | null): number {
  const left = a ?? "";
  const right = b ?? "";
  if (right > left) {
    return 1;
  }
  if (right < left) {
    return -1;
  }
  return 0;
}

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
  status?: "backlog" | "specifying" | "ready";
  priority?: number;
  targetRepoId?: string | null;
  labels?: string[];
  lane?: string | null;
  isBrief?: boolean;
  budget?: Partial<WorkItemBudget>;
  trustBoundaryGlobs?: string[];
  blockerIds?: string[];
  createdBy: string;
}

export interface UpdateWorkItemInput {
  workItemId: string;
  actorId: string;
  actorRole: ActorRole;
  title?: string;
  specMarkdown?: string;
  acceptanceCriteria?: string[];
  priority?: number;
  lane?: string | null;
  labels?: string[];
  isBrief?: boolean;
  status?: WorkItemStatus;
  expectedStatus?: WorkItemStatus;
  leaseTtlSeconds?: number;
}

export interface PauseForExternalInput {
  workItemId: string;
  actorId: string;
  fencingToken: number;
  externalRef: string;
  checkCommand: string;
  remainingWork: string;
  gitHeadSha?: string | null;
}

export interface ResumeFromExternalInput {
  workItemId: string;
  actorId: string;
  outcome?: string;
  reason?: string;
}

export interface SubmitReviewVerdictFindingInput {
  filePath?: string | null;
  lineNumber?: number | null;
  severity?: ReviewSeverity;
  ruleName?: string | null;
  body: string;
}

export interface SubmitReviewVerdictInput {
  workItemId: string;
  actorId: string;
  actorRole?: ActorRole;
  focus?: string;
  isAdvisory?: boolean;
  verdict: ReviewGateVerdict;
  reviewedSha: string;
  baseSha?: string | null;
  frozenDefaultSha?: string | null;
  provider?: string | null;
  model?: string | null;
  summary?: string;
  errorMessage?: string | null;
  findings?: SubmitReviewVerdictFindingInput[];
  reviewLeaseId?: string;
}

export interface RecordProjectEventInput {
  projectId: string;
  lane?: string | null;
  source: string;
  workItemId?: string | null;
  eventType: string;
  eventLine: string;
  payload: Record<string, unknown>;
  timestamp?: string;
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
  actorRole?: ActorRole;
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

export interface RecordUsageInput {
  workItemId: string;
  actorId: string;
  actorRole: ActorRole;
  runId: string;
  runtime: string;
  model?: string | null;
  turnsDelta: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsdDelta: number;
  costSource: CostSource;
  reviewFocus?: string | null;
  source?: UsageEventSource;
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
  reviewLeaseId?: string;
}

export interface RequestHumanApprovalInput {
  workItemId: string;
  actorId: string;
  actorRole?: ActorRole;
  fencingToken?: number;
  gateType: GateType;
  reason: string;
  reviewLeaseId?: string;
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
  return parseJsonWithSchema(budgetJson, WorkItemBudgetSchema, "work_item_state.budget_json");
}

function parseGlobs(globsJson: string): string[] {
  return parseJsonWithSchema(
    globsJson,
    StringArraySchema,
    "work_item_state.trust_boundary_globs_json"
  );
}

function parseExternalWait(
  rawJson: string | null | undefined,
  workItemId: string
): ExternalWaitInfo | null {
  if (!rawJson) {
    return null;
  }
  try {
    const parsed = ExternalWaitInfoSchema.safeParse(JSON.parse(rawJson));
    if (!parsed.success) {
      logWarn("external_wait_invalid_schema", {
        workItemId,
        issueCount: parsed.error.issues.length,
      });
      return null;
    }
    return parsed.data;
  } catch (error) {
    logWarn("external_wait_parse_failed", { workItemId, error });
    return null;
  }
}

export class ProjectCoordinatorDO extends DurableObject<Env> {
  private d1Queue: Promise<void> = Promise.resolve();
  private alarmQueue: Promise<void> = Promise.resolve();
  private gateDecisionQueue: Promise<void> = Promise.resolve();
  private logsSincePrune = 0;
  private pendingLogPruneClients = new Set<string>();
  private pendingLogPruneProjects = new Set<string>();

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
          snapshot_json TEXT,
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

        CREATE TABLE IF NOT EXISTS worker_clients (
          client_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          actor_id TEXT NOT NULL,
          actor_display_name TEXT NOT NULL,
          client_name TEXT NOT NULL,
          hostname TEXT NOT NULL,
          lane TEXT,
          runtime TEXT NOT NULL,
          max_concurrency INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL,
          active_jobs_json TEXT NOT NULL DEFAULT '[]',
          completed_count INTEGER NOT NULL DEFAULT 0,
          failed_count INTEGER NOT NULL DEFAULT 0,
          version TEXT,
          connected_at TEXT NOT NULL,
          last_heartbeat_at TEXT NOT NULL,
          last_heartbeat_ms INTEGER NOT NULL,
          disconnected_at TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_do_worker_clients_project_status
          ON worker_clients(project_id, status);

        CREATE INDEX IF NOT EXISTS idx_do_worker_clients_heartbeat
          ON worker_clients(last_heartbeat_ms)
          WHERE status != 'disconnected';

        CREATE TABLE IF NOT EXISTS worker_dispatch_state (
          project_id TEXT PRIMARY KEY,
          paused INTEGER NOT NULL DEFAULT 0,
          paused_at TEXT,
          paused_by TEXT,
          paused_reason TEXT,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS review_leases (
          work_item_id TEXT NOT NULL,
          focus TEXT NOT NULL,
          reviewed_sha TEXT NOT NULL,
          lease_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          actor_id TEXT NOT NULL,
          expires_at_ms INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (work_item_id, focus, reviewed_sha)
        );

        CREATE INDEX IF NOT EXISTS idx_do_review_leases_expiry
          ON review_leases(expires_at_ms);

        CREATE INDEX IF NOT EXISTS idx_do_review_leases_lease_id
          ON review_leases(lease_id);

        CREATE TABLE IF NOT EXISTS worker_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          project_id TEXT NOT NULL,
          client_id TEXT NOT NULL,
          client_name TEXT NOT NULL,
          actor_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          level TEXT NOT NULL,
          stream TEXT NOT NULL,
          event TEXT NOT NULL,
          message TEXT NOT NULL,
          work_item_id TEXT,
          item_key TEXT,
          run_id TEXT,
          details_json TEXT,
          timestamp TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_do_worker_logs_client_id
          ON worker_logs(client_id, id DESC);

        CREATE INDEX IF NOT EXISTS idx_do_worker_logs_work_item_id
          ON worker_logs(work_item_id, id DESC)
          WHERE work_item_id IS NOT NULL;

        CREATE INDEX IF NOT EXISTS idx_do_worker_logs_kind_level_id
          ON worker_logs(kind, level, id DESC);

        CREATE TABLE IF NOT EXISTS agent_usage_events (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          work_item_id TEXT NOT NULL,
          run_id TEXT NOT NULL,
          actor_id TEXT NOT NULL,
          role TEXT NOT NULL,
          runtime TEXT NOT NULL,
          model TEXT,
          review_focus TEXT,
          turns_delta INTEGER NOT NULL DEFAULT 0,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          cached_tokens INTEGER NOT NULL DEFAULT 0,
          cost_usd_delta REAL NOT NULL DEFAULT 0.0,
          cost_source TEXT NOT NULL,
          source TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE (work_item_id, run_id)
        );

        CREATE INDEX IF NOT EXISTS idx_do_agent_usage_events_work_item
          ON agent_usage_events(work_item_id);

        CREATE TABLE IF NOT EXISTS d1_sync_outbox (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          work_item_id TEXT,
          statements_json TEXT NOT NULL,
          broadcast_json TEXT,
          attempts INTEGER NOT NULL DEFAULT 0,
          next_retry_at_ms INTEGER NOT NULL,
          last_error TEXT,
          created_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_do_d1_sync_outbox_next_retry
          ON d1_sync_outbox(next_retry_at_ms, id);

        CREATE TABLE IF NOT EXISTS approval_gates (
          id TEXT PRIMARY KEY,
          work_item_id TEXT NOT NULL,
          gate_type TEXT NOT NULL,
          reason TEXT NOT NULL,
          requested_by TEXT NOT NULL,
          status TEXT NOT NULL,
          decided_by TEXT,
          decision_note TEXT,
          created_at TEXT NOT NULL,
          decided_at TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_do_approval_gates_work_item_status
          ON approval_gates(work_item_id, status);
      `);

      const tableCols = new Set(
        this.ctx.storage.sql
          .exec("PRAGMA table_info(work_item_state)")
          .toArray()
          .map((col) => PragmaColumnRowSchema.parse(col).name)
      );
      const migrations: Array<[string, string]> = [
        ["lane", "ALTER TABLE work_item_state ADD COLUMN lane TEXT"],
        ["is_brief", "ALTER TABLE work_item_state ADD COLUMN is_brief INTEGER NOT NULL DEFAULT 0"],
        ["external_wait_json", "ALTER TABLE work_item_state ADD COLUMN external_wait_json TEXT"],
        ["last_blocked_review_sha", "ALTER TABLE work_item_state ADD COLUMN last_blocked_review_sha TEXT"],
        ["snapshot_json", "ALTER TABLE work_item_state ADD COLUMN snapshot_json TEXT"],
      ];
      for (const [colName, ddl] of migrations) {
        if (!tableCols.has(colName)) {
          this.ctx.storage.sql.exec(ddl);
        }
      }

      const workerCols = new Set(
        this.ctx.storage.sql
          .exec("PRAGMA table_info(worker_clients)")
          .toArray()
          .map((col) => PragmaColumnRowSchema.parse(col).name)
      );
      const workerMigrations: Array<[string, string]> = [
        ["role", "ALTER TABLE worker_clients ADD COLUMN role TEXT NOT NULL DEFAULT 'builder'"],
        ["review_focus", "ALTER TABLE worker_clients ADD COLUMN review_focus TEXT"],
        ["is_advisory", "ALTER TABLE worker_clients ADD COLUMN is_advisory INTEGER NOT NULL DEFAULT 0"],
        ["last_event", "ALTER TABLE worker_clients ADD COLUMN last_event TEXT"],
        ["last_event_level", "ALTER TABLE worker_clients ADD COLUMN last_event_level TEXT"],
        ["last_event_message", "ALTER TABLE worker_clients ADD COLUMN last_event_message TEXT"],
        ["last_event_at", "ALTER TABLE worker_clients ADD COLUMN last_event_at TEXT"],
      ];
      for (const [colName, ddl] of workerMigrations) {
        if (!workerCols.has(colName)) {
          this.ctx.storage.sql.exec(ddl);
        }
      }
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

  private getWorkItemMetaSync(
    workItemId: string | null | undefined
  ): { itemKey: string | null; lane: string | null } {
    if (!workItemId) {
      return { itemKey: null, lane: null };
    }
    const rows = this.ctx.storage.sql
      .exec(
        "SELECT item_key, lane FROM work_item_state WHERE work_item_id = ? LIMIT 1",
        workItemId
      )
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

  private async executeD1OutboxStatements(statements: D1OutboxStatement[]): Promise<D1Result[]> {
    const first = statements[0];
    if (!first) {
      return [];
    }
    if (statements.length === 1) {
      const res = await this.env.DB.prepare(first.sql)
        .bind(...first.params)
        .run();
      return [res];
    }
    return this.env.DB.batch(
      statements.map((stmt) => this.env.DB.prepare(stmt.sql).bind(...stmt.params))
    );
  }

  private async syncD1Statements(
    statements: D1OutboxStatement[],
    options?: {
      workItemId?: string | null;
      broadcastPayload?: Record<string, unknown> | null;
    }
  ): Promise<{ synced: boolean; outboxId: number | null; results?: D1Result[] }> {
    if (statements.length === 0) {
      return { synced: true, outboxId: null, results: [] };
    }

    const workItemId = options?.workItemId ?? null;
    const broadcastJson =
      options?.broadcastPayload != null ? JSON.stringify(options.broadcastPayload) : null;

    const result = await this.enqueueD1Sync<{
      synced: boolean;
      outboxId: number | null;
      results?: D1Result[];
    }>(async () => {
      const pendingRows = this.ctx.storage.sql
        .exec("SELECT next_retry_at_ms FROM d1_sync_outbox ORDER BY id ASC LIMIT 1")
        .toArray();
      if (pendingRows.length > 0) {
        const nowMs = Date.now();
        const headRetryAtMs = MinOutboxRetryRowSchema.parse(pendingRows[0]).next_retry_at_ms ?? nowMs;
        this.ctx.storage.sql.exec(
          `INSERT INTO d1_sync_outbox (
            work_item_id, statements_json, broadcast_json, attempts,
            next_retry_at_ms, last_error, created_at
          ) VALUES (?, ?, ?, 0, ?, NULL, ?)`,
          workItemId,
          JSON.stringify(statements),
          broadcastJson,
          Math.max(nowMs, headRetryAtMs),
          new Date(nowMs).toISOString()
        );
        const idRow = this.ctx.storage.sql
          .exec("SELECT last_insert_rowid() AS id")
          .one();
        return { synced: false, outboxId: LastInsertRowIdSchema.parse(idRow).id };
      }

      try {
        const results = await this.executeD1OutboxStatements(statements);
        return { synced: true, outboxId: null, results };
      } catch (error) {
        logWarn("d1_sync_queued_outbox", {
          workItemId,
          statementCount: statements.length,
          error,
        });
        const nowMs = Date.now();
        this.ctx.storage.sql.exec(
          `INSERT INTO d1_sync_outbox (
            work_item_id, statements_json, broadcast_json, attempts,
            next_retry_at_ms, last_error, created_at
          ) VALUES (?, ?, ?, 1, ?, ?, ?)`,
          workItemId,
          JSON.stringify(statements),
          broadcastJson,
          nowMs + computeD1OutboxBackoffMs(1),
          formatOutboxError(error),
          new Date(nowMs).toISOString()
        );
        const idRow = this.ctx.storage.sql
          .exec("SELECT last_insert_rowid() AS id")
          .one();
        return { synced: false, outboxId: LastInsertRowIdSchema.parse(idRow).id };
      }
    });

    if (!result.synced) {
      await this.rescheduleAlarm();
    }
    return result;
  }

  private async flushD1SyncOutbox(nowMs: number): Promise<void> {
    await this.enqueueD1Sync(async () => {
      const rows = this.ctx.storage.sql
        .exec("SELECT * FROM d1_sync_outbox ORDER BY id ASC LIMIT 100")
        .toArray();

      for (const rawRow of rows) {
        const row = D1OutboxRowSchema.parse(rawRow);
        if (row.next_retry_at_ms > nowMs) {
          break;
        }
        const statements = parseJsonWithSchema(
          row.statements_json,
          D1OutboxStatementsSchema,
          "d1_sync_outbox.statements_json"
        );
        try {
          await this.executeD1OutboxStatements(statements);
          this.ctx.storage.sql.exec("DELETE FROM d1_sync_outbox WHERE id = ?", row.id);
          if (row.broadcast_json) {
            const payload = parseJsonWithSchema(
              row.broadcast_json,
              DetailsRecordSchema,
              "d1_sync_outbox.broadcast_json"
            );
            this.broadcast(payload);
          }
        } catch (error) {
          const nextAttempts = row.attempts + 1;
          const nextRetryAtMs = Date.now() + computeD1OutboxBackoffMs(nextAttempts);
          logWarn("d1_outbox_flush_failed", {
            outboxId: row.id,
            workItemId: row.work_item_id,
            attempts: nextAttempts,
            nextRetryAtMs,
            error,
          });
          this.ctx.storage.sql.exec(
            `UPDATE d1_sync_outbox
             SET attempts = ?, next_retry_at_ms = ?, last_error = ?
             WHERE id = ?`,
            nextAttempts,
            nextRetryAtMs,
            formatOutboxError(error),
            row.id
          );
          break;
        }
      }
    });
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

  private hydrateActorFromRow(row: DoWorkItemRow): {
    actor: WorkItemActor;
    emitted: WorkItemEmittedEvent[];
  } {
    const externalWait = parseExternalWait(row.external_wait_json, row.work_item_id);
    const snapshot =
      row.snapshot_json && row.snapshot_json.length > 0
        ? reconcilePersistedSnapshot(row.snapshot_json, {
            leaseExpiresAt: row.lease_expires_at,
            activeLeaseActorId: row.active_lease_actor_id,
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

  private sendEventOrThrow(
    actor: WorkItemActor,
    event: WorkItemMachineEvent
  ): WorkItemSnapshot {
    const current = actor.getSnapshot();
    if (!current.can(event)) {
      const rejection = explainTransitionRejection(current, event);
      throw new DomainError(rejection.code, rejection.message);
    }
    actor.send(event);
    return actor.getSnapshot();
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

  private insertApprovalGateSync(gate: ApprovalGateRecord): void {
    this.ctx.storage.sql.exec(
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

  private supersedePendingGatesSync(
    workItemId: string,
    actorId: string,
    reason: string,
    decidedAt: string
  ): void {
    this.ctx.storage.sql.exec(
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

  private hasPendingApprovalGateOutboxSync(workItemId: string): boolean {
    const rows = this.ctx.storage.sql
      .exec(
        "SELECT 1 FROM d1_sync_outbox WHERE work_item_id = ? AND statements_json LIKE '%approval_gates%' LIMIT 1",
        workItemId
      )
      .toArray();
    return rows.length > 0;
  }

  private async hydrateApprovalGatesFromD1IfSafe(gateId: string): Promise<void> {
    const localRows = this.ctx.storage.sql
      .exec("SELECT * FROM approval_gates WHERE id = ? LIMIT 1", gateId)
      .toArray();
    const localRow = localRows[0];
    if (localRow) {
      const parsedLocal = GateLookupSchema.parse(localRow);
      if (this.hasPendingApprovalGateOutboxSync(parsedLocal.work_item_id)) {
        return;
      }
      try {
        const d1Rows = await this.enqueueD1Sync(() =>
          this.env.DB.prepare("SELECT * FROM approval_gates WHERE work_item_id = ?")
            .bind(parsedLocal.work_item_id)
            .all()
        );
        for (const raw of d1Rows.results) {
          const parsed = GateLookupSchema.parse(raw);
          this.insertApprovalGateSync({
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

    const rawGate = await this.enqueueD1Sync(() =>
      this.env.DB.prepare("SELECT * FROM approval_gates WHERE id = ? LIMIT 1")
        .bind(gateId)
        .first()
    );
    if (!rawGate) {
      throw new DomainError("NOT_FOUND", `Approval gate '${gateId}' not found`);
    }
    const parsedGate = GateLookupSchema.parse(rawGate);
    if (this.hasPendingApprovalGateOutboxSync(parsedGate.work_item_id)) {
      throw new DomainError("CONFLICT", "Approval gate state is syncing to D1; retry shortly");
    }
    const d1Rows = await this.enqueueD1Sync(() =>
      this.env.DB.prepare("SELECT * FROM approval_gates WHERE work_item_id = ?")
        .bind(parsedGate.work_item_id)
        .all()
    );
    this.ctx.storage.transactionSync(() => {
      this.insertApprovalGateSync({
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
        this.insertApprovalGateSync({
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

  private supersedePendingGatesOutboxStatement(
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
        const depEvent: WorkItemMachineEvent = {
          type: "DEPENDENCY_REMOVED",
          unfinishedBlockersCount: 0,
        };
        if (depActor.getSnapshot().can(depEvent)) {
          this.sendEventOrThrow(depActor, depEvent);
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
    await this.notifyWorkersReady(
      projectId,
      unlockedWorkItemIds,
      "dependency_unlocked"
    );
  }

  private rescheduleAlarm(): Promise<void> {
    const run = this.alarmQueue.then(async () => {
      const leaseRow = this.ctx.storage.sql
        .exec(
          "SELECT MIN(lease_expires_at) AS next_expiry FROM work_item_state WHERE lease_expires_at IS NOT NULL AND status IN ('leased', 'in_progress', 'specifying')"
        )
        .one();
      const parsedLease = MinExpiryRowSchema.parse(leaseRow);

      const workerRow = this.ctx.storage.sql
        .exec(
          "SELECT MIN(last_heartbeat_ms) AS next_heartbeat_ms FROM worker_clients WHERE status != 'disconnected'"
        )
        .one();
      const parsedWorker = MinHeartbeatRowSchema.parse(workerRow);

      const reviewLeaseRow = this.ctx.storage.sql
        .exec("SELECT MIN(expires_at_ms) AS next_expiry FROM review_leases")
        .one();
      const parsedReviewLease = MinExpiryRowSchema.parse(reviewLeaseRow);

      const outboxRows = this.ctx.storage.sql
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

      const currentAlarm = await this.ctx.storage.getAlarm();
      if (candidates.length > 0) {
        const earliest = Math.max(Date.now() + 100, Math.min(...candidates));
        if (
          currentAlarm !== null &&
          earliest >= currentAlarm &&
          earliest - currentAlarm < ALARM_COALESCE_WINDOW_MS
        ) {
          return;
        }
        await this.ctx.storage.setAlarm(earliest);
      } else if (currentAlarm !== null) {
        await this.ctx.storage.deleteAlarm();
      }
    });
    this.alarmQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async ensureAlarmArmed(nowMs: number): Promise<void> {
    const currentAlarm = await this.ctx.storage.getAlarm();
    if (currentAlarm === null || currentAlarm <= nowMs) {
      await this.rescheduleAlarm();
    }
  }

  private resolveProjectIdSync(): string | null {
    const queries = [
      "SELECT project_id FROM work_item_state LIMIT 1",
      "SELECT project_id FROM worker_clients LIMIT 1",
      "SELECT project_id FROM worker_logs LIMIT 1",
      "SELECT project_id FROM review_leases LIMIT 1",
      "SELECT project_id FROM agent_usage_events LIMIT 1",
    ];
    for (const query of queries) {
      const rows = this.ctx.storage.sql.exec(query).toArray();
      if (rows.length > 0) {
        return ProjectIdRowSchema.parse(rows[0]).project_id;
      }
    }
    return null;
  }

  private pruneWorkerLogsSync(
    projectIds: Iterable<string>,
    clientIds: Iterable<string>
  ): void {
    for (const clientId of clientIds) {
      this.ctx.storage.sql.exec(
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
      this.ctx.storage.sql.exec(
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

  private async runRetentionSweep(nowMs: number): Promise<void> {
    const lastSweepAt = await this.ctx.storage.get<number>(LAST_RETENTION_SWEEP_AT_KEY);
    if (typeof lastSweepAt === "number" && nowMs - lastSweepAt < RETENTION_SWEEP_INTERVAL_MS) {
      return;
    }

    const projectId = this.resolveProjectIdSync();
    const workerCutoffIso = new Date(nowMs - DISCONNECTED_WORKER_RETENTION_MS).toISOString();
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        `DELETE FROM worker_clients
         WHERE status = 'disconnected'
           AND disconnected_at IS NOT NULL
           AND disconnected_at < ?`,
        workerCutoffIso
      );
    });

    const webhookCutoffIso = new Date(nowMs - WEBHOOK_DELIVERY_RETENTION_MS).toISOString();
    const enrollmentCutoffIso = new Date(nowMs - DEVICE_ENROLLMENT_RETENTION_MS).toISOString();
    try {
      if (projectId) {
        await this.env.DB.prepare(
          "DELETE FROM vcs_webhook_deliveries WHERE project_id = ? AND received_at < ?"
        )
          .bind(projectId, webhookCutoffIso)
          .run();
      }
      await this.env.DB.prepare(
        `DELETE FROM worker_device_enrollments
         WHERE status IN ('expired', 'denied', 'consumed')
           AND updated_at < ?`
      )
        .bind(enrollmentCutoffIso)
        .run();
    } catch (error) {
      logError("retention_sweep_d1_error", {
        projectId,
        error,
      });
    }

    await this.ctx.storage.put(LAST_RETENTION_SWEEP_AT_KEY, nowMs);
  }

  private broadcast(payload: Record<string, unknown>): void {
    const serialized = JSON.stringify(payload);
    for (const socket of this.ctx.getWebSockets("viewer")) {
      try {
        socket.send(serialized);
      } catch {
        // Closed or broken socket will be cleaned up by runtime.
      }
    }
  }

  private async emitProjectEvent(
    event: BoardEvent,
    meta?: {
      lane?: string | null;
      workItemId?: string | null;
      source?: string;
      itemKey?: string | null;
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
    }
  }

  async recordProjectEvent(input: RecordProjectEventInput): Promise<ProjectEventRecord> {
    const createdAt = input.timestamp ?? new Date().toISOString();
    const { seq, resolvedLane } = this.ctx.storage.transactionSync(() => {
      const nextSeq = this.allocateEventSeqSync();
      const laneFromState =
        input.lane !== undefined
          ? (input.lane ?? null)
          : this.getWorkItemMetaSync(input.workItemId).lane;
      return {
        seq: nextSeq,
        resolvedLane: laneFromState,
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

  private getEligibleWorkerSockets(
    role: WorkerClientRole
  ): Array<{ socket: WebSocket; attachment: Extract<WsAttachment, { kind: "worker" }> }> {
    const workerSockets = this.ctx.getWebSockets("worker");
    if (workerSockets.length === 0) {
      return [];
    }

    const activeRows = this.ctx.storage.sql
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

  private getWorkerDispatchStateSync(projectId: string): {
    dispatchPaused: boolean;
    dispatchPausedAt: string | null;
    dispatchPausedBy: string | null;
    dispatchPausedReason: string | null;
  } {
    const raw = this.ctx.storage.sql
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

  private isDispatchPausedSync(projectId: string): boolean {
    return this.getWorkerDispatchStateSync(projectId).dispatchPaused;
  }

  private async pushReadySnapshotsToBuilders(
    projectId: string,
    clearOnly: boolean
  ): Promise<void> {
    const builderSockets = this.getEligibleWorkerSockets("builder");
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
        try {
          socket.send(JSON.stringify(message));
        } catch {
          // Closed or broken socket will be cleaned up by runtime.
        }
      }
      return;
    }

    const readyItems = await listReadyTasks(this.env.DB, { projectId, limit: 100 });
    const tickets = readyItems
      .filter((item) => item.status === "ready" || item.status === "changes_requested")
      .map(toWorkerReadyTicket);

    if (this.isDispatchPausedSync(projectId)) {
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
      try {
        socket.send(JSON.stringify(message));
      } catch {
        // Closed or broken socket will be cleaned up by runtime.
      }
    }
  }

  private async pushReviewSnapshotsToReviewers(
    projectId: string,
    clearOnly: boolean
  ): Promise<void> {
    const reviewerSockets = this.getEligibleWorkerSockets("reviewer");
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
        try {
          socket.send(JSON.stringify(message));
        } catch {
          // Closed or broken socket will be cleaned up by runtime.
        }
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
      const { items } = await this.listReviewTasks({
        projectId,
        focus,
        limit: 50,
      });
      if (this.isDispatchPausedSync(projectId)) {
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
        try {
          socket.send(JSON.stringify(message));
        } catch {
          // Closed or broken socket will be cleaned up by runtime.
        }
      }
    }
  }

  private async notifyWorkersReady(
    projectId: string,
    workItemIds: string[],
    reason: string
  ): Promise<void> {
    if (workItemIds.length === 0 || this.isDispatchPausedSync(projectId)) {
      return;
    }
    const builderSockets = this.getEligibleWorkerSockets("builder");
    if (builderSockets.length === 0) {
      return;
    }

    const readyItems = await listReadyTasks(this.env.DB, { projectId, limit: 100 });
    const targetIds = new Set(workItemIds);
    const matchingTickets = readyItems
      .filter(
        (item) =>
          targetIds.has(item.id) &&
          (item.status === "ready" || item.status === "changes_requested")
      )
      .map(toWorkerReadyTicket);

    if (matchingTickets.length === 0 || this.isDispatchPausedSync(projectId)) {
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
        try {
          socket.send(JSON.stringify(message));
        } catch {
          // Closed or broken socket will be cleaned up by runtime.
        }
      }
    }
  }

  private async notifyPmWorkersBacklog(
    projectId: string,
    workItemIds: string[],
    reason: string
  ): Promise<void> {
    if (workItemIds.length === 0) {
      return;
    }
    const pmSockets = this.getEligibleWorkerSockets("pm");
    if (pmSockets.length === 0) {
      return;
    }

    const backlogItems = await listBacklogTasks(this.env.DB, {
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
    for (const { socket, attachment } of pmSockets) {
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
        try {
          socket.send(JSON.stringify(message));
        } catch {
          // Closed or broken socket will be cleaned up by runtime.
        }
      }
    }
  }

  private async notifyReviewersReady(
    projectId: string,
    workItemIds: string[],
    reason: string
  ): Promise<void> {
    if (workItemIds.length === 0 || this.isDispatchPausedSync(projectId)) {
      return;
    }
    const reviewerSockets = this.getEligibleWorkerSockets("reviewer");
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
      const { items } = await this.listReviewTasks({
        projectId,
        focus,
        workItemIds,
        limit: workItemIds.length,
      });
      if (items.length === 0) {
        continue;
      }
      if (this.isDispatchPausedSync(projectId)) {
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
          try {
            socket.send(JSON.stringify(message));
          } catch {
            // Closed or broken socket will be cleaned up by runtime.
          }
        }
      }
    }
  }

  async notifyReviewersForWorkItem(
    projectId: string,
    workItemId: string,
    reason: string
  ): Promise<void> {
    await this.notifyReviewersReady(projectId, [workItemId], reason);
  }

  private async handleWorkerWebSocketConnect(request: Request, url: URL): Promise<Response> {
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
    const maxConcurrency = params.maxConcurrency;
    const version = params.version ?? null;
    const role: WorkerClientRole = params.role;
    const reviewFocus: string | null =
      role === "reviewer" ? (params.reviewFocus ?? DEFAULT_REVIEW_FOCUS) : null;
    const isAdvisory: boolean = role === "reviewer" ? params.isAdvisory : false;

    for (const existing of this.ctx.getWebSockets(`worker:${clientId}`)) {
      try {
        existing.close(1000, "replaced");
      } catch {
        // Ignore already-closed sockets.
      }
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server, ["worker", `worker:${clientId}`]);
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
      maxConcurrency,
      version,
      role,
      reviewFocus,
      isAdvisory,
    });

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    this.ctx.storage.sql.exec(
      `INSERT INTO worker_clients (
        client_id, project_id, actor_id, actor_display_name, client_name, hostname,
        lane, runtime, max_concurrency, role, review_focus, is_advisory,
        status, active_jobs_json,
        completed_count, failed_count, version, connected_at, last_heartbeat_at,
        last_heartbeat_ms, disconnected_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'idle', '[]', 0, 0, ?, ?, ?, ?, NULL)
      ON CONFLICT(client_id) DO UPDATE SET
        project_id = excluded.project_id,
        actor_id = excluded.actor_id,
        actor_display_name = excluded.actor_display_name,
        client_name = excluded.client_name,
        hostname = excluded.hostname,
        lane = excluded.lane,
        runtime = excluded.runtime,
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
        const reviewTickets = this.isDispatchPausedSync(projectId)
          ? []
          : (
              await this.listReviewTasks({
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
      } else if (role === "pm") {
        const backlogItems = await listBacklogTasks(this.env.DB, {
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
          role: "pm",
          reviewFocus: null,
          readyTickets: [],
          reviewTickets: [],
          backlogTickets,
        };
      } else {
        const readyTickets = this.isDispatchPausedSync(projectId)
          ? []
          : (
              await listReadyTasks(this.env.DB, {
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

      await this.emitProjectEvent(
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

      await this.rescheduleAlarm();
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

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }

    const url = new URL(request.url);
    if (/\/ws\/projects\/[^/]+\/worker\/?$/.test(url.pathname)) {
      return this.handleWorkerWebSocketConnect(request, url);
    }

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
        const stateRow = this.ctx.storage.sql
          .exec("SELECT project_id FROM work_item_state LIMIT 1")
          .toArray()[0] as { project_id?: unknown } | undefined;
        if (stateRow && typeof stateRow.project_id === "string") {
          projectId = stateRow.project_id;
        }
      }

      if (projectId) {
        const res = laneParam
          ? await this.env.DB.prepare(
              `SELECT * FROM project_events
               WHERE project_id = ? AND seq > ? AND (lane IS NULL OR lane = ?)
               ORDER BY seq ASC LIMIT 201`
            )
              .bind(projectId, afterSeq, laneParam)
              .all()
          : await this.env.DB.prepare(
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
    this.ctx.acceptWebSocket(server, ["viewer"]);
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

  private async handleWorkerLogs(
    attachment: Extract<WsAttachment, { kind: "worker" }>,
    entries: WorkerLogInput[],
    nowIso: string
  ): Promise<void> {
    const { insertedEntries, pruned, nextLogsSincePrune } = this.ctx.storage.transactionSync(() => {
      const inserted: WorkerLogEntry[] = [];
      let lastEventEntry: WorkerLogEntry | null = null;

      for (const entry of entries) {
        const timestamp =
          entry.timestamp && Number.isFinite(Date.parse(entry.timestamp))
            ? entry.timestamp
            : nowIso;
        const message = entry.message.slice(0, WORKER_LOG_MAX_MESSAGE_LENGTH);
        const workItemId = entry.workItemId ?? null;
        const itemKey = entry.itemKey ?? null;
        const runId = entry.runId ?? null;
        const { details, detailsJson } = serializeDetailsJson(entry.details);

        this.ctx.storage.sql.exec(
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
          this.ctx.storage.sql.exec("SELECT last_insert_rowid() AS id").one()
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
        this.ctx.storage.sql.exec(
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

      const nextCount = this.logsSincePrune + inserted.length;
      const shouldPrune = nextCount >= WORKER_LOG_PRUNE_EVERY;
      if (shouldPrune) {
        const projectIds = new Set(this.pendingLogPruneProjects);
        projectIds.add(attachment.projectId);
        const clientIds = new Set(this.pendingLogPruneClients);
        clientIds.add(attachment.clientId);
        this.pruneWorkerLogsSync(projectIds, clientIds);
      }

      return {
        insertedEntries: inserted,
        pruned: shouldPrune,
        nextLogsSincePrune: nextCount,
      };
    });

    if (pruned) {
      this.logsSincePrune = 0;
      this.pendingLogPruneClients.clear();
      this.pendingLogPruneProjects.clear();
    } else {
      this.logsSincePrune = nextLogsSincePrune;
      this.pendingLogPruneClients.add(attachment.clientId);
      this.pendingLogPruneProjects.add(attachment.projectId);
    }

    const appendedEvent: WorkerLogsAppendedEvent = {
      kind: "worker_logs_appended",
      projectId: attachment.projectId,
      clientId: attachment.clientId,
      clientName: attachment.clientName,
      entries: insertedEntries,
      timestamp: nowIso,
    };
    this.broadcast({ ...appendedEvent });

    const eventEntries = insertedEntries.filter((entry) => entry.kind === "event").slice(0, 20);
    for (const entry of eventEntries) {
      await this.emitProjectEvent(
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

  private sendWorkerError(ws: WebSocket, code: string, message: string): void {
    const errorMsg: WorkerServerToClientMessage = {
      kind: "error",
      code,
      message,
    };
    try {
      ws.send(JSON.stringify(errorMsg));
    } catch {
      // Ignore already-closed sockets.
    }
  }

  override async webSocketMessage(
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
      this.ctx.storage.sql.exec(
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
      await this.ensureAlarmArmed(nowMs);
      return;
    }

    if (typeof message !== "string") {
      this.sendWorkerError(ws, "BAD_REQUEST", "Worker messages must be JSON text frames");
      return;
    }

    let decoded: unknown;
    try {
      decoded = JSON.parse(message);
    } catch {
      // Intentionally not logged: malformed client frame is rejected with BAD_REQUEST.
      this.sendWorkerError(ws, "BAD_REQUEST", "Invalid JSON message");
      return;
    }

    const parsed = WorkerClientToServerMessageSchema.safeParse(decoded);
    if (!parsed.success) {
      this.sendWorkerError(ws, "BAD_REQUEST", "Invalid worker message schema");
      return;
    }

    const payload = parsed.data;
    if (payload.kind === "sync_ready") {
      if (attachment.role === "reviewer") {
        if (this.isDispatchPausedSync(attachment.projectId)) {
          const snapshotMsg: WorkerServerToClientMessage = {
            kind: "review_snapshot",
            projectId: attachment.projectId,
            reviewTickets: [],
            timestamp: nowIso,
          };
          ws.send(JSON.stringify(snapshotMsg));
          return;
        }
        const { items: reviewTickets } = await this.listReviewTasks({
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

      if (attachment.role === "pm") {
        const backlogItems = await listBacklogTasks(this.env.DB, {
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

      if (this.isDispatchPausedSync(attachment.projectId)) {
        const snapshotMsg: WorkerServerToClientMessage = {
          kind: "ready_snapshot",
          projectId: attachment.projectId,
          readyTickets: [],
          timestamp: nowIso,
        };
        ws.send(JSON.stringify(snapshotMsg));
        return;
      }
      const readyItems = await listReadyTasks(this.env.DB, {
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
      await this.handleWorkerLogs(attachment, payload.entries, nowIso);
      return;
    }

    const updateResult = this.ctx.storage.transactionSync(() => {
      const rows = this.ctx.storage.sql
        .exec("SELECT * FROM worker_clients WHERE client_id = ? LIMIT 1", attachment.clientId)
        .toArray();
      const first = rows[0];
      if (!first) {
        const nextStatus = payload.status ?? "idle";
        const nextJobs = payload.activeJobs ?? [];
        const nextJobsJson = JSON.stringify(nextJobs);
        const completedCount = payload.completedCount ?? 0;
        const failedCount = payload.failedCount ?? 0;
        this.ctx.storage.sql.exec(
          `INSERT INTO worker_clients (
            client_id, project_id, actor_id, actor_display_name, client_name, hostname,
            lane, runtime, max_concurrency, role, review_focus, is_advisory,
            status, active_jobs_json,
            completed_count, failed_count, version, connected_at, last_heartbeat_at,
            last_heartbeat_ms, disconnected_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          attachment.clientId,
          attachment.projectId,
          attachment.actorId,
          attachment.actorDisplayName,
          attachment.clientName,
          attachment.hostname,
          attachment.lane,
          attachment.runtime,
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
        return {
          statusChanged: true,
          wasInactive: true,
          nextStatus,
          nextJobs,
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

      this.ctx.storage.sql.exec(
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

      return {
        statusChanged: nextStatus !== existing.status || nextJobsJson !== existingJobsJson,
        wasInactive: existing.status === "disconnected",
        nextStatus,
        nextJobs,
      };
    });

    if (updateResult.statusChanged) {
      await this.emitProjectEvent(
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

    if (payload.kind === "heartbeat") {
      const pongMsg: WorkerServerToClientMessage = {
        kind: "pong",
        serverTime: nowIso,
        clientId: attachment.clientId,
      };
      ws.send(JSON.stringify(pongMsg));
    }

    if (updateResult.wasInactive) {
      await this.rescheduleAlarm();
    } else {
      await this.ensureAlarmArmed(nowMs);
    }
  }

  private async handleWebSocketClosed(ws: WebSocket, reason: string): Promise<void> {
    const attachment = parseWsAttachment(ws);
    if (attachment?.kind !== "worker") {
      return;
    }

    const remaining = this.ctx
      .getWebSockets(`worker:${attachment.clientId}`)
      .filter((s) => s !== ws);
    if (remaining.length > 0) {
      return;
    }

    const nowIso = new Date().toISOString();
    const disconnectedRow = this.ctx.storage.transactionSync(() => {
      const rows = this.ctx.storage.sql
        .exec("SELECT * FROM worker_clients WHERE client_id = ? LIMIT 1", attachment.clientId)
        .toArray();
      const first = rows[0];
      if (!first) {
        return null;
      }
      const row = DoWorkerClientRowSchema.parse(first);
      if (row.status === "disconnected") {
        return null;
      }
      this.ctx.storage.sql.exec(
        `UPDATE worker_clients
         SET status = 'disconnected',
             active_jobs_json = '[]',
             disconnected_at = ?
         WHERE client_id = ? AND status != 'disconnected'`,
        nowIso,
        attachment.clientId
      );
      return row;
    });

    if (disconnectedRow) {
      await this.emitProjectEvent(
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
      await this.rescheduleAlarm();
    }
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

  async listWorkerClients(options?: {
    projectId?: string;
    includeDisconnected?: boolean;
  }): Promise<WorkerClientsResponse> {
    const liveClientIds = new Set<string>();
    for (const socket of this.ctx.getWebSockets("worker")) {
      const attachment = parseWsAttachment(socket);
      if (attachment && attachment.kind === "worker") {
        liveClientIds.add(attachment.clientId);
      }
    }

    const nowIso = new Date().toISOString();
    const { rows, reconciledCount, inferredProjectId } = this.ctx.storage.transactionSync(() => {
      const rawRows = this.ctx.storage.sql
        .exec("SELECT * FROM worker_clients")
        .toArray();
      const parsedRows = rawRows.map((raw) => DoWorkerClientRowSchema.parse(raw));
      let reconciled = 0;

      for (const row of parsedRows) {
        if (row.status !== "disconnected" && !liveClientIds.has(row.client_id)) {
          this.ctx.storage.sql.exec(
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
        const stateRow = this.ctx.storage.sql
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
      await this.rescheduleAlarm();
    }

    const resolvedProjectId =
      options?.projectId ?? inferredProjectId ?? this.ctx.id.name ?? "";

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

    const dispatchState = this.getWorkerDispatchStateSync(resolvedProjectId);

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

  async pauseWorkerDispatch(input: {
    projectId: string;
    actorId: string;
    reason?: string | null;
    includeDisconnected?: boolean;
  }): Promise<WorkerClientsResponse> {
    const nowIso = new Date().toISOString();
    const { changed, nextReason } = this.ctx.storage.transactionSync(() => {
      const prev = this.getWorkerDispatchStateSync(input.projectId);
      const hasReason = input.reason !== undefined;
      const normalizedReason = hasReason
        ? input.reason?.trim() || null
        : prev.dispatchPaused
          ? prev.dispatchPausedReason
          : null;
      const pausedAt = prev.dispatchPaused ? (prev.dispatchPausedAt ?? nowIso) : nowIso;
      const pausedBy = prev.dispatchPaused ? (prev.dispatchPausedBy ?? input.actorId) : input.actorId;
      this.ctx.storage.sql.exec(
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

    await this.pushReadySnapshotsToBuilders(input.projectId, true);
    await this.pushReviewSnapshotsToReviewers(input.projectId, true);

    if (changed) {
      await this.emitProjectEvent(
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

    return this.listWorkerClients({
      projectId: input.projectId,
      includeDisconnected: input.includeDisconnected,
    });
  }

  async resumeWorkerDispatch(input: {
    projectId: string;
    actorId: string;
    includeDisconnected?: boolean;
  }): Promise<WorkerClientsResponse> {
    const nowIso = new Date().toISOString();
    const { changed } = this.ctx.storage.transactionSync(() => {
      const prev = this.getWorkerDispatchStateSync(input.projectId);
      this.ctx.storage.sql.exec(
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

    await this.pushReadySnapshotsToBuilders(input.projectId, false);
    await this.pushReviewSnapshotsToReviewers(input.projectId, false);

    if (changed) {
      await this.emitProjectEvent(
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

    return this.listWorkerClients({
      projectId: input.projectId,
      includeDisconnected: input.includeDisconnected,
    });
  }

  async listWorkerLogs(options: {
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

    const rawRows = this.ctx.storage.sql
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
      this.ctx.storage.sql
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

  async listReviewTasks(options: {
    projectId: string;
    focus?: string;
    lane?: string;
    limit?: number;
    workItemIds?: string[];
  }): Promise<ReviewTasksResponse> {
    const focus = options.focus?.trim() || DEFAULT_REVIEW_FOCUS;
    const effectiveLimit = Math.min(100, Math.max(1, options.limit ?? 50));
    const candidateLimit = options.workItemIds
      ? options.workItemIds.length
      : Math.min(100, effectiveLimit * 2);

    const candidates = await listCandidateReviewItems(this.env.DB, {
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
    const activeRows = this.ctx.storage.sql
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

  private assertReviewLeaseSync(params: {
    workItemId: string;
    actorId: string;
    actorRole: ActorRole;
    reviewLeaseId?: string;
    focus?: string;
    reviewedSha?: string;
    nowMs: number;
    consume?: boolean;
  }): { consumed: boolean } {
    if (params.reviewLeaseId !== undefined) {
      const rows = this.ctx.storage.sql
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
        this.ctx.storage.sql.exec(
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
        const existing = this.ctx.storage.sql
          .exec(
            "SELECT lease_id FROM review_leases WHERE work_item_id = ? AND focus = ? AND reviewed_sha = ? LIMIT 1",
            params.workItemId,
            params.focus,
            params.reviewedSha
          )
          .toArray();
        if (existing.length > 0) {
          this.ctx.storage.sql.exec(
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

  private async assertReviewVerdictEligible(
    workItemId: string,
    focus: string,
    reviewedSha: string
  ): Promise<void> {
    const verdictsRes = await this.env.DB.prepare(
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

  async claimReview(input: {
    workItemId: string;
    actorId: string;
    actorRole?: ActorRole;
    focus?: string;
    reviewedSha: string;
    ttlSeconds?: number;
  }): Promise<ClaimReviewResponse> {
    const focus = input.focus?.trim() || DEFAULT_REVIEW_FOCUS;
    const reviewedSha = input.reviewedSha.trim();
    const ttlSeconds = input.ttlSeconds ?? DEFAULT_REVIEW_LEASE_TTL_SECONDS;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresMs = nowMs + ttlSeconds * 1000;
    const expiresAt = new Date(expiresMs).toISOString();

    const effectiveRole = await this.resolveActorRole(input.actorId, input.actorRole);

    await this.assertReviewVerdictEligible(input.workItemId, focus, reviewedSha);

    const leaseId = this.ctx.storage.transactionSync(() => {
      const row = this.getWorkItemRowSync(input.workItemId);
      if (this.isDispatchPausedSync(row.project_id)) {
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
        (row.last_builder_actor_id === input.actorId ||
          row.active_lease_actor_id === input.actorId)
      ) {
        throw new DomainError(
          "ACTOR_SEPARATION_VIOLATION",
          `Actor '${input.actorId}' cannot review its own work item`
        );
      }

      const existingRows = this.ctx.storage.sql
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
        this.ctx.storage.sql.exec(
          "DELETE FROM review_leases WHERE work_item_id = ? AND focus = ? AND reviewed_sha = ?",
          input.workItemId,
          focus,
          reviewedSha
        );
      }

      const nextLeaseId = generateUlid(nowMs);
      this.ctx.storage.sql.exec(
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
      await this.assertReviewVerdictEligible(input.workItemId, focus, reviewedSha);
    } catch (error) {
      this.ctx.storage.sql.exec(
        "DELETE FROM review_leases WHERE lease_id = ? AND work_item_id = ?",
        leaseId,
        input.workItemId
      );
      throw error;
    }

    await this.rescheduleAlarm();

    return {
      leaseId,
      workItemId: input.workItemId,
      focus,
      reviewedSha,
      actorId: input.actorId,
      expiresAt,
    };
  }

  async renewReview(input: {
    workItemId: string;
    actorId: string;
    actorRole?: ActorRole;
    leaseId: string;
    ttlSeconds?: number;
  }): Promise<RenewReviewResponse> {
    const ttlSeconds = input.ttlSeconds ?? DEFAULT_REVIEW_LEASE_TTL_SECONDS;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresMs = nowMs + ttlSeconds * 1000;
    const expiresAt = new Date(expiresMs).toISOString();

    this.ctx.storage.transactionSync(() => {
      const row = this.getWorkItemRowSync(input.workItemId);
      if (row.status !== "in_review") {
        throw new DomainError(
          "INVALID_TRANSITION",
          `Cannot renew review lease when work item is '${row.status}'`
        );
      }
      const rows = this.ctx.storage.sql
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
      this.ctx.storage.sql.exec(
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

    await this.rescheduleAlarm();

    return {
      leaseId: input.leaseId,
      expiresAt,
    };
  }

  async releaseReview(input: {
    workItemId: string;
    actorId: string;
    actorRole?: ActorRole;
    leaseId: string;
    reason?: string;
  }): Promise<ReleaseReviewResponse> {
    const effectiveRole = await this.resolveActorRole(input.actorId, input.actorRole);

    const txResult = this.ctx.storage.transactionSync(() => {
      const rows = this.ctx.storage.sql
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
      this.ctx.storage.sql.exec(
        "DELETE FROM review_leases WHERE lease_id = ? AND work_item_id = ?",
        input.leaseId,
        input.workItemId
      );
      return { released: true as const, projectId: lease.project_id };
    });

    if (txResult.released && txResult.projectId) {
      await this.rescheduleAlarm();
      await this.notifyReviewersReady(
        txResult.projectId,
        [input.workItemId],
        input.reason ?? "review_lease_released"
      );
    }

    return { released: txResult.released };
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

      const itemKey =
        input.itemKey ?? this.allocateItemKeySync(input.projectKey ?? "TASK");
      const initialStatus: "backlog" | "specifying" | "ready" | "blocked" = hasUnfinishedBlocker
        ? "blocked"
        : (input.status ?? "ready");
      if (
        initialStatus === "ready" &&
        !isSpecComplete({
          specMarkdown: input.specMarkdown,
          acceptanceCriteria: input.acceptanceCriteria,
        })
      ) {
        throw new DomainError(
          "BAD_REQUEST",
          "Work item needs a non-empty spec and at least one acceptance criterion to be created as ready; create it as backlog or specifying instead"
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
      await this.notifyPmWorkersBacklog(input.projectId, [id], "work_item_created");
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
      createdBy: input.createdBy,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
  }

  async updateWorkItem(input: UpdateWorkItemInput): Promise<WorkItemRecord> {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    let specComplete = false;
    if (input.status === "ready") {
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
      if (
        row.status === "specifying" &&
        input.status === "ready" &&
        !specComplete
      ) {
        throw new DomainError(
          "BAD_REQUEST",
          "Work item needs a non-empty spec and at least one acceptance criterion before moving from specifying to ready"
        );
      }
      const nextPriority = input.priority ?? row.priority;
      const nextLane = input.lane !== undefined ? input.lane : (row.lane ?? null);
      const nextIsBrief =
        input.isBrief !== undefined ? (input.isBrief ? 1 : 0) : (row.is_brief ?? 0);
      let nextStatus = row.status;
      let shouldRescheduleAlarm = false;
      let specifyingLeaseUpdated = false;
      let supersedeReason: string | null = null;
      let unlockedWorkItemIds: string[] = [];

      if (input.status !== undefined && input.status !== row.status) {
        const { actor, emitted } = this.hydrateActorFromRow(row);
        const nextSnap = this.sendEventOrThrow(actor, {
          type: "UPDATE_STATUS",
          toStatus: input.status,
          nowMs,
          specComplete,
          actorRole: input.actorRole,
          actorId: input.actorId,
        });
        this.persistActorRowSync(input.workItemId, actor, nowIso, {
          priority: nextPriority,
          lane: nextLane,
          isBrief: nextIsBrief,
        });
        nextStatus = getWorkItemStatus(nextSnap);
        shouldRescheduleAlarm = emitted.some((e) => e.type === "RESCHEDULE_ALARM");
        if (nextStatus === "specifying") {
          const ttlSeconds = input.leaseTtlSeconds ?? DEFAULT_SPECIFYING_LEASE_TTL_SECONDS;
          const expiresAtMs = nowMs + ttlSeconds * 1000;
          this.ctx.storage.sql.exec(
            `UPDATE work_item_state
             SET active_lease_actor_id = ?,
                 lease_expires_at = ?,
                 updated_at = ?
             WHERE work_item_id = ?`,
            input.actorId,
            expiresAtMs,
            nowIso,
            input.workItemId
          );
          shouldRescheduleAlarm = true;
          specifyingLeaseUpdated = true;
        } else if (row.status === "specifying") {
          shouldRescheduleAlarm = true;
          specifyingLeaseUpdated = true;
        }
        const supersedeEvent = emitted.find(
          (e): e is Extract<WorkItemEmittedEvent, { type: "SUPERSEDE_PENDING_GATES" }> =>
            e.type === "SUPERSEDE_PENDING_GATES"
        );
        supersedeReason = supersedeEvent?.reason ?? null;
        if (supersedeReason) {
          this.supersedePendingGatesSync(
            input.workItemId,
            input.actorId,
            supersedeReason,
            nowIso
          );
        }
        if (nextStatus === "done" && row.status !== "done") {
          unlockedWorkItemIds = this.unlockEligibleDependentsSync(input.workItemId, nowIso);
        }
      } else if (
        row.status === "specifying" &&
        input.status === "specifying" &&
        input.leaseTtlSeconds !== undefined
      ) {
        if (row.active_lease_actor_id && row.active_lease_actor_id !== input.actorId) {
          throw new DomainError(
            "CONFLICT",
            `Work item '${row.item_key}' specifying lease is held by '${row.active_lease_actor_id}'`
          );
        }
        const expiresAtMs = nowMs + input.leaseTtlSeconds * 1000;
        this.ctx.storage.sql.exec(
          `UPDATE work_item_state
           SET priority = ?,
               lane = ?,
               is_brief = ?,
               active_lease_actor_id = ?,
               lease_expires_at = ?,
               updated_at = ?
           WHERE work_item_id = ?`,
          nextPriority,
          nextLane,
          nextIsBrief,
          input.actorId,
          expiresAtMs,
          nowIso,
          input.workItemId
        );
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
        supersedeReason,
        unlockedWorkItemIds,
        doRow,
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

    if (txResult.supersedeReason) {
      statements.push(
        this.supersedePendingGatesOutboxStatement(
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
      ? mapWorkItemRow(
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
                ...(input.labels !== undefined ? { labels_json: JSON.stringify(input.labels) } : {}),
              }
        )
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
          createdBy: "",
          createdAt: txResult.doRow.created_at,
          updatedAt: nowIso,
        };

    if (txResult.shouldRescheduleAlarm) {
      await this.rescheduleAlarm();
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
      { lane: txResult.nextLane, itemKey: txResult.itemKey }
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
      await this.notifyPmWorkersBacklog(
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
      const nextSnap = this.sendEventOrThrow(actor, {
        type: "PAUSE_FOR_EXTERNAL",
        actorId: input.actorId,
        fencingToken: input.fencingToken,
        externalWait,
        nowMs,
      });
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
      const nextSnap = this.sendEventOrThrow(actor, {
        type: "RESUME_FROM_EXTERNAL",
        reason: input.reason,
      });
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
      await this.notifyWorkersReady(txResult.projectId, [input.workItemId], "external_wait_resumed");
    }

    return { status: txResult.status };
  }

  async submitReviewVerdict(input: SubmitReviewVerdictInput): Promise<{
    verdict: ReviewVerdictRecord;
    status: WorkItemStatus;
    fixRoundsUsed: number;
    findingIds: string[];
  }> {
    const effectiveRole = await this.resolveActorRole(input.actorId, input.actorRole);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const verdictId = generateUlid(nowMs);
    const focus = input.focus?.trim() || DEFAULT_REVIEW_FOCUS;
    const isAdvisory = input.isAdvisory ?? false;
    const summary = input.summary ?? "";
    const findings = input.findings ?? [];

    const txResult = this.ctx.storage.transactionSync(() => {
      const row = this.getWorkItemRowSync(input.workItemId);
      const { actor, emitted } = this.hydrateActorFromRow(row);
      const nextSnap = this.sendEventOrThrow(actor, {
        type: "SUBMIT_REVIEW_VERDICT",
        actorId: input.actorId,
        actorRole: effectiveRole,
        verdict: input.verdict,
        isAdvisory,
        reviewedSha: input.reviewedSha,
      });
      let deletedReviewLease = false;
      if (row.status === "in_review" || input.reviewLeaseId !== undefined) {
        const leaseResult = this.assertReviewLeaseSync({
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
      this.persistActorRowSync(input.workItemId, actor, nowIso);

      const nextStatus = getWorkItemStatus(nextSnap);
      const supersedeEvent = emitted.find(
        (e): e is Extract<WorkItemEmittedEvent, { type: "SUPERSEDE_PENDING_GATES" }> =>
          e.type === "SUPERSEDE_PENDING_GATES"
      );
      if (supersedeEvent?.reason) {
        this.supersedePendingGatesSync(
          input.workItemId,
          input.actorId,
          supersedeEvent.reason,
          nowIso
        );
      }
      const quarantinedEvent = emitted.find(
        (e): e is Extract<WorkItemEmittedEvent, { type: "QUARANTINED" }> =>
          e.type === "QUARANTINED"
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
        this.supersedePendingGatesOutboxStatement(
          input.workItemId,
          input.actorId,
          txResult.supersedeReason,
          nowIso
        )
      );
    }

    await this.syncD1Statements(statements, { workItemId: input.workItemId });

    if (txResult.deletedReviewLease) {
      await this.rescheduleAlarm();
    }

    await this.emitProjectEvent(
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
      this.scheduleAlertWebhook({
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
      await this.notifyWorkersReady(txResult.projectId, [input.workItemId], "changes_requested");
    }

    if (input.verdict === "error" && txResult.nextStatus === "in_review") {
      await this.notifyReviewersReady(txResult.projectId, [input.workItemId], "review_error_retry");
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
      const depEvent: WorkItemMachineEvent = {
        type: "DEPENDENCY_ADDED",
        blockerStatus: blockerRow.status,
        blockerId,
      };
      if (actor.getSnapshot().can(depEvent)) {
        const nextSnap = this.sendEventOrThrow(actor, depEvent);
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
      const depRemovedEvent: WorkItemMachineEvent = {
        type: "DEPENDENCY_REMOVED",
        unfinishedBlockersCount: unfinishedCount,
      };
      if (actor.getSnapshot().can(depRemovedEvent)) {
        const nextSnap = this.sendEventOrThrow(actor, depRemovedEvent);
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
      const nextSnap = this.sendEventOrThrow(actor, {
        type: "CLAIM_TASK",
        actorId: input.actorId,
        expiresMs,
        nowMs,
        unfinishedBlockersCount,
      });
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
      const { actor } = this.hydrateActorFromRow(row);
      this.sendEventOrThrow(actor, {
        type: "RENEW_LEASE",
        actorId: input.actorId,
        fencingToken: input.fencingToken,
        expiresMs,
        nowMs,
      });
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
      const preSnap = preActor.getSnapshot();
      const checkpointPreEvent: WorkItemMachineEvent = {
        type: "SAVE_CHECKPOINT",
        actorId: input.actorId,
        fencingToken: input.fencingToken,
        turnsUsedDelta,
        costUsdDelta,
        nowMs: Date.now(),
      };
      if (!preSnap.can(checkpointPreEvent)) {
        const rejection = explainTransitionRejection(preSnap, checkpointPreEvent);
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
        const nextSnap = this.sendEventOrThrow(actor, {
          type: "SAVE_CHECKPOINT",
          actorId: input.actorId,
          fencingToken: input.fencingToken,
          turnsUsedDelta,
          costUsdDelta,
          nowMs,
        });
        this.persistActorRowSync(input.workItemId, actor, nowIso);

        if (usageEventId && usageRunId) {
          this.ctx.storage.sql.exec(
            `INSERT OR IGNORE INTO agent_usage_events (
              id, project_id, work_item_id, run_id, actor_id, role, runtime,
              model, review_focus, turns_delta, input_tokens, output_tokens,
              cached_tokens, cost_usd_delta, cost_source, source, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'mcp', NULL, NULL, ?, 0, 0, 0, ?, ?, 'checkpoint', ?)`,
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
            model, review_focus, turns_delta, input_tokens, output_tokens,
            cached_tokens, cost_usd_delta, cost_source, source, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'mcp', NULL, NULL, ?, 0, 0, 0, ?, ?, 'checkpoint', ?)`,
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
          breachReasons: [] as string[],
          supersedeReason: null as string | null,
          shouldRescheduleAlarm: false,
        };
      }

      const usageEventId = generateUlid(nowMs);
      this.ctx.storage.sql.exec(
        `INSERT INTO agent_usage_events (
          id, project_id, work_item_id, run_id, actor_id, role, runtime,
          model, review_focus, turns_delta, input_tokens, output_tokens,
          cached_tokens, cost_usd_delta, cost_source, source, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        usageEventId,
        row.project_id,
        input.workItemId,
        validated.runId,
        input.actorId,
        input.actorRole,
        validated.runtime,
        model,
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
          breachReasons: [] as string[],
          supersedeReason: null as string | null,
          shouldRescheduleAlarm: false,
        };
      }

      const { actor, emitted } = this.hydrateActorFromRow(row);
      const nextSnap = this.sendEventOrThrow(actor, {
        type: "RECORD_USAGE",
        actorId: input.actorId,
        actorRole: input.actorRole,
        turnsDelta: validated.turnsDelta,
        costUsdDelta: validated.costUsdDelta,
      });
      this.persistActorRowSync(input.workItemId, actor, nowIso);

      const nextStatus = getWorkItemStatus(nextSnap);
      const quarantinedEvent = emitted.find(
        (e): e is Extract<WorkItemEmittedEvent, { type: "QUARANTINED" }> =>
          e.type === "QUARANTINED"
      );
      const supersedeEvent = emitted.find(
        (e): e is Extract<WorkItemEmittedEvent, { type: "SUPERSEDE_PENDING_GATES" }> =>
          e.type === "SUPERSEDE_PENDING_GATES"
      );
      if (supersedeEvent?.reason) {
        this.supersedePendingGatesSync(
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
        breachReasons,
        supersedeReason: supersedeEvent?.reason ?? null,
        shouldRescheduleAlarm: emitted.some((e) => e.type === "RESCHEDULE_ALARM"),
      };
    });

    if (!txResult.deduplicated) {
      const statements: D1OutboxStatement[] = [
        {
          sql: `INSERT OR IGNORE INTO agent_usage_events (
            id, project_id, work_item_id, run_id, actor_id, role, runtime,
            model, review_focus, turns_delta, input_tokens, output_tokens,
            cached_tokens, cost_usd_delta, cost_source, source, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          params: [
            txResult.id,
            txResult.projectId,
            input.workItemId,
            validated.runId,
            input.actorId,
            input.actorRole,
            validated.runtime,
            model,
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

      if (txResult.supersedeReason) {
        statements.push(
          this.supersedePendingGatesOutboxStatement(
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

    const { actor: preActor } = this.hydrateActorFromRow(preRow);
    const preSnap = preActor.getSnapshot();
    const submitPreEvent: WorkItemMachineEvent = {
      type: "SUBMIT_FOR_REVIEW",
      actorId: input.actorId,
      fencingToken: input.fencingToken,
      filesChanged: combinedFiles,
      trustBoundaryGlobs: d1Globs ?? parseGlobs(preRow.trust_boundary_globs_json),
      nowMs: Date.now(),
    };
    if (!preSnap.can(submitPreEvent)) {
      const rejection = explainTransitionRejection(preSnap, submitPreEvent);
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
        const nextSnap = this.sendEventOrThrow(actor, {
          type: "SUBMIT_FOR_REVIEW",
          actorId: input.actorId,
          fencingToken: input.fencingToken,
          filesChanged: combinedFiles,
          trustBoundaryGlobs: globs,
          nowMs,
        });
        this.persistActorRowSync(input.workItemId, actor, nowIso);

        const nextStatus = getWorkItemStatus(nextSnap);
        const matchedFiles = getTrustBoundaryMatches(combinedFiles, globs);
        const gateId = matchedFiles.length > 0 ? generateUlid(nowMs) : null;
        if (gateId) {
          this.insertApprovalGateSync({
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
      const { actor, emitted } = this.hydrateActorFromRow(row);
      const nextSnap = this.sendEventOrThrow(actor, {
        type: "RECORD_REVIEW_FINDING",
        actorId: input.actorId,
        actorRole: effectiveRole,
        verdict: input.verdict,
      });
      if (row.status === "in_review" || input.reviewLeaseId !== undefined) {
        this.assertReviewLeaseSync({
          workItemId: input.workItemId,
          actorId: input.actorId,
          actorRole: effectiveRole,
          reviewLeaseId: input.reviewLeaseId,
          nowMs,
          consume: false,
        });
      }
      this.persistActorRowSync(input.workItemId, actor, nowIso);

      const nextStatus = getWorkItemStatus(nextSnap);
      const supersedeEvent = emitted.find(
        (e): e is Extract<WorkItemEmittedEvent, { type: "SUPERSEDE_PENDING_GATES" }> =>
          e.type === "SUPERSEDE_PENDING_GATES"
      );
      if (supersedeEvent?.reason) {
        this.supersedePendingGatesSync(
          input.workItemId,
          input.actorId,
          supersedeEvent.reason,
          nowIso
        );
      }
      const quarantinedEvent = emitted.find(
        (e): e is Extract<WorkItemEmittedEvent, { type: "QUARANTINED" }> =>
          e.type === "QUARANTINED"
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
        this.supersedePendingGatesOutboxStatement(
          input.workItemId,
          input.actorId,
          txResult.supersedeReason,
          nowIso
        )
      );
    }

    await this.syncD1Statements(statements, { workItemId: input.workItemId });

    await this.emitProjectEvent(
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
      this.scheduleAlertWebhook({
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
      await this.notifyWorkersReady(txResult.projectId, [input.workItemId], "changes_requested");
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

  async requestHumanApproval(input: RequestHumanApprovalInput): Promise<{
    gate: ApprovalGateRecord;
    status: WorkItemStatus;
  }> {
    const effectiveRole = await this.resolveActorRole(input.actorId, input.actorRole);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const gateId = generateUlid(nowMs);

    const txResult = this.ctx.storage.transactionSync(() => {
      const row = this.getWorkItemRowSync(input.workItemId);
      const { actor } = this.hydrateActorFromRow(row);
      let hasValidReviewLease = false;
      let shouldConsumeReviewLease = false;
      if (
        row.status === "in_review" &&
        (effectiveRole !== "human" || input.reviewLeaseId !== undefined)
      ) {
        this.assertReviewLeaseSync({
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
      const nextSnap = this.sendEventOrThrow(actor, {
        type: "REQUEST_HUMAN_APPROVAL",
        actorId: input.actorId,
        actorRole: effectiveRole,
        fencingToken: input.fencingToken,
        hasValidReviewLease,
        nowMs,
      });
      if (shouldConsumeReviewLease && input.reviewLeaseId !== undefined) {
        this.ctx.storage.sql.exec(
          "DELETE FROM review_leases WHERE lease_id = ? AND work_item_id = ?",
          input.reviewLeaseId,
          input.workItemId
        );
      }
      this.persistActorRowSync(input.workItemId, actor, nowIso);
      this.insertApprovalGateSync({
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
        status: getWorkItemStatus(nextSnap),
      };
    });

    await this.syncD1Statements(
      [
        {
          sql: `INSERT OR IGNORE INTO approval_gates (
            id, work_item_id, gate_type, reason, requested_by, status,
            decided_by, decision_note, created_at, decided_at
          ) VALUES (?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, NULL)`,
          params: [
            gateId,
            input.workItemId,
            input.gateType,
            input.reason,
            input.actorId,
            nowIso,
          ],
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
      ],
      { workItemId: input.workItemId }
    );

    await this.rescheduleAlarm();

    await this.emitProjectEvent(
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
      await this.hydrateApprovalGatesFromD1IfSafe(input.gateId);

      const nowIso = new Date().toISOString();

      const txResult = this.ctx.storage.transactionSync(() => {
        const localRows = this.ctx.storage.sql
          .exec("SELECT * FROM approval_gates WHERE id = ? LIMIT 1", input.gateId)
          .toArray();
        const rawGate = localRows[0];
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

        const pendingRow = this.ctx.storage.sql
          .exec(
            "SELECT COUNT(*) AS cnt FROM approval_gates WHERE work_item_id = ? AND status = 'pending' AND id != ?",
            gateRow.work_item_id,
            gateRow.id
          )
          .one();
        const otherPendingCount = CountRowSchema.parse(pendingRow).cnt;

        const row = this.getWorkItemRowSync(gateRow.work_item_id);
        const { actor } = this.hydrateActorFromRow(row);
        const currentStatus = getWorkItemStatus(actor.getSnapshot());
        let nextStatus = currentStatus;

        if (currentStatus === "awaiting_human_approval") {
          const nextSnap = this.sendEventOrThrow(actor, {
            type: "DECIDE_APPROVAL_GATE",
            actorRole: effectiveRole,
            decision: input.decision,
            remainingPendingGates: otherPendingCount,
          });
          this.persistActorRowSync(gateRow.work_item_id, actor, nowIso);
          nextStatus = getWorkItemStatus(nextSnap);
        }

        this.ctx.storage.sql.exec(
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
        };
      });

      const { gateRow } = txResult;
      const statements: D1OutboxStatement[] = [
        {
          sql: `UPDATE approval_gates
         SET status = ?, decided_by = ?, decision_note = ?, decided_at = ?
         WHERE id = ? AND status = 'pending'`,
          params: [
            input.decision,
            input.actorId,
            input.decisionNote ?? null,
            nowIso,
            input.gateId,
          ],
        },
      ];
      if (txResult.changed) {
        statements.push({
          sql: "UPDATE work_items SET status = ?, updated_at = ? WHERE id = ?",
          params: [txResult.nextStatus, nowIso, gateRow.work_item_id],
        });
      }

      await this.syncD1Statements(statements, {
        workItemId: gateRow.work_item_id,
      });

      await this.emitProjectEvent({
        kind: "approval_decided",
        projectId: txResult.projectId,
        workItemId: gateRow.work_item_id,
        gateId: input.gateId,
        decision: input.decision,
        status: txResult.nextStatus,
        timestamp: nowIso,
      });

      if (txResult.changed && txResult.nextStatus === "changes_requested") {
        await this.notifyWorkersReady(
          txResult.projectId,
          [gateRow.work_item_id],
          "approval_rejected"
        );
      } else if (txResult.changed && txResult.nextStatus === "in_review") {
        await this.notifyReviewersReady(
          txResult.projectId,
          [gateRow.work_item_id],
          "approval_approved"
        );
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
        status: txResult.nextStatus,
      };
    });
  }

  async declareBlocker(input: DeclareBlockerInput): Promise<{ status: WorkItemStatus }> {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const txResult = this.ctx.storage.transactionSync(() => {
      const row = this.getWorkItemRowSync(input.workItemId);
      const { actor } = this.hydrateActorFromRow(row);
      const nextSnap = this.sendEventOrThrow(actor, {
        type: "DECLARE_BLOCKER",
        actorId: input.actorId,
        fencingToken: input.fencingToken,
        nowMs,
        reason: input.reason,
      });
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
      const nextSnap = this.sendEventOrThrow(actor, {
        type: "RESET_QUARANTINE",
        actorRole: effectiveRole,
        budgetOverride: input.budgetOverride,
      });
      this.persistActorRowSync(input.workItemId, actor, nowIso);

      const supersedeEvent = emitted.find(
        (e): e is Extract<WorkItemEmittedEvent, { type: "SUPERSEDE_PENDING_GATES" }> =>
          e.type === "SUPERSEDE_PENDING_GATES"
      );
      const supersedeReason = supersedeEvent?.reason ?? "Superseded by quarantine reset";
      this.supersedePendingGatesSync(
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
        this.supersedePendingGatesOutboxStatement(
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

      if (fromStatus !== "done") {
        if (actor.getSnapshot().can({ type: "MARK_MERGED" })) {
          this.sendEventOrThrow(actor, { type: "MARK_MERGED" });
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

  async transitionFromWebhook(
    input: TransitionFromWebhookInput
  ): Promise<{ status: WorkItemStatus }> {
    const nowIso = new Date().toISOString();

    const txResult = this.ctx.storage.transactionSync(() => {
      const row = this.getWorkItemRowSync(input.workItemId);
      const { actor, emitted } = this.hydrateActorFromRow(row);
      const nextSnap = this.sendEventOrThrow(actor, {
        type: "WEBHOOK_TRANSITION",
        toStatus: input.toStatus,
        incrementFixRound: input.incrementFixRound,
        reason: input.reason,
      });
      this.persistActorRowSync(input.workItemId, actor, nowIso);

      const targetStatus = getWorkItemStatus(nextSnap);
      const supersedeEvent = emitted.find(
        (e): e is Extract<WorkItemEmittedEvent, { type: "SUPERSEDE_PENDING_GATES" }> =>
          e.type === "SUPERSEDE_PENDING_GATES"
      );
      if (supersedeEvent?.reason) {
        this.supersedePendingGatesSync(
          input.workItemId,
          "system",
          supersedeEvent.reason,
          nowIso
        );
      }
      const quarantinedEvent = emitted.find(
        (e): e is Extract<WorkItemEmittedEvent, { type: "QUARANTINED" }> =>
          e.type === "QUARANTINED"
      );

      return {
        projectId: row.project_id,
        itemKey: row.item_key,
        fromStatus: row.status,
        targetStatus,
        nextFixRounds: nextSnap.context.fixRoundsUsed,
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

    if (txResult.supersedeReason) {
      statements.push(
        this.supersedePendingGatesOutboxStatement(
          input.workItemId,
          "system",
          txResult.supersedeReason,
          nowIso
        )
      );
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
        await this.notifyPmWorkersBacklog(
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

    await this.flushD1SyncOutbox(nowMs);

    const expiredUpdates = this.ctx.storage.transactionSync(() => {
      const rows = this.ctx.storage.sql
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
        const { actor } = this.hydrateActorFromRow(row);
        const expireEvent: WorkItemMachineEvent = { type: "LEASE_EXPIRED", nowMs };
        if (!actor.getSnapshot().can(expireEvent)) {
          continue;
        }
        const priorFencingToken = row.active_fencing_token;
        const nextSnap = this.sendEventOrThrow(actor, expireEvent);
        this.persistActorRowSync(row.work_item_id, actor, nowIso);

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

    if (expiredUpdates.length > 0) {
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
      await this.syncD1Statements(statements);

      for (const item of expiredUpdates) {
        await this.emitProjectEvent(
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
          this.scheduleAlertWebhook({
            event: "work_item_quarantined",
            projectId: item.projectId,
            workItemId: item.workItemId,
            itemKey: item.itemKey,
            reason: `Lease expired and attempts_used (${item.nextAttempts}) reached max_attempts`,
            timestamp: nowIso,
          });
        } else if (item.nextStatus === "ready") {
          this.scheduleReadyWebhook({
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
        await this.notifyWorkersReady(projectId, workItemIds, "lease_expired");
      }
      for (const [projectId, workItemIds] of backlogByProject.entries()) {
        await this.notifyPmWorkersBacklog(projectId, workItemIds, "lease_expired");
      }
    }

    const timedOutWorkers = this.ctx.storage.transactionSync(() => {
      const cutoffMs = nowMs - WORKER_HEARTBEAT_TIMEOUT_MS;
      const rows = this.ctx.storage.sql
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
      }> = [];

      for (const raw of rows) {
        const row = DoWorkerClientRowSchema.parse(raw);
        this.ctx.storage.sql.exec(
          `UPDATE worker_clients
           SET status = 'disconnected',
               active_jobs_json = '[]',
               disconnected_at = ?
           WHERE client_id = ? AND status != 'disconnected'`,
          nowIso,
          row.client_id
        );
        expired.push({
          clientId: row.client_id,
          projectId: row.project_id,
          clientName: row.client_name,
          actorId: row.actor_id,
          lane: row.lane,
        });
      }

      return expired;
    });

    for (const worker of timedOutWorkers) {
      for (const socket of this.ctx.getWebSockets(`worker:${worker.clientId}`)) {
        try {
          socket.close(1001, "heartbeat_timeout");
        } catch {
          // Ignore already-closed sockets.
        }
      }
      await this.emitProjectEvent(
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

    const expiredReviewLeases = this.ctx.storage.transactionSync(() => {
      const rows = this.ctx.storage.sql
        .exec("SELECT work_item_id, project_id FROM review_leases WHERE expires_at_ms <= ?", nowMs)
        .toArray();
      if (rows.length > 0) {
        this.ctx.storage.sql.exec("DELETE FROM review_leases WHERE expires_at_ms <= ?", nowMs);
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
        await this.notifyReviewersReady(
          projectId,
          Array.from(workItemIdSet),
          "review_lease_expired"
        );
      }
    }

    if (this.logsSincePrune > 0) {
      this.ctx.storage.transactionSync(() => {
        const projectIds = new Set(this.pendingLogPruneProjects);
        if (projectIds.size === 0) {
          const fallbackProjectId = this.resolveProjectIdSync();
          if (fallbackProjectId) {
            projectIds.add(fallbackProjectId);
          }
        }
        this.pruneWorkerLogsSync(projectIds, this.pendingLogPruneClients);
      });
      this.logsSincePrune = 0;
      this.pendingLogPruneClients.clear();
      this.pendingLogPruneProjects.clear();
    }

    await this.runRetentionSweep(nowMs);
    await this.rescheduleAlarm();
  }
}
