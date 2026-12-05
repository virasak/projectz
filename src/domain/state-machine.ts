import type { WorkItemBudget, WorkItemStatus } from "./types";

export const ALLOWED_TRANSITIONS: Record<WorkItemStatus, readonly WorkItemStatus[]> = {
  backlog: ["ready", "blocked", "canceled"],
  ready: ["leased", "blocked", "quarantined", "canceled", "backlog"],
  leased: [
    "in_progress",
    "awaiting_external",
    "in_review",
    "awaiting_human_approval",
    "ready",
    "blocked",
    "quarantined",
    "canceled",
  ],
  in_progress: [
    "awaiting_external",
    "in_review",
    "awaiting_human_approval",
    "blocked",
    "ready",
    "quarantined",
    "canceled",
  ],
  awaiting_external: [
    "ready",
    "leased",
    "in_review",
    "blocked",
    "quarantined",
    "canceled",
  ],
  in_review: [
    "done",
    "changes_requested",
    "awaiting_human_approval",
    "quarantined",
    "canceled",
  ],
  changes_requested: ["leased", "ready", "blocked", "quarantined", "canceled"],
  awaiting_human_approval: [
    "in_review",
    "changes_requested",
    "ready",
    "done",
    "quarantined",
    "canceled",
  ],
  blocked: ["ready", "backlog", "canceled"],
  quarantined: ["ready", "backlog", "canceled"],
  done: [],
  canceled: [],
};

/** Checks whether a direct state transition from `from` to `to` is permitted. */
export function canTransition(from: WorkItemStatus, to: WorkItemStatus): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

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
