import type {
  InternalWorkItemCommand,
  ProjectCommandResponse,
  PublicItemCommand,
  PublicProjectCommand,
  WorkItemCommand,
  WorkItemCommandResponse,
} from "../domain/commands";
import type { ActorScope } from "../domain/roles";
import {
  explainTransitionRejection,
  type WorkItemMachineEvent,
  type WorkItemSnapshot,
} from "../domain/state-machine";
import type {
  ActorRole,
  AgentCheckpoint,
  ApprovalGateRecord,
  ExternalWaitInfo,
  ReviewFinding,
  ReviewVerdictRecord,
  UsageReportResponse,
  WorkItemBudget,
  WorkItemRecord,
  WorkItemStatus,
} from "../domain/types";
import type {
  ClaimReviewResponse,
  ReleaseReviewResponse,
  RenewReviewResponse,
} from "../domain/worker-protocol";
import { DomainError } from "../lib/errors";
import type { UpdateWorkItemInput, WorkItemActor } from "./types";

export interface CommandCaller {
  actorId: string;
  actorRole: ActorRole;
  actorScopes?: readonly ActorScope[];
}

export interface ResolvedCommandFacts {
  nowMs: number;
  expiresMs?: number;
  unfinishedBlockersCount?: number;
  remainingPendingGates?: number;
  blockerStatus?: WorkItemStatus;
  blockerId?: string;
  trustBoundaryGlobs?: string[];
  specComplete?: boolean;
  leaseId?: string;
  consumedReviewLeaseId?: string;
  hasValidReviewLease?: boolean;
  filesChanged?: string[];
  isAdvisory?: boolean;
  focus?: string;
  reviewedSha?: string;
  externalWait?: ExternalWaitInfo;
  turnsUsedDelta?: number;
  costUsdDelta?: number;
}

function requireFact<T>(
  value: T | undefined,
  name: keyof ResolvedCommandFacts,
  commandType: WorkItemCommand["type"]
): T {
  if (value === undefined) {
    throw new Error(
      `[INTERNAL_ERROR] Missing required runtime fact '${name}' for command '${commandType}'`
    );
  }
  return value;
}

export function expandCommandToMachineEvent(
  command: WorkItemCommand,
  caller: CommandCaller,
  facts: ResolvedCommandFacts
): WorkItemMachineEvent | null {
  switch (command.type) {
    case "create_work_item":
    case "update_work_item_metadata":
      return null;

    case "change_status":
      return {
        type: "UPDATE_STATUS",
        toStatus: command.toStatus,
        nowMs: facts.nowMs,
        reason: command.reason,
        specComplete: facts.specComplete,
        unfinishedBlockersCount: facts.unfinishedBlockersCount,
        actorRole: caller.actorRole,
        actorId: caller.actorId,
        ...(facts.expiresMs !== undefined ? { expiresMs: facts.expiresMs } : {}),
      };

    case "approve_spec":
      return {
        type: "UPDATE_STATUS",
        toStatus: "ready",
        nowMs: facts.nowMs,
        reason: command.reason,
        specComplete: facts.specComplete,
        unfinishedBlockersCount: facts.unfinishedBlockersCount,
        actorRole: caller.actorRole,
        actorId: caller.actorId,
      };

    case "request_spec_changes":
      return {
        type: "REQUEST_SPEC_CHANGES",
        actorRole: caller.actorRole,
        reason: command.reason,
      };

    case "claim_specifying":
      return {
        type: "CLAIM_SPECIFYING",
        actorId: caller.actorId,
        expiresMs: requireFact(facts.expiresMs, "expiresMs", command.type),
        nowMs: facts.nowMs,
      };

    case "renew_specifying_lease":
      return {
        type: "RENEW_SPECIFYING_LEASE",
        actorId: caller.actorId,
        expiresMs: requireFact(facts.expiresMs, "expiresMs", command.type),
        nowMs: facts.nowMs,
      };

    case "claim_task":
      return {
        type: "CLAIM_TASK",
        actorId: caller.actorId,
        expiresMs: requireFact(facts.expiresMs, "expiresMs", command.type),
        nowMs: facts.nowMs,
        unfinishedBlockersCount: requireFact(
          facts.unfinishedBlockersCount,
          "unfinishedBlockersCount",
          command.type
        ),
      };

    case "renew_lease":
      return {
        type: "RENEW_LEASE",
        actorId: caller.actorId,
        fencingToken: command.fencingToken,
        expiresMs: requireFact(facts.expiresMs, "expiresMs", command.type),
        nowMs: facts.nowMs,
      };

    case "release_lease":
      return {
        type: "RELEASE_LEASE",
        actorId: caller.actorId,
        fencingToken: command.fencingToken,
        nowMs: facts.nowMs,
        reason: command.reason,
      };

    case "save_checkpoint":
      return {
        type: "SAVE_CHECKPOINT",
        actorId: caller.actorId,
        fencingToken: command.fencingToken,
        turnsUsedDelta: facts.turnsUsedDelta ?? command.turnsUsedDelta ?? 0,
        costUsdDelta: facts.costUsdDelta ?? command.costUsdDelta ?? 0,
        nowMs: facts.nowMs,
      };

    case "record_usage":
      return {
        type: "RECORD_USAGE",
        actorId: caller.actorId,
        actorRole: caller.actorRole,
        turnsDelta: command.turnsDelta,
        costUsdDelta: command.costUsdDelta,
      };

    case "pause_for_external":
      return {
        type: "PAUSE_FOR_EXTERNAL",
        actorId: caller.actorId,
        fencingToken: command.fencingToken,
        externalWait: requireFact(facts.externalWait, "externalWait", command.type),
        nowMs: facts.nowMs,
      };

    case "resume_from_external":
      return {
        type: "RESUME_FROM_EXTERNAL",
        reason: command.reason,
      };

    case "submit_for_review":
      return {
        type: "SUBMIT_FOR_REVIEW",
        actorId: caller.actorId,
        fencingToken: command.fencingToken,
        filesChanged: requireFact(facts.filesChanged, "filesChanged", command.type),
        trustBoundaryGlobs: facts.trustBoundaryGlobs,
        nowMs: facts.nowMs,
      };

    case "claim_review":
      return {
        type: "CLAIM_REVIEW",
        leaseId: requireFact(facts.leaseId, "leaseId", command.type),
        focus: requireFact(facts.focus, "focus", command.type),
        reviewedSha: requireFact(facts.reviewedSha, "reviewedSha", command.type),
        actorId: caller.actorId,
        actorRole: caller.actorRole,
        expiresMs: requireFact(facts.expiresMs, "expiresMs", command.type),
        nowMs: facts.nowMs,
      };

    case "renew_review":
      return {
        type: "RENEW_REVIEW",
        leaseId: command.leaseId,
        actorId: caller.actorId,
        expiresMs: requireFact(facts.expiresMs, "expiresMs", command.type),
        nowMs: facts.nowMs,
      };

    case "release_review":
      return {
        type: "RELEASE_REVIEW",
        leaseId: command.leaseId,
        actorId: caller.actorId,
        actorRole: caller.actorRole,
        nowMs: facts.nowMs,
      };

    case "record_review_finding":
      return {
        type: "RECORD_REVIEW_FINDING",
        actorId: caller.actorId,
        actorRole: caller.actorRole,
        verdict: command.verdict,
      };

    case "submit_review_verdict":
      return {
        type: "SUBMIT_REVIEW_VERDICT",
        actorId: caller.actorId,
        actorRole: caller.actorRole,
        verdict: command.verdict,
        isAdvisory: facts.isAdvisory ?? command.isAdvisory ?? false,
        reviewedSha: facts.reviewedSha ?? command.reviewedSha,
        consumedReviewLeaseId: facts.consumedReviewLeaseId,
        focus: facts.focus,
        nowMs: facts.nowMs,
      };

    case "request_human_approval":
      return {
        type: "REQUEST_HUMAN_APPROVAL",
        actorId: caller.actorId,
        actorRole: caller.actorRole,
        fencingToken: command.fencingToken,
        hasValidReviewLease: facts.hasValidReviewLease,
        nowMs: facts.nowMs,
      };

    case "decide_approval_gate":
      return {
        type: "DECIDE_APPROVAL_GATE",
        actorRole: caller.actorRole,
        decision: command.decision,
        remainingPendingGates: requireFact(
          facts.remainingPendingGates,
          "remainingPendingGates",
          command.type
        ),
      };

    case "declare_blocker":
      return {
        type: "DECLARE_BLOCKER",
        actorId: caller.actorId,
        fencingToken: command.fencingToken,
        nowMs: facts.nowMs,
        reason: command.reason,
      };

    case "reset_quarantine":
      return {
        type: "RESET_QUARANTINE",
        actorRole: caller.actorRole,
        budgetOverride: command.budgetOverride,
      };

    case "add_dependency":
      return {
        type: "DEPENDENCY_ADDED",
        blockerStatus: requireFact(facts.blockerStatus, "blockerStatus", command.type),
        blockerId: facts.blockerId ?? command.blockerId,
      };

    case "remove_dependency":
      return {
        type: "DEPENDENCY_REMOVED",
        unfinishedBlockersCount: requireFact(
          facts.unfinishedBlockersCount,
          "unfinishedBlockersCount",
          command.type
        ),
      };

    case "mark_merged":
      return {
        type: "MARK_MERGED",
      };

    case "webhook_transition":
      return {
        type: "WEBHOOK_TRANSITION",
        toStatus: command.toStatus,
        incrementFixRound: command.incrementFixRound,
        reason: command.reason,
      };

    case "force_stop_lease":
      return {
        type: "FORCE_STOP_LEASE",
        actorId: caller.actorId,
        actorRole: caller.actorRole,
        nowMs: facts.nowMs,
        reason: command.reason,
      };

    case "expire_lease":
      return {
        type: "LEASE_EXPIRED",
        nowMs: facts.nowMs,
      };

    case "expire_review_lease":
      return {
        type: "REVIEW_LEASE_EXPIRED",
        nowMs: facts.nowMs,
      };

    case "ci_passed":
      return {
        type: "CI_PASSED",
        headSha: command.headSha,
        nowMs: facts.nowMs,
      };
  }
}

function requireMachineEvent(
  command: WorkItemCommand,
  caller: CommandCaller,
  facts: ResolvedCommandFacts
): WorkItemMachineEvent {
  const event = expandCommandToMachineEvent(command, caller, facts);
  if (event === null) {
    throw new Error(
      `[INTERNAL_ERROR] Command '${command.type}' does not expand to a machine event`
    );
  }
  return event;
}

export function canApplyWorkItemCommand(
  actor: WorkItemActor,
  command: WorkItemCommand,
  caller: CommandCaller,
  facts: ResolvedCommandFacts
): boolean {
  const event = requireMachineEvent(command, caller, facts);
  return actor.getSnapshot().can(event);
}

export function explainCommandRejection(
  actor: WorkItemActor,
  command: WorkItemCommand,
  caller: CommandCaller,
  facts: ResolvedCommandFacts
): ReturnType<typeof explainTransitionRejection> {
  const event = requireMachineEvent(command, caller, facts);
  return explainTransitionRejection(actor.getSnapshot(), event);
}

export function applyWorkItemCommand(
  actor: WorkItemActor,
  command: WorkItemCommand,
  caller: CommandCaller,
  facts: ResolvedCommandFacts
): WorkItemSnapshot {
  const event = requireMachineEvent(command, caller, facts);
  const current = actor.getSnapshot();
  if (!current.can(event)) {
    const rejection = explainTransitionRejection(current, event);
    throw new DomainError(rejection.code, rejection.message);
  }
  actor.send(event);
  return actor.getSnapshot();
}

export interface UpdateWorkItemMetadataPatch {
  title?: string;
  specMarkdown?: string;
  acceptanceCriteria?: string[];
  priority?: number;
  lane?: string | null;
  labels?: string[];
  isBrief?: boolean;
  expectedStatus?: WorkItemStatus;
}

export type SplitUpdateWorkItemCommand =
  | Extract<
      PublicItemCommand,
      {
        type:
          | "request_spec_changes"
          | "renew_specifying_lease"
          | "approve_spec"
          | "change_status"
          | "update_work_item_metadata";
      }
    >;

export function splitUpdateWorkItemPatch(
  input: UpdateWorkItemInput,
  currentStatus: WorkItemStatus
): {
  metadata: UpdateWorkItemMetadataPatch;
  command: SplitUpdateWorkItemCommand;
} {
  const metadata: UpdateWorkItemMetadataPatch = {
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.specMarkdown !== undefined ? { specMarkdown: input.specMarkdown } : {}),
    ...(input.acceptanceCriteria !== undefined
      ? { acceptanceCriteria: input.acceptanceCriteria }
      : {}),
    ...(input.priority !== undefined ? { priority: input.priority } : {}),
    ...(input.lane !== undefined ? { lane: input.lane } : {}),
    ...(input.labels !== undefined ? { labels: input.labels } : {}),
    ...(input.isBrief !== undefined ? { isBrief: input.isBrief } : {}),
    ...(input.expectedStatus !== undefined ? { expectedStatus: input.expectedStatus } : {}),
  };

  const trimmedReason = input.reason?.trim();
  if (input.reason !== undefined) {
    if (input.specChangeReason !== undefined) {
      throw new DomainError("BAD_REQUEST", "reason cannot be combined with specChangeReason");
    }
    if (trimmedReason === undefined || trimmedReason.length === 0 || trimmedReason.length > 2000) {
      throw new DomainError(
        "BAD_REQUEST",
        "reason must be a non-empty string of at most 2000 characters"
      );
    }
    if (input.status === undefined || input.status === currentStatus) {
      throw new DomainError("BAD_REQUEST", "reason requires a status change");
    }
  }

  if (input.specChangeReason !== undefined) {
    if (input.status !== undefined) {
      throw new DomainError(
        "BAD_REQUEST",
        "specChangeReason cannot be combined with a status update"
      );
    }
    const reason = input.specChangeReason.trim();
    if (reason.length === 0) {
      throw new DomainError("BAD_REQUEST", "Spec change feedback is required.");
    }
    return {
      metadata,
      command: {
        type: "request_spec_changes",
        reason,
        ...(input.expectedStatus !== undefined ? { expectedStatus: input.expectedStatus } : {}),
      },
    };
  }

  if (
    currentStatus === "specifying" &&
    input.status === "specifying" &&
    input.leaseTtlSeconds !== undefined
  ) {
    return {
      metadata,
      command: {
        type: "renew_specifying_lease",
        ttlSeconds: input.leaseTtlSeconds,
      },
    };
  }

  if (currentStatus === "awaiting_spec_approval" && input.status === "ready") {
    return {
      metadata,
      command: {
        type: "approve_spec",
        ...(input.expectedStatus !== undefined ? { expectedStatus: input.expectedStatus } : {}),
        ...(trimmedReason !== undefined && trimmedReason.length > 0
          ? { reason: trimmedReason }
          : {}),
      },
    };
  }

  if (input.status !== undefined && input.status !== currentStatus) {
    return {
      metadata,
      command: {
        type: "change_status",
        toStatus: input.status,
        ...(input.expectedStatus !== undefined ? { expectedStatus: input.expectedStatus } : {}),
        ...(input.leaseTtlSeconds !== undefined
          ? { leaseTtlSeconds: input.leaseTtlSeconds }
          : {}),
        ...(trimmedReason !== undefined && trimmedReason.length > 0
          ? { reason: trimmedReason }
          : {}),
      },
    };
  }

  return {
    metadata,
    command: {
      type: "update_work_item_metadata",
      ...metadata,
    },
  };
}

export interface ProjectCommandHandlers {
  createWorkItem(
    command: Extract<PublicProjectCommand, { type: "create_work_item" }>
  ): Promise<{ workItem: WorkItemRecord; permalink: string }>;
}

export async function dispatchProjectCommand(
  command: PublicProjectCommand,
  handlers: ProjectCommandHandlers
): Promise<ProjectCommandResponse> {
  switch (command.type) {
    case "create_work_item": {
      const result = await handlers.createWorkItem(command);
      return {
        command: command.type,
        workItem: result.workItem,
        permalink: result.permalink,
      };
    }
  }
}

export type DispatchableItemCommand = PublicItemCommand | InternalWorkItemCommand;

export interface ItemCommandHandlers {
  workItemId: string;
  permalink: string;
  updateWorkItem(
    patch: Omit<UpdateWorkItemInput, "workItemId" | "actorId" | "actorRole">
  ): Promise<WorkItemRecord>;
  claimSpecifying(
    command: Extract<PublicItemCommand, { type: "claim_specifying" }>
  ): Promise<WorkItemRecord>;
  claimTask(
    command: Extract<PublicItemCommand, { type: "claim_task" }>
  ): Promise<{
    leaseId: string;
    fencingToken: number;
    expiresAt: string;
    recommendedBranch: string;
  }>;
  renewLease(
    command: Extract<PublicItemCommand, { type: "renew_lease" }>
  ): Promise<{ fencingToken: number; expiresAt: string }>;
  releaseLease(
    command: Extract<PublicItemCommand, { type: "release_lease" }>
  ): Promise<{ status: WorkItemStatus }>;
  saveCheckpoint(
    command: Extract<PublicItemCommand, { type: "save_checkpoint" }>
  ): Promise<{
    checkpoint: AgentCheckpoint;
    status: WorkItemStatus;
    budgetExceeded: boolean;
  }>;
  recordUsage(
    command: Extract<PublicItemCommand, { type: "record_usage" }>
  ): Promise<UsageReportResponse>;
  pauseForExternal(
    command: Extract<PublicItemCommand, { type: "pause_for_external" }>
  ): Promise<{ status: WorkItemStatus; externalWait: ExternalWaitInfo }>;
  resumeFromExternal(
    command: Extract<PublicItemCommand, { type: "resume_from_external" }>
  ): Promise<{ status: WorkItemStatus }>;
  submitForReview(
    command: Extract<PublicItemCommand, { type: "submit_for_review" }>
  ): Promise<{
    status: WorkItemStatus;
    approvalGateId: string | null;
    matchedTrustBoundaryFiles: string[];
    verificationR2Key: string | null;
  }>;
  claimReview(
    command: Extract<PublicItemCommand, { type: "claim_review" }>
  ): Promise<ClaimReviewResponse>;
  renewReview(
    command: Extract<PublicItemCommand, { type: "renew_review" }>
  ): Promise<RenewReviewResponse>;
  releaseReview(
    command: Extract<PublicItemCommand, { type: "release_review" }>
  ): Promise<ReleaseReviewResponse>;
  recordReviewFinding(
    command: Extract<PublicItemCommand, { type: "record_review_finding" }>
  ): Promise<{
    finding: ReviewFinding;
    status: WorkItemStatus;
    fixRoundsUsed: number;
  }>;
  submitReviewVerdict(
    command: Extract<PublicItemCommand, { type: "submit_review_verdict" }>
  ): Promise<{
    verdict: ReviewVerdictRecord;
    status: WorkItemStatus;
    fixRoundsUsed: number;
    findingIds: string[];
  }>;
  requestHumanApproval(
    command: Extract<PublicItemCommand, { type: "request_human_approval" }>
  ): Promise<{ gate: ApprovalGateRecord; status: WorkItemStatus }>;
  decideApprovalGate(
    command: Extract<PublicItemCommand, { type: "decide_approval_gate" }>
  ): Promise<{ gate: ApprovalGateRecord; status: WorkItemStatus }>;
  declareBlocker(
    command: Extract<PublicItemCommand, { type: "declare_blocker" }>
  ): Promise<{ status: WorkItemStatus }>;
  resetQuarantine(
    command: Extract<PublicItemCommand, { type: "reset_quarantine" }>
  ): Promise<{ status: WorkItemStatus; budget: WorkItemBudget }>;
  addDependency(
    command: Extract<PublicItemCommand, { type: "add_dependency" }>
  ): Promise<{ added: boolean; blockedStatus: WorkItemStatus }>;
  removeDependency(
    command: Extract<PublicItemCommand, { type: "remove_dependency" }>
  ): Promise<{ removed: boolean; unlocked: boolean; status: WorkItemStatus }>;
  markMerged(
    command: Extract<InternalWorkItemCommand, { type: "mark_merged" }>
  ): Promise<{ status: WorkItemStatus; unlockedWorkItemIds: string[] }>;
  webhookTransition(
    command: Extract<InternalWorkItemCommand, { type: "webhook_transition" }>
  ): Promise<{ status: WorkItemStatus }>;
  forceStopLease(
    command: Extract<InternalWorkItemCommand, { type: "force_stop_lease" }>
  ): Promise<{
    previousStatus: WorkItemStatus | null;
    nextStatus: WorkItemStatus | null;
    releasedReviewLeaseId: string | null;
  }>;
  expireLease(
    command: Extract<InternalWorkItemCommand, { type: "expire_lease" }>
  ): Promise<{ status: WorkItemStatus; expired: boolean }>;
  expireReviewLease(
    command: Extract<InternalWorkItemCommand, { type: "expire_review_lease" }>
  ): Promise<{ releasedCount: number }>;
  ciPassed(
    command: Extract<InternalWorkItemCommand, { type: "ci_passed" }>
  ): Promise<{ status: WorkItemStatus; merged: boolean }>;
}

export async function dispatchItemCommand(
  command: DispatchableItemCommand,
  handlers: ItemCommandHandlers
): Promise<WorkItemCommandResponse> {
  const { workItemId, permalink } = handlers;

  switch (command.type) {
    case "update_work_item_metadata": {
      const workItem = await handlers.updateWorkItem({
        title: command.title,
        specMarkdown: command.specMarkdown,
        acceptanceCriteria: command.acceptanceCriteria,
        priority: command.priority,
        lane: command.lane,
        labels: command.labels,
        isBrief: command.isBrief,
        expectedStatus: command.expectedStatus,
      });
      return { command: command.type, workItemId, workItem, permalink };
    }

    case "change_status": {
      const workItem = await handlers.updateWorkItem({
        status: command.toStatus,
        expectedStatus: command.expectedStatus,
        leaseTtlSeconds: command.leaseTtlSeconds,
        reason: command.reason,
      });
      return { command: command.type, workItemId, status: workItem.status, workItem, permalink };
    }

    case "approve_spec": {
      if (
        command.expectedStatus !== undefined &&
        command.expectedStatus !== "awaiting_spec_approval"
      ) {
        throw new DomainError(
          "CONFLICT",
          `approve_spec requires expectedStatus 'awaiting_spec_approval', got '${command.expectedStatus}'`
        );
      }
      const workItem = await handlers.updateWorkItem({
        status: "ready",
        expectedStatus: "awaiting_spec_approval",
        ...(command.reason !== undefined ? { reason: command.reason } : {}),
      });
      return { command: command.type, workItemId, status: workItem.status, workItem, permalink };
    }

    case "request_spec_changes": {
      const workItem = await handlers.updateWorkItem({
        specChangeReason: command.reason,
        expectedStatus: command.expectedStatus,
      });
      return { command: command.type, workItemId, status: workItem.status, workItem, permalink };
    }

    case "claim_specifying": {
      const workItem = await handlers.claimSpecifying(command);
      return { command: command.type, workItemId, status: workItem.status, workItem, permalink };
    }

    case "renew_specifying_lease": {
      const workItem = await handlers.updateWorkItem({
        status: "specifying",
        expectedStatus: "specifying",
        leaseTtlSeconds: command.ttlSeconds,
      });
      return { command: command.type, workItemId, status: workItem.status, workItem, permalink };
    }

    case "claim_task": {
      const result = await handlers.claimTask(command);
      return { command: command.type, workItemId, ...result };
    }

    case "renew_lease": {
      const result = await handlers.renewLease(command);
      return { command: command.type, workItemId, ...result };
    }

    case "release_lease": {
      const result = await handlers.releaseLease(command);
      return { command: command.type, workItemId, ...result };
    }

    case "save_checkpoint": {
      const result = await handlers.saveCheckpoint(command);
      return { command: command.type, workItemId, ...result };
    }

    case "record_usage": {
      const result = await handlers.recordUsage(command);
      return { command: command.type, ...result };
    }

    case "pause_for_external": {
      const result = await handlers.pauseForExternal(command);
      return { command: command.type, workItemId, ...result };
    }

    case "resume_from_external": {
      const result = await handlers.resumeFromExternal(command);
      return { command: command.type, workItemId, ...result };
    }

    case "submit_for_review": {
      const result = await handlers.submitForReview(command);
      return { command: command.type, workItemId, ...result };
    }

    case "claim_review": {
      const result = await handlers.claimReview(command);
      return { command: command.type, ...result };
    }

    case "renew_review": {
      const result = await handlers.renewReview(command);
      return { command: command.type, workItemId, ...result };
    }

    case "release_review": {
      const result = await handlers.releaseReview(command);
      return { command: command.type, workItemId, ...result };
    }

    case "record_review_finding": {
      const result = await handlers.recordReviewFinding(command);
      return { command: command.type, workItemId, ...result };
    }

    case "submit_review_verdict": {
      const result = await handlers.submitReviewVerdict(command);
      return { command: command.type, workItemId, ...result };
    }

    case "request_human_approval": {
      const result = await handlers.requestHumanApproval(command);
      return { command: command.type, workItemId, ...result };
    }

    case "decide_approval_gate": {
      const result = await handlers.decideApprovalGate(command);
      return { command: command.type, workItemId, ...result };
    }

    case "declare_blocker": {
      const result = await handlers.declareBlocker(command);
      return { command: command.type, workItemId, ...result };
    }

    case "reset_quarantine": {
      const result = await handlers.resetQuarantine(command);
      return { command: command.type, workItemId, ...result };
    }

    case "add_dependency": {
      const result = await handlers.addDependency(command);
      return { command: command.type, workItemId, ...result };
    }

    case "remove_dependency": {
      const result = await handlers.removeDependency(command);
      return { command: command.type, workItemId, ...result };
    }

    case "mark_merged": {
      const result = await handlers.markMerged(command);
      return { command: command.type, workItemId, ...result };
    }

    case "webhook_transition": {
      const result = await handlers.webhookTransition(command);
      return { command: command.type, workItemId, ...result };
    }

    case "force_stop_lease": {
      const result = await handlers.forceStopLease(command);
      return { command: command.type, workItemId, ...result };
    }

    case "expire_lease": {
      const result = await handlers.expireLease(command);
      return { command: command.type, workItemId, ...result };
    }

    case "expire_review_lease": {
      const result = await handlers.expireReviewLease(command);
      return { command: command.type, workItemId, ...result };
    }

    case "ci_passed": {
      const result = await handlers.ciPassed(command);
      return { command: command.type, workItemId, ...result };
    }
  }
}
