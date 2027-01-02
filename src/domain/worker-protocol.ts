import { z } from "zod";

export const WORKER_HEARTBEAT_INTERVAL_MS = 30_000;
export const WORKER_HEARTBEAT_TIMEOUT_MS = 90_000;
export const DEFAULT_REVIEW_FOCUS = "code";
export const DEFAULT_REVIEW_LEASE_TTL_SECONDS = 900;
export const DEFAULT_BACKLOG_LEASE_TTL_SECONDS = 900;
export const DEFAULT_REVIEW_MAX_ERROR_RETRIES = 2;
export const WORKER_LOG_MAX_BATCH_SIZE = 50;
export const WORKER_LOG_MAX_MESSAGE_LENGTH = 4_000;
export const WORKER_LOG_MAX_DETAILS_JSON_LENGTH = 4_096;
export const WORKER_LOG_RETENTION_PER_CLIENT = 500;
export const WORKER_LOG_RETENTION_PER_PROJECT = 5_000;

export const WorkerLogLevelSchema = z.enum(["info", "warn", "error"]);
export type WorkerLogLevel = z.infer<typeof WorkerLogLevelSchema>;

export const WorkerLogKindSchema = z.enum(["event", "log"]);
export type WorkerLogKind = z.infer<typeof WorkerLogKindSchema>;

export const WorkerLogStreamSchema = z.enum(["daemon", "stdout", "stderr"]);
export type WorkerLogStream = z.infer<typeof WorkerLogStreamSchema>;

export const WorkerLogInputSchema = z.object({
  kind: WorkerLogKindSchema.default("log"),
  level: WorkerLogLevelSchema.default("info"),
  stream: WorkerLogStreamSchema.default("daemon"),
  event: z.string().trim().min(1).max(80),
  message: z.string().max(WORKER_LOG_MAX_MESSAGE_LENGTH),
  workItemId: z.string().trim().min(1).max(120).nullable().optional(),
  itemKey: z.string().trim().min(1).max(64).nullable().optional(),
  runId: z.string().trim().min(1).max(120).nullable().optional(),
  details: z.record(z.string(), z.unknown()).nullable().optional(),
  timestamp: z.string().trim().min(1).max(64).optional(),
});
export type WorkerLogInput = z.infer<typeof WorkerLogInputSchema>;

export const WorkerLogEntrySchema = z.object({
  id: z.number().int().positive(),
  projectId: z.string(),
  clientId: z.string(),
  clientName: z.string(),
  actorId: z.string(),
  kind: WorkerLogKindSchema,
  level: WorkerLogLevelSchema,
  stream: WorkerLogStreamSchema,
  event: z.string(),
  message: z.string(),
  workItemId: z.string().nullable(),
  itemKey: z.string().nullable(),
  runId: z.string().nullable(),
  details: z.record(z.string(), z.unknown()).nullable(),
  timestamp: z.string(),
});
export type WorkerLogEntry = z.infer<typeof WorkerLogEntrySchema>;

export const WorkerLogsResponseSchema = z.object({
  projectId: z.string(),
  entries: z.array(WorkerLogEntrySchema),
  latestId: z.number().int().min(0),
  hasMore: z.boolean(),
});
export type WorkerLogsResponse = z.infer<typeof WorkerLogsResponseSchema>;

export const WorkerLogsAppendedEventSchema = z.object({
  kind: z.literal("worker_logs_appended"),
  projectId: z.string(),
  clientId: z.string(),
  clientName: z.string(),
  entries: z.array(WorkerLogEntrySchema),
  timestamp: z.string(),
});
export type WorkerLogsAppendedEvent = z.infer<typeof WorkerLogsAppendedEventSchema>;

export const WorkerLogsQuerySchema = z.object({
  clientId: z.string().trim().min(1).max(80).optional(),
  workItemId: z.string().trim().min(1).max(120).optional(),
  runId: z.string().trim().min(1).max(120).optional(),
  kind: WorkerLogKindSchema.optional(),
  level: WorkerLogLevelSchema.optional(),
  stream: WorkerLogStreamSchema.optional(),
  afterId: z.coerce.number().int().min(0).optional(),
  beforeId: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});
export type WorkerLogsQuery = z.infer<typeof WorkerLogsQuerySchema>;

export const WorkerClientRoleSchema = z.enum(["builder", "reviewer", "triage"]);
export type WorkerClientRole = z.infer<typeof WorkerClientRoleSchema>;

export const WorkerClientStatusSchema = z.enum(["idle", "busy", "draining", "disconnected"]);
export type WorkerClientStatus = z.infer<typeof WorkerClientStatusSchema>;

export const WorkerAgentRuntimeSchema = z.enum(["agy", "claude", "codex", "grok", "acp", "custom"]);
export type WorkerAgentRuntime = z.infer<typeof WorkerAgentRuntimeSchema>;

export const WorkerActiveJobSchema = z.object({
  runId: z.string(),
  workItemId: z.string(),
  itemKey: z.string(),
  startedAt: z.string(),
  fencingToken: z.number().int().nullable(),
  pid: z.number().int().nullable(),
  branch: z.string().nullable(),
  focus: z.string().nullable().optional(),
  reviewedSha: z.string().nullable().optional(),
});
export type WorkerActiveJob = z.infer<typeof WorkerActiveJobSchema>;

export const WorkerClientRecordSchema = z.object({
  clientId: z.string(),
  projectId: z.string(),
  actorId: z.string(),
  actorDisplayName: z.string(),
  clientName: z.string(),
  hostname: z.string(),
  lane: z.string().nullable(),
  runtime: WorkerAgentRuntimeSchema,
  model: z.string().nullable().default(null),
  effort: z.string().nullable().default(null),
  maxConcurrency: z.number().int().min(1),
  role: WorkerClientRoleSchema.default("builder"),
  reviewFocus: z.string().nullable().default(null),
  isAdvisory: z.boolean().default(false),
  status: WorkerClientStatusSchema,
  connected: z.boolean(),
  activeJobs: z.array(WorkerActiveJobSchema),
  completedCount: z.number().int().min(0),
  failedCount: z.number().int().min(0),
  version: z.string().nullable(),
  connectedAt: z.string(),
  lastHeartbeatAt: z.string(),
  disconnectedAt: z.string().nullable(),
  lastEvent: z.string().nullable().optional(),
  lastEventLevel: WorkerLogLevelSchema.nullable().optional(),
  lastEventMessage: z.string().nullable().optional(),
  lastEventAt: z.string().nullable().optional(),
});
export type WorkerClientRecord = z.infer<typeof WorkerClientRecordSchema>;

export const WorkerClientsResponseSchema = z.object({
  projectId: z.string(),
  connectedCount: z.number().int().min(0),
  idleCount: z.number().int().min(0),
  busyCount: z.number().int().min(0),
  drainingCount: z.number().int().min(0),
  dispatchPaused: z.boolean().default(false),
  dispatchPausedAt: z.string().nullable().default(null),
  dispatchPausedBy: z.string().nullable().default(null),
  dispatchPausedReason: z.string().nullable().default(null),
  workers: z.array(WorkerClientRecordSchema),
});
export type WorkerClientsResponse = z.infer<typeof WorkerClientsResponseSchema>;

export const PauseWorkerDispatchInputSchema = z.object({
  reason: z.string().trim().min(1).max(300).optional(),
});
export type PauseWorkerDispatchInput = z.infer<typeof PauseWorkerDispatchInputSchema>;

export const StopWorkerJobInputSchema = z.object({
  clientId: z.string().trim().min(1).max(80),
  runId: z.string().trim().min(1).max(120),
  reason: z.string().trim().min(1).max(300).optional(),
});
export type StopWorkerJobInput = z.infer<typeof StopWorkerJobInputSchema>;

export const StopWorkerJobResponseSchema = z.object({
  requested: z.literal(true),
  clientId: z.string(),
  runId: z.string(),
  workItemId: z.string(),
  itemKey: z.string(),
  role: WorkerClientRoleSchema,
  previousStatus: z.string().nullable(),
  nextStatus: z.string().nullable(),
  releasedReviewLeaseId: z.string().nullable(),
  reason: z.string().nullable(),
  requestedBy: z.string(),
  timestamp: z.string(),
});
export type StopWorkerJobResponse = z.infer<typeof StopWorkerJobResponseSchema>;

export const WorkerStopJobMessageSchema = z.object({
  kind: z.literal("stop_job"),
  projectId: z.string(),
  clientId: z.string(),
  runId: z.string(),
  workItemId: z.string(),
  itemKey: z.string(),
  reason: z.string().nullable(),
  requestedBy: z.string(),
  timestamp: z.string(),
});
export type WorkerStopJobMessage = z.infer<typeof WorkerStopJobMessageSchema>;

export const WorkerReadyTicketSchema = z.object({
  workItemId: z.string(),
  itemKey: z.string(),
  title: z.string(),
  type: z.enum(["epic", "feature", "bug", "chore", "spike"]),
  status: z.enum(["ready", "changes_requested"]),
  priority: z.number().int(),
  lane: z.string().nullable(),
  targetRepoId: z.string().nullable(),
  labels: z.array(z.string()),
});
export type WorkerReadyTicket = z.infer<typeof WorkerReadyTicketSchema>;

export const WorkerBacklogTicketSchema = z.object({
  workItemId: z.string(),
  itemKey: z.string(),
  title: z.string(),
  type: z.enum(["epic", "feature", "bug", "chore", "spike"]),
  status: z.literal("backlog"),
  priority: z.number().int(),
  lane: z.string().nullable(),
  targetRepoId: z.string().nullable(),
  labels: z.array(z.string()),
});
export type WorkerBacklogTicket = z.infer<typeof WorkerBacklogTicketSchema>;

export const WorkerReviewTicketSchema = z.object({
  workItemId: z.string(),
  itemKey: z.string(),
  title: z.string(),
  type: z.enum(["epic", "feature", "bug", "chore", "spike"]),
  status: z.literal("in_review"),
  priority: z.number().int(),
  lane: z.string().nullable(),
  targetRepoId: z.string().nullable(),
  labels: z.array(z.string()),
  focus: z.string(),
  headSha: z.string(),
  branchName: z.string().nullable(),
  prNumber: z.number().int().positive().nullable(),
  prUrl: z.string().nullable(),
  lastReviewedSha: z.string().nullable(),
});
export type WorkerReviewTicket = z.infer<typeof WorkerReviewTicketSchema>;

export const ClaimReviewInputSchema = z.object({
  focus: z.string().trim().min(1).max(60).default(DEFAULT_REVIEW_FOCUS),
  reviewedSha: z.string().trim().min(7).max(64),
  ttlSeconds: z.number().int().min(30).max(3600).default(DEFAULT_REVIEW_LEASE_TTL_SECONDS),
});
export type ClaimReviewInput = z.infer<typeof ClaimReviewInputSchema>;

export const ClaimReviewResponseSchema = z.object({
  leaseId: z.string(),
  workItemId: z.string(),
  focus: z.string(),
  reviewedSha: z.string(),
  actorId: z.string(),
  expiresAt: z.string(),
});
export type ClaimReviewResponse = z.infer<typeof ClaimReviewResponseSchema>;

export const RenewReviewInputSchema = z.object({
  leaseId: z.string().trim().min(1),
  ttlSeconds: z.number().int().min(30).max(3600).default(DEFAULT_REVIEW_LEASE_TTL_SECONDS),
});
export type RenewReviewInput = z.infer<typeof RenewReviewInputSchema>;

export const RenewReviewResponseSchema = z.object({
  leaseId: z.string(),
  expiresAt: z.string(),
});
export type RenewReviewResponse = z.infer<typeof RenewReviewResponseSchema>;

export const ReleaseReviewInputSchema = z.object({
  leaseId: z.string().trim().min(1),
  reason: z.string().trim().min(1).max(200).optional(),
});
export type ReleaseReviewInput = z.infer<typeof ReleaseReviewInputSchema>;

export const ReleaseReviewResponseSchema = z.object({
  released: z.boolean(),
});
export type ReleaseReviewResponse = z.infer<typeof ReleaseReviewResponseSchema>;

export const ClaimBacklogInputSchema = z.object({
  ttlSeconds: z.number().int().min(30).max(3600).default(DEFAULT_BACKLOG_LEASE_TTL_SECONDS),
});
export type ClaimBacklogInput = z.infer<typeof ClaimBacklogInputSchema>;

export const ClaimBacklogResponseSchema = z.object({
  workItemId: z.string(),
  status: z.literal("specifying"),
  actorId: z.string(),
  expiresAt: z.string(),
});
export type ClaimBacklogResponse = z.infer<typeof ClaimBacklogResponseSchema>;

export const RenewBacklogInputSchema = z.object({
  ttlSeconds: z.number().int().min(30).max(3600).default(DEFAULT_BACKLOG_LEASE_TTL_SECONDS),
});
export type RenewBacklogInput = z.infer<typeof RenewBacklogInputSchema>;

export const RenewBacklogResponseSchema = z.object({
  workItemId: z.string(),
  expiresAt: z.string(),
});
export type RenewBacklogResponse = z.infer<typeof RenewBacklogResponseSchema>;

export const ReleaseBacklogInputSchema = z.object({
  reason: z.string().trim().min(1).max(200).optional(),
});
export type ReleaseBacklogInput = z.infer<typeof ReleaseBacklogInputSchema>;

export const ReleaseBacklogResponseSchema = z.object({
  released: z.boolean(),
});
export type ReleaseBacklogResponse = z.infer<typeof ReleaseBacklogResponseSchema>;

export const ReviewTasksResponseSchema = z.object({
  projectId: z.string(),
  focus: z.string(),
  items: z.array(WorkerReviewTicketSchema),
});
export type ReviewTasksResponse = z.infer<typeof ReviewTasksResponseSchema>;

export const WorkerHandshakeParamsSchema = z.object({
  clientId: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9._:-]{2,80}$/)
    .optional(),
  name: z.string().trim().min(1).max(120).optional(),
  hostname: z.string().trim().min(1).max(120).optional(),
  lane: z.string().trim().min(1).max(80).optional(),
  runtime: WorkerAgentRuntimeSchema.default("agy"),
  model: z.string().trim().min(1).max(120).optional(),
  effort: z.string().trim().min(1).max(60).optional(),
  maxConcurrency: z.coerce.number().int().min(1).max(16).default(1),
  version: z.string().trim().min(1).max(40).optional(),
  role: WorkerClientRoleSchema.default("builder"),
  reviewFocus: z.string().trim().min(1).max(60).optional(),
  isAdvisory: z
    .union([z.boolean(), z.enum(["true", "false"]).transform((v) => v === "true")])
    .default(false),
});
export type WorkerHandshakeParams = z.infer<typeof WorkerHandshakeParamsSchema>;

export const WorkerClientToServerMessageSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("heartbeat"),
    status: z.enum(["idle", "busy", "draining"]).optional(),
    activeJobs: z.array(WorkerActiveJobSchema).optional(),
    completedCount: z.number().int().min(0).optional(),
    failedCount: z.number().int().min(0).optional(),
    timestamp: z.string().optional(),
  }),
  z.object({
    kind: z.literal("worker_status"),
    status: z.enum(["idle", "busy", "draining"]),
    activeJobs: z.array(WorkerActiveJobSchema),
    completedCount: z.number().int().min(0).optional(),
    failedCount: z.number().int().min(0).optional(),
    timestamp: z.string().optional(),
  }),
  z.object({
    kind: z.literal("sync_ready"),
  }),
  z.object({
    kind: z.literal("worker_logs"),
    entries: z.array(WorkerLogInputSchema).min(1).max(WORKER_LOG_MAX_BATCH_SIZE),
  }),
]);
export type WorkerClientToServerMessage = z.infer<typeof WorkerClientToServerMessageSchema>;

export const WorkerServerToClientMessageSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("worker_registered"),
    projectId: z.string(),
    clientId: z.string(),
    actorId: z.string(),
    serverTime: z.string(),
    heartbeatIntervalMs: z.number().int().positive(),
    heartbeatTimeoutMs: z.number().int().positive(),
    role: WorkerClientRoleSchema.default("builder"),
    reviewFocus: z.string().nullable().default(null),
    readyTickets: z.array(WorkerReadyTicketSchema),
    reviewTickets: z.array(WorkerReviewTicketSchema).default([]),
    backlogTickets: z.array(WorkerBacklogTicketSchema).default([]),
  }),
  z.object({
    kind: z.literal("ticket_ready"),
    projectId: z.string(),
    ticket: WorkerReadyTicketSchema,
    reason: z.string(),
    timestamp: z.string(),
  }),
  z.object({
    kind: z.literal("ready_snapshot"),
    projectId: z.string(),
    readyTickets: z.array(WorkerReadyTicketSchema),
    timestamp: z.string(),
  }),
  z.object({
    kind: z.literal("review_ready"),
    projectId: z.string(),
    ticket: WorkerReviewTicketSchema,
    reason: z.string(),
    timestamp: z.string(),
  }),
  z.object({
    kind: z.literal("review_snapshot"),
    projectId: z.string(),
    reviewTickets: z.array(WorkerReviewTicketSchema),
    timestamp: z.string(),
  }),
  z.object({
    kind: z.literal("backlog_ready"),
    projectId: z.string(),
    ticket: WorkerBacklogTicketSchema,
    reason: z.string(),
    timestamp: z.string(),
  }),
  z.object({
    kind: z.literal("backlog_snapshot"),
    projectId: z.string(),
    backlogTickets: z.array(WorkerBacklogTicketSchema),
    timestamp: z.string(),
  }),
  z.object({
    kind: z.literal("pong"),
    serverTime: z.string(),
    clientId: z.string(),
  }),
  z.object({
    kind: z.literal("error"),
    code: z.string(),
    message: z.string(),
  }),
  WorkerStopJobMessageSchema,
]);
export type WorkerServerToClientMessage = z.infer<typeof WorkerServerToClientMessageSchema>;
