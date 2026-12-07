import { useId } from "react";
import type {
  ActorRole,
  ProjectTelemetry,
  WorkerClientStatus,
  WorkerClientsResponse,
  WorkItemRecord,
} from "../api";
import { BudgetMeter, StatusBadge } from "../components/StatusBadge";

interface TelemetryViewProps {
  telemetry: ProjectTelemetry;
  fallbackItems: readonly WorkItemRecord[];
  workerClients?: WorkerClientsResponse | null;
  projectKey?: string | null;
  onSelectWorkItem: (id: string) => void;
}

const ROLE_LABELS: Record<ActorRole, string> = {
  builder_agent: "Builder Agent",
  reviewer_agent: "Reviewer Agent",
  triage_agent: "Triage Agent",
  human: "Human",
  system: "System",
};

const WORKER_STATUS_LABELS: Record<WorkerClientStatus, string> = {
  idle: "Idle",
  busy: "Busy",
  draining: "Draining",
  disconnected: "Disconnected",
};

function formatTimestamp(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    return iso;
  }
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(ms);
}

export function TelemetryView({
  telemetry,
  fallbackItems,
  workerClients = null,
  projectKey = null,
  onSelectWorkItem,
}: TelemetryViewProps) {
  const headingId = useId();
  const workersHeadingId = useId();
  const rolesCaptionId = useId();
  const budgetCaptionId = useId();

  const items = telemetry.items ?? fallbackItems;
  const doneCount = telemetry.countsByStatus.done;
  const quarantinedCount = telemetry.countsByStatus.quarantined;
  const canceledCount = telemetry.countsByStatus.canceled;
  const settledCount = doneCount + quarantinedCount + canceledCount;

  const passRate = settledCount > 0 ? `${((doneCount / settledCount) * 100).toFixed(1)}%` : "N/A";
  const avgFixRounds =
    telemetry.totalWorkItems > 0
      ? (telemetry.totals.fixRoundsUsed / telemetry.totalWorkItems).toFixed(2)
      : "0.00";
  const quarantineRate =
    telemetry.totalWorkItems > 0
      ? `${((quarantinedCount / telemetry.totalWorkItems) * 100).toFixed(1)}%`
      : "0.0%";

  const roleRows = telemetry.actorRoleBreakdown ?? [];

  const connectedCount = workerClients?.connectedCount ?? 0;
  const idleCount = workerClients?.idleCount ?? 0;
  const busyCount = workerClients?.busyCount ?? 0;
  const drainingCount = workerClients?.drainingCount ?? 0;
  const workers = workerClients?.workers ?? [];
  const connectedWorkersList = workers.filter((w) => w.connected);
  const builderCount = connectedWorkersList.filter((w) => w.role === "builder").length;
  const reviewerCount = connectedWorkersList.filter((w) => w.role === "reviewer").length;
  const resolvedProjectKey = projectKey ?? "<PROJECT_KEY>";
  const connectCommand = `npm run worker -- --url <origin> --project ${resolvedProjectKey} --token <BUILDER_TOKEN>`;
  const reviewerConnectCommand = `npm run reviewer -- --url <origin> --project ${resolvedProjectKey} --token <REVIEWER_TOKEN> --focus code`;

  return (
    <section aria-labelledby={headingId}>
      <div className="page-header">
        <div>
          <h1 id={headingId}>Agent Telemetry &amp; Budget Dashboard</h1>
          <p className="page-subtitle">
            {telemetry.totalWorkItems} total work items · {telemetry.activeLeases} active lease(s) ·{" "}
            {telemetry.pendingApprovals} pending gate(s) · {telemetry.openPullRequests} open PR(s)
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
          <div className="kpi-sub">{telemetry.totals.fixRoundsUsed} total fix round(s)</div>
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
          <div className="kpi-value tabular">${telemetry.totals.costUsdUsed.toFixed(2)}</div>
          <div className="kpi-sub tabular">
            {telemetry.totals.turnsUsed} turns · {telemetry.totals.attemptsUsed} lease attempt(s)
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">Connected Workers</div>
          <div className="kpi-value tabular">{connectedCount}</div>
          <div className="kpi-sub tabular">
            {idleCount} idle · {busyCount} busy · {drainingCount} draining · {builderCount} builder
            · {reviewerCount} reviewer
          </div>
        </div>
      </div>

      <div className="telemetry-stack">
        <div className="section-card workers-section">
          <div className="workers-section-header">
            <div>
              <h2 id={workersHeadingId}>Connected Worker Clients</h2>
              <p className="page-subtitle tabular">
                {connectedCount} connected ({idleCount} idle · {busyCount} busy · {drainingCount}{" "}
                draining) · {builderCount} builder · {reviewerCount} reviewer
              </p>
            </div>
          </div>

          {workers.length === 0 ? (
            <div className="workers-empty-hint">
              <p className="workers-empty-title">
                No worker clients are registered for this project yet.
              </p>
              <p className="field-hint">
                Connect a local or remote builder daemon to execute ready tickets:
              </p>
              <pre className="workers-cli-command mono">
                <code>{connectCommand}</code>
              </pre>
              <p className="field-hint">
                Connect a reviewer daemon to evaluate submitted work items:
              </p>
              <pre className="workers-cli-command mono">
                <code>{reviewerConnectCommand}</code>
              </pre>
            </div>
          ) : (
            <section tabIndex={0} aria-labelledby={workersHeadingId} className="table-wrapper">
              <table className="workers-table">
                <caption className="visually-hidden">
                  Connected Worker Clients ({workers.length})
                </caption>
                <thead>
                  <tr>
                    <th scope="col">Worker</th>
                    <th scope="col">Status</th>
                    <th scope="col">Actor</th>
                    <th scope="col">Role / Runtime / Lane</th>
                    <th scope="col">Concurrency / Active Jobs</th>
                    <th scope="col">Completed / Failed</th>
                    <th scope="col">Last Heartbeat</th>
                  </tr>
                </thead>
                <tbody>
                  {workers.map((worker) => (
                    <tr key={worker.clientId}>
                      <th scope="row">
                        <div className="worker-identity">
                          <span className="worker-name">{worker.clientName}</span>
                          <span className="worker-meta mono">
                            {worker.hostname}
                            {worker.version ? ` · v${worker.version}` : ""}
                          </span>
                        </div>
                      </th>
                      <td>
                        <span
                          className="pill pill-worker-status"
                          data-worker-status={worker.status}
                        >
                          {WORKER_STATUS_LABELS[worker.status]}
                        </span>
                      </td>
                      <td>
                        <div className="worker-actor">
                          <span>{worker.actorDisplayName}</span>
                          <span className="worker-meta mono">{worker.actorId}</span>
                        </div>
                      </td>
                      <td>
                        <div className="worker-runtime">
                          <span
                            className="pill pill-worker-role mono"
                            data-worker-role={worker.role}
                          >
                            {worker.role}
                          </span>
                          {worker.role === "reviewer" ? (
                            <span className="pill pill-neutral mono">
                              {worker.reviewFocus ?? "code"}
                            </span>
                          ) : null}
                          {worker.isAdvisory ? (
                            <span className="pill pill-advisory">advisory</span>
                          ) : null}
                          <span className="pill pill-neutral mono">{worker.runtime}</span>
                          <span className="pill pill-lane">{worker.lane ?? "all lanes"}</span>
                        </div>
                      </td>
                      <td>
                        <div className="worker-jobs-cell">
                          <span className="mono tabular">
                            {worker.activeJobs.length} / {worker.maxConcurrency}
                          </span>
                          {worker.activeJobs.length > 0 ? (
                            <div className="worker-job-chips">
                              {worker.activeJobs.map((job) => {
                                const jobLabel = job.focus
                                  ? `${job.itemKey} (${job.focus})`
                                  : job.itemKey;
                                return (
                                  <button
                                    key={job.runId}
                                    type="button"
                                    className="worker-job-chip mono"
                                    aria-label={`${jobLabel} — inspect work item`}
                                    onClick={() => onSelectWorkItem(job.workItemId)}
                                  >
                                    {jobLabel}
                                  </button>
                                );
                              })}
                            </div>
                          ) : (
                            <span className="worker-meta">No active jobs</span>
                          )}
                        </div>
                      </td>
                      <td className="mono tabular">
                        {worker.completedCount} / {worker.failedCount}
                      </td>
                      <td className="tabular">
                        <time dateTime={worker.lastHeartbeatAt} title={worker.lastHeartbeatAt}>
                          {formatTimestamp(worker.lastHeartbeatAt)}
                        </time>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}
        </div>

        <section tabIndex={0} aria-labelledby={rolesCaptionId} className="table-wrapper">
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
        </section>

        <section tabIndex={0} aria-labelledby={budgetCaptionId} className="table-wrapper">
          <table className="budget-table">
            <caption id={budgetCaptionId}>Per-Item Budget Utilization ({items.length})</caption>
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
        </section>
      </div>
    </section>
  );
}
