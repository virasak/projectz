import {
  createMachine,
  getNextTransitions,
  matchesState,
  types,
  type EnqueueObject,
  type SnapshotFrom,
  type StateValue,
} from "xstate";
import { z } from "zod";
import type { DomainErrorCode } from "../lib/errors";
import { matchesTrustBoundary } from "./glob";
import {
  ExternalWaitInfoSchema,
  WorkItemBudgetSchema,
  WorkItemTypeSchema,
} from "./schemas";
import type {
  ActiveReviewLease,
  ActorRole,
  ExternalWaitInfo,
  ReviewGateVerdict,
  ReviewVerdict,
  WorkItemBudget,
  WorkItemStatus,
  WorkItemType,
} from "./types";

export interface BudgetCounters {
  attemptsUsed: number;
  fixRoundsUsed: number;
  turnsUsed: number;
  costUsdUsed: number;
}

export interface BudgetBreachResult {
  breached: boolean;
  reasons: string[];
}

export type BudgetHealthStatus = "within_budget" | "warning" | "breached" | "final";

export type WorkItemStateTone =
  | "neutral"
  | "ready"
  | "active"
  | "review"
  | "approval"
  | "done"
  | "danger";

export type WorkItemStateMeta = {
  label: string;
  description: string;
  tone: WorkItemStateTone;
};

export const ALL_WORK_ITEM_STATUSES: readonly WorkItemStatus[] = [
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
];

export const WORK_ITEM_STATUS_META: Record<WorkItemStatus, WorkItemStateMeta> = {
  backlog: {
    label: "Backlog",
    description: "Queued for planning before becoming claimable.",
    tone: "neutral",
  },
  specifying: {
    label: "Specifying",
    description: "Spec and acceptance criteria are being written before the item becomes claimable.",
    tone: "neutral",
  },
  awaiting_spec_approval: {
    label: "Awaiting Spec Approval",
    description:
      "Spec and acceptance criteria are waiting for a human to approve them before the item can be claimed.",
    tone: "approval",
  },
  ready: {
    label: "Ready",
    description: "Unblocked and ready for an actor to claim.",
    tone: "ready",
  },
  leased: {
    label: "Leased",
    description: "Claimed by an actor with an active lease and fencing token.",
    tone: "active",
  },
  in_progress: {
    label: "In Progress",
    description: "Active execution underway with checkpoint progress recorded.",
    tone: "active",
  },
  awaiting_external: {
    label: "Awaiting External",
    description: "Paused while waiting for an external process or CI check.",
    tone: "review",
  },
  in_review: {
    label: "In Review",
    description: "Submitted for independent review verification.",
    tone: "review",
  },
  changes_requested: {
    label: "Changes Requested",
    description: "Review requested fixes before work can complete.",
    tone: "approval",
  },
  awaiting_human_approval: {
    label: "Awaiting Approval",
    description: "Held at a human approval gate before proceeding.",
    tone: "approval",
  },
  blocked: {
    label: "Blocked",
    description: "Waiting on unresolved dependencies or declared blockers.",
    tone: "neutral",
  },
  done: {
    label: "Done",
    description: "Completed and merged.",
    tone: "done",
  },
  quarantined: {
    label: "Quarantined",
    description: "Halted after hitting a safety or budget limit; needs human reset.",
    tone: "danger",
  },
  canceled: {
    label: "Canceled",
    description: "Closed without completion.",
    tone: "neutral",
  },
};

export type WorkItemMachineTag =
  | "backlog"
  | "specifying"
  | "claimable"
  | "hasActiveLease"
  | "inReview"
  | "needsHumanAttention"
  | "awaitingExternal"
  | "terminal"
  | "budgetWarning"
  | "budgetBreached";

export const ActiveReviewLeaseContextSchema = z.object({
  leaseId: z.string(),
  focus: z.string(),
  reviewedSha: z.string(),
  actorId: z.string(),
  expiresAtMs: z.number(),
});
export type ActiveReviewLeaseContext = z.infer<typeof ActiveReviewLeaseContextSchema>;

export function toActiveReviewLeaseContext(
  leases: readonly ActiveReviewLease[] | undefined
): ActiveReviewLeaseContext[] {
  if (!leases || leases.length === 0) {
    return [];
  }
  const result: ActiveReviewLeaseContext[] = [];
  for (const lease of leases) {
    const expiresAtMs = Date.parse(lease.expiresAt);
    if (!Number.isFinite(expiresAtMs)) {
      continue;
    }
    result.push({
      leaseId: lease.leaseId,
      focus: lease.focus,
      reviewedSha: lease.reviewedSha,
      actorId: lease.actorId,
      expiresAtMs,
    });
  }
  return result;
}

export interface WorkItemMachineContext {
  workItemId: string;
  projectId: string;
  itemKey: string;
  type: WorkItemType;
  budget: WorkItemBudget;
  attemptsUsed: number;
  fixRoundsUsed: number;
  turnsUsed: number;
  costUsdUsed: number;
  activeLeaseActorId: string | null;
  activeFencingToken: number;
  leaseExpiresAt: number | null;
  activeReviewLeases: ActiveReviewLeaseContext[];
  lastBuilderActorId: string | null;
  lastBlockedReviewSha: string | null;
  externalWait: ExternalWaitInfo | null;
  trustBoundaryGlobs: string[];
  initialStatus: "backlog" | "specifying" | "awaiting_spec_approval" | "ready" | "blocked";
  lastTransitionReason: string | null;
}

export const WorkItemMachineContextSchema = z.object({
  workItemId: z.string(),
  projectId: z.string(),
  itemKey: z.string(),
  type: WorkItemTypeSchema,
  budget: WorkItemBudgetSchema,
  attemptsUsed: z.number(),
  fixRoundsUsed: z.number(),
  turnsUsed: z.number(),
  costUsdUsed: z.number(),
  activeLeaseActorId: z.string().nullable(),
  activeFencingToken: z.number(),
  leaseExpiresAt: z.number().nullable(),
  activeReviewLeases: z.array(ActiveReviewLeaseContextSchema).default([]),
  lastBuilderActorId: z.string().nullable(),
  lastBlockedReviewSha: z.string().nullable().default(null),
  externalWait: ExternalWaitInfoSchema.nullable().default(null),
  trustBoundaryGlobs: z.array(z.string()),
  initialStatus: z.enum(["backlog", "specifying", "awaiting_spec_approval", "ready", "blocked"]),
  lastTransitionReason: z.string().nullable(),
});

export interface WorkItemMachineInput {
  workItemId: string;
  projectId: string;
  itemKey: string;
  type: WorkItemType;
  budget: WorkItemBudget;
  trustBoundaryGlobs?: string[];
  initialStatus?: "backlog" | "specifying" | "awaiting_spec_approval" | "ready" | "blocked";
}

export type WorkItemMachineEvent =
  | { type: "DEPENDENCY_ADDED"; blockerStatus: WorkItemStatus; blockerId: string }
  | { type: "DEPENDENCY_REMOVED"; unfinishedBlockersCount: number }
  | {
      type: "CLAIM_TASK";
      actorId: string;
      expiresMs: number;
      nowMs: number;
      unfinishedBlockersCount: number;
    }
  | {
      type: "RENEW_LEASE";
      actorId: string;
      fencingToken: number;
      expiresMs: number;
      nowMs: number;
    }
  | {
      type: "RELEASE_LEASE";
      actorId: string;
      fencingToken: number;
      nowMs: number;
      reason?: string;
    }
  | {
      type: "SAVE_CHECKPOINT";
      actorId: string;
      fencingToken: number;
      turnsUsedDelta: number;
      costUsdDelta: number;
      nowMs: number;
    }
  | {
      type: "RECORD_USAGE";
      actorId: string;
      actorRole: ActorRole;
      turnsDelta: number;
      costUsdDelta: number;
    }
  | {
      type: "PAUSE_FOR_EXTERNAL";
      actorId: string;
      fencingToken: number;
      externalWait: ExternalWaitInfo;
      nowMs: number;
    }
  | { type: "RESUME_FROM_EXTERNAL"; reason?: string }
  | {
      type: "SUBMIT_FOR_REVIEW";
      actorId: string;
      fencingToken: number;
      filesChanged: string[];
      trustBoundaryGlobs?: string[];
      nowMs: number;
    }
  | {
      type: "RECORD_REVIEW_FINDING";
      actorId: string;
      actorRole: ActorRole;
      verdict: ReviewVerdict;
    }
  | {
      type: "CLAIM_SPECIFYING";
      actorId: string;
      expiresMs: number;
      nowMs: number;
    }
  | {
      type: "RENEW_SPECIFYING_LEASE";
      actorId: string;
      expiresMs: number;
      nowMs: number;
    }
  | {
      type: "CLAIM_REVIEW";
      leaseId: string;
      focus: string;
      reviewedSha: string;
      actorId: string;
      actorRole: ActorRole;
      expiresMs: number;
      nowMs: number;
    }
  | {
      type: "RENEW_REVIEW";
      leaseId: string;
      actorId: string;
      expiresMs: number;
      nowMs: number;
    }
  | {
      type: "RELEASE_REVIEW";
      leaseId: string;
      actorId: string;
      actorRole: ActorRole;
      nowMs: number;
    }
  | {
      type: "REVIEW_LEASE_EXPIRED";
      nowMs: number;
    }
  | {
      type: "SUBMIT_REVIEW_VERDICT";
      actorId: string;
      actorRole: ActorRole;
      verdict: ReviewGateVerdict;
      isAdvisory: boolean;
      reviewedSha: string;
      consumedReviewLeaseId?: string;
      focus?: string;
      nowMs?: number;
    }
  | {
      type: "REQUEST_HUMAN_APPROVAL";
      actorId: string;
      actorRole?: ActorRole;
      fencingToken?: number;
      hasValidReviewLease?: boolean;
      nowMs: number;
    }
  | {
      type: "DECIDE_APPROVAL_GATE";
      actorRole: ActorRole;
      decision: "approved" | "rejected";
      remainingPendingGates: number;
    }
  | {
      type: "DECLARE_BLOCKER";
      actorId: string;
      fencingToken: number;
      nowMs: number;
      reason?: string;
    }
  | {
      type: "FORCE_STOP_LEASE";
      actorId: string;
      actorRole: ActorRole;
      nowMs: number;
      reason?: string;
    }
  | { type: "LEASE_EXPIRED"; nowMs: number }
  | {
      type: "RESET_QUARANTINE";
      actorRole: ActorRole;
      budgetOverride?: Partial<WorkItemBudget>;
    }
  | { type: "MARK_MERGED" }
  | { type: "CANCEL"; reason?: string }
  | {
      type: "UPDATE_STATUS";
      toStatus: WorkItemStatus;
      nowMs: number;
      reason?: string;
      specComplete?: boolean;
      unfinishedBlockersCount?: number;
      actorRole?: ActorRole;
      actorId?: string;
      expiresMs?: number;
    }
  | {
      type: "REQUEST_SPEC_CHANGES";
      actorRole: ActorRole;
      reason: string;
    }
  | {
      type: "WEBHOOK_TRANSITION";
      toStatus: WorkItemStatus;
      incrementFixRound?: boolean;
      reason?: string;
    }
  | {
      type: "CI_PASSED";
      headSha: string;
      nowMs?: number;
    };

export type WorkItemEmittedEvent =
  | { type: "RESCHEDULE_ALARM" }
  | { type: "CHECK_PR_MERGEABLE" }
  | { type: "SUPERSEDE_PENDING_GATES"; reason: string }
  | { type: "QUARANTINED"; reason: string; reasons?: string[] }
  | { type: "READY_NOTIFICATION"; reason?: string }
  | {
      type: "LEASE_CLAIMED";
      actorId: string;
      fencingToken: number;
      expiresMs: number;
    }
  | {
      type: "LEASE_RENEWED";
      actorId: string;
      fencingToken: number;
      expiresMs: number;
    }
  | {
      type: "LEASE_EXPIRED_EFFECT";
      fencingToken: number;
      toStatus: "ready" | "backlog" | "quarantined";
      attemptsUsed: number;
    };

export interface WorkItemMachineOutput {
  workItemId: string;
  itemKey: string;
  finalStatus: "done" | "canceled";
  attemptsUsed: number;
  fixRoundsUsed: number;
  turnsUsed: number;
  costUsdUsed: number;
}

export type QuarantineResetResult =
  | {
      ok: true;
      budget: WorkItemBudget;
      attemptsUsed: number;
      fixRoundsUsed: number;
      turnsUsed: number;
      costUsdUsed: number;
    }
  | {
      ok: false;
      reasons: string[];
    };

export interface WorkItemHydrationData {
  workItemId: string;
  projectId: string;
  itemKey: string;
  type: WorkItemType;
  status: WorkItemStatus;
  budget: WorkItemBudget;
  attemptsUsed: number;
  fixRoundsUsed: number;
  turnsUsed: number;
  costUsdUsed: number;
  activeLeaseActorId: string | null;
  activeFencingToken: number;
  leaseExpiresAt: number | string | null;
  activeReviewLeases?: ActiveReviewLeaseContext[];
  nowMs?: number;
  lastBuilderActorId?: string | null;
  lastBlockedReviewSha?: string | null;
  externalWait?: ExternalWaitInfo | null;
  trustBoundaryGlobs?: string[];
  initialStatus?: "backlog" | "specifying" | "awaiting_spec_approval" | "ready" | "blocked";
  lastTransitionReason?: string | null;
}

export interface PersistedSnapshotOverrides {
  leaseExpiresAt: number | null;
  activeLeaseActorId?: string | null;
  activeReviewLeases?: ActiveReviewLeaseContext[];
  nowMs?: number;
  externalWait?: ExternalWaitInfo | null;
  lastBlockedReviewSha?: string | null;
}

export interface AvailableEventSummary {
  eventType: WorkItemMachineEvent["type"];
  label: string;
  enabled: boolean;
  targetStatuses: WorkItemStatus[];
  reason?: string;
}

function roundMicroUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

/** Evaluates whether work item counters have breached any configured budget cap. */
export function checkBudgetBreach(
  counters: BudgetCounters,
  budget: WorkItemBudget
): BudgetBreachResult {
  const reasons: string[] = [];
  if (counters.attemptsUsed >= budget.maxAttempts) {
    reasons.push(`attempts_used (${counters.attemptsUsed}) >= max_attempts (${budget.maxAttempts})`);
  }
  if (counters.fixRoundsUsed >= budget.maxFixRounds) {
    reasons.push(
      `fix_rounds_used (${counters.fixRoundsUsed}) >= max_fix_rounds (${budget.maxFixRounds})`
    );
  }
  if (counters.turnsUsed > budget.maxAgentTurns) {
    reasons.push(`turns_used (${counters.turnsUsed}) > max_agent_turns (${budget.maxAgentTurns})`);
  }
  if (counters.costUsdUsed > budget.maxCostUsd) {
    reasons.push(`cost_usd_used (${counters.costUsdUsed}) > max_cost_usd (${budget.maxCostUsd})`);
  }
  return {
    breached: reasons.length > 0,
    reasons,
  };
}

/** Returns true when any budget counter has reached at least 80% of a positive configured cap. */
export function checkBudgetWarning(
  counters: BudgetCounters,
  budget: WorkItemBudget
): boolean {
  return (
    (budget.maxAttempts > 0 && counters.attemptsUsed / budget.maxAttempts >= 0.8) ||
    (budget.maxFixRounds > 0 && counters.fixRoundsUsed / budget.maxFixRounds >= 0.8) ||
    (budget.maxAgentTurns > 0 && counters.turnsUsed / budget.maxAgentTurns >= 0.8) ||
    (budget.maxCostUsd > 0 && counters.costUsdUsed / budget.maxCostUsd >= 0.8)
  );
}

/** Computes the next budget and counters when resetting a quarantined work item. */
export function computeQuarantineReset(
  context: Pick<
    WorkItemMachineContext,
    "budget" | "attemptsUsed" | "fixRoundsUsed" | "turnsUsed" | "costUsdUsed"
  >,
  budgetOverride?: Partial<WorkItemBudget>
): QuarantineResetResult {
  const definedOverrides: Partial<WorkItemBudget> = {};
  if (budgetOverride) {
    if (budgetOverride.maxAttempts !== undefined) {
      definedOverrides.maxAttempts = budgetOverride.maxAttempts;
    }
    if (budgetOverride.maxFixRounds !== undefined) {
      definedOverrides.maxFixRounds = budgetOverride.maxFixRounds;
    }
    if (budgetOverride.maxAgentTurns !== undefined) {
      definedOverrides.maxAgentTurns = budgetOverride.maxAgentTurns;
    }
    if (budgetOverride.maxCostUsd !== undefined) {
      definedOverrides.maxCostUsd = budgetOverride.maxCostUsd;
    }
  }

  if (Object.keys(definedOverrides).length === 0) {
    return {
      ok: true,
      budget: context.budget,
      attemptsUsed: 0,
      fixRoundsUsed: 0,
      turnsUsed: 0,
      costUsdUsed: 0,
    };
  }

  const nextBudget: WorkItemBudget = {
    ...context.budget,
    ...definedOverrides,
  };

  let nextAttempts = context.attemptsUsed;
  let nextFixRounds = context.fixRoundsUsed;
  let nextTurns = context.turnsUsed;
  let nextCost = context.costUsdUsed;

  const breach = checkBudgetBreach(
    {
      attemptsUsed: nextAttempts,
      fixRoundsUsed: nextFixRounds,
      turnsUsed: nextTurns,
      costUsdUsed: nextCost,
    },
    nextBudget
  );

  if (breach.breached) {
    if (nextAttempts >= nextBudget.maxAttempts && definedOverrides.maxAttempts === undefined) {
      nextAttempts = 0;
    }
    if (nextFixRounds >= nextBudget.maxFixRounds && definedOverrides.maxFixRounds === undefined) {
      nextFixRounds = 0;
    }
    if (nextTurns > nextBudget.maxAgentTurns && definedOverrides.maxAgentTurns === undefined) {
      nextTurns = 0;
    }
    if (nextCost > nextBudget.maxCostUsd && definedOverrides.maxCostUsd === undefined) {
      nextCost = 0;
    }

    const recheck = checkBudgetBreach(
      {
        attemptsUsed: nextAttempts,
        fixRoundsUsed: nextFixRounds,
        turnsUsed: nextTurns,
        costUsdUsed: nextCost,
      },
      nextBudget
    );
    if (recheck.breached) {
      return { ok: false, reasons: recheck.reasons };
    }
  }

  return {
    ok: true,
    budget: nextBudget,
    attemptsUsed: nextAttempts,
    fixRoundsUsed: nextFixRounds,
    turnsUsed: nextTurns,
    costUsdUsed: nextCost,
  };
}

function resolveWebhookTargetStatus(
  context: Pick<WorkItemMachineContext, "fixRoundsUsed" | "budget">,
  event: Extract<WorkItemMachineEvent, { type: "WEBHOOK_TRANSITION" }>
): WorkItemStatus {
  if (event.incrementFixRound && context.fixRoundsUsed + 1 >= context.budget.maxFixRounds) {
    return "quarantined";
  }
  return event.toStatus;
}

function getTurnCostBreachReasons(
  context: Pick<WorkItemMachineContext, "turnsUsed" | "costUsdUsed" | "budget">
): string[] {
  const reasons: string[] = [];
  if (context.turnsUsed > context.budget.maxAgentTurns) {
    reasons.push(
      `turns_used (${context.turnsUsed}) > max_agent_turns (${context.budget.maxAgentTurns})`
    );
  }
  if (context.costUsdUsed > context.budget.maxCostUsd) {
    reasons.push(
      `cost_usd_used (${context.costUsdUsed}) > max_cost_usd (${context.budget.maxCostUsd})`
    );
  }
  return reasons;
}

const AWAITING_APPROVAL_STATE_VALUE = {
  running: { lifecycle: { review: "awaiting_human_approval" } },
} as const;

export interface WorkItemTransitionMeta {
  targetStatuses?: readonly WorkItemStatus[];
}

type WorkItemEnqueue = EnqueueObject<WorkItemMachineEvent, WorkItemEmittedEvent>;

function isBlockerUnfinished(
  event: Extract<WorkItemMachineEvent, { type: "DEPENDENCY_ADDED" }>
): boolean {
  return event.blockerStatus !== "done";
}

function hasNoUnfinishedBlockers(
  event: Extract<WorkItemMachineEvent, { type: "CLAIM_TASK" | "DEPENDENCY_REMOVED" }>
): boolean {
  return event.unfinishedBlockersCount === 0;
}

function isAttemptsWithinBudget(context: WorkItemMachineContext): boolean {
  return context.attemptsUsed < context.budget.maxAttempts;
}

function willExhaustAttemptsOnExpiry(context: WorkItemMachineContext): boolean {
  return context.attemptsUsed + 1 >= context.budget.maxAttempts;
}

function isLeaseExpired(context: WorkItemMachineContext, nowMs: number): boolean {
  return context.leaseExpiresAt === null || context.leaseExpiresAt <= nowMs;
}

function isActiveLeaseHolder(
  context: WorkItemMachineContext,
  event: Extract<
    WorkItemMachineEvent,
    {
      type:
        | "RENEW_LEASE"
        | "RELEASE_LEASE"
        | "SAVE_CHECKPOINT"
        | "PAUSE_FOR_EXTERNAL"
        | "SUBMIT_FOR_REVIEW"
        | "REQUEST_HUMAN_APPROVAL"
        | "DECLARE_BLOCKER";
    }
  >
): boolean {
  return (
    event.fencingToken !== undefined &&
    context.activeFencingToken === event.fencingToken &&
    context.leaseExpiresAt !== null &&
    context.leaseExpiresAt > event.nowMs &&
    context.activeLeaseActorId === event.actorId
  );
}

function hasTrustBoundaryMatch(
  context: WorkItemMachineContext,
  event: Extract<WorkItemMachineEvent, { type: "SUBMIT_FOR_REVIEW" }>
): boolean {
  const globs = event.trustBoundaryGlobs ?? context.trustBoundaryGlobs;
  return matchesTrustBoundary(event.filesChanged, globs);
}

function isTurnOrCostBudgetBreached(context: WorkItemMachineContext): boolean {
  return (
    context.turnsUsed > context.budget.maxAgentTurns ||
    context.costUsdUsed > context.budget.maxCostUsd
  );
}

function isAnyBudgetBreached(context: WorkItemMachineContext): boolean {
  return checkBudgetBreach(context, context.budget).breached;
}

function isBudgetWarning(context: WorkItemMachineContext): boolean {
  return checkBudgetWarning(context, context.budget);
}

function isNotSameNonHumanBuilder(
  context: WorkItemMachineContext,
  event: Extract<
    WorkItemMachineEvent,
    { type: "CLAIM_REVIEW" | "RECORD_REVIEW_FINDING" | "SUBMIT_REVIEW_VERDICT" }
  >
): boolean {
  return (
    event.actorRole === "human" ||
    (context.lastBuilderActorId !== event.actorId &&
      context.activeLeaseActorId !== event.actorId)
  );
}

function canClaimSpecifyingLease(
  context: WorkItemMachineContext,
  actorId: string,
  nowMs: number
): boolean {
  return (
    context.activeLeaseActorId === null ||
    isLeaseExpired(context, nowMs) ||
    context.activeLeaseActorId === actorId
  );
}

function hasActiveReviewLeaseForFocusSha(
  context: WorkItemMachineContext,
  focus: string,
  reviewedSha: string,
  nowMs: number
): boolean {
  return context.activeReviewLeases.some(
    (lease) =>
      lease.focus === focus &&
      lease.reviewedSha === reviewedSha &&
      lease.expiresAtMs > nowMs
  );
}

function buildBlockVerdictTransition(
  context: WorkItemMachineContext,
  event: Extract<WorkItemMachineEvent, { type: "SUBMIT_REVIEW_VERDICT" }>,
  value: StateValue,
  enq: WorkItemEnqueue
) {
  const nextFixRounds =
    context.lastBlockedReviewSha === event.reviewedSha
      ? context.fixRoundsUsed
      : context.fixRoundsUsed + 1;
  if (willExhaustFixRoundsForVerdict(context, event)) {
    if (matchesState(AWAITING_APPROVAL_STATE_VALUE, value)) {
      enq.emit({
        type: "SUPERSEDE_PENDING_GATES",
        reason: "Superseded by review verdict 'quarantined'",
      });
    }
    enq.emit({
      type: "QUARANTINED",
      reason: `fix_rounds_used (${nextFixRounds}) reached max_fix_rounds`,
    });
    return {
      target: "#workItem.running.lifecycle.quarantined",
      context: {
        fixRoundsUsed: nextFixRounds,
        lastBlockedReviewSha: event.reviewedSha,
      },
    };
  }
  if (matchesState(AWAITING_APPROVAL_STATE_VALUE, value)) {
    enq.emit({
      type: "SUPERSEDE_PENDING_GATES",
      reason: "Superseded by review verdict 'changes_requested'",
    });
  }
  return {
    target: "#workItem.running.lifecycle.changes_requested",
    context: {
      fixRoundsUsed: nextFixRounds,
      lastBlockedReviewSha: event.reviewedSha,
    },
  };
}

function isAdvisoryOrErrorVerdict(
  event: Extract<WorkItemMachineEvent, { type: "SUBMIT_REVIEW_VERDICT" }>
): boolean {
  return event.isAdvisory || event.verdict === "error";
}

function willExhaustFixRoundsForVerdict(
  context: WorkItemMachineContext,
  event: Extract<WorkItemMachineEvent, { type: "SUBMIT_REVIEW_VERDICT" }>
): boolean {
  const nextFixRounds =
    context.lastBlockedReviewSha === event.reviewedSha
      ? context.fixRoundsUsed
      : context.fixRoundsUsed + 1;
  return nextFixRounds >= context.budget.maxFixRounds;
}

function isSameBlockedReviewSha(
  context: WorkItemMachineContext,
  event: Extract<WorkItemMachineEvent, { type: "SUBMIT_REVIEW_VERDICT" }>
): boolean {
  return (
    context.lastBlockedReviewSha !== null &&
    context.lastBlockedReviewSha === event.reviewedSha
  );
}

function claimLeasePatch(
  context: WorkItemMachineContext,
  event: Extract<WorkItemMachineEvent, { type: "CLAIM_TASK" }>,
  enq: WorkItemEnqueue
): Partial<WorkItemMachineContext> {
  const nextFencingToken = context.activeFencingToken + 1;
  enq.emit({
    type: "LEASE_CLAIMED",
    actorId: event.actorId,
    fencingToken: nextFencingToken,
    expiresMs: event.expiresMs,
  });
  enq.emit({ type: "RESCHEDULE_ALARM" });
  return {
    activeFencingToken: nextFencingToken,
    activeLeaseActorId: event.actorId,
    leaseExpiresAt: event.expiresMs,
  };
}

interface WebhookRouteSpec {
  status: WorkItemStatus;
  target?: string;
  supersedeGates?: boolean;
  emitReady?: boolean;
  emitQuarantined?: boolean;
}

function buildWebhookRoutes(routes: WebhookRouteSpec[]) {
  return {
    meta: { targetStatuses: routes.map((route) => route.status) } satisfies WorkItemTransitionMeta,
    to: (
      {
        context,
        event,
      }: {
        context: WorkItemMachineContext;
        event: Extract<WorkItemMachineEvent, { type: "WEBHOOK_TRANSITION" }>;
      },
      enq: WorkItemEnqueue
    ) => {
      const resolvedStatus = resolveWebhookTargetStatus(context, event);
      const route = routes.find((candidate) => candidate.status === resolvedStatus);
      if (!route) {
        return;
      }
      const nextFixRounds = event.incrementFixRound
        ? context.fixRoundsUsed + 1
        : context.fixRoundsUsed;
      if (route.supersedeGates) {
        enq.emit({
          type: "SUPERSEDE_PENDING_GATES",
          reason: `Superseded by webhook transition to '${route.status}'`,
        });
      }
      if (route.emitReady) {
        enq.emit({
          type: "READY_NOTIFICATION",
          ...(event.reason !== undefined ? { reason: event.reason } : {}),
        });
      }
      if (route.emitQuarantined) {
        const reason =
          event.reason ??
          (event.incrementFixRound
            ? `fix_rounds_used (${nextFixRounds}) reached max_fix_rounds`
            : "Quarantined by webhook transition");
        enq.emit({ type: "QUARANTINED", reason });
      }
      const contextPatch: Partial<WorkItemMachineContext> = {
        fixRoundsUsed: nextFixRounds,
        lastTransitionReason: event.reason ?? null,
      };
      if (route.target === undefined) {
        return { context: contextPatch };
      }
      return { target: route.target, context: contextPatch };
    },
  };
}

interface UpdateRouteSpec {
  status: WorkItemStatus;
  target?: string;
  emitReady?: boolean;
  supersedeGates?: boolean;
  requireExpiredLease?: boolean;
  requireSpecComplete?: boolean;
  requireHumanOrSystem?: boolean;
  requireHuman?: boolean;
  requireNoUnfinishedBlockers?: boolean;
}

const PRIVILEGED_UPDATE_MESSAGES: Partial<Record<WorkItemStatus, string>> = {
  quarantined:
    "Only human or system actors can leave 'quarantined'; use human-only reset-quarantine",
  awaiting_human_approval:
    "Only human or system actors can leave 'awaiting_human_approval'; use human-only approval gate decision",
};

const PRIVILEGED_UPDATE_TARGETS: Partial<Record<WorkItemStatus, readonly WorkItemStatus[]>> = {
  quarantined: ["ready", "backlog", "canceled"],
  awaiting_human_approval: [
    "in_review",
    "changes_requested",
    "ready",
    "done",
    "quarantined",
    "canceled",
  ],
  in_review: ["done", "awaiting_human_approval"],
};

function isHumanOrSystemRole(actorRole: ActorRole | undefined): boolean {
  return actorRole === "human" || actorRole === "system";
}

function getPrivilegedUpdateRejectionMessage(
  fromStatus: WorkItemStatus,
  toStatus: WorkItemStatus
): string | null {
  const restrictedTargets = PRIVILEGED_UPDATE_TARGETS[fromStatus];
  if (!restrictedTargets?.includes(toStatus)) {
    return null;
  }
  if (fromStatus === "in_review" && toStatus === "done") {
    return "Only human or system actors can transition 'in_review' to 'done'; use PR merge reconciliation";
  }
  if (fromStatus === "in_review" && toStatus === "awaiting_human_approval") {
    return "Only human or system actors can transition 'in_review' to 'awaiting_human_approval'; use request_human_approval with an active review lease";
  }
  return (
    PRIVILEGED_UPDATE_MESSAGES[fromStatus] ??
    `Only human or system actors can transition '${fromStatus}' to '${toStatus}'`
  );
}

/** A spec is complete when it has non-blank markdown and at least one non-blank acceptance criterion. */
export function isSpecComplete(input: {
  specMarkdown: string;
  acceptanceCriteria: readonly string[];
}): boolean {
  return (
    input.specMarkdown.trim().length > 0 &&
    input.acceptanceCriteria.some((criterion) => criterion.trim().length > 0)
  );
}

function buildUpdateRoutes(routes: UpdateRouteSpec[]) {
  return {
    meta: { targetStatuses: routes.map((route) => route.status) } satisfies WorkItemTransitionMeta,
    to: (
      {
        context,
        event,
      }: {
        context: WorkItemMachineContext;
        event: Extract<WorkItemMachineEvent, { type: "UPDATE_STATUS" }>;
      },
      enq: WorkItemEnqueue
    ) => {
      const route = routes.find((candidate) => candidate.status === event.toStatus);
      if (!route) {
        return;
      }
      if (route.requireHumanOrSystem && !isHumanOrSystemRole(event.actorRole)) {
        return;
      }
      if (route.requireHuman && event.actorRole !== "human") {
        return;
      }
      if (route.requireExpiredLease && !isLeaseExpired(context, event.nowMs)) {
        return;
      }
      if (route.requireSpecComplete && event.specComplete !== true) {
        return;
      }
      if (route.requireNoUnfinishedBlockers && (event.unfinishedBlockersCount ?? 0) > 0) {
        return;
      }
      if (route.supersedeGates) {
        enq.emit({
          type: "SUPERSEDE_PENDING_GATES",
          reason: event.reason ?? `Superseded by status update to '${route.status}'`,
        });
      }
      if (route.emitReady) {
        enq.emit({
          type: "READY_NOTIFICATION",
          ...(event.reason !== undefined ? { reason: event.reason } : {}),
        });
      }
      const contextPatch: Partial<WorkItemMachineContext> = {
        lastTransitionReason: event.reason ?? null,
      };
      if (route.target === undefined) {
        return { context: contextPatch };
      }
      return { target: route.target, context: contextPatch };
    },
  };
}

type EventPayloadSchema<TType extends WorkItemMachineEvent["type"]> = Omit<
  Extract<WorkItemMachineEvent, { type: TType }>,
  "type"
>;

type EmittedPayloadSchema<TType extends WorkItemEmittedEvent["type"]> = Omit<
  Extract<WorkItemEmittedEvent, { type: TType }>,
  "type"
>;

export const workItemMachine = createMachine({
  id: "workItem",
  initial: "running",
  schemas: {
    context: types<WorkItemMachineContext>(),
    input: types<WorkItemMachineInput>(),
    output: types<WorkItemMachineOutput>(),
    tags: types<WorkItemMachineTag>(),
    meta: types<WorkItemStateMeta>(),
    transitionMeta: types<WorkItemTransitionMeta>(),
    events: {
      DEPENDENCY_ADDED: types<EventPayloadSchema<"DEPENDENCY_ADDED">>(),
      DEPENDENCY_REMOVED: types<EventPayloadSchema<"DEPENDENCY_REMOVED">>(),
      CLAIM_TASK: types<EventPayloadSchema<"CLAIM_TASK">>(),
      RENEW_LEASE: types<EventPayloadSchema<"RENEW_LEASE">>(),
      RELEASE_LEASE: types<EventPayloadSchema<"RELEASE_LEASE">>(),
      CLAIM_SPECIFYING: types<EventPayloadSchema<"CLAIM_SPECIFYING">>(),
      RENEW_SPECIFYING_LEASE: types<EventPayloadSchema<"RENEW_SPECIFYING_LEASE">>(),
      CLAIM_REVIEW: types<EventPayloadSchema<"CLAIM_REVIEW">>(),
      RENEW_REVIEW: types<EventPayloadSchema<"RENEW_REVIEW">>(),
      RELEASE_REVIEW: types<EventPayloadSchema<"RELEASE_REVIEW">>(),
      REVIEW_LEASE_EXPIRED: types<EventPayloadSchema<"REVIEW_LEASE_EXPIRED">>(),
      SAVE_CHECKPOINT: types<EventPayloadSchema<"SAVE_CHECKPOINT">>(),
      RECORD_USAGE: types<EventPayloadSchema<"RECORD_USAGE">>(),
      PAUSE_FOR_EXTERNAL: types<EventPayloadSchema<"PAUSE_FOR_EXTERNAL">>(),
      RESUME_FROM_EXTERNAL: types<EventPayloadSchema<"RESUME_FROM_EXTERNAL">>(),
      SUBMIT_FOR_REVIEW: types<EventPayloadSchema<"SUBMIT_FOR_REVIEW">>(),
      RECORD_REVIEW_FINDING: types<EventPayloadSchema<"RECORD_REVIEW_FINDING">>(),
      SUBMIT_REVIEW_VERDICT: types<EventPayloadSchema<"SUBMIT_REVIEW_VERDICT">>(),
      REQUEST_HUMAN_APPROVAL: types<EventPayloadSchema<"REQUEST_HUMAN_APPROVAL">>(),
      REQUEST_SPEC_CHANGES: types<EventPayloadSchema<"REQUEST_SPEC_CHANGES">>(),
      DECIDE_APPROVAL_GATE: types<EventPayloadSchema<"DECIDE_APPROVAL_GATE">>(),
      DECLARE_BLOCKER: types<EventPayloadSchema<"DECLARE_BLOCKER">>(),
      FORCE_STOP_LEASE: types<EventPayloadSchema<"FORCE_STOP_LEASE">>(),
      LEASE_EXPIRED: types<EventPayloadSchema<"LEASE_EXPIRED">>(),
      RESET_QUARANTINE: types<EventPayloadSchema<"RESET_QUARANTINE">>(),
      MARK_MERGED: types<void>(),
      CANCEL: types<EventPayloadSchema<"CANCEL">>(),
      UPDATE_STATUS: types<EventPayloadSchema<"UPDATE_STATUS">>(),
      WEBHOOK_TRANSITION: types<EventPayloadSchema<"WEBHOOK_TRANSITION">>(),
      CI_PASSED: types<EventPayloadSchema<"CI_PASSED">>(),
    },
    emitted: {
      RESCHEDULE_ALARM: types<void>(),
      CHECK_PR_MERGEABLE: types<void>(),
      SUPERSEDE_PENDING_GATES: types<EmittedPayloadSchema<"SUPERSEDE_PENDING_GATES">>(),
      QUARANTINED: types<EmittedPayloadSchema<"QUARANTINED">>(),
      READY_NOTIFICATION: types<EmittedPayloadSchema<"READY_NOTIFICATION">>(),
      LEASE_CLAIMED: types<EmittedPayloadSchema<"LEASE_CLAIMED">>(),
      LEASE_RENEWED: types<EmittedPayloadSchema<"LEASE_RENEWED">>(),
      LEASE_EXPIRED_EFFECT: types<EmittedPayloadSchema<"LEASE_EXPIRED_EFFECT">>(),
    },
  },
  context: ({ input }) => ({
    workItemId: input.workItemId,
    projectId: input.projectId,
    itemKey: input.itemKey,
    type: input.type,
    budget: input.budget,
    attemptsUsed: 0,
    fixRoundsUsed: 0,
    turnsUsed: 0,
    costUsdUsed: 0,
    activeLeaseActorId: null,
    activeFencingToken: 0,
    leaseExpiresAt: null,
    activeReviewLeases: [],
    lastBuilderActorId: null,
    lastBlockedReviewSha: null,
    externalWait: null,
    trustBoundaryGlobs: input.trustBoundaryGlobs ?? [],
    initialStatus: input.initialStatus ?? "ready",
    lastTransitionReason: null,
  }),
  output: ({ event }) => event.output as WorkItemMachineOutput,
  states: {
    running: {
      type: "parallel",
      on: {
        MARK_MERGED: {
          target: "#workItem.done",
          meta: { targetStatuses: ["done"] },
        },
        CANCEL: {
          meta: { targetStatuses: ["canceled"] },
          to: ({ event }) => ({
            target: "#workItem.canceled",
            context: { lastTransitionReason: event.reason ?? null },
          }),
        },
        RECORD_REVIEW_FINDING: {
          to: ({ context, event }) => {
            if (event.verdict !== "comment" || !isNotSameNonHumanBuilder(context, event)) {
              return;
            }
            return {};
          },
        },
        SUBMIT_REVIEW_VERDICT: {
          to: ({ context, event }) => {
            if (!isAdvisoryOrErrorVerdict(event) || !isNotSameNonHumanBuilder(context, event)) {
              return;
            }
            return {};
          },
        },
        RECORD_USAGE: {
          to: ({ context, event, value }, enq) => {
            const nextTurnsUsed = context.turnsUsed + event.turnsDelta;
            const nextCostUsdUsed = roundMicroUsd(context.costUsdUsed + event.costUsdDelta);
            const nextContext = {
              turnsUsed: nextTurnsUsed,
              costUsdUsed: nextCostUsdUsed,
            };
            const alreadyQuarantined = matchesState(
              { running: { lifecycle: "quarantined" } },
              value
            );
            if (alreadyQuarantined) {
              return { context: nextContext };
            }
            const breachReasons = getTurnCostBreachReasons({
              turnsUsed: nextTurnsUsed,
              costUsdUsed: nextCostUsdUsed,
              budget: context.budget,
            });
            if (breachReasons.length > 0) {
              if (matchesState(AWAITING_APPROVAL_STATE_VALUE, value)) {
                enq.emit({
                  type: "SUPERSEDE_PENDING_GATES",
                  reason: "Superseded by budget quarantine",
                });
              }
              enq.emit({
                type: "QUARANTINED",
                reason: breachReasons.join("; "),
                reasons: breachReasons,
              });
              return {
                target: "#workItem.running.lifecycle.quarantined",
                context: nextContext,
              };
            }
            return { context: nextContext };
          },
        },
      },
      states: {
        lifecycle: {
          initial: "boot",
          states: {
            boot: {
              always: ({ context }) => {
                if (context.initialStatus === "backlog") {
                  return { target: "backlog" };
                }
                if (context.initialStatus === "specifying") {
                  return { target: "specifying" };
                }
                if (context.initialStatus === "awaiting_spec_approval") {
                  return { target: "awaiting_spec_approval" };
                }
                if (context.initialStatus === "blocked") {
                  return { target: "blocked" };
                }
                return { target: "ready" };
              },
            },
            backlog: {
              tags: ["backlog"],
              meta: WORK_ITEM_STATUS_META.backlog,
              on: {
                DEPENDENCY_ADDED: {
                  meta: { targetStatuses: ["blocked"] },
                  to: ({ event }) => {
                    if (!isBlockerUnfinished(event)) {
                      return;
                    }
                    return { target: "blocked" };
                  },
                },
                WEBHOOK_TRANSITION: buildWebhookRoutes([
                  { status: "specifying", target: "specifying" },
                  { status: "ready", target: "ready", emitReady: true },
                  { status: "blocked", target: "blocked" },
                  { status: "canceled", target: "#workItem.canceled" },
                  { status: "backlog" },
                ]),
                UPDATE_STATUS: {
                  meta: {
                    targetStatuses: ["specifying", "ready", "blocked", "canceled", "backlog"],
                  } satisfies WorkItemTransitionMeta,
                  to: ({ context, event }, enq) => {
                    if (event.toStatus === "specifying") {
                      if (event.actorId && event.expiresMs !== undefined) {
                        enq.emit({ type: "RESCHEDULE_ALARM" });
                        return {
                          target: "specifying.claimed",
                          context: {
                            activeLeaseActorId: event.actorId,
                            leaseExpiresAt: event.expiresMs,
                            lastTransitionReason: event.reason ?? null,
                          },
                        };
                      }
                      return {
                        target: "specifying.unclaimed",
                        context: { lastTransitionReason: event.reason ?? null },
                      };
                    }
                    return buildUpdateRoutes([
                      { status: "ready", target: "ready", emitReady: true },
                      { status: "blocked", target: "blocked" },
                      { status: "canceled", target: "#workItem.canceled" },
                      { status: "backlog" },
                    ]).to({ context, event }, enq);
                  },
                },
              },
            },
            specifying: {
              initial: "unclaimed",
              tags: ["specifying"],
              exit: (_, enq) => {
                enq.emit({ type: "RESCHEDULE_ALARM" });
                return {
                  context: {
                    activeLeaseActorId: null,
                    leaseExpiresAt: null,
                  },
                };
              },
              on: {
                DEPENDENCY_ADDED: {
                  meta: { targetStatuses: ["blocked"] },
                  to: ({ event }) => {
                    if (!isBlockerUnfinished(event)) {
                      return;
                    }
                    return { target: "blocked" };
                  },
                },
                CLAIM_SPECIFYING: {
                  meta: { targetStatuses: ["specifying"] },
                  to: ({ context, event }, enq) => {
                    if (!canClaimSpecifyingLease(context, event.actorId, event.nowMs)) {
                      return;
                    }
                    enq.emit({ type: "RESCHEDULE_ALARM" });
                    return {
                      target: ".claimed",
                      context: {
                        activeLeaseActorId: event.actorId,
                        leaseExpiresAt: event.expiresMs,
                      },
                    };
                  },
                },
                RENEW_SPECIFYING_LEASE: {
                  meta: { targetStatuses: ["specifying"] },
                  to: ({ context, event }, enq) => {
                    const canRenew =
                      (context.activeLeaseActorId === event.actorId &&
                        context.leaseExpiresAt !== null) ||
                      isLeaseExpired(context, event.nowMs);
                    if (!canRenew) {
                      return;
                    }
                    enq.emit({ type: "RESCHEDULE_ALARM" });
                    return {
                      target: ".claimed",
                      context: {
                        activeLeaseActorId: event.actorId,
                        leaseExpiresAt: event.expiresMs,
                      },
                    };
                  },
                },
                WEBHOOK_TRANSITION: buildWebhookRoutes([
                  { status: "backlog", target: "backlog" },
                  { status: "blocked", target: "blocked" },
                  { status: "canceled", target: "#workItem.canceled" },
                  { status: "specifying" },
                ]),
                UPDATE_STATUS: {
                  meta: {
                    targetStatuses: [
                      "awaiting_spec_approval",
                      "ready",
                      "backlog",
                      "blocked",
                      "canceled",
                      "specifying",
                    ],
                  } satisfies WorkItemTransitionMeta,
                  to: ({ context, event }, enq) => {
                    if (event.toStatus === "specifying") {
                      if (
                        event.actorId &&
                        !canClaimSpecifyingLease(context, event.actorId, event.nowMs)
                      ) {
                        return;
                      }
                      if (event.actorId && event.expiresMs !== undefined) {
                        enq.emit({ type: "RESCHEDULE_ALARM" });
                        return {
                          target: ".claimed",
                          context: {
                            activeLeaseActorId: event.actorId,
                            leaseExpiresAt: event.expiresMs,
                            lastTransitionReason: event.reason ?? null,
                          },
                        };
                      }
                      return {
                        context: {
                          lastTransitionReason: event.reason ?? null,
                        },
                      };
                    }
                    return buildUpdateRoutes([
                      {
                        status: "awaiting_spec_approval",
                        target: "awaiting_spec_approval",
                        requireSpecComplete: true,
                      },
                      {
                        status: "ready",
                        target: "ready",
                        emitReady: true,
                        requireSpecComplete: true,
                        requireHuman: true,
                      },
                      { status: "backlog", target: "backlog" },
                      { status: "blocked", target: "blocked" },
                      { status: "canceled", target: "#workItem.canceled" },
                    ]).to({ context, event }, enq);
                  },
                },
              },
              states: {
                unclaimed: {
                  meta: WORK_ITEM_STATUS_META.specifying,
                },
                claimed: {
                  tags: ["hasActiveLease"],
                  meta: WORK_ITEM_STATUS_META.specifying,
                  on: {
                    FORCE_STOP_LEASE: {
                      meta: { targetStatuses: ["backlog"] },
                      to: ({ event }) => {
                        if (event.actorRole !== "human") {
                          return;
                        }
                        return {
                          target: "#workItem.running.lifecycle.backlog",
                          context: {
                            lastTransitionReason: event.reason?.trim() || "force_stop",
                          },
                        };
                      },
                    },
                    LEASE_EXPIRED: {
                      meta: { targetStatuses: ["backlog"] },
                      to: ({ context, event }, enq) => {
                        if (!isLeaseExpired(context, event.nowMs)) {
                          return;
                        }
                        enq.emit({
                          type: "LEASE_EXPIRED_EFFECT",
                          fencingToken: context.activeFencingToken,
                          toStatus: "backlog",
                          attemptsUsed: context.attemptsUsed,
                        });
                        return {
                          target: "#workItem.running.lifecycle.backlog",
                          context: {
                            activeLeaseActorId: null,
                            leaseExpiresAt: null,
                            lastTransitionReason: "lease_expired",
                          },
                        };
                      },
                    },
                  },
                },
              },
            },
            awaiting_spec_approval: {
              tags: ["needsHumanAttention"],
              meta: WORK_ITEM_STATUS_META.awaiting_spec_approval,
              on: {
                REQUEST_SPEC_CHANGES: {
                  meta: { targetStatuses: ["backlog"] },
                  to: ({ event }) => {
                    if (event.actorRole !== "human") {
                      return;
                    }
                    const reason = event.reason.trim();
                    if (reason.length === 0) {
                      return;
                    }
                    return {
                      target: "backlog",
                      context: { lastTransitionReason: reason },
                    };
                  },
                },
                UPDATE_STATUS: buildUpdateRoutes([
                  {
                    status: "ready",
                    target: "ready",
                    emitReady: true,
                    requireSpecComplete: true,
                    requireHuman: true,
                    requireNoUnfinishedBlockers: true,
                  },
                  {
                    status: "canceled",
                    target: "#workItem.canceled",
                    requireHuman: true,
                  },
                  { status: "awaiting_spec_approval" },
                ]),
              },
            },
            ready: {
              tags: ["claimable"],
              meta: WORK_ITEM_STATUS_META.ready,
              on: {
                DEPENDENCY_ADDED: {
                  meta: { targetStatuses: ["blocked"] },
                  to: ({ event }) => {
                    if (!isBlockerUnfinished(event)) {
                      return;
                    }
                    return { target: "blocked" };
                  },
                },
                CLAIM_TASK: {
                  meta: { targetStatuses: ["leased"] },
                  to: ({ context, event }, enq) => {
                    if (!hasNoUnfinishedBlockers(event) || !isAttemptsWithinBudget(context)) {
                      return;
                    }
                    return {
                      target: "active.leased",
                      context: claimLeasePatch(context, event, enq),
                    };
                  },
                },
                WEBHOOK_TRANSITION: buildWebhookRoutes([
                  { status: "blocked", target: "blocked" },
                  { status: "quarantined", target: "quarantined", emitQuarantined: true },
                  { status: "backlog", target: "backlog" },
                  { status: "leased", target: "active.leased" },
                  { status: "canceled", target: "#workItem.canceled" },
                  { status: "ready" },
                ]),
                UPDATE_STATUS: buildUpdateRoutes([
                  { status: "blocked", target: "blocked" },
                  { status: "quarantined", target: "quarantined" },
                  { status: "backlog", target: "backlog" },
                  { status: "leased", target: "active.leased" },
                  { status: "canceled", target: "#workItem.canceled" },
                  { status: "ready" },
                ]),
              },
            },
            blocked: {
              tags: ["needsHumanAttention"],
              meta: WORK_ITEM_STATUS_META.blocked,
              on: {
                DEPENDENCY_REMOVED: {
                  meta: { targetStatuses: ["ready"] },
                  to: ({ event }, enq) => {
                    if (!hasNoUnfinishedBlockers(event)) {
                      return;
                    }
                    enq.emit({ type: "READY_NOTIFICATION" });
                    return { target: "ready" };
                  },
                },
                WEBHOOK_TRANSITION: buildWebhookRoutes([
                  { status: "ready", target: "ready", emitReady: true },
                  { status: "backlog", target: "backlog" },
                  { status: "canceled", target: "#workItem.canceled" },
                  { status: "blocked" },
                ]),
                UPDATE_STATUS: buildUpdateRoutes([
                  { status: "ready", target: "ready", emitReady: true },
                  { status: "backlog", target: "backlog" },
                  { status: "canceled", target: "#workItem.canceled" },
                  { status: "blocked" },
                ]),
              },
            },
            active: {
              initial: "leased",
              tags: ["hasActiveLease"],
              exit: (_, enq) => {
                enq.emit({ type: "RESCHEDULE_ALARM" });
                return {
                  context: {
                    activeLeaseActorId: null,
                    leaseExpiresAt: null,
                  },
                };
              },
              always: ({ context }, enq) => {
                if (!isTurnOrCostBudgetBreached(context)) {
                  return;
                }
                const reasons = getTurnCostBreachReasons(context);
                enq.emit({
                  type: "QUARANTINED",
                  reason: reasons.join("; "),
                  reasons,
                });
                return { target: "quarantined" };
              },
              on: {
                RENEW_LEASE: ({ context, event }, enq) => {
                  if (!isActiveLeaseHolder(context, event)) {
                    return;
                  }
                  enq.emit({
                    type: "LEASE_RENEWED",
                    actorId: event.actorId,
                    fencingToken: event.fencingToken,
                    expiresMs: event.expiresMs,
                  });
                  enq.emit({ type: "RESCHEDULE_ALARM" });
                  return {
                    context: {
                      leaseExpiresAt: event.expiresMs,
                    },
                  };
                },
                SAVE_CHECKPOINT: {
                  meta: { targetStatuses: ["in_progress"] },
                  to: ({ context, event }) => {
                    if (!isActiveLeaseHolder(context, event)) {
                      return;
                    }
                    return {
                      target: ".in_progress",
                      context: {
                        turnsUsed: context.turnsUsed + event.turnsUsedDelta,
                        costUsdUsed: roundMicroUsd(context.costUsdUsed + event.costUsdDelta),
                        lastBuilderActorId: event.actorId,
                      },
                    };
                  },
                },
                PAUSE_FOR_EXTERNAL: {
                  meta: { targetStatuses: ["awaiting_external"] },
                  to: ({ context, event }) => {
                    if (!isActiveLeaseHolder(context, event)) {
                      return;
                    }
                    return {
                      target: "#workItem.running.lifecycle.awaiting_external",
                      context: {
                        lastBuilderActorId: event.actorId,
                        externalWait: event.externalWait,
                      },
                    };
                  },
                },
                SUBMIT_FOR_REVIEW: {
                  meta: { targetStatuses: ["awaiting_human_approval", "in_review"] },
                  to: ({ context, event }) => {
                    if (!isActiveLeaseHolder(context, event)) {
                      return;
                    }
                    if (hasTrustBoundaryMatch(context, event)) {
                      return {
                        target: "#workItem.running.lifecycle.review.awaiting_human_approval",
                        context: {
                          lastBuilderActorId: event.actorId,
                        },
                      };
                    }
                    return {
                      target: "#workItem.running.lifecycle.review.in_review",
                      context: {
                        lastBuilderActorId: event.actorId,
                      },
                    };
                  },
                },
                REQUEST_HUMAN_APPROVAL: {
                  meta: { targetStatuses: ["awaiting_human_approval"] },
                  to: ({ context, event }) => {
                    if (!isActiveLeaseHolder(context, event)) {
                      return;
                    }
                    return {
                      target: "#workItem.running.lifecycle.review.awaiting_human_approval",
                    };
                  },
                },
                DECLARE_BLOCKER: {
                  meta: { targetStatuses: ["blocked"] },
                  to: ({ context, event }) => {
                    if (!isActiveLeaseHolder(context, event)) {
                      return;
                    }
                    return {
                      target: "blocked",
                      context: {
                        lastTransitionReason: event.reason ?? null,
                      },
                    };
                  },
                },
                FORCE_STOP_LEASE: {
                  meta: { targetStatuses: ["backlog"] },
                  to: ({ event }) => {
                    if (event.actorRole !== "human") {
                      return;
                    }
                    return {
                      target: "#workItem.running.lifecycle.backlog",
                      context: {
                        lastTransitionReason: event.reason?.trim() || "force_stop",
                      },
                    };
                  },
                },
                LEASE_EXPIRED: {
                  meta: { targetStatuses: ["quarantined", "ready"] },
                  to: ({ context, event }, enq) => {
                    if (!isLeaseExpired(context, event.nowMs)) {
                      return;
                    }
                    const nextAttempts = context.attemptsUsed + 1;
                    if (willExhaustAttemptsOnExpiry(context)) {
                      enq.emit({
                        type: "LEASE_EXPIRED_EFFECT",
                        fencingToken: context.activeFencingToken,
                        toStatus: "quarantined",
                        attemptsUsed: nextAttempts,
                      });
                      enq.emit({
                        type: "QUARANTINED",
                        reason: `Lease expired and attempts_used (${nextAttempts}) reached max_attempts`,
                      });
                      return {
                        target: "quarantined",
                        context: {
                          attemptsUsed: nextAttempts,
                        },
                      };
                    }
                    enq.emit({
                      type: "LEASE_EXPIRED_EFFECT",
                      fencingToken: context.activeFencingToken,
                      toStatus: "ready",
                      attemptsUsed: nextAttempts,
                    });
                    enq.emit({ type: "READY_NOTIFICATION" });
                    return {
                      target: "ready",
                      context: {
                        attemptsUsed: nextAttempts,
                      },
                    };
                  },
                },
                CLAIM_TASK: {
                  meta: { targetStatuses: ["quarantined", "leased"] },
                  to: ({ context, event }, enq) => {
                    if (!isLeaseExpired(context, event.nowMs) || !hasNoUnfinishedBlockers(event)) {
                      return;
                    }
                    const nextAttempts = context.attemptsUsed + 1;
                    if (willExhaustAttemptsOnExpiry(context)) {
                      enq.emit({
                        type: "LEASE_EXPIRED_EFFECT",
                        fencingToken: context.activeFencingToken,
                        toStatus: "quarantined",
                        attemptsUsed: nextAttempts,
                      });
                      enq.emit({
                        type: "QUARANTINED",
                        reason: `Lease expired and attempts_used (${nextAttempts}) reached max_attempts`,
                      });
                      return {
                        target: "quarantined",
                        context: {
                          attemptsUsed: nextAttempts,
                        },
                      };
                    }
                    enq.emit({
                      type: "LEASE_EXPIRED_EFFECT",
                      fencingToken: context.activeFencingToken,
                      toStatus: "ready",
                      attemptsUsed: nextAttempts,
                    });
                    return {
                      target: "#workItem.running.lifecycle.active.leased",
                      context: {
                        attemptsUsed: nextAttempts,
                        ...claimLeasePatch(context, event, enq),
                      },
                    };
                  },
                },
                UPDATE_STATUS: buildUpdateRoutes([
                  { status: "awaiting_external", target: "awaiting_external", requireExpiredLease: true },
                  { status: "in_review", target: "review.in_review", requireExpiredLease: true },
                  {
                    status: "awaiting_human_approval",
                    target: "review.awaiting_human_approval",
                    requireExpiredLease: true,
                  },
                  { status: "blocked", target: "blocked", requireExpiredLease: true },
                  { status: "ready", target: "ready", emitReady: true, requireExpiredLease: true },
                  { status: "quarantined", target: "quarantined", requireExpiredLease: true },
                  { status: "canceled", target: "#workItem.canceled", requireExpiredLease: true },
                ]),
                WEBHOOK_TRANSITION: buildWebhookRoutes([
                  { status: "awaiting_external", target: "awaiting_external" },
                  { status: "in_review", target: "review.in_review" },
                  { status: "awaiting_human_approval", target: "review.awaiting_human_approval" },
                  { status: "blocked", target: "blocked" },
                  { status: "ready", target: "ready", emitReady: true },
                  { status: "quarantined", target: "quarantined", emitQuarantined: true },
                  { status: "canceled", target: "#workItem.canceled" },
                ]),
              },
              states: {
                leased: {
                  meta: WORK_ITEM_STATUS_META.leased,
                  on: {
                    RELEASE_LEASE: {
                      meta: { targetStatuses: ["ready"] },
                      to: ({ context, event }, enq) => {
                        if (!isActiveLeaseHolder(context, event)) {
                          return;
                        }
                        enq.emit({
                          type: "READY_NOTIFICATION",
                          ...(event.reason !== undefined ? { reason: event.reason } : {}),
                        });
                        return {
                          target: "#workItem.running.lifecycle.ready",
                          context: {
                            lastTransitionReason: event.reason ?? null,
                          },
                        };
                      },
                    },
                    UPDATE_STATUS: buildUpdateRoutes([
                      { status: "in_progress", target: "in_progress", requireExpiredLease: true },
                      { status: "leased", requireExpiredLease: true },
                    ]),
                    WEBHOOK_TRANSITION: buildWebhookRoutes([
                      { status: "in_progress", target: "in_progress" },
                      { status: "leased" },
                    ]),
                  },
                },
                in_progress: {
                  meta: WORK_ITEM_STATUS_META.in_progress,
                  on: {
                    UPDATE_STATUS: buildUpdateRoutes([
                      { status: "in_progress", requireExpiredLease: true },
                    ]),
                    WEBHOOK_TRANSITION: buildWebhookRoutes([{ status: "in_progress" }]),
                  },
                },
              },
            },
            awaiting_external: {
              tags: ["needsHumanAttention", "awaitingExternal"],
              meta: WORK_ITEM_STATUS_META.awaiting_external,
              exit: () => ({ context: { externalWait: null } }),
              on: {
                RESUME_FROM_EXTERNAL: {
                  meta: { targetStatuses: ["ready"] },
                  to: ({ event }, enq) => {
                    enq.emit({
                      type: "READY_NOTIFICATION",
                      ...(event.reason !== undefined ? { reason: event.reason } : {}),
                    });
                    return {
                      target: "ready",
                      context: {
                        lastTransitionReason: event.reason ?? null,
                      },
                    };
                  },
                },
                WEBHOOK_TRANSITION: buildWebhookRoutes([
                  { status: "ready", target: "ready", emitReady: true },
                  { status: "leased", target: "active.leased" },
                  { status: "in_review", target: "review.in_review" },
                  { status: "blocked", target: "blocked" },
                  { status: "quarantined", target: "quarantined", emitQuarantined: true },
                  { status: "canceled", target: "#workItem.canceled" },
                  { status: "awaiting_external" },
                ]),
                UPDATE_STATUS: buildUpdateRoutes([
                  { status: "ready", target: "ready", emitReady: true },
                  { status: "leased", target: "active.leased" },
                  { status: "in_review", target: "review.in_review" },
                  { status: "blocked", target: "blocked" },
                  { status: "quarantined", target: "quarantined" },
                  { status: "canceled", target: "#workItem.canceled" },
                  { status: "awaiting_external" },
                ]),
              },
            },
            review: {
              initial: "in_review",
              tags: ["inReview"],
              on: {
                RECORD_REVIEW_FINDING: {
                  meta: { targetStatuses: ["quarantined", "changes_requested"] },
                  to: ({ context, event, value }, enq) => {
                    if (!isNotSameNonHumanBuilder(context, event)) {
                      return;
                    }
                    if (event.verdict === "changes_requested") {
                      const nextFixRounds = context.fixRoundsUsed + 1;
                      if (nextFixRounds >= context.budget.maxFixRounds) {
                        if (matchesState(AWAITING_APPROVAL_STATE_VALUE, value)) {
                          enq.emit({
                            type: "SUPERSEDE_PENDING_GATES",
                            reason: "Superseded by review verdict 'quarantined'",
                          });
                        }
                        enq.emit({
                          type: "QUARANTINED",
                          reason: `fix_rounds_used (${nextFixRounds}) reached max_fix_rounds`,
                        });
                        return {
                          target: "#workItem.running.lifecycle.quarantined",
                          context: { fixRoundsUsed: nextFixRounds },
                        };
                      }
                      if (matchesState(AWAITING_APPROVAL_STATE_VALUE, value)) {
                        enq.emit({
                          type: "SUPERSEDE_PENDING_GATES",
                          reason: "Superseded by review verdict 'changes_requested'",
                        });
                      }
                      return {
                        target: "#workItem.running.lifecycle.changes_requested",
                        context: { fixRoundsUsed: nextFixRounds },
                      };
                    }
                    return {};
                  },
                },
                SUBMIT_REVIEW_VERDICT: {
                  meta: { targetStatuses: ["quarantined", "changes_requested"] },
                  to: ({ context, event, value }, enq) => {
                    if (isAdvisoryOrErrorVerdict(event) || !isNotSameNonHumanBuilder(context, event)) {
                      return;
                    }
                    if (event.verdict === "block") {
                      return buildBlockVerdictTransition(context, event, value, enq);
                    }
                    return {};
                  },
                },
              },
              states: {
                in_review: {
                  initial: "unclaimed",
                  exit: (_, enq) => {
                    enq.emit({ type: "RESCHEDULE_ALARM" });
                    return {
                      context: {
                        activeReviewLeases: [],
                      },
                    };
                  },
                  on: {
                    CLAIM_REVIEW: {
                      meta: { targetStatuses: ["in_review"] },
                      to: ({ context, event }, enq) => {
                        if (
                          !isNotSameNonHumanBuilder(context, event) ||
                          hasActiveReviewLeaseForFocusSha(
                            context,
                            event.focus,
                            event.reviewedSha,
                            event.nowMs
                          )
                        ) {
                          return;
                        }
                        const filtered = context.activeReviewLeases.filter(
                          (lease) =>
                            !(
                              lease.focus === event.focus &&
                              lease.reviewedSha === event.reviewedSha
                            )
                        );
                        enq.emit({ type: "RESCHEDULE_ALARM" });
                        return {
                          target: ".claimed",
                          context: {
                            activeReviewLeases: [
                              ...filtered,
                              {
                                leaseId: event.leaseId,
                                focus: event.focus,
                                reviewedSha: event.reviewedSha,
                                actorId: event.actorId,
                                expiresAtMs: event.expiresMs,
                              },
                            ],
                          },
                        };
                      },
                    },
                    RENEW_REVIEW: {
                      meta: { targetStatuses: ["in_review"] },
                      to: ({ context, event }, enq) => {
                        const existing = context.activeReviewLeases.find(
                          (lease) => lease.leaseId === event.leaseId
                        );
                        if (
                          !existing ||
                          existing.expiresAtMs <= event.nowMs ||
                          existing.actorId !== event.actorId
                        ) {
                          return;
                        }
                        enq.emit({ type: "RESCHEDULE_ALARM" });
                        return {
                          target: ".claimed",
                          context: {
                            activeReviewLeases: context.activeReviewLeases.map((lease) =>
                              lease.leaseId === event.leaseId
                                ? { ...lease, expiresAtMs: event.expiresMs }
                                : lease
                            ),
                          },
                        };
                      },
                    },
                    RELEASE_REVIEW: {
                      meta: { targetStatuses: ["in_review"] },
                      to: ({ context, event }, enq) => {
                        const existing = context.activeReviewLeases.find(
                          (lease) => lease.leaseId === event.leaseId
                        );
                        if (
                          !existing ||
                          (event.actorRole !== "human" && existing.actorId !== event.actorId)
                        ) {
                          return;
                        }
                        const nextLeases = context.activeReviewLeases.filter(
                          (lease) => lease.leaseId !== event.leaseId
                        );
                        const hasUnexpired = nextLeases.some(
                          (lease) => lease.expiresAtMs > event.nowMs
                        );
                        enq.emit({ type: "RESCHEDULE_ALARM" });
                        return {
                          target: hasUnexpired ? ".claimed" : ".unclaimed",
                          context: {
                            activeReviewLeases: nextLeases,
                          },
                        };
                      },
                    },
                    REVIEW_LEASE_EXPIRED: {
                      meta: { targetStatuses: ["in_review"] },
                      to: ({ context, event }, enq) => {
                        const hasExpired = context.activeReviewLeases.some(
                          (lease) => lease.expiresAtMs <= event.nowMs
                        );
                        if (!hasExpired) {
                          return;
                        }
                        const nextLeases = context.activeReviewLeases.filter(
                          (lease) => lease.expiresAtMs > event.nowMs
                        );
                        enq.emit({ type: "RESCHEDULE_ALARM" });
                        return {
                          target: nextLeases.length > 0 ? ".claimed" : ".unclaimed",
                          context: {
                            activeReviewLeases: nextLeases,
                          },
                        };
                      },
                    },
                    SUBMIT_REVIEW_VERDICT: {
                      meta: { targetStatuses: ["quarantined", "changes_requested"] },
                      to: ({ context, event, value }, enq) => {
                        if (!isNotSameNonHumanBuilder(context, event)) {
                          return;
                        }
                        if (!isAdvisoryOrErrorVerdict(event) && event.verdict === "block") {
                          return buildBlockVerdictTransition(context, event, value, enq);
                        }
                        const shouldConsume =
                          event.consumedReviewLeaseId !== undefined ||
                          (event.focus !== undefined && event.actorRole === "human");
                        const nowMs = event.nowMs ?? Date.now();
                        if (!shouldConsume) {
                          if (!isAdvisoryOrErrorVerdict(event) && event.verdict === "pass") {
                            const hasUnexpired = context.activeReviewLeases.some(
                              (lease) => lease.expiresAtMs > nowMs
                            );
                            if (!hasUnexpired) {
                              return {
                                target: ".unclaimed",
                                reenter: true,
                              };
                            }
                          }
                          return {};
                        }
                        const nextLeases =
                          event.consumedReviewLeaseId !== undefined
                            ? context.activeReviewLeases.filter(
                                (lease) => lease.leaseId !== event.consumedReviewLeaseId
                              )
                            : context.activeReviewLeases.filter(
                                (lease) =>
                                  !(
                                    lease.focus === event.focus &&
                                    lease.reviewedSha === event.reviewedSha
                                  )
                              );
                        const hasUnexpired = nextLeases.some(
                          (lease) => lease.expiresAtMs > nowMs
                        );
                        enq.emit({ type: "RESCHEDULE_ALARM" });
                        return {
                          target: hasUnexpired ? ".claimed" : ".unclaimed",
                          reenter: !hasUnexpired,
                          context: {
                            activeReviewLeases: nextLeases,
                          },
                        };
                      },
                    },
                    CI_PASSED: {
                      meta: { targetStatuses: ["in_review"] },
                      to: ({ context, event }) => {
                        const nowMs = event.nowMs ?? Date.now();
                        const hasUnexpired = context.activeReviewLeases.some(
                          (lease) => lease.expiresAtMs > nowMs
                        );
                        return {
                          target: hasUnexpired ? ".claimed" : ".unclaimed",
                          reenter: true,
                        };
                      },
                    },
                    REQUEST_HUMAN_APPROVAL: {
                      meta: { targetStatuses: ["awaiting_human_approval"] },
                      to: ({ event }) => {
                        if (event.actorRole !== "human" && event.hasValidReviewLease !== true) {
                          return;
                        }
                        return { target: "awaiting_human_approval" };
                      },
                    },
                    WEBHOOK_TRANSITION: buildWebhookRoutes([
                      { status: "done", target: "#workItem.done" },
                      {
                        status: "changes_requested",
                        target: "#workItem.running.lifecycle.changes_requested",
                      },
                      { status: "awaiting_human_approval", target: "awaiting_human_approval" },
                      {
                        status: "quarantined",
                        target: "#workItem.running.lifecycle.quarantined",
                        emitQuarantined: true,
                      },
                      { status: "canceled", target: "#workItem.canceled" },
                      { status: "in_review" },
                    ]),
                    UPDATE_STATUS: buildUpdateRoutes([
                      { status: "done", target: "#workItem.done", requireHumanOrSystem: true },
                      {
                        status: "changes_requested",
                        target: "#workItem.running.lifecycle.changes_requested",
                      },
                      {
                        status: "awaiting_human_approval",
                        target: "awaiting_human_approval",
                        requireHumanOrSystem: true,
                      },
                      { status: "quarantined", target: "#workItem.running.lifecycle.quarantined" },
                      { status: "canceled", target: "#workItem.canceled" },
                      { status: "in_review" },
                    ]),
                  },
                  states: {
                    unclaimed: {
                      meta: WORK_ITEM_STATUS_META.in_review,
                      entry: (_, enq) => {
                        enq.emit({ type: "CHECK_PR_MERGEABLE" });
                      },
                    },
                    claimed: {
                      tags: ["hasActiveLease"],
                      meta: WORK_ITEM_STATUS_META.in_review,
                    },
                  },
                },
                awaiting_human_approval: {
                  tags: ["needsHumanAttention"],
                  meta: WORK_ITEM_STATUS_META.awaiting_human_approval,
                  on: {
                    DECIDE_APPROVAL_GATE: {
                      meta: { targetStatuses: ["changes_requested", "in_review"] },
                      to: ({ event }) => {
                        if (event.actorRole !== "human") {
                          return;
                        }
                        if (event.decision === "rejected") {
                          return { target: "#workItem.running.lifecycle.changes_requested" };
                        }
                        if (event.decision === "approved" && event.remainingPendingGates === 0) {
                          return { target: "in_review" };
                        }
                        return {};
                      },
                    },
                    WEBHOOK_TRANSITION: buildWebhookRoutes([
                      { status: "in_review", target: "in_review" },
                      {
                        status: "changes_requested",
                        target: "#workItem.running.lifecycle.changes_requested",
                        supersedeGates: true,
                      },
                      {
                        status: "ready",
                        target: "#workItem.running.lifecycle.ready",
                        supersedeGates: true,
                        emitReady: true,
                      },
                      { status: "done", target: "#workItem.done" },
                      {
                        status: "quarantined",
                        target: "#workItem.running.lifecycle.quarantined",
                        supersedeGates: true,
                        emitQuarantined: true,
                      },
                      { status: "canceled", target: "#workItem.canceled" },
                      { status: "awaiting_human_approval" },
                    ]),
                    UPDATE_STATUS: buildUpdateRoutes([
                      {
                        status: "in_review",
                        target: "in_review",
                        requireHumanOrSystem: true,
                        supersedeGates: true,
                      },
                      {
                        status: "changes_requested",
                        target: "#workItem.running.lifecycle.changes_requested",
                        requireHumanOrSystem: true,
                        supersedeGates: true,
                      },
                      {
                        status: "ready",
                        target: "#workItem.running.lifecycle.ready",
                        requireHumanOrSystem: true,
                        supersedeGates: true,
                        emitReady: true,
                      },
                      {
                        status: "done",
                        target: "#workItem.done",
                        requireHumanOrSystem: true,
                        supersedeGates: true,
                      },
                      {
                        status: "quarantined",
                        target: "#workItem.running.lifecycle.quarantined",
                        requireHumanOrSystem: true,
                        supersedeGates: true,
                      },
                      {
                        status: "canceled",
                        target: "#workItem.canceled",
                        requireHumanOrSystem: true,
                        supersedeGates: true,
                      },
                      { status: "awaiting_human_approval" },
                    ]),
                  },
                },
              },
            },
            changes_requested: {
              tags: ["claimable"],
              meta: WORK_ITEM_STATUS_META.changes_requested,
              on: {
                CLAIM_TASK: {
                  meta: { targetStatuses: ["leased"] },
                  to: ({ context, event }, enq) => {
                    if (!hasNoUnfinishedBlockers(event) || !isAttemptsWithinBudget(context)) {
                      return;
                    }
                    return {
                      target: "active.leased",
                      context: claimLeasePatch(context, event, enq),
                    };
                  },
                },
                SUBMIT_REVIEW_VERDICT: {
                  meta: { targetStatuses: ["quarantined"] },
                  to: ({ context, event }, enq) => {
                    if (
                      isAdvisoryOrErrorVerdict(event) ||
                      !isNotSameNonHumanBuilder(context, event) ||
                      !isSameBlockedReviewSha(context, event)
                    ) {
                      return;
                    }
                    if (event.verdict === "block" && willExhaustFixRoundsForVerdict(context, event)) {
                      enq.emit({
                        type: "QUARANTINED",
                        reason: `fix_rounds_used (${context.fixRoundsUsed}) reached max_fix_rounds`,
                      });
                      return { target: "quarantined" };
                    }
                    return {};
                  },
                },
                WEBHOOK_TRANSITION: buildWebhookRoutes([
                  { status: "ready", target: "ready", emitReady: true },
                  { status: "blocked", target: "blocked" },
                  { status: "quarantined", target: "quarantined", emitQuarantined: true },
                  { status: "canceled", target: "#workItem.canceled" },
                  { status: "leased", target: "active.leased" },
                  { status: "changes_requested" },
                ]),
                UPDATE_STATUS: buildUpdateRoutes([
                  { status: "ready", target: "ready", emitReady: true },
                  { status: "blocked", target: "blocked" },
                  { status: "quarantined", target: "quarantined" },
                  { status: "canceled", target: "#workItem.canceled" },
                  { status: "changes_requested" },
                ]),
              },
            },
            quarantined: {
              tags: ["needsHumanAttention"],
              meta: WORK_ITEM_STATUS_META.quarantined,
              on: {
                RESET_QUARANTINE: {
                  meta: { targetStatuses: ["ready"] },
                  to: ({ context, event }, enq) => {
                    if (event.actorRole !== "human") {
                      return;
                    }
                    const reset = computeQuarantineReset(context, event.budgetOverride);
                    if (!reset.ok) {
                      return;
                    }
                    enq.emit({
                      type: "SUPERSEDE_PENDING_GATES",
                      reason: "Superseded by quarantine reset",
                    });
                    enq.emit({ type: "READY_NOTIFICATION" });
                    return {
                      target: "ready",
                      context: {
                        budget: reset.budget,
                        attemptsUsed: reset.attemptsUsed,
                        fixRoundsUsed: reset.fixRoundsUsed,
                        turnsUsed: reset.turnsUsed,
                        costUsdUsed: reset.costUsdUsed,
                        lastBlockedReviewSha: null,
                      },
                    };
                  },
                },
                WEBHOOK_TRANSITION: buildWebhookRoutes([
                  { status: "ready", target: "ready", emitReady: true },
                  { status: "backlog", target: "backlog" },
                  { status: "canceled", target: "#workItem.canceled" },
                  { status: "quarantined" },
                ]),
                UPDATE_STATUS: buildUpdateRoutes([
                  {
                    status: "ready",
                    target: "ready",
                    requireHumanOrSystem: true,
                    emitReady: true,
                  },
                  { status: "backlog", target: "backlog", requireHumanOrSystem: true },
                  { status: "canceled", target: "#workItem.canceled", requireHumanOrSystem: true },
                  { status: "quarantined" },
                ]),
              },
            },
          },
        },
        budgetHealth: {
          initial: "within_budget",
          states: {
            within_budget: {
              always: ({ context }) => {
                if (isAnyBudgetBreached(context)) {
                  return { target: "breached" };
                }
                if (isBudgetWarning(context)) {
                  return { target: "warning" };
                }
                return;
              },
            },
            warning: {
              tags: ["budgetWarning"],
              always: ({ context }) => {
                if (isAnyBudgetBreached(context)) {
                  return { target: "breached" };
                }
                if (!isBudgetWarning(context)) {
                  return { target: "within_budget" };
                }
                return;
              },
            },
            breached: {
              tags: ["budgetBreached"],
              always: ({ context }) => {
                if (!isAnyBudgetBreached(context) && isBudgetWarning(context)) {
                  return { target: "warning" };
                }
                if (!isAnyBudgetBreached(context)) {
                  return { target: "within_budget" };
                }
                return;
              },
            },
          },
        },
      },
    },
    done: {
      type: "final",
      tags: ["terminal"],
      meta: WORK_ITEM_STATUS_META.done,
      output: ({ context }): WorkItemMachineOutput => ({
        workItemId: context.workItemId,
        itemKey: context.itemKey,
        finalStatus: "done",
        attemptsUsed: context.attemptsUsed,
        fixRoundsUsed: context.fixRoundsUsed,
        turnsUsed: context.turnsUsed,
        costUsdUsed: context.costUsdUsed,
      }),
    },
    canceled: {
      type: "final",
      tags: ["terminal"],
      meta: WORK_ITEM_STATUS_META.canceled,
      output: ({ context }): WorkItemMachineOutput => ({
        workItemId: context.workItemId,
        itemKey: context.itemKey,
        finalStatus: "canceled",
        attemptsUsed: context.attemptsUsed,
        fixRoundsUsed: context.fixRoundsUsed,
        turnsUsed: context.turnsUsed,
        costUsdUsed: context.costUsdUsed,
      }),
    },
  },
});

export type WorkItemSnapshot = SnapshotFrom<typeof workItemMachine>;

/** Projects the work item domain status from a machine snapshot. */
export function getWorkItemStatus(snapshot: WorkItemSnapshot): WorkItemStatus {
  if (snapshot.matches("done")) return "done";
  if (snapshot.matches("canceled")) return "canceled";
  if (snapshot.matches({ running: { lifecycle: "backlog" } })) return "backlog";
  if (snapshot.matches({ running: { lifecycle: "specifying" } })) return "specifying";
  if (snapshot.matches({ running: { lifecycle: "awaiting_spec_approval" } })) {
    return "awaiting_spec_approval";
  }
  if (snapshot.matches({ running: { lifecycle: "ready" } })) return "ready";
  if (snapshot.matches({ running: { lifecycle: { active: "leased" } } })) return "leased";
  if (snapshot.matches({ running: { lifecycle: { active: "in_progress" } } })) {
    return "in_progress";
  }
  if (snapshot.matches({ running: { lifecycle: "awaiting_external" } })) {
    return "awaiting_external";
  }
  if (snapshot.matches({ running: { lifecycle: { review: "in_review" } } })) return "in_review";
  if (snapshot.matches({ running: { lifecycle: { review: "awaiting_human_approval" } } })) {
    return "awaiting_human_approval";
  }
  if (snapshot.matches({ running: { lifecycle: "changes_requested" } })) {
    return "changes_requested";
  }
  if (snapshot.matches({ running: { lifecycle: "blocked" } })) return "blocked";
  if (snapshot.matches({ running: { lifecycle: "quarantined" } })) return "quarantined";
  return snapshot.context.initialStatus;
}

/** Projects the orthogonal budget health region status from a machine snapshot. */
export function getBudgetHealth(snapshot: WorkItemSnapshot): BudgetHealthStatus {
  if (snapshot.matches("done") || snapshot.matches("canceled")) return "final";
  if (snapshot.matches({ running: { budgetHealth: "breached" } })) return "breached";
  if (snapshot.matches({ running: { budgetHealth: "warning" } })) return "warning";
  return "within_budget";
}

function flattenStateSegment(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    const first = entries[0];
    if (first) {
      const [key, nested] = first;
      return `${key}.${flattenStateSegment(nested)}`;
    }
  }
  return "boot";
}

/** Returns the active lifecycle path and orthogonal budget health status for a snapshot. */
export function getStatePath(snapshot: WorkItemSnapshot): {
  lifecyclePath: string;
  budgetHealth: BudgetHealthStatus;
} {
  const budgetHealth = getBudgetHealth(snapshot);
  if (typeof snapshot.value === "string") {
    return {
      lifecyclePath: snapshot.value,
      budgetHealth,
    };
  }
  const lifecycleSegment = flattenStateSegment(snapshot.value.running?.lifecycle);
  return {
    lifecyclePath: `running.lifecycle.${lifecycleSegment}`,
    budgetHealth,
  };
}

/** Reads the UI metadata attached to the active lifecycle state node. */
export function getWorkItemStateMeta(snapshot: WorkItemSnapshot): WorkItemStateMeta {
  const metaMap = snapshot.getMeta();
  for (const value of Object.values(metaMap)) {
    if (value) {
      return value;
    }
  }
  return WORK_ITEM_STATUS_META[getWorkItemStatus(snapshot)];
}

/** Converts a flat domain status and budget counters into an XState state value. */
export function statusToStateValue(
  status: WorkItemStatus,
  counters: BudgetCounters,
  budget: WorkItemBudget,
  options?: {
    hasActiveSpecifyingLease?: boolean;
    hasActiveReviewLeases?: boolean;
  }
): WorkItemSnapshot["value"] {
  if (status === "done") return "done";
  if (status === "canceled") return "canceled";

  const budgetHealth = checkBudgetBreach(counters, budget).breached
    ? "breached"
    : checkBudgetWarning(counters, budget)
      ? "warning"
      : "within_budget";

  switch (status) {
    case "specifying":
      return {
        running: {
          lifecycle: {
            specifying: options?.hasActiveSpecifyingLease ? "claimed" : "unclaimed",
          },
          budgetHealth,
        },
      };
    case "awaiting_spec_approval":
      return { running: { lifecycle: "awaiting_spec_approval", budgetHealth } };
    case "leased":
      return { running: { lifecycle: { active: "leased" }, budgetHealth } };
    case "in_progress":
      return { running: { lifecycle: { active: "in_progress" }, budgetHealth } };
    case "in_review":
      return {
        running: {
          lifecycle: {
            review: {
              in_review: options?.hasActiveReviewLeases ? "claimed" : "unclaimed",
            },
          },
          budgetHealth,
        },
      };
    case "awaiting_human_approval":
      return { running: { lifecycle: { review: "awaiting_human_approval" }, budgetHealth } };
    case "backlog":
    case "ready":
    case "awaiting_external":
    case "changes_requested":
    case "blocked":
    case "quarantined":
      return { running: { lifecycle: status, budgetHealth } };
  }
}

function parseLeaseExpiresAtMs(value: number | string | null): number | null {
  if (value === null) {
    return null;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Hydrates an XState snapshot directly from persisted work item state fields. */
export function createSnapshotFromWorkItem(data: WorkItemHydrationData): WorkItemSnapshot {
  const counters: BudgetCounters = {
    attemptsUsed: data.attemptsUsed,
    fixRoundsUsed: data.fixRoundsUsed,
    turnsUsed: data.turnsUsed,
    costUsdUsed: data.costUsdUsed,
  };
  const leaseExpiresAt = parseLeaseExpiresAtMs(data.leaseExpiresAt);
  const activeReviewLeases = data.activeReviewLeases ?? [];
  const effectiveNowMs = data.nowMs ?? Date.now();
  const hasActiveSpecifyingLease = data.activeLeaseActorId !== null && leaseExpiresAt !== null;
  const hasActiveReviewLeases = activeReviewLeases.some(
    (lease) => lease.expiresAtMs > effectiveNowMs
  );
  const value = statusToStateValue(data.status, counters, data.budget, {
    hasActiveSpecifyingLease,
    hasActiveReviewLeases,
  });
  const context: WorkItemMachineContext = {
    workItemId: data.workItemId,
    projectId: data.projectId,
    itemKey: data.itemKey,
    type: data.type,
    budget: data.budget,
    attemptsUsed: data.attemptsUsed,
    fixRoundsUsed: data.fixRoundsUsed,
    turnsUsed: data.turnsUsed,
    costUsdUsed: data.costUsdUsed,
    activeLeaseActorId: data.activeLeaseActorId,
    activeFencingToken: data.activeFencingToken,
    leaseExpiresAt,
    activeReviewLeases,
    lastBuilderActorId: data.lastBuilderActorId ?? null,
    lastBlockedReviewSha: data.lastBlockedReviewSha ?? null,
    externalWait: data.externalWait ?? null,
    trustBoundaryGlobs: data.trustBoundaryGlobs ?? [],
    initialStatus:
      data.status === "backlog" ||
      data.status === "specifying" ||
      data.status === "awaiting_spec_approval" ||
      data.status === "blocked"
        ? data.status
        : (data.initialStatus ?? "ready"),
    lastTransitionReason: data.lastTransitionReason ?? null,
  };

  const output: WorkItemMachineOutput | undefined =
    data.status === "done" || data.status === "canceled"
      ? {
          workItemId: data.workItemId,
          itemKey: data.itemKey,
          finalStatus: data.status,
          attemptsUsed: data.attemptsUsed,
          fixRoundsUsed: data.fixRoundsUsed,
          turnsUsed: data.turnsUsed,
          costUsdUsed: data.costUsdUsed,
        }
      : undefined;

  return workItemMachine.resolveState({
    value,
    context,
    ...(output !== undefined ? { output } : {}),
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Rehydrates a persisted JSON snapshot and applies authoritative SQLite column overrides. */
export function reconcilePersistedSnapshot(
  rawJson: string,
  overrides: PersistedSnapshotOverrides
): WorkItemSnapshot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error("Invalid persisted work item snapshot");
  }
  if (!isRecord(parsed) || !("value" in parsed)) {
    throw new Error("Invalid persisted work item snapshot");
  }

  const parsedContext = WorkItemMachineContextSchema.safeParse(parsed.context);
  if (!parsedContext.success) {
    throw new Error("Invalid persisted work item snapshot");
  }

  const rawContext: WorkItemMachineContext = parsedContext.data;
  const reconciledContext: WorkItemMachineContext = {
    ...rawContext,
    leaseExpiresAt: overrides.leaseExpiresAt,
    activeLeaseActorId:
      overrides.activeLeaseActorId !== undefined
        ? overrides.activeLeaseActorId
        : rawContext.activeLeaseActorId,
    activeReviewLeases:
      overrides.activeReviewLeases !== undefined
        ? overrides.activeReviewLeases
        : rawContext.activeReviewLeases,
    externalWait:
      overrides.externalWait !== undefined
        ? overrides.externalWait
        : rawContext.externalWait,
    lastBlockedReviewSha:
      overrides.lastBlockedReviewSha !== undefined
        ? overrides.lastBlockedReviewSha
        : rawContext.lastBlockedReviewSha,
  };

  const rawValue = parsed.value as WorkItemSnapshot["value"];
  const initialSnapshot = workItemMachine.resolveState({
    value: rawValue,
    context: reconciledContext,
  });

  const status = getWorkItemStatus(initialSnapshot);
  const effectiveNowMs = overrides.nowMs ?? Date.now();
  const hasActiveSpecifyingLease =
    reconciledContext.activeLeaseActorId !== null && reconciledContext.leaseExpiresAt !== null;
  const hasActiveReviewLeases = reconciledContext.activeReviewLeases.some(
    (lease) => lease.expiresAtMs > effectiveNowMs
  );
  const syncedValue = statusToStateValue(status, reconciledContext, reconciledContext.budget, {
    hasActiveSpecifyingLease,
    hasActiveReviewLeases,
  });
  const output: WorkItemMachineOutput | undefined =
    status === "done" || status === "canceled"
      ? {
          workItemId: reconciledContext.workItemId,
          itemKey: reconciledContext.itemKey,
          finalStatus: status,
          attemptsUsed: reconciledContext.attemptsUsed,
          fixRoundsUsed: reconciledContext.fixRoundsUsed,
          turnsUsed: reconciledContext.turnsUsed,
          costUsdUsed: reconciledContext.costUsdUsed,
        }
      : undefined;

  return workItemMachine.resolveState({
    value: syncedValue,
    context: reconciledContext,
    ...(output !== undefined ? { output } : {}),
  });
}

function explainLeaseFailure(
  context: WorkItemMachineContext,
  actorId: string,
  fencingToken: number | undefined,
  nowMs: number
): { code: DomainErrorCode; message: string } {
  if (
    fencingToken === undefined ||
    context.activeFencingToken !== fencingToken ||
    context.leaseExpiresAt === null ||
    context.leaseExpiresAt <= nowMs
  ) {
    return {
      code: "STALE_FENCING_TOKEN",
      message: "Stale or expired fencing token",
    };
  }
  if (context.activeLeaseActorId !== actorId) {
    return {
      code: "FORBIDDEN",
      message: "Lease is held by a different actor",
    };
  }
  return {
    code: "CONFLICT",
    message: "Lease assertion failed",
  };
}

/** Explains why a machine event cannot transition from the current snapshot using domain error codes. */
export function explainTransitionRejection(
  snapshot: WorkItemSnapshot,
  event: WorkItemMachineEvent
): { code: DomainErrorCode; message: string } {
  const status = getWorkItemStatus(snapshot);
  const ctx = snapshot.context;

  switch (event.type) {
    case "DEPENDENCY_ADDED":
      if (event.blockerStatus === "done") {
        return {
          code: "CONFLICT",
          message: `Blocker '${event.blockerId}' is already done`,
        };
      }
      return {
        code: "INVALID_TRANSITION",
        message: `Cannot block work item when status is '${status}'`,
      };

    case "DEPENDENCY_REMOVED":
      if (status !== "blocked") {
        return {
          code: "INVALID_TRANSITION",
          message: `Cannot unblock work item when status is '${status}'`,
        };
      }
      return {
        code: "CONFLICT",
        message: `Work item '${ctx.workItemId}' still has ${event.unfinishedBlockersCount} unresolved blocker(s)`,
      };

    case "CLAIM_TASK": {
      const hasActiveLease =
        ctx.activeLeaseActorId !== null &&
        ctx.leaseExpiresAt !== null &&
        ctx.leaseExpiresAt > event.nowMs;
      if (hasActiveLease) {
        return {
          code: "CONFLICT",
          message: `Work item '${ctx.workItemId}' already has an active lease`,
        };
      }
      const isExpiredActiveStatus =
        (status === "leased" || status === "in_progress") &&
        (ctx.leaseExpiresAt === null || ctx.leaseExpiresAt <= event.nowMs);
      if (status !== "ready" && status !== "changes_requested" && !isExpiredActiveStatus) {
        return {
          code: "CONFLICT",
          message: `Work item '${ctx.workItemId}' is in status '${status}' and cannot be claimed`,
        };
      }
      if (event.unfinishedBlockersCount > 0) {
        return {
          code: "CONFLICT",
          message: `Work item '${ctx.workItemId}' has unresolved blockers`,
        };
      }
      const nextAttempts = isExpiredActiveStatus ? ctx.attemptsUsed + 1 : ctx.attemptsUsed;
      if (nextAttempts >= ctx.budget.maxAttempts) {
        return {
          code: "BUDGET_EXCEEDED",
          message: `Work item '${ctx.workItemId}' reached max attempts (${ctx.budget.maxAttempts})`,
        };
      }
      return {
        code: "CONFLICT",
        message: `Work item '${ctx.workItemId}' cannot be claimed`,
      };
    }

    case "RENEW_LEASE":
      if (status !== "leased" && status !== "in_progress") {
        return {
          code: "CONFLICT",
          message: `Work item '${ctx.workItemId}' has no renewable active lease in status '${status}'`,
        };
      }
      return explainLeaseFailure(ctx, event.actorId, event.fencingToken, event.nowMs);

    case "RELEASE_LEASE":
      if (status !== "leased") {
        return {
          code: "INVALID_TRANSITION",
          message: `Cannot release lease when work item is '${status}'`,
        };
      }
      return explainLeaseFailure(ctx, event.actorId, event.fencingToken, event.nowMs);

    case "CLAIM_SPECIFYING":
      if (status !== "specifying") {
        return {
          code: "INVALID_TRANSITION",
          message: `Cannot claim specifying lease when work item is '${status}'`,
        };
      }
      return {
        code: "CONFLICT",
        message: `Work item '${ctx.workItemId}' specifying lease is held by '${ctx.activeLeaseActorId}'`,
      };

    case "RENEW_SPECIFYING_LEASE":
      if (status !== "specifying") {
        return {
          code: "INVALID_TRANSITION",
          message: `Cannot renew specifying lease when work item is '${status}'`,
        };
      }
      if (
        ctx.activeLeaseActorId !== null &&
        ctx.activeLeaseActorId !== event.actorId &&
        ctx.leaseExpiresAt !== null &&
        ctx.leaseExpiresAt > event.nowMs
      ) {
        return {
          code: "CONFLICT",
          message: `Work item '${ctx.workItemId}' specifying lease is held by '${ctx.activeLeaseActorId}'`,
        };
      }
      return {
        code: "CONFLICT",
        message: `Work item '${ctx.workItemId}' has no specifying lease to renew`,
      };

    case "CLAIM_REVIEW":
      if (status !== "in_review") {
        return {
          code: "INVALID_TRANSITION",
          message: `Cannot claim review when work item is '${status}'`,
        };
      }
      if (
        event.actorRole !== "human" &&
        (ctx.lastBuilderActorId === event.actorId || ctx.activeLeaseActorId === event.actorId)
      ) {
        return {
          code: "ACTOR_SEPARATION_VIOLATION",
          message: `Actor '${event.actorId}' cannot review its own work item`,
        };
      }
      return {
        code: "CONFLICT",
        message: `Review lease already active for ${ctx.itemKey} (${event.focus}) at ${event.reviewedSha}`,
      };

    case "RENEW_REVIEW": {
      if (status !== "in_review") {
        return {
          code: "INVALID_TRANSITION",
          message: `Cannot renew review lease when work item is '${status}'`,
        };
      }
      const existing = ctx.activeReviewLeases.find((lease) => lease.leaseId === event.leaseId);
      if (!existing || existing.expiresAtMs <= event.nowMs) {
        return {
          code: "CONFLICT",
          message: "Review lease not found or expired",
        };
      }
      if (existing.actorId !== event.actorId) {
        return {
          code: "FORBIDDEN",
          message: "Review lease is held by a different actor",
        };
      }
      return {
        code: "CONFLICT",
        message: "Review lease cannot be renewed",
      };
    }

    case "RELEASE_REVIEW": {
      if (status !== "in_review") {
        return {
          code: "INVALID_TRANSITION",
          message: `Cannot release review lease when work item is '${status}'`,
        };
      }
      const existing = ctx.activeReviewLeases.find((lease) => lease.leaseId === event.leaseId);
      if (existing && event.actorRole !== "human" && existing.actorId !== event.actorId) {
        return {
          code: "FORBIDDEN",
          message: "Review lease is held by a different actor",
        };
      }
      return {
        code: "CONFLICT",
        message: "Review lease not found",
      };
    }

    case "REVIEW_LEASE_EXPIRED":
      if (status !== "in_review") {
        return {
          code: "INVALID_TRANSITION",
          message: `Work item '${ctx.workItemId}' has no review leases in status '${status}'`,
        };
      }
      return {
        code: "CONFLICT",
        message: "No review leases have expired yet",
      };

    case "SAVE_CHECKPOINT":
      if (status !== "leased" && status !== "in_progress") {
        return {
          code: "INVALID_TRANSITION",
          message: `Cannot save checkpoint when work item is '${status}'`,
        };
      }
      return explainLeaseFailure(ctx, event.actorId, event.fencingToken, event.nowMs);

    case "RECORD_USAGE":
      return {
        code: "INVALID_TRANSITION",
        message: `Cannot record usage transition when work item is '${status}'`,
      };

    case "PAUSE_FOR_EXTERNAL":
      if (status !== "leased" && status !== "in_progress") {
        return {
          code: "INVALID_TRANSITION",
          message: `Cannot pause for external wait when work item is '${status}'`,
        };
      }
      return explainLeaseFailure(ctx, event.actorId, event.fencingToken, event.nowMs);

    case "RESUME_FROM_EXTERNAL":
      return {
        code: "INVALID_TRANSITION",
        message: `Cannot resume from external wait when work item is '${status}'`,
      };

    case "SUBMIT_FOR_REVIEW":
      if (status !== "leased" && status !== "in_progress") {
        return {
          code: "INVALID_TRANSITION",
          message: `Cannot submit review when work item is '${status}'`,
        };
      }
      return explainLeaseFailure(ctx, event.actorId, event.fencingToken, event.nowMs);

    case "RECORD_REVIEW_FINDING":
      if (
        event.actorRole !== "human" &&
        (ctx.lastBuilderActorId === event.actorId || ctx.activeLeaseActorId === event.actorId)
      ) {
        return {
          code: "ACTOR_SEPARATION_VIOLATION",
          message: "Non-human actor cannot review a work item it built",
        };
      }
      if (event.verdict === "comment") {
        return {
          code: "INVALID_TRANSITION",
          message: `Cannot record review comment when work item is '${status}'`,
        };
      }
      return {
        code: "INVALID_TRANSITION",
        message: `Cannot record review verdict '${event.verdict}' when work item is '${status}'`,
      };

    case "SUBMIT_REVIEW_VERDICT":
      if (
        event.actorRole !== "human" &&
        (ctx.lastBuilderActorId === event.actorId || ctx.activeLeaseActorId === event.actorId)
      ) {
        return {
          code: "ACTOR_SEPARATION_VIOLATION",
          message: "Non-human actor cannot review a work item it built",
        };
      }
      if (event.verdict === "error" || event.isAdvisory) {
        return {
          code: "INVALID_TRANSITION",
          message: `Cannot record advisory/error review verdict when work item is '${status}'`,
        };
      }
      return {
        code: "INVALID_TRANSITION",
        message: `Cannot record review verdict '${event.verdict}' when work item is '${status}'`,
      };

    case "REQUEST_HUMAN_APPROVAL":
      if (status === "in_review") {
        return {
          code: "CONFLICT",
          message: `Active review lease (reviewLeaseId) is required to request approval when work item '${ctx.workItemId}' is 'in_review'`,
        };
      }
      if (status !== "leased" && status !== "in_progress") {
        return {
          code: "INVALID_TRANSITION",
          message: `Cannot request approval when work item is '${status}'`,
        };
      }
      return explainLeaseFailure(ctx, event.actorId, event.fencingToken, event.nowMs);

    case "DECIDE_APPROVAL_GATE":
      if (event.actorRole !== "human") {
        return {
          code: "FORBIDDEN",
          message: "Only human actors can decide approval gates",
        };
      }
      return {
        code: "INVALID_TRANSITION",
        message: `Cannot decide approval gate when work item is '${status}'`,
      };

    case "DECLARE_BLOCKER":
      if (status !== "leased" && status !== "in_progress") {
        return {
          code: "INVALID_TRANSITION",
          message: `Cannot declare blocker when work item is '${status}'`,
        };
      }
      return explainLeaseFailure(ctx, event.actorId, event.fencingToken, event.nowMs);

    case "FORCE_STOP_LEASE":
      if (event.actorRole !== "human") {
        return {
          code: "FORBIDDEN",
          message: "Only human actors can force stop an active lease",
        };
      }
      return {
        code: "INVALID_TRANSITION",
        message: `Cannot force stop lease when work item is '${status}'`,
      };

    case "LEASE_EXPIRED":
      if (status !== "leased" && status !== "in_progress" && status !== "specifying") {
        return {
          code: "INVALID_TRANSITION",
          message: `Work item '${ctx.workItemId}' has no lease in status '${status}'`,
        };
      }
      return {
        code: "CONFLICT",
        message: "Lease has not expired yet",
      };

    case "RESET_QUARANTINE": {
      if (event.actorRole !== "human") {
        return {
          code: "FORBIDDEN",
          message: "Only human actors can reset quarantined work items",
        };
      }
      if (status !== "quarantined") {
        return {
          code: "INVALID_TRANSITION",
          message: `Work item '${ctx.workItemId}' is in status '${status}', not 'quarantined'`,
        };
      }
      const reset = computeQuarantineReset(ctx, event.budgetOverride);
      if (!reset.ok) {
        return {
          code: "BUDGET_EXCEEDED",
          message: reset.reasons.join("; "),
        };
      }
      return {
        code: "INVALID_TRANSITION",
        message: `Cannot reset quarantine for work item '${ctx.workItemId}'`,
      };
    }

    case "MARK_MERGED":
      return {
        code: "INVALID_TRANSITION",
        message: `Cannot mark work item merged when status is '${status}'`,
      };

    case "CANCEL":
      return {
        code: "INVALID_TRANSITION",
        message: `Cannot cancel work item when status is '${status}'`,
      };

    case "REQUEST_SPEC_CHANGES": {
      if (event.actorRole !== "human") {
        return {
          code: "INVALID_TRANSITION",
          message: "Only a human actor can leave 'awaiting_spec_approval'.",
        };
      }
      if (event.reason.trim().length === 0) {
        return {
          code: "BAD_REQUEST",
          message: "Spec change feedback is required.",
        };
      }
      if (status !== "awaiting_spec_approval") {
        return {
          code: "INVALID_TRANSITION",
          message: `Cannot request spec changes when work item is '${status}'`,
        };
      }
      return {
        code: "INVALID_TRANSITION",
        message: `Cannot request spec changes when work item is '${status}'`,
      };
    }

    case "UPDATE_STATUS": {
      if (
        status === "specifying" &&
        event.toStatus === "ready" &&
        event.actorRole !== "human"
      ) {
        return {
          code: "INVALID_TRANSITION",
          message:
            "Only a human actor can move a work item from 'specifying' to 'ready'. Submit status 'awaiting_spec_approval' for human spec approval.",
        };
      }
      if (
        status === "awaiting_spec_approval" &&
        event.toStatus !== "awaiting_spec_approval" &&
        event.actorRole !== "human"
      ) {
        return {
          code: "INVALID_TRANSITION",
          message: "Only a human actor can leave 'awaiting_spec_approval'.",
        };
      }
      if (
        status === "awaiting_spec_approval" &&
        event.toStatus === "ready" &&
        (event.unfinishedBlockersCount ?? 0) > 0
      ) {
        return {
          code: "INVALID_TRANSITION",
          message: "Cannot approve a spec while unfinished blockers remain.",
        };
      }
      const privilegedMessage = !isHumanOrSystemRole(event.actorRole)
        ? getPrivilegedUpdateRejectionMessage(status, event.toStatus)
        : null;
      if (privilegedMessage !== null) {
        return {
          code: "FORBIDDEN",
          message: privilegedMessage,
        };
      }
      if (
        status === "specifying" &&
        event.toStatus === "specifying" &&
        event.actorId &&
        ctx.activeLeaseActorId !== null &&
        ctx.activeLeaseActorId !== event.actorId &&
        ctx.leaseExpiresAt !== null &&
        ctx.leaseExpiresAt > event.nowMs
      ) {
        return {
          code: "CONFLICT",
          message: `Work item '${ctx.workItemId}' specifying lease is held by '${ctx.activeLeaseActorId}'`,
        };
      }
      if (
        (status === "leased" || status === "in_progress") &&
        ctx.leaseExpiresAt !== null &&
        ctx.leaseExpiresAt > event.nowMs
      ) {
        return {
          code: "CONFLICT",
          message: `Cannot change status of '${ctx.workItemId}' while a lease is active`,
        };
      }
      return {
        code: "INVALID_TRANSITION",
        message: `Transition from '${status}' to '${event.toStatus}' is not allowed`,
      };
    }

    case "WEBHOOK_TRANSITION": {
      const targetStatus = resolveWebhookTargetStatus(ctx, event);
      return {
        code: "INVALID_TRANSITION",
        message: `Transition from '${status}' to '${targetStatus}' is not allowed`,
      };
    }

    case "CI_PASSED": {
      return {
        code: "INVALID_TRANSITION",
        message: `Cannot record CI pass when work item is '${status}'`,
      };
    }
  }
}

const EVENT_LABELS: Record<WorkItemMachineEvent["type"], string> = {
  DEPENDENCY_ADDED: "Add Blocker Dependency",
  DEPENDENCY_REMOVED: "Remove Blocker Dependency",
  CLAIM_TASK: "Claim Task",
  RENEW_LEASE: "Renew Lease",
  RELEASE_LEASE: "Release Lease",
  CLAIM_SPECIFYING: "Claim Specifying Lease",
  RENEW_SPECIFYING_LEASE: "Renew Specifying Lease",
  CLAIM_REVIEW: "Claim Review",
  RENEW_REVIEW: "Renew Review Lease",
  RELEASE_REVIEW: "Release Review Lease",
  REVIEW_LEASE_EXPIRED: "Expire Review Lease",
  SAVE_CHECKPOINT: "Save Checkpoint",
  RECORD_USAGE: "Record Usage",
  PAUSE_FOR_EXTERNAL: "Pause for External Wait",
  RESUME_FROM_EXTERNAL: "Resume from External Wait",
  SUBMIT_FOR_REVIEW: "Submit for Review",
  RECORD_REVIEW_FINDING: "Record Review Finding",
  SUBMIT_REVIEW_VERDICT: "Submit Review Verdict",
  REQUEST_HUMAN_APPROVAL: "Request Human Approval",
  REQUEST_SPEC_CHANGES: "Request Spec Changes",
  DECIDE_APPROVAL_GATE: "Decide Approval Gate",
  DECLARE_BLOCKER: "Declare Blocker",
  FORCE_STOP_LEASE: "Force Stop Lease",
  LEASE_EXPIRED: "Expire Lease",
  RESET_QUARANTINE: "Reset Quarantine",
  MARK_MERGED: "Mark Merged",
  CANCEL: "Cancel Work Item",
  UPDATE_STATUS: "Update Status",
  WEBHOOK_TRANSITION: "Webhook Transition",
  CI_PASSED: "CI Passed",
};

function targetKeyToStatus(key: string): WorkItemStatus | null {
  switch (key) {
    case "backlog":
    case "specifying":
    case "awaiting_spec_approval":
    case "ready":
    case "leased":
    case "in_progress":
    case "awaiting_external":
    case "in_review":
    case "changes_requested":
    case "awaiting_human_approval":
    case "blocked":
    case "done":
    case "quarantined":
    case "canceled":
      return key;
    default:
      return null;
  }
}

function isWorkItemEventType(eventType: string): eventType is WorkItemMachineEvent["type"] {
  return Object.prototype.hasOwnProperty.call(EVENT_LABELS, eventType);
}

/** Returns the human-readable label for a work item machine event type. */
export function getWorkItemEventLabel(eventType: string): string {
  if (eventType === "") {
    return "Always (eventless)";
  }
  if (isWorkItemEventType(eventType)) {
    return EVENT_LABELS[eventType];
  }
  return eventType;
}

function buildSampleWorkItemEvent(
  eventType: WorkItemMachineEvent["type"],
  snapshot: WorkItemSnapshot,
  hints: { unfinishedBlockersCount: number; pendingGatesCount: number; nowMs: number }
): WorkItemMachineEvent {
  const ctx = snapshot.context;
  const status = getWorkItemStatus(snapshot);
  const actorId = ctx.activeLeaseActorId ?? "actor";
  const reviewerId =
    ctx.lastBuilderActorId === "reviewer" || ctx.activeLeaseActorId === "reviewer"
      ? "reviewer-alt"
      : "reviewer";
  const { unfinishedBlockersCount, pendingGatesCount, nowMs } = hints;

  switch (eventType) {
    case "DEPENDENCY_ADDED":
      return {
        type: "DEPENDENCY_ADDED",
        blockerStatus: "ready",
        blockerId: "sample-blocker",
      };
    case "DEPENDENCY_REMOVED":
      return {
        type: "DEPENDENCY_REMOVED",
        unfinishedBlockersCount,
      };
    case "CLAIM_TASK":
      return {
        type: "CLAIM_TASK",
        actorId,
        expiresMs: nowMs + 60_000,
        nowMs,
        unfinishedBlockersCount,
      };
    case "RENEW_LEASE":
      return {
        type: "RENEW_LEASE",
        actorId,
        fencingToken: ctx.activeFencingToken,
        expiresMs: nowMs + 60_000,
        nowMs,
      };
    case "RELEASE_LEASE":
      return {
        type: "RELEASE_LEASE",
        actorId,
        fencingToken: ctx.activeFencingToken,
        nowMs,
      };
    case "CLAIM_SPECIFYING":
      return {
        type: "CLAIM_SPECIFYING",
        actorId,
        expiresMs: nowMs + 60_000,
        nowMs,
      };
    case "RENEW_SPECIFYING_LEASE":
      return {
        type: "RENEW_SPECIFYING_LEASE",
        actorId,
        expiresMs: nowMs + 60_000,
        nowMs,
      };
    case "CLAIM_REVIEW":
      return {
        type: "CLAIM_REVIEW",
        leaseId: "sample-review-lease",
        focus: "code",
        reviewedSha: "sample-sha",
        actorId: reviewerId,
        actorRole: "reviewer_agent",
        expiresMs: nowMs + 60_000,
        nowMs,
      };
    case "RENEW_REVIEW": {
      const sampleLease = ctx.activeReviewLeases[0];
      return {
        type: "RENEW_REVIEW",
        leaseId: sampleLease?.leaseId ?? "sample-review-lease",
        actorId: sampleLease?.actorId ?? reviewerId,
        expiresMs: nowMs + 60_000,
        nowMs,
      };
    }
    case "RELEASE_REVIEW": {
      const sampleLease = ctx.activeReviewLeases[0];
      return {
        type: "RELEASE_REVIEW",
        leaseId: sampleLease?.leaseId ?? "sample-review-lease",
        actorId: sampleLease?.actorId ?? reviewerId,
        actorRole: "reviewer_agent",
        nowMs,
      };
    }
    case "REVIEW_LEASE_EXPIRED":
      return {
        type: "REVIEW_LEASE_EXPIRED",
        nowMs,
      };
    case "SAVE_CHECKPOINT":
      return {
        type: "SAVE_CHECKPOINT",
        actorId,
        fencingToken: ctx.activeFencingToken,
        turnsUsedDelta: 0,
        costUsdDelta: 0,
        nowMs,
      };
    case "RECORD_USAGE":
      return {
        type: "RECORD_USAGE",
        actorId,
        actorRole: "builder_agent",
        turnsDelta: 0,
        costUsdDelta: 0,
      };
    case "PAUSE_FOR_EXTERNAL":
      return {
        type: "PAUSE_FOR_EXTERNAL",
        actorId,
        fencingToken: ctx.activeFencingToken,
        externalWait: {
          externalRef: "sample-wait",
          checkCommand: "true",
          remainingWork: "resume",
          gitHeadSha: null,
          pausedAt: new Date(nowMs).toISOString(),
          actorId,
        },
        nowMs,
      };
    case "RESUME_FROM_EXTERNAL":
      return { type: "RESUME_FROM_EXTERNAL" };
    case "SUBMIT_FOR_REVIEW":
      return {
        type: "SUBMIT_FOR_REVIEW",
        actorId,
        fencingToken: ctx.activeFencingToken,
        filesChanged: [],
        nowMs,
      };
    case "RECORD_REVIEW_FINDING":
      return {
        type: "RECORD_REVIEW_FINDING",
        actorId: reviewerId,
        actorRole: "reviewer_agent",
        verdict: "comment",
      };
    case "SUBMIT_REVIEW_VERDICT":
      return {
        type: "SUBMIT_REVIEW_VERDICT",
        actorId: reviewerId,
        actorRole: "reviewer_agent",
        verdict: "pass",
        isAdvisory: status !== "in_review" && status !== "awaiting_human_approval",
        reviewedSha: ctx.lastBlockedReviewSha ?? "sample-sha",
      };
    case "REQUEST_HUMAN_APPROVAL":
      return {
        type: "REQUEST_HUMAN_APPROVAL",
        actorId,
        ...(status === "in_review" ? { actorRole: "human" as const } : {}),
        fencingToken: ctx.activeFencingToken,
        nowMs,
      };
    case "REQUEST_SPEC_CHANGES":
      return {
        type: "REQUEST_SPEC_CHANGES",
        actorRole: "human",
        reason: "Needs a clearer spec",
      };
    case "DECIDE_APPROVAL_GATE":
      return {
        type: "DECIDE_APPROVAL_GATE",
        actorRole: "human",
        decision: "approved",
        remainingPendingGates: Math.max(0, pendingGatesCount - 1),
      };
    case "DECLARE_BLOCKER":
      return {
        type: "DECLARE_BLOCKER",
        actorId,
        fencingToken: ctx.activeFencingToken,
        nowMs,
      };
    case "FORCE_STOP_LEASE":
      return {
        type: "FORCE_STOP_LEASE",
        actorId,
        actorRole: "human",
        nowMs,
      };
    case "LEASE_EXPIRED":
      return {
        type: "LEASE_EXPIRED",
        nowMs,
      };
    case "RESET_QUARANTINE":
      return {
        type: "RESET_QUARANTINE",
        actorRole: "human",
      };
    case "MARK_MERGED":
      return { type: "MARK_MERGED" };
    case "CANCEL":
      return { type: "CANCEL" };
    case "UPDATE_STATUS":
      return {
        type: "UPDATE_STATUS",
        toStatus: status,
        nowMs,
      };
    case "WEBHOOK_TRANSITION":
      return {
        type: "WEBHOOK_TRANSITION",
        toStatus: status,
      };
    case "CI_PASSED":
      return {
        type: "CI_PASSED",
        headSha: "",
        nowMs,
      };
  }
}

/** Summarizes candidate events and whether preconditions are satisfied from the current snapshot. */
export function getAvailableEventSummaries(
  snapshot: WorkItemSnapshot,
  hints?: { unfinishedBlockersCount?: number; pendingGatesCount?: number; nowMs?: number }
): AvailableEventSummary[] {
  const transitions = getNextTransitions(snapshot);
  const groupedTargets = new Map<WorkItemMachineEvent["type"], Set<WorkItemStatus>>();

  for (const transitionDef of transitions) {
    if (!transitionDef.eventType || !isWorkItemEventType(transitionDef.eventType)) {
      continue;
    }
    const eventType = transitionDef.eventType;
    let targets = groupedTargets.get(eventType);
    if (!targets) {
      targets = new Set<WorkItemStatus>();
      groupedTargets.set(eventType, targets);
    }
    for (const targetNode of transitionDef.target ?? []) {
      const mapped = targetKeyToStatus(targetNode.key);
      if (mapped) {
        targets.add(mapped);
      }
    }
    const rawMetaTargets = transitionDef.meta?.["targetStatuses"];
    if (Array.isArray(rawMetaTargets)) {
      for (const item of rawMetaTargets) {
        if (typeof item === "string") {
          const mapped = targetKeyToStatus(item);
          if (mapped) {
            targets.add(mapped);
          }
        }
      }
    }
  }

  const unfinishedBlockersCount = hints?.unfinishedBlockersCount ?? 0;
  const pendingGatesCount = hints?.pendingGatesCount ?? 1;
  const nowMs = hints?.nowMs ?? Date.now();
  const summaries: AvailableEventSummary[] = [];

  for (const [eventType, targetSet] of groupedTargets.entries()) {
    const targetStatuses = Array.from(targetSet);
    const sampleEvent = buildSampleWorkItemEvent(eventType, snapshot, {
      unfinishedBlockersCount,
      pendingGatesCount,
      nowMs,
    });

    let enabled = snapshot.can(sampleEvent);
    let reason: string | undefined;

    if (eventType === "DECIDE_APPROVAL_GATE" && hints?.pendingGatesCount === 0) {
      enabled = false;
      reason = "No pending approval gates";
    } else if (!enabled) {
      reason = explainTransitionRejection(snapshot, sampleEvent).message;
    }

    summaries.push({
      eventType,
      label: EVENT_LABELS[eventType],
      enabled,
      targetStatuses,
      ...(reason !== undefined ? { reason } : {}),
    });
  }

  return summaries;
}

export function getAllowedUpdateStatuses(
  snapshot: WorkItemSnapshot,
  nowMs: number = Date.now(),
  specComplete = false,
  actorRole: ActorRole = "human",
  unfinishedBlockersCount = 0
): WorkItemStatus[] {
  return ALL_WORK_ITEM_STATUSES.filter((status) =>
    snapshot.can({
      type: "UPDATE_STATUS",
      toStatus: status,
      nowMs,
      specComplete,
      actorRole,
      unfinishedBlockersCount,
    })
  );
}

const TERMINAL_WORK_ITEM_STATUSES: ReadonlySet<WorkItemStatus> = new Set<WorkItemStatus>([
  "done",
  "canceled",
]);

/** True for final lifecycle states (done/canceled) that cannot be resumed. */
export function isTerminalWorkItemStatus(status: WorkItemStatus): status is "done" | "canceled" {
  return TERMINAL_WORK_ITEM_STATUSES.has(status);
}

/** Events only a human actor may trigger. */
const HUMAN_ONLY_EVENTS: ReadonlySet<WorkItemMachineEvent["type"]> = new Set([
  "DECIDE_APPROVAL_GATE",
  "RESET_QUARANTINE",
  "REQUEST_SPEC_CHANGES",
  "FORCE_STOP_LEASE",
]);

/** Events that require the `tasks:write` scope when initiated from the UI. */
const TASKS_WRITE_EVENTS: ReadonlySet<WorkItemMachineEvent["type"]> = new Set([
  "UPDATE_STATUS",
  "CANCEL",
  "DECLARE_BLOCKER",
  "RESUME_FROM_EXTERNAL",
  "REQUEST_SPEC_CHANGES",
]);

export interface WorkItemActionPermissions {
  actorRole?: ActorRole;
  canWriteTasks?: boolean;
}

export interface WorkItemCapabilityHints {
  unfinishedBlockersCount?: number;
  pendingGatesCount?: number;
  nowMs?: number;
  specComplete?: boolean;
  permissions?: WorkItemActionPermissions;
}

export interface WorkItemCapabilities {
  /** Every event the current state defines, with enabled flag and disabled reason. */
  actions: AvailableEventSummary[];
  /** Non-self statuses reachable through UPDATE_STATUS (drag/drop and status select). */
  statusTargets: WorkItemStatus[];
  hasActiveLease: boolean;
  isAwaitingExternal: boolean;
  isTerminal: boolean;
  needsHumanAttention: boolean;
}

/**
 * Single source of truth for what an entity can do in its current state.
 * UI renders controls from this instead of branching on status strings.
 */
export function getWorkItemCapabilities(
  snapshot: WorkItemSnapshot,
  hints: WorkItemCapabilityHints = {}
): WorkItemCapabilities {
  const nowMs = hints.nowMs ?? Date.now();
  const permissions = hints.permissions ?? {};
  const baseActions = getAvailableEventSummaries(snapshot, {
    ...(hints.unfinishedBlockersCount !== undefined
      ? { unfinishedBlockersCount: hints.unfinishedBlockersCount }
      : {}),
    ...(hints.pendingGatesCount !== undefined ? { pendingGatesCount: hints.pendingGatesCount } : {}),
    nowMs,
  });

  const actions = baseActions.map((action): AvailableEventSummary => {
    if (!action.enabled) {
      return action;
    }
    if (
      HUMAN_ONLY_EVENTS.has(action.eventType) &&
      permissions.actorRole !== undefined &&
      permissions.actorRole !== "human"
    ) {
      return { ...action, enabled: false, reason: "Requires a human actor" };
    }
    if (TASKS_WRITE_EVENTS.has(action.eventType) && permissions.canWriteTasks === false) {
      return { ...action, enabled: false, reason: "Requires tasks:write scope" };
    }
    return action;
  });

  const statusTargets =
    permissions.canWriteTasks === false
      ? []
      : getAllowedUpdateStatuses(
          snapshot,
          nowMs,
          hints.specComplete ?? false,
          permissions.actorRole ?? "human",
          hints.unfinishedBlockersCount ?? 0
        ).filter((status) => status !== getWorkItemStatus(snapshot));

  const status = getWorkItemStatus(snapshot);
  const leaseExpiresAt = snapshot.context.leaseExpiresAt;
  const hasActiveLease =
    snapshot.hasTag("hasActiveLease") &&
    (status === "in_review"
      ? snapshot.context.activeReviewLeases.some((l) => l.expiresAtMs > nowMs)
      : leaseExpiresAt !== null && leaseExpiresAt > nowMs);
  return {
    actions,
    statusTargets,
    hasActiveLease,
    isAwaitingExternal: snapshot.hasTag("awaitingExternal"),
    isTerminal: snapshot.hasTag("terminal"),
    needsHumanAttention: snapshot.hasTag("needsHumanAttention"),
  };
}

/** True when the state defines this event at all (regardless of guards). */
export function hasAction(
  actions: readonly { eventType: string }[],
  eventType: WorkItemMachineEvent["type"]
): boolean {
  return actions.some((a) => a.eventType === eventType);
}

/** True when the state defines this event and its guards currently pass. */
export function isActionEnabled(
  actions: readonly { eventType: string; enabled: boolean }[],
  eventType: WorkItemMachineEvent["type"]
): boolean {
  return actions.some((a) => a.eventType === eventType && a.enabled);
}
