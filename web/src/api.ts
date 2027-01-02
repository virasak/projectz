import { z } from "zod";
import {
  COMMAND_AUTH_POLICIES,
  type CommandAuthPolicy,
  type InternalWorkItemCommand,
  type ProjectCommandResponse,
  ProjectCommandResponseSchema,
  type PublicItemCommand,
  type PublicProjectCommand,
  type PublicWorkItemCommand,
  type WorkItemCommand,
  type WorkItemCommandResponse,
  WorkItemCommandResponseSchema,
  type WorkItemCommandType,
} from "../../src/domain/commands";
import {
  type CreatePushSubscriptionInput,
  CreatePushSubscriptionInputSchema,
  classifyBoardEventForNotification,
  DEFAULT_NOTIFICATION_PREFERENCES,
  isSafeRelativeNotificationUrl,
  type NotifiableDomainEvent,
  NotifiableDomainEventSchema,
  type NotificationCategory,
  NotificationCategorySchema,
  type NotificationConfigResponse,
  NotificationConfigResponseSchema,
  type NotificationDescriptor,
  type NotificationPreferences,
  NotificationPreferencesSchema,
  type NotificationUrgency,
  NotificationUrgencySchema,
  type PushNotificationPayload,
  PushNotificationPayloadSchema,
  type PushSubscriptionListResponse,
  PushSubscriptionListResponseSchema,
  type PushSubscriptionView,
  PushSubscriptionViewSchema,
  sanitizeNotificationUrl,
  type TestPushNotificationInput,
  TestPushNotificationInputSchema,
  type TestPushNotificationResponse,
  TestPushNotificationResponseSchema,
  type TestPushNotificationResult,
  TestPushNotificationResultSchema,
  type UpdatePushSubscriptionInput,
  UpdatePushSubscriptionInputSchema,
} from "../../src/domain/notifications";
import {
  ACTOR_ROLE_METADATA,
  ACTOR_ROLES,
  ALLOWED_MEDIA_CONTENT_TYPES,
  type AllowedMediaContentType,
  type ActiveReviewLease,
  ActiveReviewLeaseSchema,
  type ActiveVcsProviderId,
  ActiveVcsProviderIdSchema,
  type ActorRecord,
  ActorRecordSchema,
  type ActorRole,
  type ActorRoleMetadata,
  ActorRoleSchema,
  type ActorRoleTelemetry,
  ActorRoleTelemetrySchema,
  type ActorScope,
  ActorScopeSchema,
  type AgentCheckpoint,
  AgentCheckpointSchema,
  type AgentUsageEventRecord,
  AgentUsageEventRecordSchema,
  type ApprovalGateRecord,
  ApprovalGateRecordSchema,
  type ApproveDeviceEnrollmentInput,
  ApproveDeviceEnrollmentInputSchema,
  type ApproveDeviceEnrollmentResponse,
  ApproveDeviceEnrollmentResponseSchema,
  type AuthenticatedActor,
  AuthenticatedActorSchema,
  BOARD_EVENT_KINDS,
  type BoardEventKind,
  BoardEventKindSchema,
  type CostSource,
  type CostSourceBreakdown,
  CostSourceBreakdownSchema,
  CostSourceSchema,
  type CreateActorInput,
  CreateActorInputSchema,
  CreateProjectInputSchema,
  CreateWorkItemInputSchema,
  DEFAULT_WORK_ITEM_BUDGET,
  type DenyDeviceEnrollmentInput,
  DenyDeviceEnrollmentInputSchema,
  type DenyDeviceEnrollmentResponse,
  DenyDeviceEnrollmentResponseSchema,
  type DeviceAuthErrorCode,
  DeviceAuthErrorCodeSchema,
  type DeviceEnrollmentDetailResponse,
  DeviceEnrollmentDetailResponseSchema,
  type DeviceEnrollmentStatus,
  DeviceEnrollmentStatusSchema,
  type DeviceEnrollmentSummary,
  DeviceEnrollmentSummarySchema,
  type DeviceEnrollmentsListResponse,
  DeviceEnrollmentsListResponseSchema,
  type ExternalWaitInfo,
  ExternalWaitInfoSchema,
  formatUserCode,
  type GateStatus,
  GateStatusSchema,
  type GateType,
  GateTypeSchema,
  type GiteaProjectConfig,
  GiteaProjectConfigSchema,
  type GitHubProjectConfig,
  GitHubProjectConfigSchema,
  type GitLabProjectConfig,
  GitLabProjectConfigSchema,
  hasScope,
  MAX_MEDIA_BYTES,
  MAX_PENDING_MEDIA_ATTACHMENTS,
  MAX_VERDICT_SUMMARY_LENGTH,
  McpAckRoleMessageOutputSchema,
  McpGetBootReportOutputSchema,
  McpPollLaneEventsOutputSchema,
  type MergeWorkItemPullRequestInput,
  MergeWorkItemPullRequestInputSchema,
  type MergeWorkItemPullRequestResult,
  MergeWorkItemPullRequestResultSchema,
  type ModelUsageTelemetry,
  ModelUsageTelemetrySchema,
  normalizeUserCode,
  type ProjectEventRecord,
  ProjectEventRecordSchema,
  type ProjectRecord,
  ProjectRecordSchema,
  type ProjectRepositoryRecord,
  ProjectRepositoryRecordSchema,
  type ProjectTelemetry,
  ProjectTelemetrySchema,
  type ProjectTelemetryTotals,
  ProjectTelemetryTotalsSchema,
  type ProjectVcsSettingsView as ProjectVcsSettings,
  ProjectVcsSettingsViewSchema,
  type PullRequestLinkRecord,
  PullRequestLinkRecordSchema,
  REQUIRED_SCOPES,
  type ReconcileStalePrsOutcome,
  type ReconcileStalePrsResult,
  ReconcileStalePrsResultSchema,
  type ReviewFinding,
  ReviewFindingSchema,
  type ReviewGateVerdict,
  ReviewGateVerdictSchema,
  type ReviewSeverity,
  ReviewSeveritySchema,
  type ReviewVerdict,
  type ReviewVerdictRecord,
  ReviewVerdictRecordSchema,
  ReviewVerdictSchema,
  type ReviewVerdictSummary,
  ReviewVerdictSummarySchema,
  ROLE_DEFAULT_SCOPES,
  RoleMessageListResponseSchema,
  type RoleMessageRecord,
  RoleMessageRecordSchema,
  type RoleMessageStatus,
  RoleMessageStatusSchema,
  SCOPE_GROUPS,
  type ScopeGroupMetadata,
  type ScopeOptionMetadata,
  type UpdateActorInput,
  UpdateActorInputSchema,
  type UpdateProjectVcsSettingsInput as UpdateProjectVcsSettingsPayload,
  UpdateWorkItemInputSchema,
  type UsageSummary,
  UsageSummarySchema,
  type VcsConnectionTestResult,
  VcsConnectionTestResultSchema,
  type VcsMergeMethod,
  VcsMergeMethodSchema,
  type VcsProviderId,
  VcsProviderIdSchema,
  type VcsProviderMetadata,
  VcsProviderMetadataSchema,
  VcsWebhookDeliveriesResponseSchema,
  type VcsWebhookDelivery,
  type VerificationPacket,
  VerificationPacketSchema,
  WILDCARD_SCOPES,
  type WorkerActiveJob,
  WorkerActiveJobSchema,
  type WorkerAgentRuntime,
  WorkerAgentRuntimeSchema,
  type WorkerClientRecord,
  WorkerClientRecordSchema,
  type WorkerClientRole,
  WorkerClientRoleSchema,
  type WorkerClientStatus,
  WorkerClientStatusSchema,
  type WorkerClientsResponse,
  WorkerClientsResponseSchema,
  type WorkerLogEntry,
  WorkerLogEntrySchema,
  type WorkerLogKind,
  WorkerLogKindSchema,
  type WorkerLogLevel,
  WorkerLogLevelSchema,
  type WorkerLogStream,
  WorkerLogStreamSchema,
  type WorkerLogsAppendedEvent,
  WorkerLogsAppendedEventSchema,
  type WorkerLogsResponse,
  WorkerLogsResponseSchema,
  type WorkerReviewTicket,
  WorkerReviewTicketSchema,
  WorkItemActionSchema,
  type WorkItemBudget,
  WorkItemBudgetPartialSchema,
  WorkItemBudgetSchema,
  type WorkItemMediaRecord,
  WorkItemMediaRecordSchema,
  type WorkItemMergeBlockerCode,
  type WorkItemMergeEligibility,
  type WorkItemMergeEligibilityPr,
  WorkItemMergeEligibilitySchema,
  type WorkItemModelUsageTag,
  WorkItemModelUsageTagSchema,
  type WorkItemRecord,
  WorkItemRecordSchema,
  type WorkItemStatus,
  WorkItemStatusSchema,
  type WorkItemType,
  WorkItemTypeSchema,
} from "../../src/domain/schemas";
import {
  type PauseWorkerDispatchInput,
  PauseWorkerDispatchInputSchema,
  type StopWorkerJobInput,
  StopWorkerJobInputSchema,
  type StopWorkerJobResponse,
  StopWorkerJobResponseSchema,
} from "../../src/domain/worker-protocol";

export { getTrustBoundaryMatches } from "../../src/domain/glob";
export type {
  ActiveReviewLease,
  ActiveVcsProviderId,
  ActorRecord,
  ActorRole,
  ActorRoleMetadata,
  ActorRoleTelemetry,
  ActorScope,
  AgentCheckpoint,
  AgentUsageEventRecord,
  AllowedMediaContentType,
  ApprovalGateRecord,
  ApproveDeviceEnrollmentInput,
  ApproveDeviceEnrollmentResponse,
  AuthenticatedActor,
  BoardEventKind,
  CommandAuthPolicy,
  CostSource,
  CostSourceBreakdown,
  CreateActorInput as CreateActorPayload,
  CreatePushSubscriptionInput,
  DenyDeviceEnrollmentInput,
  DenyDeviceEnrollmentResponse,
  DeviceAuthErrorCode,
  DeviceEnrollmentDetailResponse,
  DeviceEnrollmentStatus,
  DeviceEnrollmentSummary,
  DeviceEnrollmentsListResponse,
  ExternalWaitInfo,
  GateStatus,
  GateType,
  GiteaProjectConfig,
  GitHubProjectConfig,
  GitLabProjectConfig,
  InternalWorkItemCommand,
  MergeWorkItemPullRequestInput,
  MergeWorkItemPullRequestResult,
  ModelUsageTelemetry,
  NotifiableDomainEvent,
  NotificationCategory,
  NotificationConfigResponse,
  NotificationDescriptor,
  NotificationPreferences,
  NotificationUrgency,
  PauseWorkerDispatchInput,
  ProjectCommandResponse,
  ProjectEventRecord,
  ProjectRecord,
  ProjectRepositoryRecord,
  ProjectTelemetry,
  ProjectTelemetryTotals,
  ProjectVcsSettings,
  PublicItemCommand,
  PublicProjectCommand,
  PublicWorkItemCommand,
  PullRequestLinkRecord,
  PushNotificationPayload,
  PushSubscriptionListResponse,
  PushSubscriptionView,
  ReconcileStalePrsOutcome,
  ReconcileStalePrsResult,
  ReviewFinding,
  ReviewGateVerdict,
  ReviewSeverity,
  ReviewVerdict,
  ReviewVerdictRecord,
  ReviewVerdictSummary,
  RoleMessageRecord,
  RoleMessageStatus,
  ScopeGroupMetadata,
  ScopeOptionMetadata,
  StopWorkerJobInput,
  StopWorkerJobResponse,
  TestPushNotificationInput,
  TestPushNotificationResponse,
  TestPushNotificationResult,
  UpdateActorInput as UpdateActorPayload,
  UpdateProjectVcsSettingsPayload,
  UpdatePushSubscriptionInput,
  UsageSummary,
  VcsConnectionTestResult,
  VcsMergeMethod,
  VcsProviderId,
  VcsProviderMetadata,
  VcsWebhookDelivery,
  VerificationPacket,
  WorkerActiveJob,
  WorkerAgentRuntime,
  WorkerClientRecord,
  WorkerClientRole,
  WorkerClientStatus,
  WorkerClientsResponse,
  WorkerLogEntry,
  WorkerLogKind,
  WorkerLogLevel,
  WorkerLogStream,
  WorkerLogsAppendedEvent,
  WorkerLogsResponse,
  WorkerReviewTicket,
  WorkItemBudget,
  WorkItemCommand,
  WorkItemCommandResponse,
  WorkItemCommandType,
  WorkItemMediaRecord,
  WorkItemMergeBlockerCode,
  WorkItemMergeEligibility,
  WorkItemMergeEligibilityPr,
  WorkItemModelUsageTag,
  WorkItemRecord,
  WorkItemStatus,
  WorkItemType,
};
export {
  ACTOR_ROLE_METADATA,
  ACTOR_ROLES,
  ALLOWED_MEDIA_CONTENT_TYPES,
  ActiveReviewLeaseSchema,
  ActiveVcsProviderIdSchema,
  ActorRecordSchema,
  ActorRoleSchema,
  ActorRoleTelemetrySchema,
  ActorScopeSchema,
  AgentCheckpointSchema,
  AgentUsageEventRecordSchema,
  ApprovalGateRecordSchema,
  ApproveDeviceEnrollmentInputSchema,
  ApproveDeviceEnrollmentResponseSchema,
  AuthenticatedActorSchema,
  BOARD_EVENT_KINDS,
  BoardEventKindSchema,
  COMMAND_AUTH_POLICIES,
  CostSourceBreakdownSchema,
  CostSourceSchema,
  CreateActorInputSchema,
  CreateProjectInputSchema,
  CreatePushSubscriptionInputSchema,
  CreateWorkItemInputSchema,
  classifyBoardEventForNotification,
  DEFAULT_NOTIFICATION_PREFERENCES,
  DEFAULT_WORK_ITEM_BUDGET,
  DenyDeviceEnrollmentInputSchema,
  DenyDeviceEnrollmentResponseSchema,
  DeviceAuthErrorCodeSchema,
  DeviceEnrollmentDetailResponseSchema,
  DeviceEnrollmentStatusSchema,
  DeviceEnrollmentSummarySchema,
  DeviceEnrollmentsListResponseSchema,
  ExternalWaitInfoSchema,
  formatUserCode,
  GateStatusSchema,
  GateTypeSchema,
  GiteaProjectConfigSchema,
  GitHubProjectConfigSchema,
  GitLabProjectConfigSchema,
  hasScope,
  isSafeRelativeNotificationUrl,
  MAX_MEDIA_BYTES,
  MAX_PENDING_MEDIA_ATTACHMENTS,
  MAX_VERDICT_SUMMARY_LENGTH,
  MergeWorkItemPullRequestInputSchema,
  MergeWorkItemPullRequestResultSchema,
  ModelUsageTelemetrySchema,
  NotifiableDomainEventSchema,
  NotificationCategorySchema,
  NotificationConfigResponseSchema,
  NotificationPreferencesSchema,
  NotificationUrgencySchema,
  normalizeUserCode,
  PauseWorkerDispatchInputSchema,
  ProjectCommandResponseSchema,
  ProjectEventRecordSchema,
  ProjectRecordSchema,
  ProjectRepositoryRecordSchema,
  ProjectTelemetrySchema,
  ProjectTelemetryTotalsSchema,
  ProjectVcsSettingsViewSchema as ProjectVcsSettingsSchema,
  PullRequestLinkRecordSchema,
  PushNotificationPayloadSchema,
  PushSubscriptionListResponseSchema,
  PushSubscriptionViewSchema,
  REQUIRED_SCOPES,
  ReviewFindingSchema,
  ReviewGateVerdictSchema,
  ReviewSeveritySchema,
  ReviewVerdictRecordSchema,
  ReviewVerdictSchema,
  ReviewVerdictSummarySchema,
  ROLE_DEFAULT_SCOPES,
  RoleMessageRecordSchema,
  RoleMessageStatusSchema,
  SCOPE_GROUPS,
  sanitizeNotificationUrl,
  StopWorkerJobInputSchema,
  StopWorkerJobResponseSchema,
  TestPushNotificationInputSchema,
  TestPushNotificationResponseSchema,
  TestPushNotificationResultSchema,
  UpdateActorInputSchema,
  UpdatePushSubscriptionInputSchema,
  UpdateWorkItemInputSchema,
  UsageSummarySchema,
  VcsConnectionTestResultSchema,
  VcsMergeMethodSchema,
  VcsProviderIdSchema,
  VcsProviderMetadataSchema,
  VerificationPacketSchema,
  WILDCARD_SCOPES,
  WorkerActiveJobSchema,
  WorkerAgentRuntimeSchema,
  WorkerClientRecordSchema,
  WorkerClientRoleSchema,
  WorkerClientStatusSchema,
  WorkerClientsResponseSchema,
  WorkerLogEntrySchema,
  WorkerLogKindSchema,
  WorkerLogLevelSchema,
  WorkerLogStreamSchema,
  WorkerLogsAppendedEventSchema,
  WorkerLogsResponseSchema,
  WorkerReviewTicketSchema,
  WorkItemBudgetPartialSchema,
  WorkItemBudgetSchema,
  WorkItemCommandResponseSchema,
  WorkItemMediaRecordSchema,
  WorkItemMergeEligibilitySchema,
  WorkItemModelUsageTagSchema,
  WorkItemRecordSchema,
  WorkItemStatusSchema,
  WorkItemTypeSchema,
};

const ConfigResponseSchema = z.object({
  devMode: z.boolean(),
  version: z.string().min(1).optional(),
});

const MeResponseSchema = z.object({
  actor: AuthenticatedActorSchema,
  devBypassAuth: z.boolean().optional(),
});

const DevSeedResponseSchema = z.object({
  ok: z.literal(true),
  seeded: z.boolean(),
  projectId: z.string(),
});

const ProjectsResponseSchema = z.object({
  projects: z.array(ProjectRecordSchema),
});

const RepositoriesResponseSchema = z.object({
  repositories: z.array(ProjectRepositoryRecordSchema),
});

export const ProjectVcsResponseSchema = z.object({
  vcs: ProjectVcsSettingsViewSchema,
  providers: z.array(VcsProviderMetadataSchema),
  generatedWebhookSecret: z.string().optional(),
});

const VcsConnectionTestResponseSchema = z.object({
  result: VcsConnectionTestResultSchema,
});

export const RepositoryMutationResponseSchema = z.object({
  repository: ProjectRepositoryRecordSchema,
});

export const DeleteRepositoryResponseSchema = z.object({
  deleted: z.literal(true),
  repoId: z.string(),
});

export const ProjectBoardSchema = z.object({
  project: ProjectRecordSchema,
  items: z.array(WorkItemRecordSchema),
  countsByStatus: z.record(WorkItemStatusSchema, z.number()),
  verdictsByWorkItemId: z
    .record(z.string(), z.array(ReviewVerdictSummarySchema))
    .optional()
    .default({}),
  usageByWorkItemId: z.record(z.string(), UsageSummarySchema).optional().default({}),
});
export type ProjectBoard = z.infer<typeof ProjectBoardSchema>;

export const DagNodeSchema = z.object({
  id: z.string(),
  itemKey: z.string(),
  title: z.string(),
  status: WorkItemStatusSchema,
  priority: z.number(),
  type: WorkItemTypeSchema,
});
export type DagNode = z.infer<typeof DagNodeSchema>;

export const DagEdgeSchema = z.object({
  blockerId: z.string(),
  blockedId: z.string(),
});
export type DagEdge = z.infer<typeof DagEdgeSchema>;

export const ProjectDagSchema = z.object({
  projectId: z.string(),
  nodes: z.array(DagNodeSchema),
  edges: z.array(DagEdgeSchema),
  metrics: z.object({
    layers: z.record(z.string(), z.number()),
    criticalPathIds: z.array(z.string()),
    unlockImpact: z.record(z.string(), z.number()),
  }),
});
export type ProjectDag = z.infer<typeof ProjectDagSchema>;

export const PendingGateInboxItemSchema = ApprovalGateRecordSchema.extend({
  itemKey: z.string(),
  workItemTitle: z.string(),
  workItemPriority: z.number().int().optional(),
  workItemUpdatedAt: z.string().optional(),
});
export type PendingGateInboxItem = z.infer<typeof PendingGateInboxItemSchema>;

export const ProjectInboxSchema = z.object({
  projectId: z.string(),
  trustBoundaryGlobs: z.array(z.string()).optional(),
  pendingGates: z.array(PendingGateInboxItemSchema),
  quarantinedItems: z.array(WorkItemRecordSchema),
  awaitingSpecApprovalItems: z.array(WorkItemRecordSchema).optional().default([]),
  verdictsByWorkItemId: z
    .record(z.string(), z.array(ReviewVerdictSummarySchema))
    .optional()
    .default({}),
});
export type ProjectInbox = z.infer<typeof ProjectInboxSchema>;

export const DepSummarySchema = z.object({
  id: z.string(),
  itemKey: z.string(),
  title: z.string(),
  status: WorkItemStatusSchema,
});
export type DepSummary = z.infer<typeof DepSummarySchema>;

export const WorkItemDetailSchema = z.object({
  workItem: WorkItemRecordSchema,
  permalink: z.string().optional(),
  project: ProjectRecordSchema,
  parent: DepSummarySchema.nullable().optional().default(null),
  children: z.array(DepSummarySchema).optional().default([]),
  targetRepo: ProjectRepositoryRecordSchema.nullable().optional().default(null),
  checkpoints: z.array(AgentCheckpointSchema),
  blockers: z.array(DepSummarySchema),
  blockedItems: z.array(DepSummarySchema),
  pullRequests: z.array(PullRequestLinkRecordSchema),
  reviewFindings: z.array(ReviewFindingSchema),
  reviewVerdicts: z.array(ReviewVerdictRecordSchema).optional().default([]),
  lastReviewedSha: z.string().nullable().optional().default(null),
  openBlockers: z
    .array(
      ReviewFindingSchema.extend({
        workItemId: z.string().optional(),
        isResolved: z.boolean().optional(),
      })
    )
    .optional()
    .default([]),
  media: z.array(WorkItemMediaRecordSchema).optional().default([]),
  approvalGates: z.array(ApprovalGateRecordSchema),
  allowedActions: z.array(WorkItemActionSchema).default([]),
  mergeEligibility: WorkItemMergeEligibilitySchema.optional(),
  events: z.array(ProjectEventRecordSchema).optional().default([]),
  trajectoryEvents: z.array(ProjectEventRecordSchema).optional(),
  roleMessages: z.array(RoleMessageRecordSchema).optional().default([]),
  usageSummary: UsageSummarySchema.optional(),
  usageEvents: z.array(AgentUsageEventRecordSchema).optional().default([]),
  artifactUris: z.array(
    z.object({
      r2Key: z.string(),
      uri: z.string(),
    })
  ),
});
export type WorkItemDetail = z.infer<typeof WorkItemDetailSchema>;

const ErrorEnvelopeSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
  }),
});

export const BoardEventSchema = z.looseObject({
  kind: z.enum([...BoardEventKindSchema.options, "pong"]),
  projectId: z.string().optional(),
  workItemId: z.string().nullable().optional(),
  itemKey: z.string().nullable().optional(),
  seq: z.number().int().optional(),
  timestamp: z.string(),
});
export type BoardEvent = z.infer<typeof BoardEventSchema>;

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function requestJson<T>(input: string, schema: z.ZodType<T>, init?: RequestInit): Promise<T> {
  const response = await fetch(input, {
    credentials: "same-origin",
    ...init,
  });

  const text = await response.text();
  let parsedBody: unknown = null;
  if (text.length > 0) {
    try {
      parsedBody = JSON.parse(text);
    } catch {
      if (!response.ok) {
        throw new ApiError(response.status, "HTTP_ERROR", `Request failed (${response.status})`);
      }
      throw new ApiError(response.status, "INVALID_JSON", "Server returned non-JSON response");
    }
  }

  if (!response.ok) {
    const errParsed = ErrorEnvelopeSchema.safeParse(parsedBody);
    if (errParsed.success) {
      throw new ApiError(response.status, errParsed.data.error.code, errParsed.data.error.message);
    }
    throw new ApiError(response.status, "HTTP_ERROR", `Request failed (${response.status})`);
  }

  return schema.parse(parsedBody);
}

export async function fetchConfig(): Promise<{ devMode: boolean; version?: string }> {
  return requestJson("/api/v1/config", ConfigResponseSchema);
}

export async function fetchMe(): Promise<{
  actor: AuthenticatedActor;
  devBypassAuth?: boolean;
}> {
  return requestJson("/api/v1/me", MeResponseSchema);
}

export async function triggerDevSeed(): Promise<{
  ok: true;
  seeded: boolean;
  projectId: string;
}> {
  return requestJson("/api/v1/dev/seed", DevSeedResponseSchema, {
    method: "POST",
  });
}

export async function fetchProjects(): Promise<ProjectRecord[]> {
  const res = await requestJson("/api/v1/projects", ProjectsResponseSchema);
  return res.projects;
}

export type CreateProjectPayload = z.input<typeof CreateProjectInputSchema>;

const CreateProjectResponseSchema = z.object({
  project: ProjectRecordSchema,
});

/** Creates a new project via the REST API. */
export async function createProject(payload: CreateProjectPayload): Promise<ProjectRecord> {
  const res = await requestJson("/api/v1/projects", CreateProjectResponseSchema, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return res.project;
}

export async function fetchProjectRepositories(
  projectId: string
): Promise<ProjectRepositoryRecord[]> {
  const res = await requestJson(
    `/api/v1/projects/${encodeURIComponent(projectId)}/repositories`,
    RepositoriesResponseSchema
  );
  return res.repositories;
}

/** Fetches per-project VCS settings and available provider metadata. */
export async function fetchProjectVcsSettings(
  projectId: string
): Promise<{ vcs: ProjectVcsSettings; providers: VcsProviderMetadata[] }> {
  return requestJson(
    `/api/v1/projects/${encodeURIComponent(projectId)}/vcs`,
    ProjectVcsResponseSchema
  );
}

/** Updates per-project VCS settings and returns the refreshed sanitized settings view. */
export async function updateProjectVcsSettings(
  projectId: string,
  payload: UpdateProjectVcsSettingsPayload
): Promise<{
  vcs: ProjectVcsSettings;
  providers: VcsProviderMetadata[];
  generatedWebhookSecret?: string;
}> {
  return requestJson(
    `/api/v1/projects/${encodeURIComponent(projectId)}/vcs`,
    ProjectVcsResponseSchema,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }
  );
}

/** Dry-runs or runs stale open PR/MR reconciliation for one project. */
export async function reconcileProjectPullRequests(
  projectId: string,
  body: { dryRun: boolean; minAgeSeconds: number; limit: number }
): Promise<ReconcileStalePrsResult> {
  return requestJson(
    `/api/v1/projects/${encodeURIComponent(projectId)}/vcs/reconcile-prs`,
    ReconcileStalePrsResultSchema,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }
  );
}

/** Lists accepted webhook deliveries recorded for one project. */
export async function fetchProjectWebhookDeliveries(
  projectId: string,
  options?: { limit?: number; signal?: AbortSignal }
): Promise<VcsWebhookDelivery[]> {
  const params = new URLSearchParams();
  if (options?.limit !== undefined) {
    params.set("limit", String(options.limit));
  }
  const query = params.size > 0 ? `?${params.toString()}` : "";
  const res = await requestJson(
    `/api/v1/projects/${encodeURIComponent(projectId)}/vcs/webhook-deliveries${query}`,
    VcsWebhookDeliveriesResponseSchema,
    { signal: options?.signal }
  );
  return res.deliveries;
}

/** Tests the currently saved VCS provider credentials and API connectivity for a project. */
export async function testProjectVcsConnection(
  projectId: string
): Promise<VcsConnectionTestResult> {
  const res = await requestJson(
    `/api/v1/projects/${encodeURIComponent(projectId)}/vcs/test`,
    VcsConnectionTestResponseSchema,
    {
      method: "POST",
    }
  );
  return res.result;
}

/** Registers a new connected repository on a project. */
export async function createProjectRepository(
  projectId: string,
  payload: {
    provider?: ActiveVcsProviderId;
    owner: string;
    repo: string;
    defaultBranch?: string;
    installationId?: number;
    autoMergeEnabled?: boolean;
  }
): Promise<ProjectRepositoryRecord> {
  const res = await requestJson(
    `/api/v1/projects/${encodeURIComponent(projectId)}/repositories`,
    RepositoryMutationResponseSchema,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }
  );
  return res.repository;
}

/** Updates settings for a connected project repository. */
export async function updateProjectRepository(
  projectId: string,
  repoId: string,
  payload: {
    defaultBranch?: string;
    installationId?: number;
    autoMergeEnabled?: boolean;
  }
): Promise<ProjectRepositoryRecord> {
  const res = await requestJson(
    `/api/v1/projects/${encodeURIComponent(projectId)}/repositories/${encodeURIComponent(repoId)}`,
    RepositoryMutationResponseSchema,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }
  );
  return res.repository;
}

/** Removes a connected repository from a project. */
export async function deleteProjectRepository(
  projectId: string,
  repoId: string
): Promise<{ deleted: true; repoId: string }> {
  return requestJson(
    `/api/v1/projects/${encodeURIComponent(projectId)}/repositories/${encodeURIComponent(repoId)}`,
    DeleteRepositoryResponseSchema,
    {
      method: "DELETE",
    }
  );
}

export async function fetchProjectBoard(projectId: string): Promise<ProjectBoard> {
  return requestJson(`/api/v1/projects/${encodeURIComponent(projectId)}/board`, ProjectBoardSchema);
}

export async function fetchProjectDag(projectId: string): Promise<ProjectDag> {
  return requestJson(`/api/v1/projects/${encodeURIComponent(projectId)}/dag`, ProjectDagSchema);
}

export async function fetchProjectInbox(projectId: string): Promise<ProjectInbox> {
  return requestJson(`/api/v1/projects/${encodeURIComponent(projectId)}/inbox`, ProjectInboxSchema);
}

export type BootReport = z.infer<typeof McpGetBootReportOutputSchema>;
export type LaneEventsPage = z.infer<typeof McpPollLaneEventsOutputSchema>;

function setOptionalLane(params: URLSearchParams, lane: string | undefined): void {
  const trimmed = lane?.trim();
  if (trimmed) {
    params.set("lane", trimmed);
  }
}

/** Observes a boot report. Always sends markSeen=false so mail stays unread. */
export async function fetchBootReport(
  projectId: string,
  options: { roleId: string; lane?: string; signal?: AbortSignal }
): Promise<BootReport> {
  const params = new URLSearchParams();
  params.set("roleId", options.roleId);
  params.set("markSeen", "false");
  setOptionalLane(params, options.lane);
  return requestJson(
    `/api/v1/projects/${encodeURIComponent(projectId)}/boot-report?${params.toString()}`,
    McpGetBootReportOutputSchema,
    { signal: options.signal }
  );
}

/** Observes the event tail. Does not advance the role cursor and keeps handled bus lines. */
export async function fetchLaneEvents(
  projectId: string,
  options: {
    roleId: string;
    lane?: string;
    afterSeq: number;
    limit: number;
    signal?: AbortSignal;
  }
): Promise<LaneEventsPage> {
  const params = new URLSearchParams();
  params.set("roleId", options.roleId);
  setOptionalLane(params, options.lane);
  params.set("afterSeq", String(options.afterSeq));
  params.set("limit", String(options.limit));
  params.set("advanceCursor", "false");
  params.set("includeHandledBus", "true");
  return requestJson(
    `/api/v1/projects/${encodeURIComponent(projectId)}/events?${params.toString()}`,
    McpPollLaneEventsOutputSchema,
    { signal: options.signal }
  );
}

/** Lists role-bus messages for one recipient. This read does not change message status. */
export async function fetchRoleMessages(
  projectId: string,
  options: {
    toRole: string;
    status: RoleMessageStatus;
    lane?: string;
    limit: number;
    signal?: AbortSignal;
  }
): Promise<RoleMessageRecord[]> {
  const params = new URLSearchParams();
  params.set("toRole", options.toRole);
  params.set("status", options.status);
  params.set("limit", String(options.limit));
  setOptionalLane(params, options.lane);
  const res = await requestJson(
    `/api/v1/projects/${encodeURIComponent(projectId)}/role-messages?${params.toString()}`,
    RoleMessageListResponseSchema,
    { signal: options.signal }
  );
  return res.messages;
}

/** Marks one role message seen or archived. Requires tasks:write on the server. */
export async function ackRoleMessage(
  messageId: string,
  status: "seen" | "archived"
): Promise<RoleMessageRecord> {
  const res = await requestJson(
    `/api/v1/role-messages/${encodeURIComponent(messageId)}/ack`,
    McpAckRoleMessageOutputSchema,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status }),
    }
  );
  return res.message;
}

export async function fetchProjectTelemetry(projectId: string): Promise<ProjectTelemetry> {
  return requestJson(
    `/api/v1/projects/${encodeURIComponent(projectId)}/telemetry`,
    ProjectTelemetrySchema
  );
}

/** Fetches connected (and optionally disconnected) worker clients for a project. */
export async function fetchProjectWorkers(
  projectId: string,
  includeDisconnected = true
): Promise<WorkerClientsResponse> {
  const query = includeDisconnected ? "true" : "false";
  return requestJson(
    `/api/v1/projects/${encodeURIComponent(projectId)}/workers?includeDisconnected=${query}`,
    WorkerClientsResponseSchema
  );
}

/** Pauses worker dispatch for a project so connected workers stop claiming new work. */
export async function pauseProjectWorkers(
  projectId: string,
  input?: PauseWorkerDispatchInput
): Promise<WorkerClientsResponse> {
  return requestJson(
    `/api/v1/projects/${encodeURIComponent(projectId)}/workers/pause`,
    WorkerClientsResponseSchema,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input ?? {}),
    }
  );
}

/** Resumes worker dispatch for a project so connected workers can claim new work again. */
export async function resumeProjectWorkers(projectId: string): Promise<WorkerClientsResponse> {
  return requestJson(
    `/api/v1/projects/${encodeURIComponent(projectId)}/workers/resume`,
    WorkerClientsResponseSchema,
    {
      method: "POST",
    }
  );
}

/** Requests a force stop for a running job on a connected worker client. */
export async function stopProjectWorkerJob(
  projectId: string,
  input: StopWorkerJobInput
): Promise<StopWorkerJobResponse> {
  const validated = StopWorkerJobInputSchema.parse(input);
  return requestJson(
    `/api/v1/projects/${encodeURIComponent(projectId)}/worker-jobs/stop`,
    StopWorkerJobResponseSchema,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validated),
    }
  );
}

export interface WorkerLogsQueryParams {
  clientId?: string;
  workItemId?: string;
  runId?: string;
  kind?: WorkerLogKind;
  level?: WorkerLogLevel;
  stream?: WorkerLogStream;
  afterId?: number;
  beforeId?: number;
  limit?: number;
}

/** Fetches persisted worker logs and lifecycle events for a project. */
export async function fetchProjectWorkerLogs(
  projectId: string,
  params?: WorkerLogsQueryParams,
  options?: { signal?: AbortSignal }
): Promise<WorkerLogsResponse> {
  const search = new URLSearchParams();
  if (params) {
    if (params.clientId !== undefined) search.set("clientId", params.clientId);
    if (params.workItemId !== undefined) search.set("workItemId", params.workItemId);
    if (params.runId !== undefined) search.set("runId", params.runId);
    if (params.kind !== undefined) search.set("kind", params.kind);
    if (params.level !== undefined) search.set("level", params.level);
    if (params.stream !== undefined) search.set("stream", params.stream);
    if (params.afterId !== undefined) search.set("afterId", String(params.afterId));
    if (params.beforeId !== undefined) search.set("beforeId", String(params.beforeId));
    if (params.limit !== undefined) search.set("limit", String(params.limit));
  }
  const qs = search.toString();
  const basePath = `/api/v1/projects/${encodeURIComponent(projectId)}/worker-logs`;
  return requestJson(
    qs.length > 0 ? `${basePath}?${qs}` : basePath,
    WorkerLogsResponseSchema,
    options?.signal ? { signal: options.signal } : undefined
  );
}

export async function fetchWorkItemDetail(
  workItemId: string,
  options?: { signal?: AbortSignal }
): Promise<WorkItemDetail> {
  return requestJson(
    `/api/v1/work-items/${encodeURIComponent(workItemId)}`,
    WorkItemDetailSchema,
    options?.signal ? { signal: options.signal } : undefined
  );
}

export async function fetchVerificationPacket(
  r2Key: string,
  options?: { signal?: AbortSignal }
): Promise<VerificationPacket> {
  return requestJson(
    `/api/v1/artifacts/${encodeURIComponent(r2Key)}`,
    VerificationPacketSchema,
    options?.signal ? { signal: options.signal } : undefined
  );
}

function isCommandResponseFor<C extends PublicItemCommand>(
  res: WorkItemCommandResponse,
  commandType: C["type"]
): res is Extract<WorkItemCommandResponse, { command: C["type"] }> {
  return res.command === commandType;
}

/** Sends a typed public project command to the server and validates the response schema. */
export async function sendProjectCommand(
  projectId: string,
  command: PublicProjectCommand
): Promise<ProjectCommandResponse> {
  const res = await requestJson(
    `/api/v1/projects/${encodeURIComponent(projectId)}/commands`,
    ProjectCommandResponseSchema,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(command),
    }
  );
  if (res.command !== command.type) {
    throw new ApiError(
      502,
      "COMMAND_MISMATCH",
      `Expected response for command '${command.type}' but received '${res.command}'`
    );
  }
  return res;
}

/** Sends a typed public work-item command and returns the narrowed response for that command. */
export async function sendWorkItemCommand<C extends PublicItemCommand>(
  workItemId: string,
  command: C
): Promise<Extract<WorkItemCommandResponse, { command: C["type"] }>> {
  const res = await requestJson(
    `/api/v1/work-items/${encodeURIComponent(workItemId)}/commands`,
    WorkItemCommandResponseSchema,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(command),
    }
  );
  if (!isCommandResponseFor<C>(res, command.type)) {
    throw new ApiError(
      502,
      "COMMAND_MISMATCH",
      `Expected response for command '${command.type}' but received '${res.command}'`
    );
  }
  return res;
}

export type CreateWorkItemPayload = z.input<typeof CreateWorkItemInputSchema>;

export async function createWorkItem(
  projectId: string,
  payload: CreateWorkItemPayload
): Promise<WorkItemRecord> {
  const { type: itemType, ...rest } = payload;
  const res = await sendProjectCommand(projectId, {
    type: "create_work_item",
    ...rest,
    itemType,
  });
  return res.workItem;
}

export type UpdateWorkItemMetadataPatch = Omit<
  Extract<PublicItemCommand, { type: "update_work_item_metadata" }>,
  "type"
>;

export async function updateWorkItemMetadata(
  workItemId: string,
  patch: UpdateWorkItemMetadataPatch
): Promise<WorkItemRecord> {
  const res = await sendWorkItemCommand(workItemId, {
    type: "update_work_item_metadata",
    ...patch,
  });
  return res.workItem;
}

export async function changeWorkItemStatus(
  workItemId: string,
  toStatus: WorkItemStatus,
  options?: Omit<Extract<PublicItemCommand, { type: "change_status" }>, "type" | "toStatus">
): Promise<WorkItemRecord> {
  const res = await sendWorkItemCommand(workItemId, {
    type: "change_status",
    toStatus,
    ...options,
  });
  return res.workItem;
}

export async function approveSpec(
  workItemId: string,
  options?: Omit<Extract<PublicItemCommand, { type: "approve_spec" }>, "type">
): Promise<WorkItemRecord> {
  const res = await sendWorkItemCommand(workItemId, {
    type: "approve_spec",
    ...options,
  });
  return res.workItem;
}

export async function requestSpecChanges(
  workItemId: string,
  reason: string,
  options?: Omit<Extract<PublicItemCommand, { type: "request_spec_changes" }>, "type" | "reason">
): Promise<WorkItemRecord> {
  const res = await sendWorkItemCommand(workItemId, {
    type: "request_spec_changes",
    reason,
    ...options,
  });
  return res.workItem;
}

export type UpdateWorkItemPayload = z.input<typeof UpdateWorkItemInputSchema>;

export const UpdateWorkItemResponseSchema = z.object({
  workItem: WorkItemRecordSchema,
  permalink: z.string().optional(),
});

/** Legacy PATCH helper retained for backwards compatibility; prefer sendWorkItemCommand helpers. */
export async function updateWorkItem(
  workItemId: string,
  payload: UpdateWorkItemPayload
): Promise<WorkItemRecord> {
  const res = await requestJson(
    `/api/v1/work-items/${encodeURIComponent(workItemId)}`,
    UpdateWorkItemResponseSchema,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }
  );
  return res.workItem;
}

export async function addDependency(blockedId: string, blockerId: string): Promise<void> {
  await sendWorkItemCommand(blockedId, { type: "add_dependency", blockerId });
}

export async function removeDependency(blockedId: string, blockerId: string): Promise<void> {
  await sendWorkItemCommand(blockedId, { type: "remove_dependency", blockerId });
}

const DecideGateResponseSchema = z.object({
  gate: ApprovalGateRecordSchema,
  status: WorkItemStatusSchema,
});

export async function decideApprovalGateCommand(
  workItemId: string,
  gateId: string,
  decision: "approved" | "rejected",
  decisionNote?: string
): Promise<{ gate: ApprovalGateRecord; status: WorkItemStatus }> {
  const trimmedNote = decisionNote?.trim();
  const res = await sendWorkItemCommand(workItemId, {
    type: "decide_approval_gate",
    gateId,
    decision,
    decisionNote: trimmedNote && trimmedNote.length > 0 ? trimmedNote : undefined,
  });
  return { gate: res.gate, status: res.status };
}

/** Legacy gate decision helper retained when workItemId is unavailable; prefer decideApprovalGateCommand. */
export async function decideApprovalGate(
  gateId: string,
  decision: "approved" | "rejected",
  decisionNote?: string
): Promise<{ gate: ApprovalGateRecord; status: WorkItemStatus }> {
  return requestJson(
    `/api/v1/approval-gates/${encodeURIComponent(gateId)}/decide`,
    DecideGateResponseSchema,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        decision,
        decisionNote:
          decisionNote && decisionNote.trim().length > 0 ? decisionNote.trim() : undefined,
      }),
    }
  );
}

export async function resetQuarantine(
  workItemId: string,
  budgetOverride?: Partial<WorkItemBudget>
): Promise<{ status: WorkItemStatus; budget: WorkItemBudget }> {
  const res = await sendWorkItemCommand(workItemId, {
    type: "reset_quarantine",
    budgetOverride,
  });
  return { status: res.status, budget: res.budget };
}

export async function resumeFromExternal(
  workItemId: string,
  input?: { outcome?: string; reason?: string }
): Promise<{ status: WorkItemStatus }> {
  const res = await sendWorkItemCommand(workItemId, {
    type: "resume_from_external",
    ...input,
  });
  return { status: res.status };
}

export async function declareBlocker(
  workItemId: string,
  input: { fencingToken: number; reason: string }
): Promise<{ status: WorkItemStatus }> {
  const res = await sendWorkItemCommand(workItemId, {
    type: "declare_blocker",
    ...input,
  });
  return { status: res.status };
}

/** Merges the eligible pull request for a work item via the human-gated REST API. */
export async function mergeWorkItemPullRequest(
  workItemId: string,
  input?: MergeWorkItemPullRequestInput
): Promise<MergeWorkItemPullRequestResult> {
  const validated = input ? MergeWorkItemPullRequestInputSchema.parse(input) : undefined;
  return requestJson(
    `/api/v1/work-items/${encodeURIComponent(workItemId)}/merge-pr`,
    MergeWorkItemPullRequestResultSchema,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validated ?? {}),
    }
  );
}

export const ActorsListResponseSchema = z.object({
  actors: z.array(ActorRecordSchema),
});

export const ActorTokenMutationResponseSchema = z.object({
  actor: ActorRecordSchema,
  token: z.string(),
});

export const ActorMutationResponseSchema = z.object({
  actor: ActorRecordSchema,
});

/** Lists control-plane actors, optionally filtered by role. */
export async function fetchActors(
  role?: ActorRole,
  options?: { signal?: AbortSignal }
): Promise<ActorRecord[]> {
  const path = role ? `/api/v1/actors?role=${encodeURIComponent(role)}` : "/api/v1/actors";
  const res = await requestJson(
    path,
    ActorsListResponseSchema,
    options?.signal ? { signal: options.signal } : undefined
  );
  return res.actors;
}

/** Provisions a new actor and returns its one-time plaintext bearer token. */
export async function createActorToken(
  payload: CreateActorInput
): Promise<{ actor: ActorRecord; token: string }> {
  return requestJson("/api/v1/actors", ActorTokenMutationResponseSchema, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

/** Updates an actor's display name, role, scopes, or active status. */
export async function updateActorRecord(
  actorId: string,
  payload: UpdateActorInput
): Promise<ActorRecord> {
  const res = await requestJson(
    `/api/v1/actors/${encodeURIComponent(actorId)}`,
    ActorMutationResponseSchema,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }
  );
  return res.actor;
}

/** Rotates (or issues) a new bearer token for an existing actor. */
export async function rotateActorToken(
  actorId: string
): Promise<{ actor: ActorRecord; token: string }> {
  return requestJson(
    `/api/v1/actors/${encodeURIComponent(actorId)}/rotate-token`,
    ActorTokenMutationResponseSchema,
    {
      method: "POST",
    }
  );
}

/** Revokes an actor's active bearer token without deleting the actor record. */
export async function revokeActorToken(actorId: string): Promise<ActorRecord> {
  const res = await requestJson(
    `/api/v1/actors/${encodeURIComponent(actorId)}/revoke-token`,
    ActorMutationResponseSchema,
    {
      method: "POST",
    }
  );
  return res.actor;
}

/** Lists worker-client device authorization requests, optionally filtered by status. */
export async function fetchDeviceEnrollments(
  status?: DeviceEnrollmentStatus,
  options?: { signal?: AbortSignal }
): Promise<DeviceEnrollmentSummary[]> {
  const path = status
    ? `/api/v1/device-auth/requests?status=${encodeURIComponent(status)}`
    : "/api/v1/device-auth/requests";
  const res = await requestJson(
    path,
    DeviceEnrollmentsListResponseSchema,
    options?.signal ? { signal: options.signal } : undefined
  );
  return res.enrollments;
}

/** Fetches a single worker-client device authorization request by user code. */
export async function fetchDeviceEnrollment(
  code: string,
  options?: { signal?: AbortSignal }
): Promise<DeviceEnrollmentSummary> {
  const res = await requestJson(
    `/api/v1/device-auth/requests/${encodeURIComponent(code)}`,
    DeviceEnrollmentDetailResponseSchema,
    options?.signal ? { signal: options.signal } : undefined
  );
  return res.enrollment;
}

/** Approves a pending worker-client device authorization request. */
export async function approveDeviceEnrollment(
  code: string,
  payload: ApproveDeviceEnrollmentInput
): Promise<ApproveDeviceEnrollmentResponse> {
  return requestJson(
    `/api/v1/device-auth/requests/${encodeURIComponent(code)}/approve`,
    ApproveDeviceEnrollmentResponseSchema,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }
  );
}

/** Denies a pending worker-client device authorization request. */
export async function denyDeviceEnrollment(
  code: string,
  payload?: DenyDeviceEnrollmentInput
): Promise<DenyDeviceEnrollmentResponse> {
  return requestJson(
    `/api/v1/device-auth/requests/${encodeURIComponent(code)}/deny`,
    DenyDeviceEnrollmentResponseSchema,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload ?? {}),
    }
  );
}

const PushSubscriptionMutationResponseSchema = z.object({
  subscription: PushSubscriptionViewSchema,
});

const DeletePushSubscriptionResponseSchema = z.object({
  deleted: z.literal(true),
  id: z.string(),
});

/** Fetches Web Push configuration and default notification categories. */
export async function fetchNotificationConfig(): Promise<NotificationConfigResponse> {
  return requestJson("/api/v1/notifications/config", NotificationConfigResponseSchema);
}

/** Lists registered Web Push subscriptions for the current actor. */
export async function fetchPushSubscriptions(): Promise<PushSubscriptionView[]> {
  const res = await requestJson(
    "/api/v1/notifications/subscriptions",
    PushSubscriptionListResponseSchema
  );
  return res.subscriptions;
}

/** Registers a Web Push subscription for the current browser/device. */
export async function createPushSubscription(
  input: CreatePushSubscriptionInput
): Promise<PushSubscriptionView> {
  const res = await requestJson(
    "/api/v1/notifications/subscriptions",
    PushSubscriptionMutationResponseSchema,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    }
  );
  return res.subscription;
}

/** Updates scope, label, categories, or enabled state for a push subscription. */
export async function updatePushSubscription(
  id: string,
  input: UpdatePushSubscriptionInput
): Promise<PushSubscriptionView> {
  const res = await requestJson(
    `/api/v1/notifications/subscriptions/${encodeURIComponent(id)}`,
    PushSubscriptionMutationResponseSchema,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    }
  );
  return res.subscription;
}

/** Removes a registered Web Push subscription by ID. */
export async function deletePushSubscription(id: string): Promise<void> {
  await requestJson(
    `/api/v1/notifications/subscriptions/${encodeURIComponent(id)}`,
    DeletePushSubscriptionResponseSchema,
    {
      method: "DELETE",
    }
  );
}

/** Triggers a test Web Push notification for one or all active subscriptions. */
export async function sendTestPushNotification(
  input?: TestPushNotificationInput
): Promise<TestPushNotificationResponse> {
  return requestJson("/api/v1/notifications/test", TestPushNotificationResponseSchema, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input ?? {}),
  });
}

export interface UploadWorkItemMediaInput {
  file: File;
  label?: string;
  pairGroup?: string;
  pairRole?: "before" | "after";
}

const UploadWorkItemMediaResponseSchema = z.object({
  media: WorkItemMediaRecordSchema,
});

/** Uploads a reference image file to a work item via multipart FormData. */
export async function uploadWorkItemMedia(
  workItemId: string,
  input: UploadWorkItemMediaInput
): Promise<WorkItemMediaRecord> {
  const formData = new FormData();
  formData.append("file", input.file);
  const label = input.label?.trim();
  if (label) {
    formData.append("label", label);
  }
  const pairGroup = input.pairGroup?.trim();
  if (pairGroup) {
    formData.append("pairGroup", pairGroup);
  }
  if (input.pairRole) {
    formData.append("pairRole", input.pairRole);
  }
  const res = await requestJson(
    `/api/v1/work-items/${encodeURIComponent(workItemId)}/media`,
    UploadWorkItemMediaResponseSchema,
    {
      method: "POST",
      body: formData,
    }
  );
  return res.media;
}

export type SocketStatus = "connected" | "reconnecting" | "offline";
const PROVIDER_DISPLAY_NAMES: Record<ActiveVcsProviderId, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  gitea: "Gitea",
  forgejo: "Forgejo",
};

/** Formats an active VCS provider identifier into its UI display name. */
export function formatProviderDisplayName(provider: ActiveVcsProviderId): string {
  return PROVIDER_DISPLAY_NAMES[provider];
}

/** Formats a pull request or merge request label based on provider or URL pattern. */
export function formatPrLabel(
  prNumber: number,
  provider?: ActiveVcsProviderId | null,
  prUrl?: string
): string {
  const isGitLabMr =
    provider === "gitlab" || (provider == null && Boolean(prUrl?.includes("/-/merge_requests/")));
  return isGitLabMr ? `MR !${prNumber}` : `PR #${prNumber}`;
}
