import {
  and,
  assertEvent,
  assign,
  emit,
  getNextTransitions,
  not,
  setup,
  stateIn,
  type SnapshotFrom,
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
  | "claimable"
  | "hasActiveLease"
  | "inReview"
  | "needsHumanAttention"
  | "terminal"
  | "budgetWarning"
  | "budgetBreached";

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
  lastBuilderActorId: string | null;
  lastBlockedReviewSha: string | null;
  externalWait: ExternalWaitInfo | null;
  trustBoundaryGlobs: string[];
  initialStatus: "backlog" | "ready" | "blocked";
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
  lastBuilderActorId: z.string().nullable(),
  lastBlockedReviewSha: z.string().nullable().default(null),
  externalWait: ExternalWaitInfoSchema.nullable().default(null),
  trustBoundaryGlobs: z.array(z.string()),
  initialStatus: z.enum(["backlog", "ready", "blocked"]),
  lastTransitionReason: z.string().nullable(),
});

export interface WorkItemMachineInput {
  workItemId: string;
  projectId: string;
  itemKey: string;
  type: WorkItemType;
  budget: WorkItemBudget;
  trustBoundaryGlobs?: string[];
  initialStatus?: "backlog" | "ready" | "blocked";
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
      type: "SAVE_CHECKPOINT";
      actorId: string;
      fencingToken: number;
      turnsUsedDelta: number;
      costUsdDelta: number;
      nowMs: number;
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
      type: "SUBMIT_REVIEW_VERDICT";
      actorId: string;
      actorRole: ActorRole;
      verdict: ReviewGateVerdict;
      isAdvisory: boolean;
      reviewedSha: string;
    }
  | {
      type: "REQUEST_HUMAN_APPROVAL";
      actorId: string;
      fencingToken?: number;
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
  | { type: "LEASE_EXPIRED"; nowMs: number }
  | {
      type: "RESET_QUARANTINE";
      actorRole: ActorRole;
      budgetOverride?: Partial<WorkItemBudget>;
    }
  | { type: "MARK_MERGED" }
  | { type: "CANCEL"; reason?: string }
  | { type: "UPDATE_STATUS"; toStatus: WorkItemStatus; nowMs: number; reason?: string }
  | {
      type: "WEBHOOK_TRANSITION";
      toStatus: WorkItemStatus;
      incrementFixRound?: boolean;
      reason?: string;
    };

export type WorkItemEmittedEvent =
  | { type: "RESCHEDULE_ALARM" }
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
      toStatus: "ready" | "quarantined";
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
  lastBuilderActorId?: string | null;
  lastBlockedReviewSha?: string | null;
  externalWait?: ExternalWaitInfo | null;
  trustBoundaryGlobs?: string[];
  initialStatus?: "backlog" | "ready" | "blocked";
  lastTransitionReason?: string | null;
}

export interface PersistedSnapshotOverrides {
  leaseExpiresAt: number | null;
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

const workItemMachineSetup = setup({
  types: {
    context: {} as WorkItemMachineContext,
    events: {} as WorkItemMachineEvent,
    input: {} as WorkItemMachineInput,
    output: {} as WorkItemMachineOutput,
    emitted: {} as WorkItemEmittedEvent,
    tags: "" as WorkItemMachineTag,
    meta: {} as WorkItemStateMeta,
  },
  guards: {
    isBlockerUnfinished: ({ event }) =>
      event.type === "DEPENDENCY_ADDED" && event.blockerStatus !== "done",
    hasNoUnfinishedBlockers: ({ event }) =>
      (event.type === "CLAIM_TASK" || event.type === "DEPENDENCY_REMOVED") &&
      event.unfinishedBlockersCount === 0,
    isAttemptsWithinBudget: ({ context }) =>
      context.attemptsUsed < context.budget.maxAttempts,
    willExhaustAttemptsOnExpiry: ({ context }) =>
      context.attemptsUsed + 1 >= context.budget.maxAttempts,
    isLeaseExpired: ({ context, event }) =>
      (event.type === "LEASE_EXPIRED" ||
        event.type === "CLAIM_TASK" ||
        event.type === "UPDATE_STATUS") &&
      (context.leaseExpiresAt === null || context.leaseExpiresAt <= event.nowMs),
    isActiveLeaseHolder: ({ context, event }) => {
      if (
        event.type !== "RENEW_LEASE" &&
        event.type !== "SAVE_CHECKPOINT" &&
        event.type !== "PAUSE_FOR_EXTERNAL" &&
        event.type !== "SUBMIT_FOR_REVIEW" &&
        event.type !== "REQUEST_HUMAN_APPROVAL" &&
        event.type !== "DECLARE_BLOCKER"
      ) {
        return false;
      }
      return (
        event.fencingToken !== undefined &&
        context.activeFencingToken === event.fencingToken &&
        context.leaseExpiresAt !== null &&
        context.leaseExpiresAt > event.nowMs &&
        context.activeLeaseActorId === event.actorId
      );
    },
    hasTrustBoundaryMatch: ({ context, event }) => {
      if (event.type !== "SUBMIT_FOR_REVIEW") {
        return false;
      }
      const globs = event.trustBoundaryGlobs ?? context.trustBoundaryGlobs;
      return matchesTrustBoundary(event.filesChanged, globs);
    },
    isTurnOrCostBudgetBreached: ({ context }) =>
      context.turnsUsed > context.budget.maxAgentTurns ||
      context.costUsdUsed > context.budget.maxCostUsd,
    isAnyBudgetBreached: ({ context }) => checkBudgetBreach(context, context.budget).breached,
    isBudgetWarning: ({ context }) => checkBudgetWarning(context, context.budget),
    isCommentVerdict: ({ event }) =>
      event.type === "RECORD_REVIEW_FINDING" && event.verdict === "comment",
    isAdvisoryOrErrorVerdict: ({ event }) =>
      event.type === "SUBMIT_REVIEW_VERDICT" &&
      (event.isAdvisory || event.verdict === "error"),
    isNotSameNonHumanBuilder: ({ context, event }) => {
      if (event.type !== "RECORD_REVIEW_FINDING" && event.type !== "SUBMIT_REVIEW_VERDICT") {
        return false;
      }
      return (
        event.actorRole === "human" ||
        (context.lastBuilderActorId !== event.actorId &&
          context.activeLeaseActorId !== event.actorId)
      );
    },
    isChangesRequestedFinding: ({ event }) =>
      event.type === "RECORD_REVIEW_FINDING" && event.verdict === "changes_requested",
    willExhaustFixRounds: ({ context }) =>
      context.fixRoundsUsed + 1 >= context.budget.maxFixRounds,
    isBlockVerdict: ({ event }) =>
      event.type === "SUBMIT_REVIEW_VERDICT" && event.verdict === "block",
    willExhaustFixRoundsForVerdict: ({ context, event }) => {
      if (event.type !== "SUBMIT_REVIEW_VERDICT") {
        return false;
      }
      const nextFixRounds =
        context.lastBlockedReviewSha === event.reviewedSha
          ? context.fixRoundsUsed
          : context.fixRoundsUsed + 1;
      return nextFixRounds >= context.budget.maxFixRounds;
    },
    isSameBlockedReviewSha: ({ context, event }) =>
      event.type === "SUBMIT_REVIEW_VERDICT" &&
      context.lastBlockedReviewSha !== null &&
      context.lastBlockedReviewSha === event.reviewedSha,
    isHumanActor: ({ event }) =>
      (event.type === "DECIDE_APPROVAL_GATE" || event.type === "RESET_QUARANTINE") &&
      event.actorRole === "human",
    isRejectedDecision: ({ event }) =>
      event.type === "DECIDE_APPROVAL_GATE" && event.decision === "rejected",
    isApprovedAndLastPendingGate: ({ event }) =>
      event.type === "DECIDE_APPROVAL_GATE" &&
      event.decision === "approved" &&
      event.remainingPendingGates === 0,
    isValidQuarantineReset: ({ context, event }) =>
      event.type === "RESET_QUARANTINE" &&
      computeQuarantineReset(context, event.budgetOverride).ok,
    isWebhookTarget: ({ context, event }, params: { status: WorkItemStatus }) =>
      event.type === "WEBHOOK_TRANSITION" &&
      resolveWebhookTargetStatus(context, event) === params.status,
    isUpdateTarget: ({ event }, params: { status: WorkItemStatus }) =>
      event.type === "UPDATE_STATUS" && event.toStatus === params.status,
  },
  actions: {
    // Non-empty assign keeps internal no-op transitions valid for snapshot.can(event) without side effects.
    noopInternal: assign<
      WorkItemMachineContext,
      WorkItemMachineEvent,
      undefined,
      WorkItemMachineEvent,
      never
    >({}),
    emitTurnCostQuarantine: emit<
      WorkItemMachineContext,
      WorkItemMachineEvent,
      undefined,
      WorkItemMachineEvent,
      WorkItemEmittedEvent
    >(({ context }) => {
      const reasons = getTurnCostBreachReasons(context);
      return {
        type: "QUARANTINED",
        reason: reasons.join("; "),
        reasons,
      };
    }),
  },
});

const claimLeaseActions = [
  workItemMachineSetup.assign({
    activeFencingToken: ({ context }) => context.activeFencingToken + 1,
    activeLeaseActorId: ({ event }) =>
      event.type === "CLAIM_TASK" ? event.actorId : null,
    leaseExpiresAt: ({ event }) =>
      event.type === "CLAIM_TASK" ? event.expiresMs : null,
  }),
  workItemMachineSetup.emit(({ context, event }) => ({
    type: "LEASE_CLAIMED" as const,
    actorId: event.type === "CLAIM_TASK" ? event.actorId : "",
    fencingToken: context.activeFencingToken,
    expiresMs: event.type === "CLAIM_TASK" ? event.expiresMs : 0,
  })),
  workItemMachineSetup.emit({ type: "RESCHEDULE_ALARM" as const }),
];

const applyWebhookAssign = workItemMachineSetup.assign({
  fixRoundsUsed: ({ context, event }) =>
    event.type === "WEBHOOK_TRANSITION" && event.incrementFixRound
      ? context.fixRoundsUsed + 1
      : context.fixRoundsUsed,
  lastTransitionReason: ({ event }) =>
    event.type === "WEBHOOK_TRANSITION" ? (event.reason ?? null) : null,
});

const applyUpdateAssign = workItemMachineSetup.assign({
  lastTransitionReason: ({ event }) =>
    event.type === "UPDATE_STATUS" ? (event.reason ?? null) : null,
});

interface WebhookRouteSpec {
  status: WorkItemStatus;
  target?: string;
  supersedeGates?: boolean;
  emitReady?: boolean;
  emitQuarantined?: boolean;
}

function buildWebhookRoutes(routes: WebhookRouteSpec[]) {
  return routes.map((route) => {
    const actions = workItemMachineSetup.enqueueActions(({ context, event, enqueue }) => {
      enqueue(applyWebhookAssign);
      if (event.type !== "WEBHOOK_TRANSITION") {
        return;
      }
      if (route.supersedeGates) {
        enqueue.emit({
          type: "SUPERSEDE_PENDING_GATES",
          reason: `Superseded by webhook transition to '${route.status}'`,
        });
      }
      if (route.emitReady) {
        enqueue.emit({
          type: "READY_NOTIFICATION",
          ...(event.reason !== undefined ? { reason: event.reason } : {}),
        });
      }
      if (route.emitQuarantined) {
        const nextFixRounds = event.incrementFixRound
          ? context.fixRoundsUsed + 1
          : context.fixRoundsUsed;
        const reason =
          event.reason ??
          (event.incrementFixRound
            ? `fix_rounds_used (${nextFixRounds}) reached max_fix_rounds`
            : "Quarantined by webhook transition");
        enqueue.emit({ type: "QUARANTINED", reason });
      }
    });

    if (route.target === undefined) {
      return {
        guard: { type: "isWebhookTarget" as const, params: { status: route.status } },
        actions,
      };
    }

    return {
      guard: { type: "isWebhookTarget" as const, params: { status: route.status } },
      target: route.target,
      actions,
    };
  });
}

interface UpdateRouteSpec {
  status: WorkItemStatus;
  target?: string;
  emitReady?: boolean;
  requireExpiredLease?: boolean;
}

function buildUpdateRoutes(routes: UpdateRouteSpec[]) {
  return routes.map((route) => {
    const statusGuard = { type: "isUpdateTarget" as const, params: { status: route.status } };
    const guard = route.requireExpiredLease
      ? and(["isLeaseExpired" as const, statusGuard])
      : statusGuard;

    const actions = workItemMachineSetup.enqueueActions(({ event, enqueue }) => {
      enqueue(applyUpdateAssign);
      if (route.emitReady && event.type === "UPDATE_STATUS") {
        enqueue.emit({
          type: "READY_NOTIFICATION",
          ...(event.reason !== undefined ? { reason: event.reason } : {}),
        });
      }
    });

    if (route.target === undefined) {
      return { guard, actions };
    }

    return {
      guard,
      target: route.target,
      actions,
    };
  });
}

export const workItemMachine = workItemMachineSetup.createMachine({
  id: "workItem",
  initial: "running",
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
        },
        CANCEL: {
          target: "#workItem.canceled",
          actions: workItemMachineSetup.assign({
            lastTransitionReason: ({ event }) => {
              assertEvent(event, "CANCEL");
              return event.reason ?? null;
            },
          }),
        },
        RECORD_REVIEW_FINDING: {
          guard: and(["isCommentVerdict", "isNotSameNonHumanBuilder"]),
          actions: "noopInternal",
        },
        SUBMIT_REVIEW_VERDICT: {
          guard: and(["isAdvisoryOrErrorVerdict", "isNotSameNonHumanBuilder"]),
          actions: "noopInternal",
        },
      },
      states: {
        lifecycle: {
          initial: "boot",
          states: {
            boot: {
              always: [
                { guard: ({ context }) => context.initialStatus === "backlog", target: "backlog" },
                { guard: ({ context }) => context.initialStatus === "blocked", target: "blocked" },
                { target: "ready" },
              ],
            },
            backlog: {
              tags: ["backlog"],
              meta: WORK_ITEM_STATUS_META.backlog,
              on: {
                DEPENDENCY_ADDED: {
                  guard: "isBlockerUnfinished",
                  target: "blocked",
                },
                WEBHOOK_TRANSITION: buildWebhookRoutes([
                  { status: "ready", target: "ready", emitReady: true },
                  { status: "blocked", target: "blocked" },
                  { status: "canceled", target: "#workItem.canceled" },
                  { status: "backlog" },
                ]),
                UPDATE_STATUS: buildUpdateRoutes([
                  { status: "ready", target: "ready", emitReady: true },
                  { status: "blocked", target: "blocked" },
                  { status: "canceled", target: "#workItem.canceled" },
                  { status: "backlog" },
                ]),
              },
            },
            ready: {
              tags: ["claimable"],
              meta: WORK_ITEM_STATUS_META.ready,
              on: {
                DEPENDENCY_ADDED: {
                  guard: "isBlockerUnfinished",
                  target: "blocked",
                },
                CLAIM_TASK: {
                  guard: and(["hasNoUnfinishedBlockers", "isAttemptsWithinBudget"]),
                  target: "active.leased",
                  actions: claimLeaseActions,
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
                  guard: "hasNoUnfinishedBlockers",
                  target: "ready",
                  actions: workItemMachineSetup.emit({ type: "READY_NOTIFICATION" }),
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
              exit: [
                workItemMachineSetup.assign({
                  activeLeaseActorId: null,
                  leaseExpiresAt: null,
                }),
                workItemMachineSetup.emit({ type: "RESCHEDULE_ALARM" }),
              ],
              always: {
                guard: "isTurnOrCostBudgetBreached",
                target: "quarantined",
                actions: "emitTurnCostQuarantine",
              },
              on: {
                RENEW_LEASE: {
                  guard: "isActiveLeaseHolder",
                  actions: [
                    workItemMachineSetup.assign({
                      leaseExpiresAt: ({ event }) => {
                        assertEvent(event, "RENEW_LEASE");
                        return event.expiresMs;
                      },
                    }),
                    workItemMachineSetup.emit(({ event }) => {
                      assertEvent(event, "RENEW_LEASE");
                      return {
                        type: "LEASE_RENEWED" as const,
                        actorId: event.actorId,
                        fencingToken: event.fencingToken,
                        expiresMs: event.expiresMs,
                      };
                    }),
                    workItemMachineSetup.emit({ type: "RESCHEDULE_ALARM" }),
                  ],
                },
                SAVE_CHECKPOINT: {
                  guard: "isActiveLeaseHolder",
                  target: ".in_progress",
                  actions: workItemMachineSetup.assign(({ context, event }) => {
                    assertEvent(event, "SAVE_CHECKPOINT");
                    return {
                      turnsUsed: context.turnsUsed + event.turnsUsedDelta,
                      costUsdUsed: roundMicroUsd(context.costUsdUsed + event.costUsdDelta),
                      lastBuilderActorId: event.actorId,
                    };
                  }),
                },
                PAUSE_FOR_EXTERNAL: {
                  guard: "isActiveLeaseHolder",
                  target: "#workItem.running.lifecycle.awaiting_external",
                  actions: workItemMachineSetup.assign(({ event }) => {
                    assertEvent(event, "PAUSE_FOR_EXTERNAL");
                    return {
                      lastBuilderActorId: event.actorId,
                      externalWait: event.externalWait,
                    };
                  }),
                },
                SUBMIT_FOR_REVIEW: [
                  {
                    guard: and(["isActiveLeaseHolder", "hasTrustBoundaryMatch"]),
                    target: "#workItem.running.lifecycle.review.awaiting_human_approval",
                    actions: workItemMachineSetup.assign({
                      lastBuilderActorId: ({ event }) => {
                        assertEvent(event, "SUBMIT_FOR_REVIEW");
                        return event.actorId;
                      },
                    }),
                  },
                  {
                    guard: "isActiveLeaseHolder",
                    target: "#workItem.running.lifecycle.review.in_review",
                    actions: workItemMachineSetup.assign({
                      lastBuilderActorId: ({ event }) => {
                        assertEvent(event, "SUBMIT_FOR_REVIEW");
                        return event.actorId;
                      },
                    }),
                  },
                ],
                REQUEST_HUMAN_APPROVAL: {
                  guard: "isActiveLeaseHolder",
                  target: "#workItem.running.lifecycle.review.awaiting_human_approval",
                },
                DECLARE_BLOCKER: {
                  guard: "isActiveLeaseHolder",
                  target: "blocked",
                  actions: workItemMachineSetup.assign({
                    lastTransitionReason: ({ event }) => {
                      assertEvent(event, "DECLARE_BLOCKER");
                      return event.reason ?? null;
                    },
                  }),
                },
                LEASE_EXPIRED: [
                  {
                    guard: and(["isLeaseExpired", "willExhaustAttemptsOnExpiry"]),
                    target: "quarantined",
                    actions: [
                      workItemMachineSetup.assign({
                        attemptsUsed: ({ context }) => context.attemptsUsed + 1,
                      }),
                      workItemMachineSetup.emit(({ context }) => ({
                        type: "LEASE_EXPIRED_EFFECT" as const,
                        fencingToken: context.activeFencingToken,
                        toStatus: "quarantined" as const,
                        attemptsUsed: context.attemptsUsed,
                      })),
                      workItemMachineSetup.emit(({ context }) => ({
                        type: "QUARANTINED" as const,
                        reason: `Lease expired and attempts_used (${context.attemptsUsed}) reached max_attempts`,
                      })),
                    ],
                  },
                  {
                    guard: "isLeaseExpired",
                    target: "ready",
                    actions: [
                      workItemMachineSetup.assign({
                        attemptsUsed: ({ context }) => context.attemptsUsed + 1,
                      }),
                      workItemMachineSetup.emit(({ context }) => ({
                        type: "LEASE_EXPIRED_EFFECT" as const,
                        fencingToken: context.activeFencingToken,
                        toStatus: "ready" as const,
                        attemptsUsed: context.attemptsUsed,
                      })),
                      workItemMachineSetup.emit({ type: "READY_NOTIFICATION" }),
                    ],
                  },
                ],
                CLAIM_TASK: [
                  {
                    guard: and([
                      "isLeaseExpired",
                      "hasNoUnfinishedBlockers",
                      "willExhaustAttemptsOnExpiry",
                    ]),
                    target: "quarantined",
                    actions: [
                      workItemMachineSetup.assign({
                        attemptsUsed: ({ context }) => context.attemptsUsed + 1,
                      }),
                      workItemMachineSetup.emit(({ context }) => ({
                        type: "LEASE_EXPIRED_EFFECT" as const,
                        fencingToken: context.activeFencingToken,
                        toStatus: "quarantined" as const,
                        attemptsUsed: context.attemptsUsed,
                      })),
                      workItemMachineSetup.emit(({ context }) => ({
                        type: "QUARANTINED" as const,
                        reason: `Lease expired and attempts_used (${context.attemptsUsed}) reached max_attempts`,
                      })),
                    ],
                  },
                  {
                    guard: and([
                      "isLeaseExpired",
                      "hasNoUnfinishedBlockers",
                      not("willExhaustAttemptsOnExpiry"),
                    ]),
                    target: "#workItem.running.lifecycle.active.leased",
                    actions: [
                      workItemMachineSetup.assign({
                        attemptsUsed: ({ context }) => context.attemptsUsed + 1,
                      }),
                      workItemMachineSetup.emit(({ context }) => ({
                        type: "LEASE_EXPIRED_EFFECT" as const,
                        fencingToken: context.activeFencingToken,
                        toStatus: "ready" as const,
                        attemptsUsed: context.attemptsUsed,
                      })),
                      ...claimLeaseActions,
                    ],
                  },
                ],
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
              tags: ["needsHumanAttention"],
              meta: WORK_ITEM_STATUS_META.awaiting_external,
              exit: workItemMachineSetup.assign({ externalWait: null }),
              on: {
                RESUME_FROM_EXTERNAL: {
                  target: "ready",
                  actions: [
                    workItemMachineSetup.assign({
                      lastTransitionReason: ({ event }) => {
                        assertEvent(event, "RESUME_FROM_EXTERNAL");
                        return event.reason ?? null;
                      },
                    }),
                    workItemMachineSetup.emit(({ event }) => {
                      assertEvent(event, "RESUME_FROM_EXTERNAL");
                      return {
                        type: "READY_NOTIFICATION" as const,
                        ...(event.reason !== undefined ? { reason: event.reason } : {}),
                      };
                    }),
                  ],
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
                RECORD_REVIEW_FINDING: [
                  {
                    guard: and([
                      "isNotSameNonHumanBuilder",
                      "isChangesRequestedFinding",
                      "willExhaustFixRounds",
                    ]),
                    target: "#workItem.running.lifecycle.quarantined",
                    actions: workItemMachineSetup.enqueueActions(
                      ({ context, check, enqueue }) => {
                        const nextFixRounds = context.fixRoundsUsed + 1;
                        enqueue.assign({ fixRoundsUsed: nextFixRounds });
                        if (check(stateIn(AWAITING_APPROVAL_STATE_VALUE))) {
                          enqueue.emit({
                            type: "SUPERSEDE_PENDING_GATES",
                            reason: "Superseded by review verdict 'quarantined'",
                          });
                        }
                        enqueue.emit({
                          type: "QUARANTINED",
                          reason: `fix_rounds_used (${nextFixRounds}) reached max_fix_rounds`,
                        });
                      }
                    ),
                  },
                  {
                    guard: and(["isNotSameNonHumanBuilder", "isChangesRequestedFinding"]),
                    target: "#workItem.running.lifecycle.changes_requested",
                    actions: workItemMachineSetup.enqueueActions(
                      ({ context, check, enqueue }) => {
                        enqueue.assign({ fixRoundsUsed: context.fixRoundsUsed + 1 });
                        if (check(stateIn(AWAITING_APPROVAL_STATE_VALUE))) {
                          enqueue.emit({
                            type: "SUPERSEDE_PENDING_GATES",
                            reason: "Superseded by review verdict 'changes_requested'",
                          });
                        }
                      }
                    ),
                  },
                  {
                    guard: "isNotSameNonHumanBuilder",
                    actions: "noopInternal",
                  },
                ],
                SUBMIT_REVIEW_VERDICT: [
                  {
                    guard: and([
                      not("isAdvisoryOrErrorVerdict"),
                      "isNotSameNonHumanBuilder",
                      "isBlockVerdict",
                      "willExhaustFixRoundsForVerdict",
                    ]),
                    target: "#workItem.running.lifecycle.quarantined",
                    actions: workItemMachineSetup.enqueueActions(
                      ({ context, event, check, enqueue }) => {
                        if (event.type !== "SUBMIT_REVIEW_VERDICT") {
                          return;
                        }
                        const nextFixRounds =
                          context.lastBlockedReviewSha === event.reviewedSha
                            ? context.fixRoundsUsed
                            : context.fixRoundsUsed + 1;
                        enqueue.assign({
                          fixRoundsUsed: nextFixRounds,
                          lastBlockedReviewSha: event.reviewedSha,
                        });
                        if (check(stateIn(AWAITING_APPROVAL_STATE_VALUE))) {
                          enqueue.emit({
                            type: "SUPERSEDE_PENDING_GATES",
                            reason: "Superseded by review verdict 'quarantined'",
                          });
                        }
                        enqueue.emit({
                          type: "QUARANTINED",
                          reason: `fix_rounds_used (${nextFixRounds}) reached max_fix_rounds`,
                        });
                      }
                    ),
                  },
                  {
                    guard: and([
                      not("isAdvisoryOrErrorVerdict"),
                      "isNotSameNonHumanBuilder",
                      "isBlockVerdict",
                    ]),
                    target: "#workItem.running.lifecycle.changes_requested",
                    actions: workItemMachineSetup.enqueueActions(
                      ({ context, event, check, enqueue }) => {
                        if (event.type !== "SUBMIT_REVIEW_VERDICT") {
                          return;
                        }
                        const nextFixRounds =
                          context.lastBlockedReviewSha === event.reviewedSha
                            ? context.fixRoundsUsed
                            : context.fixRoundsUsed + 1;
                        enqueue.assign({
                          fixRoundsUsed: nextFixRounds,
                          lastBlockedReviewSha: event.reviewedSha,
                        });
                        if (check(stateIn(AWAITING_APPROVAL_STATE_VALUE))) {
                          enqueue.emit({
                            type: "SUPERSEDE_PENDING_GATES",
                            reason: "Superseded by review verdict 'changes_requested'",
                          });
                        }
                      }
                    ),
                  },
                  {
                    guard: and([not("isAdvisoryOrErrorVerdict"), "isNotSameNonHumanBuilder"]),
                    actions: "noopInternal",
                  },
                ],
              },
              states: {
                in_review: {
                  meta: WORK_ITEM_STATUS_META.in_review,
                  on: {
                    REQUEST_HUMAN_APPROVAL: {
                      target: "awaiting_human_approval",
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
                      { status: "done", target: "#workItem.done" },
                      {
                        status: "changes_requested",
                        target: "#workItem.running.lifecycle.changes_requested",
                      },
                      { status: "awaiting_human_approval", target: "awaiting_human_approval" },
                      { status: "quarantined", target: "#workItem.running.lifecycle.quarantined" },
                      { status: "canceled", target: "#workItem.canceled" },
                      { status: "in_review" },
                    ]),
                  },
                },
                awaiting_human_approval: {
                  tags: ["needsHumanAttention"],
                  meta: WORK_ITEM_STATUS_META.awaiting_human_approval,
                  on: {
                    DECIDE_APPROVAL_GATE: [
                      {
                        guard: and(["isHumanActor", "isRejectedDecision"]),
                        target: "#workItem.running.lifecycle.changes_requested",
                      },
                      {
                        guard: and(["isHumanActor", "isApprovedAndLastPendingGate"]),
                        target: "in_review",
                      },
                      {
                        guard: "isHumanActor",
                        actions: "noopInternal",
                      },
                    ],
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
                      { status: "in_review", target: "in_review" },
                      {
                        status: "changes_requested",
                        target: "#workItem.running.lifecycle.changes_requested",
                      },
                      { status: "ready", target: "#workItem.running.lifecycle.ready", emitReady: true },
                      { status: "done", target: "#workItem.done" },
                      { status: "quarantined", target: "#workItem.running.lifecycle.quarantined" },
                      { status: "canceled", target: "#workItem.canceled" },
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
                  guard: and(["hasNoUnfinishedBlockers", "isAttemptsWithinBudget"]),
                  target: "active.leased",
                  actions: claimLeaseActions,
                },
                SUBMIT_REVIEW_VERDICT: [
                  {
                    guard: and([
                      not("isAdvisoryOrErrorVerdict"),
                      "isNotSameNonHumanBuilder",
                      "isSameBlockedReviewSha",
                      "isBlockVerdict",
                      "willExhaustFixRoundsForVerdict",
                    ]),
                    target: "quarantined",
                    actions: workItemMachineSetup.emit(({ context }) => ({
                      type: "QUARANTINED" as const,
                      reason: `fix_rounds_used (${context.fixRoundsUsed}) reached max_fix_rounds`,
                    })),
                  },
                  {
                    guard: and([
                      not("isAdvisoryOrErrorVerdict"),
                      "isNotSameNonHumanBuilder",
                      "isSameBlockedReviewSha",
                    ]),
                    actions: "noopInternal",
                  },
                ],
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
                  guard: and(["isHumanActor", "isValidQuarantineReset"]),
                  target: "ready",
                  actions: [
                    workItemMachineSetup.assign(({ context, event }) => {
                      assertEvent(event, "RESET_QUARANTINE");
                      const reset = computeQuarantineReset(context, event.budgetOverride);
                      if (!reset.ok) {
                        return {};
                      }
                      return {
                        budget: reset.budget,
                        attemptsUsed: reset.attemptsUsed,
                        fixRoundsUsed: reset.fixRoundsUsed,
                        turnsUsed: reset.turnsUsed,
                        costUsdUsed: reset.costUsdUsed,
                        lastBlockedReviewSha: null,
                      };
                    }),
                    workItemMachineSetup.emit({
                      type: "SUPERSEDE_PENDING_GATES",
                      reason: "Superseded by quarantine reset",
                    }),
                    workItemMachineSetup.emit({ type: "READY_NOTIFICATION" }),
                  ],
                },
                WEBHOOK_TRANSITION: buildWebhookRoutes([
                  { status: "ready", target: "ready", emitReady: true },
                  { status: "backlog", target: "backlog" },
                  { status: "canceled", target: "#workItem.canceled" },
                  { status: "quarantined" },
                ]),
                UPDATE_STATUS: buildUpdateRoutes([
                  { status: "ready", target: "ready", emitReady: true },
                  { status: "backlog", target: "backlog" },
                  { status: "canceled", target: "#workItem.canceled" },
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
              always: [
                { guard: "isAnyBudgetBreached", target: "breached" },
                { guard: "isBudgetWarning", target: "warning" },
              ],
            },
            warning: {
              tags: ["budgetWarning"],
              always: [
                { guard: "isAnyBudgetBreached", target: "breached" },
                { guard: not("isBudgetWarning"), target: "within_budget" },
              ],
            },
            breached: {
              tags: ["budgetBreached"],
              always: [
                {
                  guard: and([not("isAnyBudgetBreached"), "isBudgetWarning"]),
                  target: "warning",
                },
                { guard: not("isAnyBudgetBreached"), target: "within_budget" },
              ],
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

/** Projects the 12-value work item domain status from a machine snapshot. */
export function getWorkItemStatus(snapshot: WorkItemSnapshot): WorkItemStatus {
  if (snapshot.matches("done")) return "done";
  if (snapshot.matches("canceled")) return "canceled";
  if (snapshot.matches({ running: { lifecycle: "backlog" } })) return "backlog";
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
  budget: WorkItemBudget
): WorkItemSnapshot["value"] {
  if (status === "done") return "done";
  if (status === "canceled") return "canceled";

  const budgetHealth = checkBudgetBreach(counters, budget).breached
    ? "breached"
    : checkBudgetWarning(counters, budget)
      ? "warning"
      : "within_budget";

  switch (status) {
    case "leased":
      return { running: { lifecycle: { active: "leased" }, budgetHealth } };
    case "in_progress":
      return { running: { lifecycle: { active: "in_progress" }, budgetHealth } };
    case "in_review":
      return { running: { lifecycle: { review: "in_review" }, budgetHealth } };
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
  const value = statusToStateValue(data.status, counters, data.budget);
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
    leaseExpiresAt: parseLeaseExpiresAtMs(data.leaseExpiresAt),
    lastBuilderActorId: data.lastBuilderActorId ?? null,
    lastBlockedReviewSha: data.lastBlockedReviewSha ?? null,
    externalWait: data.externalWait ?? null,
    trustBoundaryGlobs: data.trustBoundaryGlobs ?? [],
    initialStatus:
      data.status === "backlog" || data.status === "blocked"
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
  const syncedValue = statusToStateValue(status, reconciledContext, reconciledContext.budget);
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

    case "SAVE_CHECKPOINT":
      if (status !== "leased" && status !== "in_progress") {
        return {
          code: "INVALID_TRANSITION",
          message: `Cannot save checkpoint when work item is '${status}'`,
        };
      }
      return explainLeaseFailure(ctx, event.actorId, event.fencingToken, event.nowMs);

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
      if (status !== "leased" && status !== "in_progress" && status !== "in_review") {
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

    case "LEASE_EXPIRED":
      if (status !== "leased" && status !== "in_progress") {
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

    case "UPDATE_STATUS":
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

    case "WEBHOOK_TRANSITION": {
      const targetStatus = resolveWebhookTargetStatus(ctx, event);
      return {
        code: "INVALID_TRANSITION",
        message: `Transition from '${status}' to '${targetStatus}' is not allowed`,
      };
    }
  }
}

const EVENT_LABELS: Record<WorkItemMachineEvent["type"], string> = {
  DEPENDENCY_ADDED: "Add Blocker Dependency",
  DEPENDENCY_REMOVED: "Remove Blocker Dependency",
  CLAIM_TASK: "Claim Task",
  RENEW_LEASE: "Renew Lease",
  SAVE_CHECKPOINT: "Save Checkpoint",
  PAUSE_FOR_EXTERNAL: "Pause for External Wait",
  RESUME_FROM_EXTERNAL: "Resume from External Wait",
  SUBMIT_FOR_REVIEW: "Submit for Review",
  RECORD_REVIEW_FINDING: "Record Review Finding",
  SUBMIT_REVIEW_VERDICT: "Submit Review Verdict",
  REQUEST_HUMAN_APPROVAL: "Request Human Approval",
  DECIDE_APPROVAL_GATE: "Decide Approval Gate",
  DECLARE_BLOCKER: "Declare Blocker",
  LEASE_EXPIRED: "Expire Lease",
  RESET_QUARANTINE: "Reset Quarantine",
  MARK_MERGED: "Mark Merged",
  CANCEL: "Cancel Work Item",
  UPDATE_STATUS: "Update Status",
  WEBHOOK_TRANSITION: "Webhook Transition",
};

function targetKeyToStatus(key: string): WorkItemStatus | null {
  switch (key) {
    case "backlog":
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
    case "SAVE_CHECKPOINT":
      return {
        type: "SAVE_CHECKPOINT",
        actorId,
        fencingToken: ctx.activeFencingToken,
        turnsUsedDelta: 0,
        costUsdDelta: 0,
        nowMs,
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
        fencingToken: ctx.activeFencingToken,
        nowMs,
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
  nowMs: number = Date.now()
): WorkItemStatus[] {
  return ALL_WORK_ITEM_STATUSES.filter((status) =>
    snapshot.can({ type: "UPDATE_STATUS", toStatus: status, nowMs })
  );
}
