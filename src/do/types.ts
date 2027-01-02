import type { Actor } from "xstate";
import { z } from "zod";
import {
  ExternalWaitInfoSchema,
  ReviewGateVerdictSchema,
  ReviewLeaseRowSchema,
  StringArraySchema,
  WorkItemBudgetSchema,
  WorkItemStatusSchema,
  WorkItemTypeSchema,
} from "../domain/schemas";
import type { workItemMachine } from "../domain/state-machine";
import type {
  ActorRole,
  CostSource,
  ExternalWaitInfo,
  GateType,
  ReviewFinding,
  ReviewGateVerdict,
  ReviewSeverity,
  ReviewVerdict,
  UsageEventSource,
  VerificationPacket,
  WorkItemBudget,
  WorkItemRecord,
  WorkItemStatus,
  WorkItemType,
} from "../domain/types";
import {
  WORKER_LOG_MAX_DETAILS_JSON_LENGTH,
  type WorkerActiveJob,
  WorkerActiveJobSchema,
  WorkerAgentRuntimeSchema,
  type WorkerBacklogTicket,
  WorkerClientRoleSchema,
  WorkerClientStatusSchema,
  WorkerLogKindSchema,
  WorkerLogLevelSchema,
  WorkerLogStreamSchema,
  type WorkerReadyTicket,
} from "../domain/worker-protocol";
import { parseJsonWithSchema } from "../lib/json";
import { logWarn } from "../lib/logger";

export const ALARM_COALESCE_WINDOW_MS = 5_000;
export const DEFAULT_SPECIFYING_LEASE_TTL_SECONDS = 900;
export const WORKER_LOG_PRUNE_EVERY = 50;
export const RETENTION_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
export const DISCONNECTED_WORKER_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const WEBHOOK_DELIVERY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const DEVICE_ENROLLMENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const LAST_RETENTION_SWEEP_AT_KEY = "last_retention_sweep_at";

export const DoWorkItemRowSchema = z.object({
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

export type DoWorkItemRow = z.infer<typeof DoWorkItemRowSchema>;
export type WorkItemActor = Actor<typeof workItemMachine>;

export const DoUsageEventIdRowSchema = z.object({
  id: z.string(),
});

export const DoDagEdgeRowSchema = z.object({
  blocker_id: z.string(),
  blocked_id: z.string(),
});

export const CounterRowSchema = z.object({
  value: z.number(),
});

export const MinExpiryRowSchema = z.object({
  next_expiry: z.number().nullable(),
});

export const MinHeartbeatRowSchema = z.object({
  next_heartbeat_ms: z.number().nullable(),
});

export const MinOutboxRetryRowSchema = z.object({
  next_retry_at_ms: z.number().nullable(),
});

export const D1OutboxParamSchema = z.union([z.string(), z.number(), z.null()]);

export const D1OutboxStatementSchema = z.object({
  sql: z.string(),
  params: z.array(D1OutboxParamSchema),
});

export const D1OutboxStatementsSchema = z.array(D1OutboxStatementSchema);

export const D1_OUTBOX_MAX_ATTEMPTS = 20;
export const D1_OUTBOX_DEAD_LETTER_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export const D1OutboxDeadLetterReasonSchema = z.enum([
  "malformed_outbox_row",
  "malformed_statements_json",
  "malformed_broadcast_json",
  "max_attempts_exceeded",
]);

export type D1OutboxDeadLetterReason = z.infer<typeof D1OutboxDeadLetterReasonSchema>;

export const D1OutboxRowIdSchema = z.object({
  id: z.number().int(),
});

export const D1OutboxRowSchema = z.object({
  id: z.number().int(),
  work_item_id: z.string().nullable(),
  statements_json: z.string(),
  broadcast_json: z.string().nullable(),
  attempts: z.number().int(),
  next_retry_at_ms: z.number(),
  last_error: z.string().nullable(),
  created_at: z.string(),
});

export type D1OutboxStatement = z.infer<typeof D1OutboxStatementSchema>;

export function computeD1OutboxBackoffMs(attempts: number): number {
  return Math.min(300_000, 1000 * 2 ** Math.min(Math.max(0, attempts - 1), 9));
}

export function formatOutboxError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 500);
}

export const DoWorkerClientRowSchema = z.object({
  client_id: z.string(),
  project_id: z.string(),
  actor_id: z.string(),
  actor_display_name: z.string(),
  client_name: z.string(),
  hostname: z.string(),
  lane: z.string().nullable(),
  runtime: WorkerAgentRuntimeSchema,
  model: z.string().nullable().optional(),
  effort: z.string().nullable().optional(),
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

export const DoWorkerLogRowSchema = z.object({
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

export const LastInsertRowIdSchema = z.object({
  id: z.number().int(),
});

export const MaxLogIdRowSchema = z.object({
  max_id: z.number().int().nullable(),
});

export const DetailsRecordSchema = z.record(z.string(), z.unknown());

export const WorkerClientIdRowSchema = z.object({
  client_id: z.string(),
});

export const ProjectIdRowSchema = z.object({
  project_id: z.string(),
});

export const DoWorkerDispatchStateRowSchema = z.object({
  project_id: z.string(),
  paused: z.number().int(),
  paused_at: z.string().nullable(),
  paused_by: z.string().nullable(),
  paused_reason: z.string().nullable(),
  updated_at: z.string(),
});

export const DoWorkerJobStopRowSchema = z.object({
  client_id: z.string(),
  run_id: z.string(),
  project_id: z.string(),
  client_name: z.string(),
  work_item_id: z.string(),
  item_key: z.string(),
  actor_id: z.string(),
  reason: z.string().nullable(),
  lane: z.string().nullable(),
  requested_at: z.string(),
});
export type DoWorkerJobStopRow = z.infer<typeof DoWorkerJobStopRowSchema>;

export const PragmaColumnRowSchema = z.object({
  name: z.string(),
});

export { ReviewLeaseRowSchema };

export const ActiveReviewLeaseKeyRowSchema = z.object({
  work_item_id: z.string(),
  reviewed_sha: z.string(),
});

export const ReviewVerdictCheckRowSchema = z.object({
  verdict: ReviewGateVerdictSchema,
});

export const WsAttachmentSchema = z.discriminatedUnion("kind", [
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
    model: z.string().nullable().optional(),
    effort: z.string().nullable().optional(),
    maxConcurrency: z.number().int(),
    version: z.string().nullable(),
    role: WorkerClientRoleSchema.default("builder"),
    reviewFocus: z.string().nullable().default(null),
    isAdvisory: z.boolean().default(false),
  }),
]);

export type WsAttachment = z.infer<typeof WsAttachmentSchema>;

export const WorkerActiveJobsArraySchema = z.array(WorkerActiveJobSchema);

export function parseWsAttachment(ws: WebSocket): WsAttachment | null {
  try {
    const raw: unknown = ws.deserializeAttachment();
    const parsed = WsAttachmentSchema.safeParse(raw);
    if (!parsed.success) {
      if (raw !== null && raw !== undefined) {
        logWarn("ws_attachment_invalid_schema", { issueCount: parsed.error.issues.length });
      }
      return null;
    }
    return parsed.data;
  } catch (error) {
    logWarn("ws_attachment_parse_failed", { error });
    return null;
  }
}

export function parseWorkerActiveJobs(rawJson: string, clientId: string): WorkerActiveJob[] {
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

export function parseDetailsJson(
  rawJson: string | null,
  logId: number
): Record<string, unknown> | null {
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

export function serializeDetailsJson(details: Record<string, unknown> | null | undefined): {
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

export function toWorkerReadyTicket(item: WorkItemRecord): WorkerReadyTicket {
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

export function toWorkerBacklogTicket(item: WorkItemRecord): WorkerBacklogTicket {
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

export function compareIsoDesc(a: string | null, b: string | null): number {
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

export const BlockedIdRowSchema = z.object({
  blocked_id: z.string(),
});

export const ProjectGlobsRowSchema = z.object({
  trust_boundary_globs_json: z.string(),
});

export const CountRowSchema = z.object({
  cnt: z.number(),
});

export const GateLookupSchema = z.object({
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
  status?: "backlog" | "specifying" | "awaiting_spec_approval" | "ready";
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
  specChangeReason?: string;
  /** Forwarded onto `change_status` so the machine records `lastTransitionReason`. */
  reason?: string;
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

export interface ReleaseLeaseInput {
  workItemId: string;
  actorId: string;
  fencingToken: number;
  reason?: string;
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
  effort?: string | null;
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
  expectedWorkItemId?: string;
}

export interface DeclareBlockerInput {
  workItemId: string;
  actorId: string;
  fencingToken: number;
  reason: string;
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

export interface WebhookReviewFindingInput {
  id: string;
  actorId: string;
  verdict: ReviewFinding["verdict"];
  filePath?: string | null;
  lineNumber?: number | null;
  severity: ReviewFinding["severity"];
  body: string;
  createdAt?: string;
}

export interface TransitionFromWebhookInput {
  workItemId: string;
  toStatus: WorkItemStatus;
  reason: string;
  incrementFixRound?: boolean;
  expectedStatus?: WorkItemStatus;
  reviewFinding?: WebhookReviewFindingInput;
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

export function clampTtlSeconds(ttlSeconds: number | undefined): number {
  const raw = ttlSeconds ?? 900;
  return Math.min(3600, Math.max(30, Math.floor(raw)));
}

export function parseBudget(budgetJson: string): WorkItemBudget {
  return parseJsonWithSchema(budgetJson, WorkItemBudgetSchema, "work_item_state.budget_json");
}

export function parseGlobs(globsJson: string): string[] {
  return parseJsonWithSchema(
    globsJson,
    StringArraySchema,
    "work_item_state.trust_boundary_globs_json"
  );
}

export function parseExternalWait(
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
