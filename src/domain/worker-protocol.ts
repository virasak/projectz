import { z } from "zod";

export const WORKER_HEARTBEAT_INTERVAL_MS = 30_000;
export const WORKER_HEARTBEAT_TIMEOUT_MS = 90_000;

export const WorkerClientStatusSchema = z.enum(["idle", "busy", "draining", "disconnected"]);
export type WorkerClientStatus = z.infer<typeof WorkerClientStatusSchema>;

export const WorkerAgentRuntimeSchema = z.enum(["agy", "claude", "codex", "custom"]);
export type WorkerAgentRuntime = z.infer<typeof WorkerAgentRuntimeSchema>;

export const WorkerActiveJobSchema = z.object({
  runId: z.string(),
  workItemId: z.string(),
  itemKey: z.string(),
  startedAt: z.string(),
  fencingToken: z.number().int().nullable(),
  pid: z.number().int().nullable(),
  branch: z.string().nullable(),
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
  maxConcurrency: z.number().int().min(1),
  status: WorkerClientStatusSchema,
  connected: z.boolean(),
  activeJobs: z.array(WorkerActiveJobSchema),
  completedCount: z.number().int().min(0),
  failedCount: z.number().int().min(0),
  version: z.string().nullable(),
  connectedAt: z.string(),
  lastHeartbeatAt: z.string(),
  disconnectedAt: z.string().nullable(),
});
export type WorkerClientRecord = z.infer<typeof WorkerClientRecordSchema>;

export const WorkerClientsResponseSchema = z.object({
  projectId: z.string(),
  connectedCount: z.number().int().min(0),
  idleCount: z.number().int().min(0),
  busyCount: z.number().int().min(0),
  drainingCount: z.number().int().min(0),
  workers: z.array(WorkerClientRecordSchema),
});
export type WorkerClientsResponse = z.infer<typeof WorkerClientsResponseSchema>;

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
  maxConcurrency: z.coerce.number().int().min(1).max(16).default(1),
  version: z.string().trim().min(1).max(40).optional(),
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
    readyTickets: z.array(WorkerReadyTicketSchema),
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
    kind: z.literal("pong"),
    serverTime: z.string(),
    clientId: z.string(),
  }),
  z.object({
    kind: z.literal("error"),
    code: z.string(),
    message: z.string(),
  }),
]);
export type WorkerServerToClientMessage = z.infer<typeof WorkerServerToClientMessageSchema>;
