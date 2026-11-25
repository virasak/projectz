import { z } from "zod";
import type { GitHubQueueMessage, WorkItemBudget } from "./types";

export const DEFAULT_WORK_ITEM_BUDGET: WorkItemBudget = {
  maxAttempts: 3,
  maxFixRounds: 3,
  maxAgentTurns: 100,
  maxCostUsd: 5.0,
};

export const WorkItemStatusSchema = z.enum([
  "backlog",
  "ready",
  "leased",
  "in_progress",
  "in_review",
  "changes_requested",
  "awaiting_human_approval",
  "blocked",
  "done",
  "quarantined",
  "canceled",
]);

export const WorkItemTypeSchema = z.enum(["epic", "feature", "bug", "chore", "spike"]);

export const ActorRoleSchema = z.enum([
  "human",
  "builder_agent",
  "reviewer_agent",
  "triage_agent",
  "system",
]);

export const GateTypeSchema = z.enum([
  "trust_boundary",
  "budget_override",
  "production_action",
  "pr_merge",
]);

export const GateStatusSchema = z.enum(["pending", "approved", "rejected"]);

export const ReviewVerdictSchema = z.enum(["approved", "changes_requested", "comment"]);

export const ReviewSeveritySchema = z.enum(["info", "warning", "error", "critical"]);

export const WorkItemBudgetSchema = z.object({
  maxAttempts: z.number().int().min(1).max(100),
  maxFixRounds: z.number().int().min(1).max(100),
  maxAgentTurns: z.number().int().min(1).max(10_000),
  maxCostUsd: z.number().positive().max(10_000),
});

export const WorkItemBudgetPartialSchema = WorkItemBudgetSchema.partial();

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

export const CreateRepoInputSchema = z.object({
  githubOwner: z.string().trim().min(1).max(100),
  githubRepo: z.string().trim().min(1).max(100),
  defaultBranch: z.string().trim().min(1).max(100).optional(),
  installationId: z.number().int().nonnegative(),
  autoMergeEnabled: z.boolean().optional(),
});

export const CreateActorInputSchema = z.object({
  id: z.string().trim().min(1).max(100).optional(),
  displayName: z.string().trim().min(1).max(120),
  role: ActorRoleSchema,
  scopes: z.array(z.string().trim().min(1)).min(1),
});

export const CreateWorkItemInputSchema = z.object({
  parentId: z.string().min(1).nullable().optional(),
  type: WorkItemTypeSchema,
  title: z.string().trim().min(1).max(240),
  specMarkdown: z.string().min(1),
  acceptanceCriteria: z.array(z.string().trim().min(1)).optional(),
  status: z.enum(["backlog", "ready"]).optional(),
  priority: z.number().int().min(0).max(4).optional(),
  targetRepoId: z.string().min(1).nullable().optional(),
  labels: z.array(z.string().trim().min(1)).optional(),
  budget: WorkItemBudgetPartialSchema.optional(),
  blockerIds: z.array(z.string().min(1)).optional(),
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
  prUrl: z.url(),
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
});

export const RequestHumanApprovalInputSchema = z.object({
  fencingToken: z.number().int().positive().optional(),
  gateType: GateTypeSchema,
  reason: z.string().trim().min(1),
});

export const DecideApprovalGateInputSchema = z.object({
  decision: z.enum(["approved", "rejected"]),
  decisionNote: z.string().max(2000).optional(),
});

export const DeclareBlockerInputSchema = z.object({
  fencingToken: z.number().int().positive(),
  reason: z.string().trim().min(1).optional(),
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
  blockerIds: z.array(z.string().min(1)).optional(),
});

export const McpListReadyTasksInputSchema = z.object({
  projectId: z.string().min(1),
  limit: z.number().int().min(1).max(100).optional(),
  type: WorkItemTypeSchema.optional(),
  label: z.string().min(1).optional(),
});

export const WorkItemSummaryOutputSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  itemKey: z.string(),
  parentId: z.string().nullable(),
  type: WorkItemTypeSchema,
  title: z.string(),
  status: WorkItemStatusSchema,
  priority: z.number().int(),
  labels: z.array(z.string()),
  budget: WorkItemBudgetSchema,
  attemptsUsed: z.number().int(),
  fixRoundsUsed: z.number().int(),
  turnsUsed: z.number().int(),
  costUsdUsed: z.number(),
  createdAt: z.string(),
  updatedAt: z.string(),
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
  specMarkdown: z.string(),
  acceptanceCriteria: z.array(z.string()),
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
  unresolvedFindings: z.array(
    z.object({
      id: z.string(),
      actorId: z.string(),
      verdict: ReviewVerdictSchema,
      filePath: z.string().nullable(),
      lineNumber: z.number().int().nullable(),
      severity: ReviewSeveritySchema,
      body: z.string(),
      createdAt: z.string(),
    })
  ),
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
  status: WorkItemStatusSchema,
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
  github_owner: z.string(),
  github_repo: z.string(),
  default_branch: z.string(),
  installation_id: z.number(),
  auto_merge_enabled: z.number(),
});

export const WorkItemRowSchema = z.object({
  id: z.string(),
  project_id: z.string(),
  item_key: z.string(),
  parent_id: z.string().nullable(),
  type: WorkItemTypeSchema,
  title: z.string(),
  spec_markdown: z.string(),
  acceptance_criteria_json: z.string(),
  status: WorkItemStatusSchema,
  priority: z.number(),
  target_repo_id: z.string().nullable(),
  labels_json: z.string(),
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
  file_path: z.string().nullable(),
  line_number: z.number().nullable(),
  severity: ReviewSeveritySchema,
  body: z.string(),
  is_resolved: z.number(),
  created_at: z.string(),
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
  scopes_json: z.string(),
  is_active: z.number(),
  created_at: z.string(),
});

export const PullRequestQueueMessageSchema = z.object({
  kind: z.literal("pull_request_event"),
  deliveryId: z.string().min(1),
  installationId: z.number().int().nonnegative(),
  owner: z.string().min(1),
  repo: z.string().min(1),
  prNumber: z.number().int().positive(),
  action: z.string().min(1),
  merged: z.boolean(),
  mergedAt: z.string().nullable().optional(),
  headSha: z.string().min(1),
  branchName: z.string().min(1),
  prUrl: z.string().min(1),
  prState: z.enum(["open", "closed", "merged"]),
  prBody: z.string().nullable().optional(),
});

export const CheckRunQueueMessageSchema = z.object({
  kind: z.literal("check_run_event"),
  deliveryId: z.string().min(1),
  installationId: z.number().int().nonnegative(),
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
  deliveryId: z.string().min(1),
  installationId: z.number().int().nonnegative(),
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
  deliveryId: z.string().min(1),
  installationId: z.number().int().nonnegative(),
  owner: z.string().min(1),
  repo: z.string().min(1),
  prNumber: z.number().int().positive(),
  action: z.string().min(1),
  reviewState: z.string().min(1),
  authorLogin: z.string().min(1),
  body: z.string(),
  submittedAt: z.string().min(1),
});

export const IssueCommentQueueMessageSchema = z.object({
  kind: z.literal("issue_comment_event"),
  deliveryId: z.string().min(1),
  installationId: z.number().int().nonnegative(),
  owner: z.string().min(1),
  repo: z.string().min(1),
  prNumber: z.number().int().positive(),
  authorLogin: z.string().min(1),
  body: z.string(),
  createdAt: z.string().min(1),
});

export const GitHubQueueMessageSchema: z.ZodType<GitHubQueueMessage> = z.discriminatedUnion(
  "kind",
  [
    PullRequestQueueMessageSchema,
    CheckRunQueueMessageSchema,
    CheckSuiteQueueMessageSchema,
    PullRequestReviewQueueMessageSchema,
    IssueCommentQueueMessageSchema,
  ]
);
