import { z } from "zod";

export const WorkItemStatusSchema = z.enum([
  "backlog",
  "ready",
  "leased",
  "in_progress",
  "awaiting_external",
  "in_review",
  "changes_requested",
  "awaiting_human_approval",
  "blocked",
  "done",
  "quarantined",
  "canceled",
]);
export type WorkItemStatus = z.infer<typeof WorkItemStatusSchema>;

export const WorkItemTypeSchema = z.enum(["epic", "feature", "bug", "chore", "spike"]);
export type WorkItemType = z.infer<typeof WorkItemTypeSchema>;

export const ActorRoleSchema = z.enum([
  "human",
  "builder_agent",
  "reviewer_agent",
  "triage_agent",
  "system",
]);
export type ActorRole = z.infer<typeof ActorRoleSchema>;

export const GateTypeSchema = z.enum([
  "trust_boundary",
  "budget_override",
  "production_action",
  "pr_merge",
]);
export type GateType = z.infer<typeof GateTypeSchema>;

export const GateStatusSchema = z.enum(["pending", "approved", "rejected"]);
export type GateStatus = z.infer<typeof GateStatusSchema>;

export const ReviewVerdictSchema = z.enum(["approved", "changes_requested", "comment"]);
export type ReviewVerdict = z.infer<typeof ReviewVerdictSchema>;

export const ReviewSeveritySchema = z.enum(["info", "warning", "error", "critical"]);
export type ReviewSeverity = z.infer<typeof ReviewSeveritySchema>;

export const ReviewGateVerdictSchema = z.enum(["pass", "block", "error"]);
export type ReviewGateVerdict = z.infer<typeof ReviewGateVerdictSchema>;

export const ExternalWaitInfoSchema = z.object({
  externalRef: z.string(),
  checkCommand: z.string(),
  remainingWork: z.string(),
  gitHeadSha: z.string().nullable(),
  pausedAt: z.string(),
  actorId: z.string(),
});
export type ExternalWaitInfo = z.infer<typeof ExternalWaitInfoSchema>;

export const WorkItemBudgetSchema = z.object({
  maxAttempts: z.number(),
  maxFixRounds: z.number(),
  maxAgentTurns: z.number(),
  maxCostUsd: z.number(),
});
export type WorkItemBudget = z.infer<typeof WorkItemBudgetSchema>;

export const ProjectRecordSchema = z.object({
  id: z.string(),
  key: z.string(),
  name: z.string(),
  description: z.string(),
  defaultBudget: WorkItemBudgetSchema,
  trustBoundaryGlobs: z.array(z.string()),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectRecord = z.infer<typeof ProjectRecordSchema>;

export const VcsProviderIdSchema = z.enum(["none", "github", "gitlab", "gitea", "forgejo"]);
export type VcsProviderId = z.infer<typeof VcsProviderIdSchema>;

export const ActiveVcsProviderIdSchema = z.enum(["github", "gitlab", "gitea", "forgejo"]);
export type ActiveVcsProviderId = z.infer<typeof ActiveVcsProviderIdSchema>;

export const VcsMergeMethodSchema = z.enum(["MERGE", "SQUASH", "REBASE"]);
export type VcsMergeMethod = z.infer<typeof VcsMergeMethodSchema>;

export const VcsConnectionTestResultSchema = z.object({
  ok: z.boolean(),
  provider: ActiveVcsProviderIdSchema,
  apiBaseUrl: z.string(),
  account: z.string().nullable(),
  message: z.string(),
  statusCode: z.number().optional(),
});
export type VcsConnectionTestResult = z.infer<typeof VcsConnectionTestResultSchema>;

export const VcsProviderMetadataSchema = z.object({
  id: VcsProviderIdSchema,
  displayName: z.string(),
  description: z.string(),
  supportsWebhooks: z.boolean(),
  supportsPrComments: z.boolean(),
  supportsAutoMerge: z.boolean(),
});
export type VcsProviderMetadata = z.infer<typeof VcsProviderMetadataSchema>;

export const GitHubProjectConfigSchema = z.object({
  apiBaseUrl: z.string(),
  appId: z.string().nullable(),
  defaultInstallationId: z.number().nullable(),
});
export type GitHubProjectConfig = z.infer<typeof GitHubProjectConfigSchema>;

export const GitLabProjectConfigSchema = z.object({
  apiBaseUrl: z.string(),
  mergeMethod: VcsMergeMethodSchema,
});
export type GitLabProjectConfig = z.infer<typeof GitLabProjectConfigSchema>;

export const GiteaProjectConfigSchema = z.object({
  apiBaseUrl: z.string(),
  mergeMethod: VcsMergeMethodSchema,
});
export type GiteaProjectConfig = z.infer<typeof GiteaProjectConfigSchema>;

const TokenProviderSecretsStatusSchema = z.object({
  hasAccessToken: z.boolean(),
  hasWebhookSecret: z.boolean(),
});

export const ProjectVcsSettingsSchema = z.discriminatedUnion("provider", [
  z.object({
    projectId: z.string(),
    provider: z.literal("none"),
    enabled: z.literal(false),
    webhookUrl: z.null(),
    config: z.record(z.string(), z.never()),
    secretsStatus: z.record(z.string(), z.never()),
    updatedAt: z.string().nullable(),
  }),
  z.object({
    projectId: z.string(),
    provider: z.literal("github"),
    enabled: z.boolean(),
    webhookUrl: z.string(),
    config: GitHubProjectConfigSchema,
    secretsStatus: z.object({
      hasPrivateKey: z.boolean(),
      hasAccessToken: z.boolean(),
      hasWebhookSecret: z.boolean(),
    }),
    updatedAt: z.string().nullable(),
  }),
  z.object({
    projectId: z.string(),
    provider: z.literal("gitlab"),
    enabled: z.boolean(),
    webhookUrl: z.string(),
    config: GitLabProjectConfigSchema,
    secretsStatus: TokenProviderSecretsStatusSchema,
    updatedAt: z.string().nullable(),
  }),
  z.object({
    projectId: z.string(),
    provider: z.literal("gitea"),
    enabled: z.boolean(),
    webhookUrl: z.string(),
    config: GiteaProjectConfigSchema,
    secretsStatus: TokenProviderSecretsStatusSchema,
    updatedAt: z.string().nullable(),
  }),
  z.object({
    projectId: z.string(),
    provider: z.literal("forgejo"),
    enabled: z.boolean(),
    webhookUrl: z.string(),
    config: GiteaProjectConfigSchema,
    secretsStatus: TokenProviderSecretsStatusSchema,
    updatedAt: z.string().nullable(),
  }),
]);
export type ProjectVcsSettings = z.infer<typeof ProjectVcsSettingsSchema>;

export type UpdateProjectVcsSettingsPayload =
  | {
      provider: "none";
    }
  | {
      provider: "github";
      enabled: boolean;
      config?: {
        apiBaseUrl?: string;
        appId?: string | null;
        defaultInstallationId?: number | null;
      };
      secrets?: {
        privateKeyPem?: string | null;
        accessToken?: string | null;
        webhookSecret?: string | null;
      };
      generateWebhookSecret?: boolean;
    }
  | {
      provider: "gitlab" | "gitea" | "forgejo";
      enabled: boolean;
      config?: {
        apiBaseUrl?: string;
        mergeMethod?: VcsMergeMethod;
      };
      secrets?: {
        accessToken?: string | null;
        webhookSecret?: string | null;
      };
      generateWebhookSecret?: boolean;
    };

export const ProjectRepositoryRecordSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  provider: ActiveVcsProviderIdSchema,
  owner: z.string(),
  repo: z.string(),
  defaultBranch: z.string(),
  installationId: z.number(),
  autoMergeEnabled: z.boolean(),
});
export type ProjectRepositoryRecord = z.infer<typeof ProjectRepositoryRecordSchema>;

export const WorkItemRecordSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  itemKey: z.string(),
  parentId: z.string().nullable(),
  type: WorkItemTypeSchema,
  title: z.string(),
  specMarkdown: z.string(),
  acceptanceCriteria: z.array(z.string()),
  status: WorkItemStatusSchema,
  priority: z.number(),
  targetRepoId: z.string().nullable(),
  labels: z.array(z.string()),
  lane: z.string().nullable().optional().default(null),
  isBrief: z.boolean().optional().default(false),
  externalWait: ExternalWaitInfoSchema.nullable().optional().default(null),
  budget: WorkItemBudgetSchema,
  attemptsUsed: z.number(),
  fixRoundsUsed: z.number(),
  turnsUsed: z.number(),
  costUsdUsed: z.number(),
  activeLeaseActorId: z.string().nullable(),
  activeFencingToken: z.number(),
  leaseExpiresAt: z.string().nullable(),
  createdBy: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type WorkItemRecord = z.infer<typeof WorkItemRecordSchema>;

export const AgentCheckpointSchema = z.object({
  id: z.string(),
  workItemId: z.string(),
  fencingToken: z.number(),
  actorId: z.string(),
  summary: z.string(),
  decisions: z.array(z.string()),
  filesTouched: z.array(z.string()),
  gitBranch: z.string().nullable(),
  gitHeadSha: z.string().nullable(),
  nextStep: z.string(),
  turnsUsedDelta: z.number(),
  costUsdDelta: z.number(),
  artifactR2Key: z.string().nullable(),
  createdAt: z.string(),
});
export type AgentCheckpoint = z.infer<typeof AgentCheckpointSchema>;

export const PullRequestLinkRecordSchema = z.object({
  id: z.string(),
  workItemId: z.string(),
  repoId: z.string(),
  prNumber: z.number(),
  prUrl: z.string(),
  branchName: z.string(),
  headSha: z.string(),
  prState: z.enum(["open", "closed", "merged"]),
  ciStatus: z.enum(["pending", "success", "failure"]),
  verificationR2Key: z.string().nullable(),
  lastSyncedAt: z.string(),
});
export type PullRequestLinkRecord = z.infer<typeof PullRequestLinkRecordSchema>;

export const ReviewFindingSchema = z.object({
  id: z.string(),
  workItemId: z.string(),
  actorId: z.string(),
  verdict: ReviewVerdictSchema,
  verdictId: z.string().nullable().optional(),
  ruleName: z.string().nullable().optional(),
  filePath: z.string().nullable(),
  lineNumber: z.number().nullable(),
  severity: ReviewSeveritySchema,
  body: z.string(),
  isResolved: z.boolean(),
  createdAt: z.string(),
});
export type ReviewFinding = z.infer<typeof ReviewFindingSchema>;

export const ReviewVerdictRecordSchema = z.object({
  id: z.string(),
  workItemId: z.string(),
  actorId: z.string(),
  focus: z.string(),
  isAdvisory: z.boolean(),
  verdict: ReviewGateVerdictSchema,
  reviewedSha: z.string(),
  baseSha: z.string().nullable(),
  frozenDefaultSha: z.string().nullable(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  summary: z.string(),
  errorMessage: z.string().nullable(),
  createdAt: z.string(),
});
export type ReviewVerdictRecord = z.infer<typeof ReviewVerdictRecordSchema>;

export const WorkItemMediaRecordSchema = z.object({
  id: z.string(),
  workItemId: z.string(),
  actorId: z.string(),
  label: z.string(),
  pairGroup: z.string().nullable(),
  pairRole: z.enum(["before", "after"]).nullable(),
  r2Key: z.string(),
  url: z.string(),
  contentType: z.string(),
  byteSize: z.number(),
  sha256: z.string(),
  createdAt: z.string(),
});
export type WorkItemMediaRecord = z.infer<typeof WorkItemMediaRecordSchema>;

export const ApprovalGateRecordSchema = z.object({
  id: z.string(),
  workItemId: z.string(),
  gateType: GateTypeSchema,
  reason: z.string(),
  requestedBy: z.string(),
  status: GateStatusSchema,
  decidedBy: z.string().nullable(),
  decisionNote: z.string().nullable(),
  createdAt: z.string(),
  decidedAt: z.string().nullable(),
});
export type ApprovalGateRecord = z.infer<typeof ApprovalGateRecordSchema>;

export const RoleMessageStatusSchema = z.enum(["unread", "seen", "archived"]);
export type RoleMessageStatus = z.infer<typeof RoleMessageStatusSchema>;

export const ProjectEventRecordSchema = z.object({
  projectId: z.string(),
  seq: z.number(),
  lane: z.string().nullable(),
  source: z.string(),
  workItemId: z.string().nullable(),
  eventType: z.string(),
  eventLine: z.string(),
  payload: z.record(z.string(), z.unknown()),
  createdAt: z.string(),
});
export type ProjectEventRecord = z.infer<typeof ProjectEventRecordSchema>;

export const RoleMessageRecordSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  fromRole: z.string(),
  toRole: z.string(),
  lane: z.string().nullable(),
  workItemId: z.string().nullable(),
  subject: z.string(),
  body: z.string(),
  status: RoleMessageStatusSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type RoleMessageRecord = z.infer<typeof RoleMessageRecordSchema>;

export const VerificationPacketSchema = z.object({
  workItemId: z.string(),
  itemKey: z.string(),
  actorId: z.string(),
  fencingToken: z.number(),
  summary: z.string(),
  testsRun: z.array(
    z.object({
      command: z.string(),
      passed: z.boolean(),
      outputSummary: z.string().optional(),
      exitCode: z.number().optional(),
    })
  ),
  filesChanged: z.array(z.string()),
  diffSummary: z.string().optional(),
  artifacts: z
    .array(
      z.object({
        label: z.string(),
        r2Key: z.string(),
      })
    )
    .optional(),
  createdAt: z.string(),
});
export type VerificationPacket = z.infer<typeof VerificationPacketSchema>;

export const AuthenticatedActorSchema = z.object({
  id: z.string(),
  displayName: z.string(),
  role: ActorRoleSchema,
  scopes: z.array(z.string()),
  authSource: z.enum(["bearer", "cf_access", "dev_bypass"]),
});
export type AuthenticatedActor = z.infer<typeof AuthenticatedActorSchema>;

const ConfigResponseSchema = z.object({
  devMode: z.boolean(),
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
  vcs: ProjectVcsSettingsSchema,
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
});
export type PendingGateInboxItem = z.infer<typeof PendingGateInboxItemSchema>;

export const ProjectInboxSchema = z.object({
  projectId: z.string(),
  trustBoundaryGlobs: z.array(z.string()).optional(),
  pendingGates: z.array(PendingGateInboxItemSchema),
  quarantinedItems: z.array(WorkItemRecordSchema),
});
export type ProjectInbox = z.infer<typeof ProjectInboxSchema>;

export const ActorRoleTelemetrySchema = z.object({
  role: ActorRoleSchema,
  actorCount: z.number(),
  activeLeases: z.number(),
  checkpointsCount: z.number(),
  turnsUsed: z.number(),
  costUsdUsed: z.number(),
  reviewFindingsCount: z.number(),
  approvalsDecidedCount: z.number(),
});
export type ActorRoleTelemetry = z.infer<typeof ActorRoleTelemetrySchema>;

export const ProjectTelemetrySchema = z.object({
  projectId: z.string(),
  totalWorkItems: z.number(),
  countsByStatus: z.record(WorkItemStatusSchema, z.number()),
  activeLeases: z.number(),
  pendingApprovals: z.number(),
  openPullRequests: z.number(),
  totals: z.object({
    attemptsUsed: z.number(),
    fixRoundsUsed: z.number(),
    turnsUsed: z.number(),
    costUsdUsed: z.number(),
  }),
  actorRoleBreakdown: z.array(ActorRoleTelemetrySchema).optional(),
  items: z.array(WorkItemRecordSchema).optional(),
});
export type ProjectTelemetry = z.infer<typeof ProjectTelemetrySchema>;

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
  events: z.array(ProjectEventRecordSchema).optional().default([]),
  roleMessages: z.array(RoleMessageRecordSchema).optional().default([]),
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

export const BoardEventSchema = z.object({
  kind: z.string(),
  projectId: z.string().optional(),
  workItemId: z.string().optional(),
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

async function requestJson<T>(
  input: string,
  schema: z.ZodType<T>,
  init?: RequestInit
): Promise<T> {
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
      throw new ApiError(
        response.status,
        errParsed.data.error.code,
        errParsed.data.error.message
      );
    }
    throw new ApiError(response.status, "HTTP_ERROR", `Request failed (${response.status})`);
  }

  return schema.parse(parsedBody);
}

export async function fetchConfig(): Promise<{ devMode: boolean }> {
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
  return requestJson(
    `/api/v1/projects/${encodeURIComponent(projectId)}/board`,
    ProjectBoardSchema
  );
}

export async function fetchProjectDag(projectId: string): Promise<ProjectDag> {
  return requestJson(
    `/api/v1/projects/${encodeURIComponent(projectId)}/dag`,
    ProjectDagSchema
  );
}

export async function fetchProjectInbox(projectId: string): Promise<ProjectInbox> {
  return requestJson(
    `/api/v1/projects/${encodeURIComponent(projectId)}/inbox`,
    ProjectInboxSchema
  );
}

export async function fetchProjectTelemetry(projectId: string): Promise<ProjectTelemetry> {
  return requestJson(
    `/api/v1/projects/${encodeURIComponent(projectId)}/telemetry`,
    ProjectTelemetrySchema
  );
}

export async function fetchWorkItemDetail(workItemId: string): Promise<WorkItemDetail> {
  return requestJson(
    `/api/v1/work-items/${encodeURIComponent(workItemId)}`,
    WorkItemDetailSchema
  );
}

export async function fetchVerificationPacket(r2Key: string): Promise<VerificationPacket> {
  return requestJson(
    `/api/v1/artifacts/${encodeURIComponent(r2Key)}`,
    VerificationPacketSchema
  );
}

export interface CreateWorkItemPayload {
  type: WorkItemType;
  title: string;
  specMarkdown: string;
  acceptanceCriteria: string[];
  status: "ready" | "backlog";
  priority: number;
  targetRepoId: string | null;
  labels: string[];
  lane?: string | null;
  isBrief?: boolean;
  blockerIds: string[];
  budget?: Partial<WorkItemBudget>;
}

const CreateWorkItemResponseSchema = z.object({
  workItem: WorkItemRecordSchema,
});

export async function createWorkItem(
  projectId: string,
  payload: CreateWorkItemPayload
): Promise<WorkItemRecord> {
  const res = await requestJson(
    `/api/v1/projects/${encodeURIComponent(projectId)}/work-items`,
    CreateWorkItemResponseSchema,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }
  );
  return res.workItem;
}

export interface UpdateWorkItemPayload {
  title?: string;
  specMarkdown?: string;
  acceptanceCriteria?: string[];
  priority?: number;
  lane?: string | null;
  labels?: string[];
  isBrief?: boolean;
  status?: WorkItemStatus;
}

export const UpdateWorkItemResponseSchema = z.object({
  workItem: WorkItemRecordSchema,
  permalink: z.string().optional(),
});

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

const DependencyMutationSchema = z.object({
  added: z.boolean().optional(),
  removed: z.boolean().optional(),
});

export async function addDependency(blockedId: string, blockerId: string): Promise<void> {
  await requestJson(
    `/api/v1/work-items/${encodeURIComponent(blockedId)}/dependencies`,
    DependencyMutationSchema,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ blockerId }),
    }
  );
}

export async function removeDependency(blockedId: string, blockerId: string): Promise<void> {
  await requestJson(
    `/api/v1/work-items/${encodeURIComponent(blockedId)}/dependencies/${encodeURIComponent(blockerId)}`,
    DependencyMutationSchema,
    {
      method: "DELETE",
    }
  );
}

const DecideGateResponseSchema = z.object({
  gate: ApprovalGateRecordSchema,
  status: WorkItemStatusSchema,
});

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
        decisionNote: decisionNote && decisionNote.trim().length > 0 ? decisionNote.trim() : undefined,
      }),
    }
  );
}

const ResetQuarantineResponseSchema = z.object({
  status: WorkItemStatusSchema,
  budget: WorkItemBudgetSchema,
});

export async function resetQuarantine(
  workItemId: string,
  budgetOverride?: Partial<WorkItemBudget>
): Promise<{ status: WorkItemStatus; budget: WorkItemBudget }> {
  return requestJson(
    `/api/v1/work-items/${encodeURIComponent(workItemId)}/reset-quarantine`,
    ResetQuarantineResponseSchema,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        budgetOverride,
      }),
    }
  );
}

const ResumeFromExternalResponseSchema = z.object({
  status: WorkItemStatusSchema,
});

export async function resumeFromExternal(
  workItemId: string,
  input?: { outcome?: string; reason?: string }
): Promise<{ status: WorkItemStatus }> {
  return requestJson(
    `/api/v1/work-items/${encodeURIComponent(workItemId)}/resume-external`,
    ResumeFromExternalResponseSchema,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input ?? {}),
    }
  );
}

export type SocketStatus = "connected" | "reconnecting" | "offline";

function normalizeGlobPath(value: string): string {
  let normalized = value.replace(/\\/g, "/");
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  while (normalized.startsWith("/")) {
    normalized = normalized.slice(1);
  }
  return normalized;
}

function globToRegExp(pattern: string): RegExp {
  const normalized = normalizeGlobPath(pattern);
  let regexSource = "^";
  let index = 0;
  while (index < normalized.length) {
    if (normalized.slice(index, index + 3) === "**/") {
      regexSource += "(?:.+/)?";
      index += 3;
      continue;
    }
    if (normalized.slice(index, index + 2) === "**") {
      regexSource += ".*";
      index += 2;
      continue;
    }
    const ch = normalized[index] ?? "";
    if (ch === "*") {
      regexSource += "[^/]*";
      index += 1;
      continue;
    }
    if (ch === "?") {
      regexSource += "[^/]";
      index += 1;
      continue;
    }
    regexSource += /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
    index += 1;
  }
  regexSource += "$";
  return new RegExp(regexSource);
}

export function getTrustBoundaryMatches(
  files: readonly string[],
  globs: readonly string[]
): string[] {
  if (files.length === 0 || globs.length === 0) {
    return [];
  }
  const compiled = globs.map((glob) => globToRegExp(glob));
  const matched: string[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    const normalized = normalizeGlobPath(file);
    if (!seen.has(normalized) && compiled.some((re) => re.test(normalized))) {
      seen.add(normalized);
      matched.push(normalized);
    }
  }
  return matched;
}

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
    provider === "gitlab" ||
    (provider == null && Boolean(prUrl?.includes("/-/merge_requests/")));
  return isGitLabMr ? `MR !${prNumber}` : `PR #${prNumber}`;
}
