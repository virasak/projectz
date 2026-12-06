import type { ActiveVcsProviderId } from "../vcs/types";

export type WorkItemStatus =
  | "backlog"
  | "ready"
  | "leased"
  | "in_progress"
  | "awaiting_external"
  | "in_review"
  | "changes_requested"
  | "awaiting_human_approval"
  | "blocked"
  | "done"
  | "quarantined"
  | "canceled";

export type WorkItemType = "epic" | "feature" | "bug" | "chore" | "spike";

export type ActorRole =
  | "human"
  | "builder_agent"
  | "reviewer_agent"
  | "triage_agent"
  | "system";

export type GateType =
  | "trust_boundary"
  | "budget_override"
  | "production_action"
  | "pr_merge";

export type GateStatus = "pending" | "approved" | "rejected";

export type ReviewVerdict = "approved" | "changes_requested" | "comment";

export type ReviewSeverity = "info" | "warning" | "error" | "critical";

export interface WorkItemBudget {
  maxAttempts: number;
  maxFixRounds: number;
  maxAgentTurns: number;
  maxCostUsd: number;
}

export interface AgentCheckpoint {
  id: string;
  workItemId: string;
  fencingToken: number;
  actorId: string;
  summary: string;
  decisions: string[];
  filesTouched: string[];
  gitBranch: string | null;
  gitHeadSha: string | null;
  nextStep: string;
  turnsUsedDelta: number;
  costUsdDelta: number;
  artifactR2Key: string | null;
  createdAt: string;
}

export interface VerificationPacket {
  workItemId: string;
  itemKey: string;
  actorId: string;
  fencingToken: number;
  summary: string;
  testsRun: Array<{
    command: string;
    passed: boolean;
    outputSummary?: string;
  }>;
  filesChanged: string[];
  diffSummary?: string;
  artifacts?: Array<{
    label: string;
    r2Key: string;
  }>;
  createdAt: string;
}

export type ReviewGateVerdict = "pass" | "block" | "error";

export type RoleMessageStatus = "unread" | "seen" | "archived";

export interface ExternalWaitInfo {
  externalRef: string;
  checkCommand: string;
  remainingWork: string;
  gitHeadSha: string | null;
  pausedAt: string;
  actorId: string;
}

export interface ReviewVerdictRecord {
  id: string;
  workItemId: string;
  actorId: string;
  focus: string;
  isAdvisory: boolean;
  verdict: ReviewGateVerdict;
  reviewedSha: string;
  baseSha: string | null;
  frozenDefaultSha: string | null;
  provider: string | null;
  model: string | null;
  summary: string;
  errorMessage: string | null;
  createdAt: string;
}

export interface WorkItemMediaRecord {
  id: string;
  workItemId: string;
  actorId: string;
  label: string;
  pairGroup: string | null;
  pairRole: "before" | "after" | null;
  r2Key: string;
  url: string;
  contentType: string;
  byteSize: number;
  sha256: string;
  createdAt: string;
}

export interface ProjectEventRecord {
  projectId: string;
  seq: number;
  lane: string | null;
  source: string;
  workItemId: string | null;
  eventType: string;
  eventLine: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface RoleMessageRecord {
  id: string;
  projectId: string;
  fromRole: string;
  toRole: string;
  lane: string | null;
  workItemId: string | null;
  subject: string;
  body: string;
  status: RoleMessageStatus;
  createdAt: string;
  updatedAt: string;
}

export interface ReviewFinding {
  id: string;
  workItemId: string;
  actorId: string;
  verdict: ReviewVerdict;
  verdictId?: string | null;
  ruleName?: string | null;
  filePath: string | null;
  lineNumber: number | null;
  severity: ReviewSeverity;
  body: string;
  isResolved: boolean;
  createdAt: string;
}

export interface ProjectRecord {
  id: string;
  key: string;
  name: string;
  description: string;
  defaultBudget: WorkItemBudget;
  trustBoundaryGlobs: string[];
  createdAt: string;
  updatedAt: string;
}

export interface ProjectRepositoryRecord {
  id: string;
  projectId: string;
  provider: ActiveVcsProviderId;
  owner: string;
  repo: string;
  defaultBranch: string;
  installationId: number;
  autoMergeEnabled: boolean;
}

export interface WorkItemRecord {
  id: string;
  projectId: string;
  itemKey: string;
  parentId: string | null;
  type: WorkItemType;
  title: string;
  specMarkdown: string;
  acceptanceCriteria: string[];
  status: WorkItemStatus;
  priority: number;
  targetRepoId: string | null;
  labels: string[];
  lane: string | null;
  isBrief: boolean;
  externalWait: ExternalWaitInfo | null;
  budget: WorkItemBudget;
  attemptsUsed: number;
  fixRoundsUsed: number;
  turnsUsed: number;
  costUsdUsed: number;
  activeLeaseActorId: string | null;
  activeFencingToken: number;
  leaseExpiresAt: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface BootReport {
  projectId: string;
  roleId: string;
  lane: string | null;
  latestEventSeq: number;
  countsByStatus: Record<WorkItemStatus, number>;
  readyItems: WorkItemRecord[];
  activeItems: WorkItemRecord[];
  awaitingExternalItems: WorkItemRecord[];
  openPullRequests: PullRequestLinkRecord[];
  pendingGates: Array<ApprovalGateRecord & { itemKey: string; workItemTitle: string }>;
  quarantinedItems: WorkItemRecord[];
  unreadMessages: RoleMessageRecord[];
}

export interface PullRequestLinkRecord {
  id: string;
  workItemId: string;
  repoId: string;
  prNumber: number;
  prUrl: string;
  branchName: string;
  headSha: string;
  prState: "open" | "closed" | "merged";
  ciStatus: "pending" | "success" | "failure";
  verificationR2Key: string | null;
  lastSyncedAt: string;
}

export interface ApprovalGateRecord {
  id: string;
  workItemId: string;
  gateType: GateType;
  reason: string;
  requestedBy: string;
  status: GateStatus;
  decidedBy: string | null;
  decisionNote: string | null;
  createdAt: string;
  decidedAt: string | null;
}

export interface ActorRecord {
  id: string;
  displayName: string;
  role: ActorRole;
  scopes: string[];
  isActive: boolean;
  createdAt: string;
}

export interface AuthenticatedActor {
  id: string;
  displayName: string;
  role: ActorRole;
  scopes: string[];
  authSource: "bearer" | "cf_access" | "dev_bypass";
}

export type BoardEvent =
  | {
      kind: "work_item_created";
      projectId: string;
      workItemId: string;
      itemKey: string;
      status: WorkItemStatus;
      timestamp: string;
    }
  | {
      kind: "work_item_transitioned";
      projectId: string;
      workItemId: string;
      fromStatus: WorkItemStatus;
      toStatus: WorkItemStatus;
      reason?: string;
      timestamp: string;
    }
  | {
      kind: "lease_claimed";
      projectId: string;
      workItemId: string;
      actorId: string;
      fencingToken: number;
      expiresAt: string;
      timestamp: string;
    }
  | {
      kind: "lease_renewed";
      projectId: string;
      workItemId: string;
      actorId: string;
      fencingToken: number;
      expiresAt: string;
      timestamp: string;
    }
  | {
      kind: "lease_expired";
      projectId: string;
      workItemId: string;
      fencingToken: number;
      toStatus: WorkItemStatus;
      attemptsUsed: number;
      timestamp: string;
    }
  | {
      kind: "checkpoint_saved";
      projectId: string;
      workItemId: string;
      checkpointId: string;
      actorId: string;
      fencingToken: number;
      turnsUsed: number;
      costUsdUsed: number;
      status: WorkItemStatus;
      timestamp: string;
    }
  | {
      kind: "review_submitted";
      projectId: string;
      workItemId: string;
      status: WorkItemStatus;
      gateId?: string;
      timestamp: string;
    }
  | {
      kind: "review_finding_recorded";
      projectId: string;
      workItemId: string;
      findingId: string;
      verdict: ReviewVerdict;
      status: WorkItemStatus;
      timestamp: string;
    }
  | {
      kind: "approval_requested";
      projectId: string;
      workItemId: string;
      gateId: string;
      gateType: GateType;
      timestamp: string;
    }
  | {
      kind: "approval_decided";
      projectId: string;
      workItemId: string;
      gateId: string;
      decision: "approved" | "rejected";
      status: WorkItemStatus;
      timestamp: string;
    }
  | {
      kind: "dependency_updated";
      projectId: string;
      blockerId: string;
      blockedId: string;
      action: "added" | "removed";
      timestamp: string;
    }
  | {
      kind: "items_unlocked";
      projectId: string;
      triggerWorkItemId: string;
      unlockedWorkItemIds: string[];
      timestamp: string;
    }
  | {
      kind: "quarantine_reset";
      projectId: string;
      workItemId: string;
      actorId: string;
      timestamp: string;
    }
  | {
      kind: "work_item_updated";
      projectId: string;
      workItemId: string;
      itemKey: string;
      status: WorkItemStatus;
      lane?: string | null;
      timestamp: string;
    }
  | {
      kind: "external_wait_paused";
      projectId: string;
      workItemId: string;
      itemKey: string;
      actorId: string;
      externalRef: string;
      checkCommand: string;
      lane?: string | null;
      timestamp: string;
    }
  | {
      kind: "external_wait_resumed";
      projectId: string;
      workItemId: string;
      itemKey: string;
      actorId: string;
      externalRef: string;
      outcome: string;
      lane?: string | null;
      timestamp: string;
    }
  | {
      kind: "review_verdict_recorded";
      projectId: string;
      workItemId: string;
      itemKey: string;
      verdictId: string;
      actorId: string;
      focus: string;
      isAdvisory: boolean;
      verdict: ReviewGateVerdict;
      reviewedSha: string;
      status: WorkItemStatus;
      lane?: string | null;
      timestamp: string;
    }
  | {
      kind: "media_uploaded";
      projectId: string;
      workItemId: string;
      itemKey: string;
      mediaId: string;
      label: string;
      r2Key: string;
      lane?: string | null;
      timestamp: string;
    }
  | {
      kind: "role_message_created";
      projectId: string;
      messageId: string;
      fromRole: string;
      toRole: string;
      subject: string;
      lane?: string | null;
      workItemId?: string | null;
      timestamp: string;
    }
  | {
      kind: "pr_event";
      projectId: string;
      workItemId?: string | null;
      itemKey?: string | null;
      prNumber: number;
      action: string;
      headSha?: string | null;
      authorLogin?: string | null;
      detail?: string | null;
      lane?: string | null;
      timestamp: string;
    };

export type VcsQueueMessage =
  | {
      kind: "pull_request_event";
      projectId: string;
      provider: ActiveVcsProviderId;
      deliveryId: string;
      installationId: number;
      owner: string;
      repo: string;
      prNumber: number;
      action: string;
      merged: boolean;
      mergedAt?: string | null;
      headSha: string;
      branchName: string;
      prUrl: string;
      prState: "open" | "closed" | "merged";
      prBody?: string | null;
    }
  | {
      kind: "check_run_event";
      projectId: string;
      provider: ActiveVcsProviderId;
      deliveryId: string;
      installationId: number;
      owner: string;
      repo: string;
      action?: string;
      headSha: string;
      conclusion: string | null;
      status: string;
      prNumbers?: number[];
      checkName?: string;
      detailsUrl?: string | null;
    }
  | {
      kind: "check_suite_event";
      projectId: string;
      provider: ActiveVcsProviderId;
      deliveryId: string;
      installationId: number;
      owner: string;
      repo: string;
      action?: string;
      headSha: string;
      conclusion: string | null;
      status: string;
      prNumbers?: number[];
      appName?: string | null;
    }
  | {
      kind: "pull_request_review_event";
      projectId: string;
      provider: ActiveVcsProviderId;
      deliveryId: string;
      installationId: number;
      owner: string;
      repo: string;
      prNumber: number;
      action: string;
      reviewState: string;
      authorLogin: string;
      authorIsBot?: boolean;
      body: string;
      submittedAt: string;
    }
  | {
      kind: "issue_comment_event";
      projectId: string;
      provider: ActiveVcsProviderId;
      deliveryId: string;
      installationId: number;
      owner: string;
      repo: string;
      prNumber: number;
      authorLogin: string;
      authorIsBot?: boolean;
      body: string;
      createdAt: string;
    };
