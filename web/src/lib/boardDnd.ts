import {
  createSnapshotFromWorkItem,
  getWorkItemCapabilities,
  isSpecComplete,
  toActiveReviewLeaseContext,
} from "../../../src/domain/state-machine";
import type { WorkItemRecord, WorkItemStatus } from "../api";

export interface KanbanColumnDef {
  id: string;
  title: string;
  statuses: readonly WorkItemStatus[];
}

export const KANBAN_COLUMNS: readonly KanbanColumnDef[] = [
  {
    id: "backlog-blocked",
    title: "Backlog / Blocked",
    statuses: ["backlog", "blocked"],
  },
  {
    id: "specifying",
    title: "Specifying",
    statuses: ["specifying"],
  },
  {
    id: "ready",
    title: "Ready",
    statuses: ["ready", "changes_requested"],
  },
  {
    id: "active",
    title: "Active / Waiting",
    statuses: ["leased", "in_progress", "awaiting_external"],
  },
  {
    id: "review",
    title: "In Review",
    statuses: ["in_review"],
  },
  {
    id: "approval",
    title: "Awaiting Approval",
    statuses: ["awaiting_human_approval", "awaiting_spec_approval"],
  },
  {
    id: "terminal",
    title: "Quarantined / Done",
    statuses: ["quarantined", "done", "canceled"],
  },
];

export type ColumnDropMode = "idle" | "invalid" | "single" | "multi";

export { isTerminalWorkItemStatus } from "../../../src/domain/state-machine";

/** Derives valid non-self UPDATE_STATUS target statuses from the shared XState machine. */
export function getCardAllowedTargets(
  item: WorkItemRecord,
  trustBoundaryGlobs: readonly string[],
  nowMs: number
): WorkItemStatus[] {
  const snapshot = createSnapshotFromWorkItem({
    workItemId: item.id,
    projectId: item.projectId,
    itemKey: item.itemKey,
    type: item.type,
    status: item.status,
    budget: item.budget,
    attemptsUsed: item.attemptsUsed,
    fixRoundsUsed: item.fixRoundsUsed,
    turnsUsed: item.turnsUsed,
    costUsdUsed: item.costUsdUsed,
    activeLeaseActorId: item.activeLeaseActorId,
    activeFencingToken: item.activeFencingToken,
    leaseExpiresAt: item.leaseExpiresAt,
    activeReviewLeases: toActiveReviewLeaseContext(item.reviewLeases),
    nowMs,
    externalWait: item.externalWait,
    trustBoundaryGlobs: [...trustBoundaryGlobs],
  });
  return getWorkItemCapabilities(snapshot, { nowMs, specComplete: isSpecComplete(item) }).statusTargets;
}

/** Returns true when the actor has tasks:write scope and at least one transition is allowed. */
export function canDragWorkItem(
  item: WorkItemRecord,
  canWriteTasks: boolean,
  trustBoundaryGlobs: readonly string[],
  nowMs: number
): boolean {
  return canWriteTasks && getCardAllowedTargets(item, trustBoundaryGlobs, nowMs).length > 0;
}

/** Filters a column's statuses down to those valid for the dragged card, preserving column order. */
export function getColumnDropTargets(
  column: KanbanColumnDef,
  allowedTargets: readonly WorkItemStatus[]
): WorkItemStatus[] {
  return column.statuses.filter((status) => allowedTargets.includes(status));
}

/** Resolves the column drop interaction state during or outside a drag gesture. */
export function resolveColumnDropMode(
  isDragging: boolean,
  columnTargets: readonly WorkItemStatus[]
): ColumnDropMode {
  if (!isDragging) {
    return "idle";
  }
  if (columnTargets.length === 0) {
    return "invalid";
  }
  if (columnTargets.length === 1) {
    return "single";
  }
  return "multi";
}
