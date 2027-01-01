import { z } from "zod";
import type {
  GiteaProjectConfig,
  GitHubProjectConfig,
  GitLabProjectConfig,
  ProjectVcsSettingsView,
  UpdateProjectVcsSettingsInput,
  VcsConnectionTestResult,
  VcsProviderMetadata,
} from "../vcs/types";
import {
  type ActorRole,
  type ActorScope,
  ActorRoleSchema,
  ActorScopeSchema,
  ROLE_DEFAULT_SCOPES,
} from "./roles";
import type { BoardEvent, VcsQueueMessage } from "./types";
import {
  ClaimReviewInputSchema,
  ReleaseReviewInputSchema,
  RenewReviewInputSchema,
  WorkerLogKindSchema,
  WorkerLogLevelSchema,
  WorkerLogStreamSchema,
} from "./worker-protocol";

export * from "./roles";

export const WorkItemStatusSchema = z.enum([
  "backlog",
  "specifying",
  "awaiting_spec_approval",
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

export interface ActorRoleMetadata {
  readonly role: ActorRole;
  readonly label: string;
  readonly shortLabel: string;
  readonly description: string;
  readonly defaultScopes: readonly ActorScope[];
}

export const ACTOR_ROLE_METADATA: readonly ActorRoleMetadata[] = [
  {
    role: "human",
    label: "Human Operator",
    shortLabel: "Human",
    description:
      "Full control-plane operator with approval gate decisions, quarantine resets, and token admin.",
    defaultScopes: ROLE_DEFAULT_SCOPES.human,
  },
  {
    role: "builder_agent",
    label: "Builder Agent",
    shortLabel: "Builder",
    description:
      "Claims ready tasks, saves checkpoints, opens pull requests, and requests approval gates.",
    defaultScopes: ROLE_DEFAULT_SCOPES.builder_agent,
  },
  {
    role: "reviewer_agent",
    label: "Reviewer Agent",
    shortLabel: "Reviewer",
    description:
      "Claims independent reviews and submits review findings/verdicts (actor-separated from builders).",
    defaultScopes: ROLE_DEFAULT_SCOPES.reviewer_agent,
  },
  {
    role: "triage_agent",
    label: "Triage / PM Agent",
    shortLabel: "Triage",
    description:
      "Plans work items, manages dependencies and lanes, and coordinates role handoffs.",
    defaultScopes: ROLE_DEFAULT_SCOPES.triage_agent,
  },
  {
    role: "system",
    label: "System Automation",
    shortLabel: "System",
    description:
      "Service integration token for automated status sync, ingestion, and background workflows.",
    defaultScopes: ROLE_DEFAULT_SCOPES.system,
  },
];

export interface ScopeOptionMetadata {
  readonly scope: ActorScope;
  readonly description: string;
}

export interface ScopeGroupMetadata {
  readonly id: string;
  readonly label: string;
  readonly scopes: readonly ScopeOptionMetadata[];
}

export const SCOPE_GROUPS: readonly ScopeGroupMetadata[] = [
  {
    id: "wildcard",
    label: "Wildcard",
    scopes: [
      { scope: "*", description: "Full access across all control-plane endpoints and MCP tools" },
    ],
  },
  {
    id: "projects",
    label: "Projects",
    scopes: [
      { scope: "projects:read", description: "List projects, repositories, and VCS settings" },
      { scope: "projects:write", description: "Create projects, manage repositories, and update VCS settings" },
      { scope: "projects:*", description: "All project read and write scopes" },
    ],
  },
  {
    id: "actors",
    label: "Actors & Tokens",
    scopes: [
      { scope: "actors:read", description: "List actors and inspect role token metadata" },
      { scope: "actors:write", description: "Create actors and update, rotate, or revoke tokens" },
      { scope: "actors:*", description: "All actor and token management scopes" },
    ],
  },
  {
    id: "tasks",
    label: "Tasks / Work Items",
    scopes: [
      { scope: "tasks:read", description: "Read boards, DAGs, telemetry, work items, and events" },
      { scope: "tasks:create", description: "Create work items and subtasks" },
      { scope: "tasks:claim", description: "Claim and renew worker task leases" },
      { scope: "tasks:write", description: "Save checkpoints, update items, and submit for review" },
      { scope: "tasks:*", description: "All task read, create, claim, and write scopes" },
    ],
  },
  {
    id: "reviews",
    label: "Reviews",
    scopes: [
      { scope: "reviews:write", description: "Claim reviews and submit review findings or verdicts" },
      { scope: "reviews:*", description: "All review scopes" },
    ],
  },
  {
    id: "approvals",
    label: "Approvals",
    scopes: [
      { scope: "approvals:request", description: "Request human approval gates" },
      { scope: "approvals:decide", description: "Approve/reject gates and reset quarantined items" },
      { scope: "approvals:*", description: "All approval request and decision scopes" },
    ],
  },
  {
    id: "artifacts",
    label: "Artifacts",
    scopes: [
      { scope: "artifacts:read", description: "Download R2 verification packets and checkpoint artifacts" },
      { scope: "artifacts:*", description: "All artifact scopes" },
    ],
  },
];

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

export const ReviewGateVerdictSchema = z.enum(["pass", "block", "error"]);
export type ReviewGateVerdict = z.infer<typeof ReviewGateVerdictSchema>;

export const RoleMessageStatusSchema = z.enum(["unread", "seen", "archived"]);
export type RoleMessageStatus = z.infer<typeof RoleMessageStatusSchema>;

export const ReviewSeveritySchema = z.enum(["info", "warning", "error", "critical"]);
export type ReviewSeverity = z.infer<typeof ReviewSeveritySchema>;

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
  maxAttempts: z.number().int().min(1).max(100),
  maxFixRounds: z.number().int().min(1).max(100),
  maxAgentTurns: z.number().int().min(1).max(10_000),
  maxCostUsd: z.number().positive().max(10_000),
});
export type WorkItemBudget = z.infer<typeof WorkItemBudgetSchema>;

export const DEFAULT_WORK_ITEM_BUDGET: WorkItemBudget = {
  maxAttempts: 3,
  maxFixRounds: 3,
  maxAgentTurns: 100,
  maxCostUsd: 5.0,
};

export const WorkItemBudgetPartialSchema = WorkItemBudgetSchema.partial();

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

export const ActiveReviewLeaseSchema = z.object({
  leaseId: z.string(),
  workItemId: z.string(),
  focus: z.string(),
  reviewedSha: z.string(),
  actorId: z.string(),
  expiresAt: z.string(),
});
export type ActiveReviewLease = z.infer<typeof ActiveReviewLeaseSchema>;

export const WorkItemRecordSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  itemKey: z.string(),
  parentId: z.string().nullable(),
  type: WorkItemTypeSchema,
  title: z.string(),
  specMarkdown: z.string(),
  acceptanceCriteria: z.array(z.string()),
  specFeedback: z.string().nullable().optional().default(null),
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
  reviewLeases: z.array(ActiveReviewLeaseSchema).optional().default([]),
  createdBy: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type WorkItemRecord = z.infer<typeof WorkItemRecordSchema>;

export const CostSourceSchema = z.enum(["reported", "estimated", "unpriced"]);
export type CostSource = z.infer<typeof CostSourceSchema>;

export const UsageEventSourceSchema = z.enum(["daemon", "checkpoint"]);
export type UsageEventSource = z.infer<typeof UsageEventSourceSchema>;

export const CostSourceBreakdownSchema = z.object({
  reported: z.number().int().min(0),
  estimated: z.number().int().min(0),
  unpriced: z.number().int().min(0),
});
export type CostSourceBreakdown = z.infer<typeof CostSourceBreakdownSchema>;

export const UsageSummarySchema = z.object({
  runCount: z.number().int().min(0),
  turnsUsed: z.number().int().min(0),
  inputTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
  cachedTokens: z.number().int().min(0),
  costUsdUsed: z.number().min(0),
  unpricedRunCount: z.number().int().min(0),
  costSources: CostSourceBreakdownSchema,
});
export type UsageSummary = z.infer<typeof UsageSummarySchema>;

export const UsageReportInputBaseSchema = z.object({
  runId: z.string().trim().min(1).max(160),
  runtime: z.string().trim().min(1).max(60),
  model: z.string().trim().min(1).max(120).nullable().optional(),
  effort: z.string().trim().min(1).max(60).nullable().optional(),
  turnsDelta: z.number().int().min(0).max(1_000_000).default(0),
  inputTokens: z.number().int().min(0).max(1_000_000_000).default(0),
  outputTokens: z.number().int().min(0).max(1_000_000_000).default(0),
  cachedTokens: z.number().int().min(0).max(1_000_000_000).default(0),
  costUsdDelta: z.number().finite().min(0).max(100_000).default(0),
  costSource: CostSourceSchema,
  reviewFocus: z.string().trim().min(1).max(60).nullable().optional(),
});

export const UsageReportInputSchema = UsageReportInputBaseSchema.refine(
  (v) => v.costSource !== "unpriced" || v.costUsdDelta === 0,
  {
    message: "costUsdDelta must be 0 when costSource is 'unpriced'",
    path: ["costUsdDelta"],
  }
);
export type UsageReportInput = z.infer<typeof UsageReportInputSchema>;

export const UsageReportResponseSchema = z.object({
  id: z.string(),
  workItemId: z.string(),
  runId: z.string(),
  deduplicated: z.boolean(),
  status: WorkItemStatusSchema,
  turnsUsed: z.number().int().min(0),
  costUsdUsed: z.number().min(0),
  budgetExceeded: z.boolean(),
  terminal: z.boolean(),
});
export type UsageReportResponse = z.infer<typeof UsageReportResponseSchema>;

export const AgentUsageEventRowSchema = z.object({
  id: z.string(),
  project_id: z.string(),
  work_item_id: z.string(),
  run_id: z.string(),
  actor_id: z.string(),
  role: ActorRoleSchema,
  runtime: z.string(),
  model: z.string().nullable(),
  effort: z.string().nullable(),
  review_focus: z.string().nullable(),
  turns_delta: z.number(),
  input_tokens: z.number(),
  output_tokens: z.number(),
  cached_tokens: z.number(),
  cost_usd_delta: z.number(),
  cost_source: CostSourceSchema,
  source: UsageEventSourceSchema,
  created_at: z.string(),
});

export const AgentUsageEventRecordSchema = z.object({
  id: z.string(),
  workItemId: z.string(),
  runId: z.string(),
  actorId: z.string(),
  role: ActorRoleSchema,
  runtime: z.string(),
  model: z.string().nullable(),
  effort: z.string().nullable(),
  reviewFocus: z.string().nullable(),
  turnsDelta: z.number().int().min(0),
  inputTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
  cachedTokens: z.number().int().min(0),
  costUsdDelta: z.number().min(0),
  costSource: CostSourceSchema,
  source: UsageEventSourceSchema,
  createdAt: z.string(),
});
export type AgentUsageEventRecord = z.infer<typeof AgentUsageEventRecordSchema>;

export const ModelUsageTelemetrySchema = z.object({
  runtime: z.string(),
  model: z.string().nullable(),
  effort: z.string().nullable(),
  runCount: z.number().int().min(0),
  turnsUsed: z.number().int().min(0),
  inputTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
  cachedTokens: z.number().int().min(0),
  costUsdUsed: z.number().min(0),
  unpricedRunCount: z.number().int().min(0),
  costSources: CostSourceBreakdownSchema,
});
export type ModelUsageTelemetry = z.infer<typeof ModelUsageTelemetrySchema>;

export const WorkItemModelUsageTagSchema = z.object({
  runtime: z.string(),
  model: z.string().nullable(),
  effort: z.string().nullable(),
  runCount: z.number().int().min(0),
});
export type WorkItemModelUsageTag = z.infer<typeof WorkItemModelUsageTagSchema>;

export const ActorRoleTelemetrySchema = z.object({
  role: ActorRoleSchema,
  actorCount: z.number(),
  activeLeases: z.number(),
  checkpointsCount: z.number(),
  turnsUsed: z.number(),
  costUsdUsed: z.number(),
  reviewFindingsCount: z.number(),
  approvalsDecidedCount: z.number(),
  runCount: z.number().int().min(0).default(0),
  inputTokens: z.number().int().min(0).default(0),
  outputTokens: z.number().int().min(0).default(0),
  cachedTokens: z.number().int().min(0).default(0),
  unpricedRunCount: z.number().int().min(0).default(0),
  costSources: CostSourceBreakdownSchema.default({
    reported: 0,
    estimated: 0,
    unpriced: 0,
  }),
});
export type ActorRoleTelemetry = z.infer<typeof ActorRoleTelemetrySchema>;

export const ProjectTelemetryTotalsSchema = z.object({
  attemptsUsed: z.number(),
  fixRoundsUsed: z.number(),
  turnsUsed: z.number(),
  costUsdUsed: z.number(),
  runCount: z.number().int().min(0).default(0),
  inputTokens: z.number().int().min(0).default(0),
  outputTokens: z.number().int().min(0).default(0),
  cachedTokens: z.number().int().min(0).default(0),
  unpricedRunCount: z.number().int().min(0).default(0),
  costSources: CostSourceBreakdownSchema.default({
    reported: 0,
    estimated: 0,
    unpriced: 0,
  }),
});
export type ProjectTelemetryTotals = z.infer<typeof ProjectTelemetryTotalsSchema>;

export const ProjectTelemetrySchema = z.object({
  projectId: z.string(),
  totalWorkItems: z.number(),
  countsByStatus: z.record(WorkItemStatusSchema, z.number()),
  activeLeases: z.number(),
  pendingApprovals: z.number(),
  openPullRequests: z.number(),
  totals: ProjectTelemetryTotalsSchema,
  actorRoleBreakdown: z.array(ActorRoleTelemetrySchema).optional(),
  modelUsageBreakdown: z.array(ModelUsageTelemetrySchema).optional().default([]),
  modelsByWorkItemId: z.record(z.string(), z.array(WorkItemModelUsageTagSchema)).optional().default({}),
  usageByWorkItemId: z.record(z.string(), UsageSummarySchema).optional().default({}),
  items: z.array(WorkItemRecordSchema).optional(),
});
export type ProjectTelemetry = z.infer<typeof ProjectTelemetrySchema>;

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

export const MAX_VERDICT_SUMMARY_LENGTH = 240;

export const ReviewVerdictSummarySchema = z.object({
  id: z.string(),
  workItemId: z.string(),
  focus: z.string(),
  verdict: ReviewGateVerdictSchema,
  isAdvisory: z.boolean(),
  reviewedSha: z.string(),
  actorId: z.string(),
  summary: z.string().max(MAX_VERDICT_SUMMARY_LENGTH),
  blockerCount: z.number().int().nonnegative(),
  createdAt: z.string(),
});
export type ReviewVerdictSummary = z.infer<typeof ReviewVerdictSummarySchema>;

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

/** Event the state machine allows (or blocks) for a work item in its current state. */
export const WorkItemActionSchema = z.object({
  eventType: z.string(),
  label: z.string(),
  enabled: z.boolean(),
  targetStatuses: z.array(WorkItemStatusSchema),
  reason: z.string().optional(),
});
export type WorkItemAction = z.infer<typeof WorkItemActionSchema>;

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
  scopes: z.array(ActorScopeSchema),
  authSource: z.enum(["bearer", "cf_access", "dev_bypass"]),
});
export type AuthenticatedActor = z.infer<typeof AuthenticatedActorSchema>;

export const BOARD_EVENT_KINDS = [
  "work_item_created",
  "work_item_transitioned",
  "lease_claimed",
  "lease_renewed",
  "lease_expired",
  "checkpoint_saved",
  "usage_recorded",
  "review_submitted",
  "review_finding_recorded",
  "review_lease_claimed",
  "review_lease_renewed",
  "review_lease_released",
  "review_lease_expired",
  "approval_requested",
  "approval_decided",
  "dependency_updated",
  "items_unlocked",
  "quarantine_reset",
  "work_item_updated",
  "external_wait_paused",
  "external_wait_resumed",
  "review_verdict_recorded",
  "media_uploaded",
  "role_message_created",
  "pr_event",
  "worker_connected",
  "worker_disconnected",
  "worker_status_updated",
  "worker_event",
  "worker_dispatch_updated",
  "worker_job_stop_requested",
  "worker_job_stopped",
] as const satisfies readonly BoardEvent["kind"][];

export const BoardEventKindSchema = z.enum(BOARD_EVENT_KINDS);
type RequireNever<_T extends never, U> = U;
export type BoardEventKind = RequireNever<
  Exclude<BoardEvent["kind"], z.infer<typeof BoardEventKindSchema>>,
  z.infer<typeof BoardEventKindSchema>
>;

export const CreateProjectInputSchema = z.object({
  key: z
    .string()
    .trim()
    .min(2)
    .max(16)
    .regex(/^[A-Z][A-Z0-9_]*$/, "Project key must be uppercase alphanumeric"),
  name: z.string().trim().min(1).max(120),
  description: z.string().max(2000).optional(),
  defaultBudget: WorkItemBudgetPartialSchema.optional(),
  trustBoundaryGlobs: z.array(z.string().trim().min(1)).optional(),
});

export type {
  GiteaProjectConfig,
  GitHubProjectConfig,
  GitLabProjectConfig,
  ProjectVcsSettingsView,
  UpdateProjectVcsSettingsInput,
  VcsConnectionTestResult,
  VcsProviderMetadata,
};

const REPO_IDENTIFIER_RE = /^[A-Za-z0-9._-]+$/;

export const RepoIdentifierPartSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(
    REPO_IDENTIFIER_RE,
    "Repository owner and name may only contain letters, numbers, '.', '_', and '-'"
  )
  .refine((value) => value !== "." && value !== "..", {
    message: "Repository owner and name must not be '.' or '..'",
  });

export const GitLabNamespaceSchema = z
  .string()
  .trim()
  .min(1, "Repository owner must not be empty")
  .max(200, "Repository owner must be at most 200 characters")
  .refine(
    (value) => {
      const segments = value.split("/");
      return (
        segments.length >= 1 &&
        segments.length <= 20 &&
        segments.every((seg) => seg === seg.trim() && RepoIdentifierPartSchema.safeParse(seg).success)
      );
    },
    {
      message:
        "GitLab owner/namespace must contain 1 to 20 '/' separated segments with only letters, numbers, '.', '_', and '-'",
    }
  );

export function isHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export const HttpUrlSchema = z.url().refine(isHttpUrl, {
  message: "URL must use http or https protocol",
});

function validateRepoIdentifier(opts: {
  primary: string | undefined;
  legacy: string | undefined;
  primaryField: "owner" | "repo";
  legacyField: "githubOwner" | "githubRepo";
  schema: z.ZodType<string>;
  maxLength: number;
  ctx: z.RefinementCtx;
}): void {
  const candidate = opts.primary ?? opts.legacy;
  const issuePath =
    opts.primary !== undefined
      ? [opts.primaryField]
      : opts.legacy !== undefined
        ? [opts.legacyField]
        : [opts.primaryField];

  if (candidate === undefined) {
    opts.ctx.addIssue({
      code: "custom",
      path: issuePath,
      message: `${opts.primaryField} (or ${opts.legacyField}) is required`,
    });
    return;
  }

  const parsed = opts.schema.safeParse(candidate);
  if (!parsed.success) {
    const trimmedLength = candidate.trim().length;
    const message =
      trimmedLength === 0
        ? `${issuePath[0]} must not be empty`
        : trimmedLength > opts.maxLength
          ? `${issuePath[0]} must be at most ${opts.maxLength} characters`
          : (parsed.error.issues[0]?.message ?? `${issuePath[0]} is invalid`);
    opts.ctx.addIssue({
      code: "custom",
      path: issuePath,
      message,
    });
  }
}

export const CreateRepoInputSchema = z
  .object({
    provider: ActiveVcsProviderIdSchema.optional(),
    owner: z.string().optional(),
    repo: z.string().optional(),
    githubOwner: z.string().optional(),
    githubRepo: z.string().optional(),
    defaultBranch: z.string().trim().min(1).max(100).optional(),
    installationId: z.number().int().nonnegative().default(0),
    autoMergeEnabled: z.boolean().optional(),
  })
  .superRefine((value, ctx) => {
    const isSingleSegmentOwner =
      value.provider === "github" ||
      value.provider === "gitea" ||
      value.provider === "forgejo";
    validateRepoIdentifier({
      primary: value.owner,
      legacy: value.githubOwner,
      primaryField: "owner",
      legacyField: "githubOwner",
      schema: isSingleSegmentOwner ? RepoIdentifierPartSchema : GitLabNamespaceSchema,
      maxLength: isSingleSegmentOwner ? 100 : 200,
      ctx,
    });
    validateRepoIdentifier({
      primary: value.repo,
      legacy: value.githubRepo,
      primaryField: "repo",
      legacyField: "githubRepo",
      schema: RepoIdentifierPartSchema,
      maxLength: 100,
      ctx,
    });
  })
  .transform((value) => ({
    provider: value.provider,
    owner: (value.owner ?? value.githubOwner ?? "").trim(),
    repo: (value.repo ?? value.githubRepo ?? "").trim(),
    defaultBranch: value.defaultBranch,
    installationId: value.installationId,
    autoMergeEnabled: value.autoMergeEnabled,
  }));

export const UpdateRepoInputSchema = z
  .object({
    defaultBranch: z.string().trim().min(1).max(100).optional(),
    installationId: z.number().int().nonnegative().optional(),
    autoMergeEnabled: z.boolean().optional(),
  })
  .refine(
    (v) =>
      v.defaultBranch !== undefined ||
      v.installationId !== undefined ||
      v.autoMergeEnabled !== undefined,
    "At least one repository field must be provided"
  );

export const ActorRecordSchema = z.object({
  id: z.string(),
  displayName: z.string(),
  role: ActorRoleSchema,
  scopes: z.array(ActorScopeSchema),
  isActive: z.boolean(),
  hasToken: z.boolean(),
  tokenPrefix: z.string().nullable(),
  tokenRotatedAt: z.string().nullable(),
  publicKeyFingerprint: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string().nullable(),
});
export type ActorRecord = z.infer<typeof ActorRecordSchema>;

export const CreateActorInputSchema = z.object({
  id: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .refine((value) => !value.includes("/"), "Actor ID must not contain '/'")
    .optional(),
  displayName: z.string().trim().min(1).max(120),
  role: ActorRoleSchema,
  scopes: z.array(ActorScopeSchema).min(1),
});
export type CreateActorInput = z.input<typeof CreateActorInputSchema>;

export const UpdateActorInputSchema = z
  .object({
    displayName: z.string().trim().min(1).max(120).optional(),
    role: ActorRoleSchema.optional(),
    scopes: z.array(ActorScopeSchema).min(1).optional(),
    isActive: z.boolean().optional(),
  })
  .refine(
    (v) =>
      v.displayName !== undefined ||
      v.role !== undefined ||
      v.scopes !== undefined ||
      v.isActive !== undefined,
    "At least one actor field must be provided"
  );
export type UpdateActorInput = z.infer<typeof UpdateActorInputSchema>;

export const CreateWorkItemInputSchema = z.object({
  parentId: z.string().min(1).nullable().optional(),
  type: WorkItemTypeSchema,
  title: z.string().trim().min(1).max(240),
  specMarkdown: z.string().min(1),
  acceptanceCriteria: z.array(z.string().trim().min(1)).optional(),
  status: z.enum(["backlog", "specifying", "awaiting_spec_approval", "ready"]).optional(),
  priority: z.number().int().min(0).max(4).optional(),
  targetRepoId: z.string().min(1).nullable().optional(),
  labels: z.array(z.string().trim().min(1)).optional(),
  lane: z.string().trim().min(1).max(100).nullable().optional(),
  isBrief: z.boolean().optional(),
  budget: WorkItemBudgetPartialSchema.optional(),
  blockerIds: z.array(z.string().min(1)).optional(),
});

export const CreateWorkItemMcpInputSchema = CreateWorkItemInputSchema.extend({
  projectId: z.string().min(1),
});

export const UpdateWorkItemInputSchema = z.object({
  title: z.string().trim().min(1).max(240).optional(),
  specMarkdown: z.string().min(1).optional(),
  acceptanceCriteria: z.array(z.string().trim().min(1)).optional(),
  priority: z.number().int().min(0).max(4).optional(),
  lane: z.string().trim().min(1).max(100).nullable().optional(),
  labels: z.array(z.string().trim().min(1)).optional(),
  isBrief: z.boolean().optional(),
  status: WorkItemStatusSchema.optional(),
  expectedStatus: WorkItemStatusSchema.optional(),
  leaseTtlSeconds: z.number().int().min(30).max(3600).optional(),
  specChangeReason: z.string().optional(),
  reason: z.string().trim().min(1).max(2000).optional(),
});

export const McpUpdateWorkItemInputSchema = UpdateWorkItemInputSchema.extend({
  workItemId: z.string().min(1),
});

export const PauseForExternalInputSchema = z.object({
  fencingToken: z.number().int().positive(),
  externalRef: z.string().trim().min(1).max(500),
  checkCommand: z.string().trim().min(1).max(1000),
  remainingWork: z.string().trim().min(1).max(4000),
  gitHeadSha: z.string().trim().min(1).max(120).nullable().optional(),
});

export const McpPauseForExternalInputSchema = PauseForExternalInputSchema.extend({
  workItemId: z.string().min(1),
});

export const ResumeFromExternalInputSchema = z.object({
  outcome: z.string().trim().min(1).max(200).optional(),
  reason: z.string().trim().min(1).max(1000).optional(),
});

export const McpResumeFromExternalInputSchema = ResumeFromExternalInputSchema.extend({
  workItemId: z.string().min(1),
});

export const SubmitReviewVerdictFindingInputSchema = z.object({
  filePath: z.string().min(1).nullable().optional(),
  lineNumber: z.number().int().positive().nullable().optional(),
  severity: ReviewSeveritySchema.optional(),
  ruleName: z.string().trim().min(1).max(200).nullable().optional(),
  body: z.string().trim().min(1),
});

export const SubmitReviewVerdictInputSchema = z.object({
  focus: z.string().trim().min(1).max(100).optional(),
  isAdvisory: z.boolean().optional(),
  verdict: ReviewGateVerdictSchema,
  reviewedSha: z.string().trim().min(1).max(120),
  baseSha: z.string().trim().min(1).max(120).nullable().optional(),
  frozenDefaultSha: z.string().trim().min(1).max(120).nullable().optional(),
  provider: z.string().trim().min(1).max(100).nullable().optional(),
  model: z.string().trim().min(1).max(120).nullable().optional(),
  summary: z.string().max(4000).optional(),
  errorMessage: z.string().max(2000).nullable().optional(),
  findings: z.array(SubmitReviewVerdictFindingInputSchema).optional(),
  reviewLeaseId: z.string().trim().min(1).optional(),
});

export const McpSubmitReviewVerdictInputSchema = SubmitReviewVerdictInputSchema.extend({
  workItemId: z.string().min(1),
});

export const AddDependencyInputSchema = z.object({
  blockerId: z.string().min(1),
});

export const ClaimTaskInputSchema = z.object({
  ttlSeconds: z.number().int().min(30).max(3600).optional(),
});

export const RenewLeaseInputSchema = z.object({
  fencingToken: z.number().int().positive(),
  ttlSeconds: z.number().int().min(30).max(3600).optional(),
});

export const SaveCheckpointInputSchema = z.object({
  fencingToken: z.number().int().positive(),
  summary: z.string().trim().min(1),
  decisions: z.array(z.string()).optional(),
  filesTouched: z.array(z.string()).optional(),
  gitBranch: z.string().min(1).nullable().optional(),
  gitHeadSha: z.string().min(1).nullable().optional(),
  nextStep: z.string().trim().min(1),
  turnsUsedDelta: z.number().int().min(0).optional(),
  costUsdDelta: z.number().min(0).optional(),
  artifactPayload: z.record(z.string(), z.unknown()).optional(),
});

export const VerificationPacketInputSchema = z.object({
  summary: z.string().min(1),
  testsRun: z.array(
    z.object({
      command: z.string().min(1),
      passed: z.boolean(),
      outputSummary: z.string().optional(),
      exitCode: z.number().int().optional(),
    })
  ),
  filesChanged: z.array(z.string()),
  diffSummary: z.string().optional(),
  artifacts: z
    .array(
      z.object({
        label: z.string().min(1),
        r2Key: z.string().min(1),
      })
    )
    .optional(),
});

export const PullRequestSubmissionSchema = z.object({
  repoId: z.string().min(1),
  prNumber: z.number().int().positive(),
  prUrl: HttpUrlSchema,
  branchName: z.string().min(1),
  headSha: z.string().min(1),
  ciStatus: z.enum(["pending", "success", "failure"]).optional(),
});

export const SubmitForReviewInputSchema = z.object({
  fencingToken: z.number().int().positive(),
  summary: z.string().trim().min(1),
  filesChanged: z.array(z.string()).optional(),
  verificationPacket: VerificationPacketInputSchema.optional(),
  pullRequest: PullRequestSubmissionSchema.optional(),
});

export const RecordReviewFindingInputSchema = z.object({
  verdict: ReviewVerdictSchema,
  filePath: z.string().min(1).nullable().optional(),
  lineNumber: z.number().int().positive().nullable().optional(),
  severity: ReviewSeveritySchema,
  body: z.string().trim().min(1),
  reviewLeaseId: z.string().trim().min(1).optional(),
});

export const RequestHumanApprovalInputSchema = z.object({
  fencingToken: z.number().int().positive().optional(),
  gateType: GateTypeSchema,
  reason: z.string().trim().min(1),
  reviewLeaseId: z.string().trim().min(1).optional(),
});

export const DecideApprovalGateInputSchema = z.object({
  decision: z.enum(["approved", "rejected"]),
  decisionNote: z.string().max(2000).optional(),
});

export const DeclareBlockerInputSchema = z.object({
  fencingToken: z.number().int().positive(),
  reason: z.string().trim().min(1).max(2000),
});

export const McpDeclareBlockerInputSchema = DeclareBlockerInputSchema.extend({
  workItemId: z.string().min(1),
});

export const ResetQuarantineInputSchema = z.object({
  budgetOverride: WorkItemBudgetPartialSchema.optional(),
});

export const CreateSubtaskMcpInputSchema = z.object({
  projectId: z.string().min(1),
  parentId: z.string().min(1),
  type: WorkItemTypeSchema,
  title: z.string().trim().min(1).max(240),
  specMarkdown: z.string().min(1),
  acceptanceCriteria: z.array(z.string().trim().min(1)).optional(),
  priority: z.number().int().min(0).max(4).optional(),
  targetRepoId: z.string().min(1).optional(),
  labels: z.array(z.string().trim().min(1)).optional(),
  lane: z.string().trim().min(1).max(100).nullable().optional(),
  isBrief: z.boolean().optional(),
  blockerIds: z.array(z.string().min(1)).optional(),
});

export const McpListReadyTasksInputSchema = z.object({
  projectId: z.string().min(1),
  limit: z.number().int().min(1).max(100).optional(),
  type: WorkItemTypeSchema.optional(),
  label: z.string().min(1).optional(),
  lane: z.string().trim().min(1).max(100).optional(),
});

export const McpListConnectedWorkersInputSchema = z.object({
  projectId: z.string().min(1),
  includeDisconnected: z.boolean().optional(),
});

export const McpListWorkerLogsInputSchema = z.object({
  projectId: z.string().min(1),
  clientId: z.string().trim().min(1).max(80).optional(),
  workItemId: z.string().trim().min(1).max(120).optional(),
  runId: z.string().trim().min(1).max(120).optional(),
  kind: WorkerLogKindSchema.optional(),
  level: WorkerLogLevelSchema.optional(),
  stream: WorkerLogStreamSchema.optional(),
  afterId: z.number().int().min(0).optional(),
  beforeId: z.number().int().positive().optional(),
  limit: z.number().int().min(1).max(200).optional(),
});

export const McpListReviewTasksInputSchema = z.object({
  projectId: z.string().min(1),
  focus: z.string().trim().min(1).max(60).optional(),
  lane: z.string().trim().min(1).max(100).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

export const McpClaimReviewInputSchema = ClaimReviewInputSchema.extend({
  workItemId: z.string().min(1),
});

export const McpRenewReviewInputSchema = RenewReviewInputSchema.extend({
  workItemId: z.string().min(1),
});

export const McpReleaseReviewInputSchema = ReleaseReviewInputSchema.extend({
  workItemId: z.string().min(1),
});

export const WorkItemSummaryOutputSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  itemKey: z.string(),
  permalink: z.string(),
  parentId: z.string().nullable(),
  type: WorkItemTypeSchema,
  title: z.string(),
  status: WorkItemStatusSchema,
  priority: z.number().int(),
  labels: z.array(z.string()),
  lane: z.string().nullable(),
  isBrief: z.boolean(),
  externalWait: ExternalWaitInfoSchema.nullable(),
  budget: WorkItemBudgetSchema,
  attemptsUsed: z.number().int(),
  fixRoundsUsed: z.number().int(),
  turnsUsed: z.number().int(),
  costUsdUsed: z.number(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const ReviewVerdictOutputSchema = z.object({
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

export const WorkItemMediaOutputSchema = z.object({
  id: z.string(),
  workItemId: z.string(),
  actorId: z.string(),
  label: z.string(),
  pairGroup: z.string().nullable(),
  pairRole: z.enum(["before", "after"]).nullable(),
  r2Key: z.string(),
  url: z.string(),
  contentType: z.string(),
  byteSize: z.number().int(),
  sha256: z.string(),
  createdAt: z.string(),
});

export const TaskContextFindingOutputSchema = z.object({
  id: z.string(),
  actorId: z.string(),
  verdict: ReviewVerdictSchema,
  verdictId: z.string().nullable(),
  ruleName: z.string().nullable(),
  filePath: z.string().nullable(),
  lineNumber: z.number().int().nullable(),
  severity: ReviewSeveritySchema,
  body: z.string(),
  createdAt: z.string(),
});

export const McpListReadyTasksOutputSchema = z.object({
  items: z.array(WorkItemSummaryOutputSchema),
});

export const McpGetTaskContextInputSchema = z.object({
  workItemId: z.string().min(1),
});

export const McpTaskContextOutputSchema = z.object({
  workItem: WorkItemSummaryOutputSchema.extend({
    targetRepoId: z.string().nullable(),
    activeLeaseActorId: z.string().nullable(),
    activeFencingToken: z.number().int(),
    leaseExpiresAt: z.string().nullable(),
  }),
  lane: z.string().nullable(),
  isBrief: z.boolean(),
  externalWait: ExternalWaitInfoSchema.nullable(),
  specMarkdown: z.string(),
  acceptanceCriteria: z.array(z.string()),
  specFeedback: z.string().nullable(),
  recentCheckpoints: z.array(
    z.object({
      id: z.string(),
      fencingToken: z.number().int(),
      actorId: z.string(),
      summary: z.string(),
      decisions: z.array(z.string()),
      filesTouched: z.array(z.string()),
      gitBranch: z.string().nullable(),
      gitHeadSha: z.string().nullable(),
      nextStep: z.string(),
      artifactR2Key: z.string().nullable(),
      createdAt: z.string(),
    })
  ),
  blockers: z.array(
    z.object({
      id: z.string(),
      itemKey: z.string(),
      title: z.string(),
      status: WorkItemStatusSchema,
    })
  ),
  blockedItems: z.array(
    z.object({
      id: z.string(),
      itemKey: z.string(),
      title: z.string(),
      status: WorkItemStatusSchema,
    })
  ),
  pullRequests: z.array(
    z.object({
      id: z.string(),
      repoId: z.string(),
      prNumber: z.number().int(),
      prUrl: z.string(),
      branchName: z.string(),
      headSha: z.string(),
      prState: z.enum(["open", "closed", "merged"]),
      ciStatus: z.enum(["pending", "success", "failure"]),
      verificationR2Key: z.string().nullable(),
      lastSyncedAt: z.string(),
    })
  ),
  unresolvedFindings: z.array(TaskContextFindingOutputSchema),
  reviewVerdicts: z.array(ReviewVerdictOutputSchema),
  lastReviewedSha: z.string().nullable(),
  openBlockers: z.array(TaskContextFindingOutputSchema),
  media: z.array(WorkItemMediaOutputSchema),
  fencedComments: z.array(z.string()),
  artifactUris: z.array(
    z.object({
      r2Key: z.string(),
      uri: z.string(),
    })
  ),
  approxTokenCount: z.number().int(),
});

export const McpClaimTaskInputSchema = z.object({
  workItemId: z.string().min(1),
  ttlSeconds: z.number().int().min(30).max(3600).optional(),
});

export const McpClaimTaskOutputSchema = z.object({
  leaseId: z.string(),
  fencingToken: z.number().int(),
  expiresAt: z.string(),
  recommendedBranch: z.string(),
});

export const McpRenewLeaseInputSchema = z.object({
  workItemId: z.string().min(1),
  fencingToken: z.number().int().positive(),
  ttlSeconds: z.number().int().min(30).max(3600).optional(),
});

export const McpRenewLeaseOutputSchema = z.object({
  fencingToken: z.number().int(),
  expiresAt: z.string(),
});

export const McpSaveCheckpointInputSchema = SaveCheckpointInputSchema.extend({
  workItemId: z.string().min(1),
});

export const McpSaveCheckpointOutputSchema = z.object({
  checkpointId: z.string(),
  status: WorkItemStatusSchema,
  budgetExceeded: z.boolean(),
  artifactR2Key: z.string().nullable(),
});

export const McpSubmitForReviewInputSchema = SubmitForReviewInputSchema.extend({
  workItemId: z.string().min(1),
});

export const McpSubmitForReviewOutputSchema = z.object({
  status: WorkItemStatusSchema,
  approvalGateId: z.string().nullable(),
  matchedTrustBoundaryFiles: z.array(z.string()),
  verificationR2Key: z.string().nullable(),
});

export const McpRecordReviewFindingInputSchema = RecordReviewFindingInputSchema.extend({
  workItemId: z.string().min(1),
});

export const McpRecordReviewFindingOutputSchema = z.object({
  findingId: z.string(),
  status: WorkItemStatusSchema,
  fixRoundsUsed: z.number().int(),
});

export const McpRequestHumanApprovalInputSchema = RequestHumanApprovalInputSchema.extend({
  workItemId: z.string().min(1),
});

export const McpRequestHumanApprovalOutputSchema = z.object({
  gateId: z.string(),
  status: WorkItemStatusSchema,
});

export const McpCreateSubtaskOutputSchema = z.object({
  id: z.string(),
  itemKey: z.string(),
  permalink: z.string(),
  status: WorkItemStatusSchema,
});

export const McpCreateWorkItemOutputSchema = z.object({
  id: z.string(),
  itemKey: z.string(),
  permalink: z.string(),
  status: WorkItemStatusSchema,
  lane: z.string().nullable(),
  isBrief: z.boolean(),
});

export const McpUpdateWorkItemOutputSchema = z.object({
  workItem: WorkItemSummaryOutputSchema,
});

export const McpSearchWorkItemsInputSchema = z.object({
  projectId: z.string().min(1),
  query: z.string().optional(),
  lane: z.string().trim().min(1).max(100).optional(),
  status: WorkItemStatusSchema.optional(),
  type: WorkItemTypeSchema.optional(),
  includePrs: z.boolean().optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

export const McpSearchWorkItemsOutputSchema = z.object({
  items: z.array(
    WorkItemSummaryOutputSchema.extend({
      pullRequests: z
        .array(
          z.object({
            id: z.string(),
            prNumber: z.number().int(),
            prUrl: z.string(),
            branchName: z.string(),
            headSha: z.string(),
            prState: z.enum(["open", "closed", "merged"]),
            ciStatus: z.enum(["pending", "success", "failure"]),
          })
        )
        .optional(),
    })
  ),
});

export const McpPauseForExternalOutputSchema = z.object({
  status: WorkItemStatusSchema,
  externalWait: ExternalWaitInfoSchema,
});

export const McpResumeFromExternalOutputSchema = z.object({
  status: WorkItemStatusSchema,
});

export const McpDeclareBlockerOutputSchema = z.object({
  status: WorkItemStatusSchema,
});

export const McpSubmitReviewVerdictOutputSchema = z.object({
  verdict: ReviewVerdictOutputSchema,
  status: WorkItemStatusSchema,
  fixRoundsUsed: z.number().int(),
  findingIds: z.array(z.string()),
});

export const RoleMessageOutputSchema = z.object({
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

export const RoleMessageListResponseSchema = z.object({
  messages: z.array(RoleMessageOutputSchema),
});

export const ProjectEventOutputSchema = z.object({
  projectId: z.string(),
  seq: z.number().int(),
  lane: z.string().nullable(),
  source: z.string(),
  workItemId: z.string().nullable(),
  eventType: z.string(),
  eventLine: z.string(),
  payload: z.record(z.string(), z.unknown()),
  createdAt: z.string(),
});

export const McpGetBootReportInputSchema = z.object({
  projectId: z.string().min(1),
  roleId: z.string().trim().min(1).max(100),
  lane: z.string().trim().min(1).max(100).optional(),
});

export const McpGetBootReportOutputSchema = z.object({
  projectId: z.string(),
  roleId: z.string(),
  lane: z.string().nullable(),
  latestEventSeq: z.number().int(),
  countsByStatus: z.record(WorkItemStatusSchema, z.number().int()),
  readyItems: z.array(WorkItemSummaryOutputSchema),
  activeItems: z.array(WorkItemSummaryOutputSchema),
  awaitingExternalItems: z.array(WorkItemSummaryOutputSchema),
  openPullRequests: z.array(
    z.object({
      id: z.string(),
      workItemId: z.string(),
      repoId: z.string(),
      prNumber: z.number().int(),
      prUrl: z.string(),
      branchName: z.string(),
      headSha: z.string(),
      prState: z.enum(["open", "closed", "merged"]),
      ciStatus: z.enum(["pending", "success", "failure"]),
      verificationR2Key: z.string().nullable(),
      lastSyncedAt: z.string(),
    })
  ),
  pendingGates: z.array(
    z.object({
      id: z.string(),
      workItemId: z.string(),
      itemKey: z.string(),
      permalink: z.string(),
      workItemTitle: z.string(),
      gateType: GateTypeSchema,
      reason: z.string(),
      requestedBy: z.string(),
      status: GateStatusSchema,
      createdAt: z.string(),
    })
  ),
  quarantinedItems: z.array(WorkItemSummaryOutputSchema),
  awaitingSpecApprovalItems: z.array(WorkItemSummaryOutputSchema),
  unreadMessages: z.array(RoleMessageOutputSchema),
});

export const McpPollLaneEventsInputSchema = z.object({
  projectId: z.string().min(1),
  roleId: z.string().trim().min(1).max(100),
  lane: z.string().trim().min(1).max(100).optional(),
  afterSeq: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(500).optional(),
  advanceCursor: z.boolean().optional(),
});

export const McpPollLaneEventsOutputSchema = z.object({
  cursor: z.number().int(),
  events: z.array(ProjectEventOutputSchema),
  eventLines: z.array(z.string()),
});

export const SendRoleMessageInputSchema = z.object({
  fromRole: z.string().trim().min(1).max(100).optional(),
  toRole: z.string().trim().min(1).max(100),
  lane: z.string().trim().min(1).max(100).nullable().optional(),
  workItemId: z.string().min(1).nullable().optional(),
  subject: z.string().trim().min(1).max(240),
  body: z.string().trim().min(1).max(8000),
});

export const McpSendRoleMessageInputSchema = SendRoleMessageInputSchema.extend({
  projectId: z.string().min(1),
});

export const McpSendRoleMessageOutputSchema = z.object({
  message: RoleMessageOutputSchema,
});

export const AckRoleMessageInputSchema = z.object({
  status: z.enum(["seen", "archived"]).optional(),
});

export const McpAckRoleMessageInputSchema = AckRoleMessageInputSchema.extend({
  messageId: z.string().min(1),
});

export const McpAckRoleMessageOutputSchema = z.object({
  message: RoleMessageOutputSchema,
});

export const StringArraySchema = z.array(z.string());

export const ProjectRowSchema = z.object({
  id: z.string(),
  key: z.string(),
  name: z.string(),
  description: z.string(),
  default_budget_json: z.string(),
  trust_boundary_globs_json: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
});

export const ProjectRepositoryRowSchema = z.object({
  id: z.string(),
  project_id: z.string(),
  provider: z.string().nullable().optional(),
  github_owner: z.string(),
  github_repo: z.string(),
  default_branch: z.string(),
  installation_id: z.number(),
  auto_merge_enabled: z.number(),
});

export const ProjectVcsIntegrationRowSchema = z.object({
  project_id: z.string(),
  provider: VcsProviderIdSchema,
  enabled: z.number(),
  config_json: z.string(),
  secrets_json: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
});

export const VcsProviderMetadataSchema: z.ZodType<VcsProviderMetadata> = z.object({
  id: VcsProviderIdSchema,
  displayName: z.string(),
  description: z.string(),
  supportsWebhooks: z.boolean(),
  supportsPrComments: z.boolean(),
  supportsAutoMerge: z.boolean(),
});

export const GitHubProjectConfigSchema: z.ZodType<GitHubProjectConfig> = z.object({
  apiBaseUrl: z.string().trim().pipe(z.url()),
  appId: z.string().trim().min(1).nullable(),
  defaultInstallationId: z.number().int().nonnegative().nullable(),
});

export const GitLabProjectConfigSchema: z.ZodType<GitLabProjectConfig> = z.object({
  apiBaseUrl: z.string().trim().pipe(z.url()),
  mergeMethod: VcsMergeMethodSchema,
});

export const GiteaProjectConfigSchema: z.ZodType<GiteaProjectConfig> = z.object({
  apiBaseUrl: z.string().trim().pipe(z.url()),
  mergeMethod: VcsMergeMethodSchema,
});

export const VcsConnectionTestResultSchema: z.ZodType<VcsConnectionTestResult> = z.object({
  ok: z.boolean(),
  provider: ActiveVcsProviderIdSchema,
  apiBaseUrl: z.string(),
  account: z.string().nullable(),
  message: z.string(),
  statusCode: z.number().int().optional(),
});

const TokenProviderSecretsStatusSchema = z.object({
  hasAccessToken: z.boolean(),
  hasWebhookSecret: z.boolean(),
});

function createTokenProviderSettingsViewSchema<T extends "gitlab" | "gitea" | "forgejo">(
  provider: T,
  configSchema: z.ZodType<GitLabProjectConfig | GiteaProjectConfig>
) {
  return z.object({
    projectId: z.string(),
    provider: z.literal(provider),
    enabled: z.boolean(),
    webhookUrl: z.string(),
    config: configSchema,
    secretsStatus: TokenProviderSecretsStatusSchema,
    updatedAt: z.string().nullable(),
  });
}

function createTokenProviderSettingsInputSchema<T extends "gitlab" | "gitea" | "forgejo">(
  provider: T
) {
  return z.object({
    provider: z.literal(provider),
    enabled: z.boolean(),
    config: z
      .object({
        apiBaseUrl: z.string().trim().pipe(z.url()).optional(),
        mergeMethod: VcsMergeMethodSchema.optional(),
      })
      .optional(),
    secrets: z
      .object({
        accessToken: z.string().trim().min(1).nullable().optional(),
        webhookSecret: z.string().trim().min(1).nullable().optional(),
      })
      .optional(),
    generateWebhookSecret: z.boolean().optional(),
  });
}

export const ProjectVcsSettingsViewSchema: z.ZodType<ProjectVcsSettingsView> =
  z.discriminatedUnion("provider", [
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
    createTokenProviderSettingsViewSchema("gitlab", GitLabProjectConfigSchema),
    createTokenProviderSettingsViewSchema("gitea", GiteaProjectConfigSchema),
    createTokenProviderSettingsViewSchema("forgejo", GiteaProjectConfigSchema),
  ]);

export const UpdateProjectVcsSettingsInputSchema: z.ZodType<UpdateProjectVcsSettingsInput> =
  z.discriminatedUnion("provider", [
    z.object({
      provider: z.literal("none"),
    }),
    z.object({
      provider: z.literal("github"),
      enabled: z.boolean(),
      config: z
        .object({
          apiBaseUrl: z.string().trim().pipe(z.url()).optional(),
          appId: z.string().trim().min(1).max(100).nullable().optional(),
          defaultInstallationId: z.number().int().nonnegative().nullable().optional(),
        })
        .optional(),
      secrets: z
        .object({
          privateKeyPem: z.string().trim().min(1).nullable().optional(),
          accessToken: z.string().trim().min(1).nullable().optional(),
          webhookSecret: z.string().trim().min(1).nullable().optional(),
        })
        .optional(),
      generateWebhookSecret: z.boolean().optional(),
    }),
    createTokenProviderSettingsInputSchema("gitlab"),
    createTokenProviderSettingsInputSchema("gitea"),
    createTokenProviderSettingsInputSchema("forgejo"),
  ]);

export const WorkItemRowSchema = z.object({
  id: z.string(),
  project_id: z.string(),
  item_key: z.string(),
  parent_id: z.string().nullable(),
  type: WorkItemTypeSchema,
  title: z.string(),
  spec_markdown: z.string(),
  acceptance_criteria_json: z.string(),
  spec_feedback: z.string().nullable().optional().default(null),
  status: WorkItemStatusSchema,
  priority: z.number(),
  target_repo_id: z.string().nullable(),
  labels_json: z.string(),
  lane: z.string().nullable().optional(),
  is_brief: z.number().optional(),
  external_wait_json: z.string().nullable().optional(),
  budget_json: z.string(),
  attempts_used: z.number(),
  fix_rounds_used: z.number(),
  turns_used: z.number(),
  cost_usd_used: z.number(),
  active_lease_actor_id: z.string().nullable(),
  active_fencing_token: z.number(),
  lease_expires_at: z.string().nullable(),
  created_by: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
});

export const WorkItemSummaryRowSchema = WorkItemRowSchema.omit({
  spec_markdown: true,
});

export const CheckpointRowSchema = z.object({
  id: z.string(),
  work_item_id: z.string(),
  fencing_token: z.number(),
  actor_id: z.string(),
  summary: z.string(),
  decisions_json: z.string(),
  files_touched_json: z.string(),
  git_branch: z.string().nullable(),
  git_head_sha: z.string().nullable(),
  next_step: z.string(),
  turns_used_delta: z.number(),
  cost_usd_delta: z.number(),
  artifact_r2_key: z.string().nullable(),
  created_at: z.string(),
});

export const PullRequestLinkRowSchema = z.object({
  id: z.string(),
  work_item_id: z.string(),
  repo_id: z.string(),
  pr_number: z.number(),
  pr_url: z.string(),
  branch_name: z.string(),
  head_sha: z.string(),
  pr_state: z.enum(["open", "closed", "merged"]),
  ci_status: z.enum(["pending", "success", "failure"]),
  verification_r2_key: z.string().nullable(),
  last_synced_at: z.string(),
});

export const ReviewFindingRowSchema = z.object({
  id: z.string(),
  work_item_id: z.string(),
  actor_id: z.string(),
  verdict: ReviewVerdictSchema,
  verdict_id: z.string().nullable().optional(),
  rule_name: z.string().nullable().optional(),
  file_path: z.string().nullable(),
  line_number: z.number().nullable(),
  severity: ReviewSeveritySchema,
  body: z.string(),
  is_resolved: z.number(),
  created_at: z.string(),
});

export const ReviewVerdictRowSchema = z.object({
  id: z.string(),
  work_item_id: z.string(),
  actor_id: z.string(),
  focus: z.string(),
  is_advisory: z.number(),
  verdict: ReviewGateVerdictSchema,
  reviewed_sha: z.string(),
  base_sha: z.string().nullable(),
  frozen_default_sha: z.string().nullable(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  summary: z.string(),
  error_message: z.string().nullable(),
  created_at: z.string(),
});

export const ReviewLeaseRowSchema = z.object({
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

export const WorkItemMediaRowSchema = z.object({
  id: z.string(),
  work_item_id: z.string(),
  actor_id: z.string(),
  label: z.string(),
  pair_group: z.string().nullable(),
  pair_role: z.enum(["before", "after"]).nullable(),
  r2_key: z.string(),
  content_type: z.string(),
  byte_size: z.number(),
  sha256: z.string(),
  created_at: z.string(),
});

export const ProjectEventRowSchema = z.object({
  project_id: z.string(),
  seq: z.number(),
  lane: z.string().nullable(),
  source: z.string(),
  work_item_id: z.string().nullable(),
  event_type: z.string(),
  event_line: z.string(),
  payload_json: z.string(),
  created_at: z.string(),
});

export const RoleCursorRowSchema = z.object({
  project_id: z.string(),
  role_id: z.string(),
  last_seq: z.number(),
  updated_at: z.string(),
});

export const RoleMessageRowSchema = z.object({
  id: z.string(),
  project_id: z.string(),
  from_role: z.string(),
  to_role: z.string(),
  lane: z.string().nullable(),
  work_item_id: z.string().nullable(),
  subject: z.string(),
  body: z.string(),
  status: RoleMessageStatusSchema,
  created_at: z.string(),
  updated_at: z.string(),
});

export const ApprovalGateRowSchema = z.object({
  id: z.string(),
  work_item_id: z.string(),
  gate_type: GateTypeSchema,
  reason: z.string(),
  requested_by: z.string(),
  status: GateStatusSchema,
  decided_by: z.string().nullable(),
  decision_note: z.string().nullable(),
  created_at: z.string(),
  decided_at: z.string().nullable(),
});

export const ActorRowSchema = z.object({
  id: z.string(),
  display_name: z.string(),
  role: ActorRoleSchema,
  token_hash: z.string().nullable(),
  token_prefix: z.string().nullable().optional(),
  token_rotated_at: z.string().nullable().optional(),
  public_key_spki: z.string().nullable().optional(),
  public_key_fingerprint: z.string().nullable().optional(),
  scopes_json: z.string(),
  is_active: z.number(),
  created_at: z.string(),
  updated_at: z.string().nullable().optional(),
});

export const PullRequestQueueMessageSchema = z.object({
  kind: z.literal("pull_request_event"),
  projectId: z.string().min(1),
  provider: ActiveVcsProviderIdSchema,
  deliveryId: z.string().min(1),
  installationId: z.number().int().nonnegative().default(0),
  owner: z.string().min(1),
  repo: z.string().min(1),
  prNumber: z.number().int().positive(),
  action: z.string().min(1),
  merged: z.boolean(),
  mergedAt: z.string().nullable().optional(),
  headSha: z.string().min(1),
  branchName: z.string().min(1),
  prUrl: HttpUrlSchema,
  prState: z.enum(["open", "closed", "merged"]),
  prBody: z.string().nullable().optional(),
});

export const CheckRunQueueMessageSchema = z.object({
  kind: z.literal("check_run_event"),
  projectId: z.string().min(1),
  provider: ActiveVcsProviderIdSchema,
  deliveryId: z.string().min(1),
  installationId: z.number().int().nonnegative().default(0),
  owner: z.string().min(1),
  repo: z.string().min(1),
  action: z.string().min(1).optional(),
  headSha: z.string().min(1),
  conclusion: z.string().nullable(),
  status: z.string().min(1),
  prNumbers: z.array(z.number().int().positive()).optional(),
  checkName: z.string().optional(),
  detailsUrl: z.string().nullable().optional(),
});

export const CheckSuiteQueueMessageSchema = z.object({
  kind: z.literal("check_suite_event"),
  projectId: z.string().min(1),
  provider: ActiveVcsProviderIdSchema,
  deliveryId: z.string().min(1),
  installationId: z.number().int().nonnegative().default(0),
  owner: z.string().min(1),
  repo: z.string().min(1),
  action: z.string().min(1).optional(),
  headSha: z.string().min(1),
  conclusion: z.string().nullable(),
  status: z.string().min(1),
  prNumbers: z.array(z.number().int().positive()).optional(),
  appName: z.string().nullable().optional(),
});

export const PullRequestReviewQueueMessageSchema = z.object({
  kind: z.literal("pull_request_review_event"),
  projectId: z.string().min(1),
  provider: ActiveVcsProviderIdSchema,
  deliveryId: z.string().min(1),
  installationId: z.number().int().nonnegative().default(0),
  owner: z.string().min(1),
  repo: z.string().min(1),
  prNumber: z.number().int().positive(),
  action: z.string().min(1),
  reviewState: z.string().min(1),
  authorLogin: z.string().min(1),
  authorIsBot: z.boolean().optional(),
  body: z.string(),
  submittedAt: z.string().min(1),
});

export const IssueCommentQueueMessageSchema = z.object({
  kind: z.literal("issue_comment_event"),
  projectId: z.string().min(1),
  provider: ActiveVcsProviderIdSchema,
  deliveryId: z.string().min(1),
  installationId: z.number().int().nonnegative().default(0),
  owner: z.string().min(1),
  repo: z.string().min(1),
  prNumber: z.number().int().positive(),
  authorLogin: z.string().min(1),
  authorIsBot: z.boolean().optional(),
  body: z.string(),
  createdAt: z.string().min(1),
});

export const VcsQueueMessageSchema: z.ZodType<VcsQueueMessage> = z.discriminatedUnion(
  "kind",
  [
    PullRequestQueueMessageSchema,
    CheckRunQueueMessageSchema,
    CheckSuiteQueueMessageSchema,
    PullRequestReviewQueueMessageSchema,
    IssueCommentQueueMessageSchema,
  ]
);

export const ReconcileStalePrsInputSchema = z.object({
  minAgeSeconds: z.number().int().min(0).max(2_592_000).default(3600),
  limit: z.number().int().min(1).max(200).default(50),
  dryRun: z.boolean().default(false),
});
export type ReconcileStalePrsInput = z.infer<typeof ReconcileStalePrsInputSchema>;

export const ReconcileStalePrsOutcomeSchema = z.enum([
  "merged",
  "closed",
  "still_open",
  "skipped",
  "error",
]);
export type ReconcileStalePrsOutcome = z.infer<typeof ReconcileStalePrsOutcomeSchema>;

export const ReconcileStalePrsItemSchema = z.object({
  projectId: z.string(),
  repoId: z.string(),
  provider: ActiveVcsProviderIdSchema,
  owner: z.string(),
  repo: z.string(),
  prNumber: z.number().int().positive(),
  workItemId: z.string(),
  itemKey: z.string().min(1).nullable(),
  prState: z.enum(["open", "closed", "merged"]).nullable(),
  outcome: ReconcileStalePrsOutcomeSchema,
  status: WorkItemStatusSchema.optional(),
  reason: z.string().optional(),
  error: z.string().optional(),
});
export type ReconcileStalePrsItem = z.infer<typeof ReconcileStalePrsItemSchema>;

export const ReconcileStalePrsResultSchema = z.object({
  dryRun: z.boolean(),
  scanned: z.number().int().nonnegative(),
  merged: z.number().int().nonnegative(),
  closed: z.number().int().nonnegative(),
  stillOpen: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  errors: z.number().int().nonnegative(),
  items: z.array(ReconcileStalePrsItemSchema),
});
export type ReconcileStalePrsResult = z.infer<typeof ReconcileStalePrsResultSchema>;

export const VcsWebhookDeliverySchema = z.object({
  provider: z.string().min(1),
  deliveryId: z.string().min(1),
  eventType: z.string().min(1),
  receivedAt: z.string().min(1),
});
export type VcsWebhookDelivery = z.infer<typeof VcsWebhookDeliverySchema>;

export const VcsReconcileEffectRowSchema = z.object({
  project_id: z.string().min(1),
  provider: z.string().min(1),
  effect_key: z.string().min(1),
  created_at: z.string().min(1),
});
export type VcsReconcileEffectRow = z.infer<typeof VcsReconcileEffectRowSchema>;

export const VcsWebhookDeliveriesResponseSchema = z.object({
  deliveries: z.array(VcsWebhookDeliverySchema),
});
export type VcsWebhookDeliveriesResponse = z.infer<typeof VcsWebhookDeliveriesResponseSchema>;

export const VcsWebhookDeliveriesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export * from "./device-auth";
export * from "./worker-protocol";
