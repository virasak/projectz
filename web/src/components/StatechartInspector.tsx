import {
  createSnapshotFromWorkItem,
  getAvailableEventSummaries,
  getBudgetHealth,
  getStatePath,
  getWorkItemStateMeta,
  type BudgetHealthStatus,
} from "../../../src/domain/state-machine";
import type { WorkItemDetail } from "../api";
import { StatusBadge } from "./StatusBadge";

interface StatechartInspectorProps {
  detail: WorkItemDetail;
}

const BUDGET_HEALTH_LABELS: Record<BudgetHealthStatus, string> = {
  within_budget: "Within Budget",
  warning: "Budget Warning",
  breached: "Budget Breached",
  final: "Terminal",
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
    <section className="dialog-section statechart-inspector">
      <h2>Statechart Inspector</h2>

      <div className="statechart-grid">
        <div className="statechart-card">
          <div className="field-hint">Active State Path</div>
          <div className="inbox-meta">
            <code className="pill pill-neutral mono">{lifecyclePath}</code>
            <span className="pill statechart-health" data-health={budgetHealth}>
              {BUDGET_HEALTH_LABELS[budgetHealth]}
            </span>
          </div>
          <p className="statechart-description">{meta.description}</p>
        </div>

        <div className="statechart-card">
          <div className="field-hint">Active Tags</div>
          {tags.length > 0 ? (
            <div className="work-card-badges">
              {tags.map((tag) => (
                <span key={tag} className="pill pill-lane mono">
                  {tag}
                </span>
              ))}
            </div>
          ) : (
            <p className="field-hint">No active tags</p>
          )}
        </div>
      </div>

      <div className="statechart-transitions-wrap">
        <div className="field-hint">Next Transitions ({summaries.length})</div>
        {summaries.length === 0 ? (
          <p className="field-hint">Terminal state — no further transitions available.</p>
        ) : (
          <ul className="statechart-transitions">
            {summaries.map((summary) => (
              <li
                key={summary.eventType}
                className="statechart-transition-item"
                data-enabled={String(summary.enabled)}
              >
                <div className="statechart-transition-head">
                  <div className="work-card-badges">
                    <strong>{summary.label}</strong>
                    <code className="pill pill-neutral mono">{summary.eventType}</code>
                  </div>
                  <span
                    className="pill statechart-gate"
                    data-enabled={String(summary.enabled)}
                  >
                    {summary.enabled ? "Enabled" : "Guarded"}
                  </span>
                </div>

                {summary.targetStatuses.length > 0 ? (
                  <div className="statechart-targets">
                    <span className="field-hint">Targets:</span>
                    {summary.targetStatuses.map((target) => (
                      <StatusBadge key={target} status={target} />
                    ))}
                  </div>
                ) : null}

                {!summary.enabled && summary.reason ? (
                  <div className="statechart-reason">{summary.reason}</div>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
