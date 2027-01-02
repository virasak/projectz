import type {
  WorkerAgentRuntime,
  WorkerClientRole,
  WorkerClientStatus,
  WorkerLogLevel,
} from "./worker-protocol";
import type {
  ActiveReviewLease,
  ActiveVcsProviderId,
  ActorRecord,
  ActorRole,
  ActorRoleTelemetry,
  ActorScope,
  AgentCheckpoint,
  AgentUsageEventRecord,
  ApprovalGateRecord,
  AuthenticatedActor,
  CostSource,
  CostSourceBreakdown,
  ExternalWaitInfo,
  GateStatus,
  GateType,
  GitHubProjectConfig,
  ModelUsageTelemetry,
  ProjectEventRecord,
  ProjectRecord,
  ProjectRepositoryRecord,
  ProjectTelemetry,
  ProjectTelemetryTotals,
  ProjectVcsSettingsView,
  PullRequestLinkRecord,
  RequiredScope,
  ReviewFinding,
  ReviewGateVerdict,
  ReviewSeverity,
  ReviewVerdict,
  ReviewVerdictRecord,
  ReviewVerdictSummary,
  RoleMessageRecord,
  RoleMessageStatus,
  UpdateActorInput,
  UpdateProjectVcsSettingsInput,
  UsageEventSource,
  UsageReportInput,
  UsageReportResponse,
  UsageSummary,
  VcsProviderId,
  VcsProviderMetadata,
  VerificationPacket,
  WorkItemBudget,
  WorkItemMediaRecord,
  WorkItemModelUsageTag,
  WorkItemRecord,
  WorkItemStatus,
  WorkItemType,
} from "./schemas";

export type {
  ActiveReviewLease,
  ActiveVcsProviderId,
  ActorRecord,
  ActorRole,
  ActorRoleTelemetry,
  ActorScope,
  AgentCheckpoint,
  AgentUsageEventRecord,
  ApprovalGateRecord,
  AuthenticatedActor,
  CostSource,
  CostSourceBreakdown,
  ExternalWaitInfo,
  GateStatus,
  GateType,
  GitHubProjectConfig,
  ModelUsageTelemetry,
  ProjectEventRecord,
  ProjectRecord,
  ProjectRepositoryRecord,
  ProjectTelemetry,
  ProjectTelemetryTotals,
  ProjectVcsSettingsView,
  PullRequestLinkRecord,
  RequiredScope,
  ReviewFinding,
  ReviewGateVerdict,
  ReviewSeverity,
  ReviewVerdict,
  ReviewVerdictRecord,
  ReviewVerdictSummary,
  RoleMessageRecord,
  RoleMessageStatus,
  UpdateActorInput,
  UpdateProjectVcsSettingsInput,
  UsageEventSource,
  UsageReportInput,
  UsageReportResponse,
  UsageSummary,
  VcsProviderId,
  VcsProviderMetadata,
  VerificationPacket,
  WorkItemBudget,
  WorkItemMediaRecord,
  WorkItemModelUsageTag,
  WorkItemRecord,
  WorkItemStatus,
  WorkItemType,
};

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
  pendingGates: Array<
    ApprovalGateRecord & {
      itemKey: string;
      workItemTitle: string;
      workItemPriority?: number;
      workItemUpdatedAt?: string;
    }
  >;
  quarantinedItems: WorkItemRecord[];
  awaitingSpecApprovalItems: WorkItemRecord[];
  unreadMessages: RoleMessageRecord[];
}

/** Marks a `work_item_transitioned` event written by `declareBlocker`. DAG, webhook, and status-edit transitions omit it. */
export const DECLARE_BLOCKER_EVENT_CAUSE = "declare_blocker" as const;
/** Marks a `work_item_transitioned` event written when a human force stops an active worker job. */
export const FORCE_STOP_EVENT_CAUSE = "force_stop" as const;
/** Marks a `work_item_transitioned` event written when a builder releases its own leased claim. */
export const RELEASE_LEASE_EVENT_CAUSE = "release_lease" as const;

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
      /** Set by `declareBlocker`, force-stop, or `releaseLease` transitions. Absent on DAG, webhook, and `UPDATE_STATUS` transitions. */
      cause?:
        | typeof DECLARE_BLOCKER_EVENT_CAUSE
        | typeof FORCE_STOP_EVENT_CAUSE
        | typeof RELEASE_LEASE_EVENT_CAUSE;
      /** Set when a companion event (`work_item_updated`, `items_unlocked`) owns the notification. */
      suppressNotification?: boolean;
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
      kind: "usage_recorded";
      projectId: string;
      workItemId: string;
      usageEventId: string;
      runId: string;
      actorId: string;
      actorRole: ActorRole;
      runtime: string;
      model?: string | null;
      effort?: string | null;
      inputTokens?: number;
      outputTokens?: number;
      cachedTokens?: number;
      turnsUsed: number;
      costUsdUsed: number;
      costSource: CostSource;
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
      kind: "review_lease_claimed";
      projectId: string;
      workItemId: string;
      leaseId: string;
      focus: string;
      reviewedSha: string;
      actorId: string;
      expiresAt: string;
      itemKey?: string | null;
      lane?: string | null;
      timestamp: string;
    }
  | {
      kind: "review_lease_renewed";
      projectId: string;
      workItemId: string;
      leaseId: string;
      focus: string;
      reviewedSha: string;
      actorId: string;
      expiresAt: string;
      itemKey?: string | null;
      lane?: string | null;
      timestamp: string;
    }
  | {
      kind: "review_lease_released";
      projectId: string;
      workItemId: string;
      leaseId: string;
      focus: string;
      reviewedSha: string;
      actorId: string;
      reason?: string | null;
      itemKey?: string | null;
      lane?: string | null;
      timestamp: string;
    }
  | {
      kind: "review_lease_expired";
      projectId: string;
      workItemId: string;
      leaseId: string;
      focus: string;
      reviewedSha: string;
      actorId: string;
      itemKey?: string | null;
      lane?: string | null;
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
    }
  | {
      kind: "worker_connected";
      projectId: string;
      clientId: string;
      clientName: string;
      actorId: string;
      hostname: string;
      lane?: string | null;
      runtime: WorkerAgentRuntime;
      maxConcurrency: number;
      role?: WorkerClientRole;
      reviewFocus?: string | null;
      timestamp: string;
    }
  | {
      kind: "worker_disconnected";
      projectId: string;
      clientId: string;
      clientName: string;
      actorId: string;
      reason?: string | null;
      timestamp: string;
    }
  | {
      kind: "worker_status_updated";
      projectId: string;
      clientId: string;
      clientName: string;
      status: WorkerClientStatus;
      activeJobCount: number;
      activeItemKeys: string[];
      timestamp: string;
    }
  | {
      kind: "worker_event";
      projectId: string;
      clientId: string;
      clientName: string;
      actorId: string;
      level: WorkerLogLevel;
      event: string;
      message: string;
      workItemId?: string | null;
      itemKey?: string | null;
      runId?: string | null;
      lane?: string | null;
      timestamp: string;
    }
  | {
      kind: "worker_dispatch_updated";
      projectId: string;
      paused: boolean;
      actorId: string;
      reason?: string | null;
      timestamp: string;
    }
  | {
      kind: "worker_job_stop_requested";
      projectId: string;
      clientId: string;
      clientName: string;
      runId: string;
      workItemId: string;
      itemKey: string;
      actorId: string;
      reason?: string | null;
      lane?: string | null;
      timestamp: string;
    }
  | {
      kind: "worker_job_stopped";
      projectId: string;
      clientId: string;
      clientName: string;
      runId: string;
      workItemId: string;
      itemKey: string;
      actorId: string;
      reason?: string | null;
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
