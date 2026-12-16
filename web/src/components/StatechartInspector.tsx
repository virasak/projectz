import { CheckCircle2, Lock } from "lucide-react";
import {
  createSnapshotFromWorkItem,
  getAvailableEventSummaries,
  getBudgetHealth,
  getStatePath,
  getWorkItemStateMeta,
  type BudgetHealthStatus,
} from "../../../src/domain/state-machine";
import type { WorkItemDetail } from "../api";
import { PILL_BASE, PILL_LANE, PILL_NEUTRAL, StatusBadge } from "./StatusBadge";
import { cx } from "./ui/classes";

interface StatechartInspectorProps {
  detail: WorkItemDetail;
}

const BUDGET_HEALTH_LABELS: Record<BudgetHealthStatus, string> = {
  within_budget: "Within Budget",
  warning: "Budget Warning",
  breached: "Budget Breached",
  final: "Terminal",
};

const BUDGET_HEALTH_CLASSES: Record<BudgetHealthStatus, string> = {
  within_budget: "bg-status-done-bg text-status-done-fg",
  warning: "bg-status-approval-bg text-status-approval-fg",
  breached: "bg-status-quarantine-bg text-status-quarantine-fg",
  final: "bg-status-muted-bg text-status-muted-fg",
};

export function StatechartInspector({ detail }: StatechartInspectorProps) {
  const item = detail.workItem;
  const unfinishedBlockersCount = detail.blockers.filter((b) => b.status !== "done").length;
  const pendingGatesCount = detail.approvalGates.filter((g) => g.status === "pending").length;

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
    externalWait: item.externalWait,
    trustBoundaryGlobs: detail.project.trustBoundaryGlobs,
  });

  const { lifecyclePath } = getStatePath(snapshot);
  const budgetHealth = getBudgetHealth(snapshot);
  const meta = getWorkItemStateMeta(snapshot);
  const tags = Array.from(snapshot.tags);
  const summaries = getAvailableEventSummaries(snapshot, {
    unfinishedBlockersCount,
    pendingGatesCount,
  });

  return (
    <section className="flex flex-col gap-3 rounded-lg border border-border-subtle bg-surface p-4">
      <h2 className="m-0 text-sm font-semibold text-text-primary">Statechart Inspector</h2>

      <div className="grid grid-cols-1 gap-3">
        <div className="flex min-w-0 flex-col gap-2 rounded-md border border-border-subtle bg-canvas p-3">
          <div className="text-xs font-medium text-text-muted">Active State Path</div>
          <div className="flex flex-wrap items-center gap-1.5">
            <code className={cx(PILL_NEUTRAL, "max-w-full break-all font-mono")}>
              {lifecyclePath}
            </code>
            <span
              className={cx(PILL_BASE, BUDGET_HEALTH_CLASSES[budgetHealth])}
              data-health={budgetHealth}
            >
              {BUDGET_HEALTH_LABELS[budgetHealth]}
            </span>
          </div>
          <p className="m-0 text-xs leading-relaxed text-text-secondary">{meta.description}</p>
        </div>

        <div className="flex min-w-0 flex-col gap-2 rounded-md border border-border-subtle bg-canvas p-3">
          <div className="text-xs font-medium text-text-muted">Active Tags</div>
          {tags.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {tags.map((tag) => (
                <span key={tag} className={cx(PILL_LANE, "font-mono")}>
                  {tag}
                </span>
              ))}
            </div>
          ) : (
            <p className="m-0 text-xs text-text-muted">No active tags</p>
          )}
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <div className="text-xs font-medium text-text-muted">
          Next Transitions ({summaries.length})
        </div>
        {summaries.length === 0 ? (
          <p className="m-0 text-xs text-text-muted">
            Terminal state — no further transitions available.
          </p>
        ) : (
          <ul className="m-0 flex list-none flex-col gap-2 p-0">
            {summaries.map((summary) => (
              <li
                key={summary.eventType}
                className={cx(
                  "flex flex-col gap-1.5 rounded-md border p-2.5 text-xs transition-colors",
                  summary.enabled
                    ? "border-border-subtle bg-canvas"
                    : "border-border-subtle/70 bg-surface-muted/40 opacity-85"
                )}
                data-enabled={String(summary.enabled)}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <strong className="font-semibold text-text-primary">{summary.label}</strong>
                    <code className={cx(PILL_NEUTRAL, "font-mono text-[11px]")}>
                      {summary.eventType}
                    </code>
                  </div>
                  <span
                    className={cx(
                      PILL_BASE,
                      "text-[11px]",
                      summary.enabled
                        ? "bg-status-done-bg text-status-done-fg"
                        : "bg-status-muted-bg text-status-muted-fg"
                    )}
                    data-enabled={String(summary.enabled)}
                  >
                    {summary.enabled ? (
                      <CheckCircle2 className="size-3" aria-hidden="true" />
                    ) : (
                      <Lock className="size-3" aria-hidden="true" />
                    )}
                    {summary.enabled ? "Enabled" : "Guarded"}
                  </span>
                </div>

                {summary.targetStatuses.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] text-text-muted">Targets:</span>
                    {summary.targetStatuses.map((target) => (
                      <StatusBadge key={target} status={target} />
                    ))}
                  </div>
                ) : null}

                {!summary.enabled && summary.reason ? (
                  <div className="text-xs text-text-secondary">{summary.reason}</div>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
