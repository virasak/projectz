import { useId } from "react";
import type { ActorRole, ProjectTelemetry, WorkItemRecord } from "../api";
import { BudgetMeter, StatusBadge } from "../components/StatusBadge";

interface TelemetryViewProps {
  telemetry: ProjectTelemetry;
  fallbackItems: readonly WorkItemRecord[];
  onSelectWorkItem: (id: string) => void;
}

const ROLE_LABELS: Record<ActorRole, string> = {
  builder_agent: "Builder Agent",
  reviewer_agent: "Reviewer Agent",
  triage_agent: "Triage Agent",
  human: "Human",
  system: "System",
};

export function TelemetryView({
  telemetry,
  fallbackItems,
  onSelectWorkItem,
}: TelemetryViewProps) {
  const headingId = useId();
  const rolesCaptionId = useId();
  const budgetCaptionId = useId();

  const items = telemetry.items ?? fallbackItems;
  const doneCount = telemetry.countsByStatus.done;
  const quarantinedCount = telemetry.countsByStatus.quarantined;
  const canceledCount = telemetry.countsByStatus.canceled;
  const settledCount = doneCount + quarantinedCount + canceledCount;

  const passRate =
    settledCount > 0 ? `${((doneCount / settledCount) * 100).toFixed(1)}%` : "N/A";
  const avgFixRounds =
    telemetry.totalWorkItems > 0
      ? (telemetry.totals.fixRoundsUsed / telemetry.totalWorkItems).toFixed(2)
      : "0.00";
  const quarantineRate =
    telemetry.totalWorkItems > 0
      ? `${((quarantinedCount / telemetry.totalWorkItems) * 100).toFixed(1)}%`
      : "0.0%";

  const roleRows = telemetry.actorRoleBreakdown ?? [];

  return (
    <section aria-labelledby={headingId}>
      <div className="page-header">
        <div>
          <h1 id={headingId}>Agent Telemetry &amp; Budget Dashboard</h1>
          <p className="page-subtitle">
            {telemetry.totalWorkItems} total work items · {telemetry.activeLeases} active
            lease(s) · {telemetry.pendingApprovals} pending gate(s) ·{" "}
            {telemetry.openPullRequests} open PR(s)
          </p>
        </div>
      </div>

      <div className="kpi-grid">
        <div className="kpi-card">
          <div className="kpi-label">Pass Rate</div>
          <div className="kpi-value tabular">{passRate}</div>
          <div className="kpi-sub">
            {doneCount} done · {quarantinedCount} quarantined
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">Avg Fix Rounds</div>
          <div className="kpi-value tabular">{avgFixRounds}</div>
          <div className="kpi-sub">
            {telemetry.totals.fixRoundsUsed} total fix round(s)
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">Quarantine Rate</div>
          <div className="kpi-value tabular">{quarantineRate}</div>
          <div className="kpi-sub">
            {quarantinedCount} of {telemetry.totalWorkItems} work item(s)
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">Total Spend &amp; Turns</div>
          <div className="kpi-value tabular">
            ${telemetry.totals.costUsdUsed.toFixed(2)}
          </div>
          <div className="kpi-sub tabular">
            {telemetry.totals.turnsUsed} turns · {telemetry.totals.attemptsUsed} lease
            attempt(s)
          </div>
        </div>
      </div>

      <div className="telemetry-stack">
        <div
          tabIndex={0}
          role="region"
          aria-labelledby={rolesCaptionId}
          className="table-wrapper"
        >
          <table className="roles-table">
            <caption id={rolesCaptionId}>Actor Role Breakdown</caption>
            <thead>
              <tr>
                <th scope="col">Role</th>
                <th scope="col">Actors</th>
                <th scope="col">Active Leases</th>
                <th scope="col">Checkpoints</th>
                <th scope="col">Turns Used</th>
                <th scope="col">Spend USD</th>
                <th scope="col">Review Findings</th>
                <th scope="col">Approvals Decided</th>
              </tr>
            </thead>
            <tbody>
              {roleRows.map((row) => (
                <tr key={row.role}>
                  <th scope="row">{ROLE_LABELS[row.role]}</th>
                  <td className="mono tabular">{row.actorCount}</td>
                  <td className="mono tabular">{row.activeLeases}</td>
                  <td className="mono tabular">{row.checkpointsCount}</td>
                  <td className="mono tabular">{row.turnsUsed}</td>
                  <td className="mono tabular">${row.costUsdUsed.toFixed(2)}</td>
                  <td className="mono tabular">{row.reviewFindingsCount}</td>
                  <td className="mono tabular">{row.approvalsDecidedCount}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div
          tabIndex={0}
          role="region"
          aria-labelledby={budgetCaptionId}
          className="table-wrapper"
        >
          <table className="budget-table">
            <caption id={budgetCaptionId}>
              Per-Item Budget Utilization ({items.length})
            </caption>
            <thead>
              <tr>
                <th scope="col">Work Item</th>
                <th scope="col">Status</th>
                <th scope="col">Attempts</th>
                <th scope="col">Fix Rounds</th>
                <th scope="col">Agent Turns</th>
                <th scope="col">Spend USD</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <tr key={item.id}>
                  <th scope="row">
                    <button
                      type="button"
                      className="card-trigger"
                      onClick={() => onSelectWorkItem(item.id)}
                    >
                      <span className="mono">{item.itemKey}</span> — {item.title}
                    </button>
                  </th>
                  <td>
                    <StatusBadge status={item.status} />
                  </td>
                  <td className="mono tabular">
                    {item.attemptsUsed} / {item.budget.maxAttempts}
                  </td>
                  <td className="mono tabular">
                    {item.fixRoundsUsed} / {item.budget.maxFixRounds}
                  </td>
                  <td className="meter-cell">
                    <BudgetMeter
                      label="Turns"
                      used={item.turnsUsed}
                      max={item.budget.maxAgentTurns}
                      formatValue={(v) => String(v)}
                    />
                  </td>
                  <td className="meter-cell">
                    <BudgetMeter
                      label="USD"
                      used={item.costUsdUsed}
                      max={item.budget.maxCostUsd}
                      formatValue={(v) => `$${v.toFixed(2)}`}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}
