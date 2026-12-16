import { createMemo, createUniqueId, For, Show } from "solid-js";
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

export function TelemetryView(props: TelemetryViewProps) {
  const headingId = createUniqueId();
  const workersHeadingId = createUniqueId();
  const rolesCaptionId = createUniqueId();
  const budgetCaptionId = createUniqueId();

  const stats = createMemo(() => {
    const telemetry = props.telemetry;
    const items = telemetry.items ?? props.fallbackItems;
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

    const connectedCount = props.workerClients?.connectedCount ?? 0;
    const idleCount = props.workerClients?.idleCount ?? 0;
    const busyCount = props.workerClients?.busyCount ?? 0;
    const drainingCount = props.workerClients?.drainingCount ?? 0;
    const workers = props.workerClients?.workers ?? [];
    const connectedWorkersList = workers.filter((w) => w.connected);
    const builderCount = connectedWorkersList.filter((w) => w.role === "builder").length;
    const reviewerCount = connectedWorkersList.filter((w) => w.role === "reviewer").length;
    const resolvedProjectKey = props.projectKey ?? "<PROJECT_KEY>";

    return {
      items,
      doneCount,
      quarantinedCount,
      passRate,
      avgFixRounds,
      quarantineRate,
      roleRows,
      connectedCount,
      idleCount,
      busyCount,
      drainingCount,
      workers,
      builderCount,
      reviewerCount,
      connectCommand: `npm run worker -- --url <origin> --project ${resolvedProjectKey} --token <BUILDER_TOKEN>`,
      reviewerConnectCommand: `npm run reviewer -- --url <origin> --project ${resolvedProjectKey} --token <REVIEWER_TOKEN> --focus code`,
    };
  });

  return (
    <section aria-labelledby={headingId}>
      <div class="page-header">
        <div>
          <h1 id={headingId}>Agent Telemetry &amp; Budget Dashboard</h1>
          <p class="page-subtitle">
            {props.telemetry.totalWorkItems} total work items · {props.telemetry.activeLeases}{" "}
            active lease(s) · {props.telemetry.pendingApprovals} pending gate(s) ·{" "}
            {props.telemetry.openPullRequests} open PR(s)
          </p>
        </div>
      </div>

      <div class="kpi-grid">
        <div class="kpi-card">
          <div class="kpi-label">Pass Rate</div>
          <div class="kpi-value tabular">{stats().passRate}</div>
          <div class="kpi-sub">
            {stats().doneCount} done · {stats().quarantinedCount} quarantined
          </div>
        </div>

        <div class="kpi-card">
          <div class="kpi-label">Avg Fix Rounds</div>
          <div class="kpi-value tabular">{stats().avgFixRounds}</div>
          <div class="kpi-sub">{props.telemetry.totals.fixRoundsUsed} total fix round(s)</div>
        </div>

        <div class="kpi-card">
          <div class="kpi-label">Quarantine Rate</div>
          <div class="kpi-value tabular">{stats().quarantineRate}</div>
          <div class="kpi-sub">
            {stats().quarantinedCount} of {props.telemetry.totalWorkItems} work item(s)
          </div>
        </div>

        <div class="kpi-card">
          <div class="kpi-label">Total Spend &amp; Turns</div>
          <div class="kpi-value tabular">${props.telemetry.totals.costUsdUsed.toFixed(2)}</div>
          <div class="kpi-sub tabular">
            {props.telemetry.totals.turnsUsed} turns · {props.telemetry.totals.attemptsUsed} lease
            attempt(s)
          </div>
        </div>

        <div class="kpi-card">
          <div class="kpi-label">Connected Workers</div>
          <div class="kpi-value tabular">{stats().connectedCount}</div>
          <div class="kpi-sub tabular">
            {stats().idleCount} idle · {stats().busyCount} busy · {stats().drainingCount} draining ·{" "}
            {stats().builderCount} builder · {stats().reviewerCount} reviewer
          </div>
        </div>
      </div>

      <div class="telemetry-stack">
        <div class="section-card workers-section">
          <div class="workers-section-header">
            <div>
              <h2 id={workersHeadingId}>Connected Worker Clients</h2>
              <p class="page-subtitle tabular">
                {stats().connectedCount} connected ({stats().idleCount} idle · {stats().busyCount}{" "}
                busy · {stats().drainingCount} draining) · {stats().builderCount} builder ·{" "}
                {stats().reviewerCount} reviewer
              </p>
            </div>
          </div>

          <Show
            when={stats().workers.length > 0}
            fallback={
              <div class="workers-empty-hint">
                <p class="workers-empty-title">
                  No worker clients are registered for this project yet.
                </p>
                <p class="field-hint">
                  Connect a local or remote builder daemon to execute ready tickets:
                </p>
                <pre class="workers-cli-command mono">
                  <code>{stats().connectCommand}</code>
                </pre>
                <p class="field-hint">
                  Connect a reviewer daemon to evaluate submitted work items:
                </p>
                <pre class="workers-cli-command mono">
                  <code>{stats().reviewerConnectCommand}</code>
                </pre>
              </div>
            }
          >
            <section tabindex={0} aria-labelledby={workersHeadingId} class="table-wrapper">
              <table class="workers-table">
                <caption class="visually-hidden">
                  Connected Worker Clients ({stats().workers.length})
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
                  <For each={stats().workers}>
                    {(worker) => (
                      <tr>
                        <th scope="row">
                          <div class="worker-identity">
                            <span class="worker-name">{worker.clientName}</span>
                            <span class="worker-meta mono">
                              {worker.hostname}
                              {worker.version ? ` · v${worker.version}` : ""}
                            </span>
                          </div>
                        </th>
                        <td>
                          <span class="pill pill-worker-status" data-worker-status={worker.status}>
                            {WORKER_STATUS_LABELS[worker.status]}
                          </span>
                        </td>
                        <td>
                          <div class="worker-actor">
                            <span>{worker.actorDisplayName}</span>
                            <span class="worker-meta mono">{worker.actorId}</span>
                          </div>
                        </td>
                        <td>
                          <div class="worker-runtime">
                            <span class="pill pill-worker-role mono" data-worker-role={worker.role}>
                              {worker.role}
                            </span>
                            <Show when={worker.role === "reviewer"}>
                              <span class="pill pill-neutral mono">
                                {worker.reviewFocus ?? "code"}
                              </span>
                            </Show>
                            <Show when={worker.isAdvisory}>
                              <span class="pill pill-advisory">advisory</span>
                            </Show>
                            <span class="pill pill-neutral mono">{worker.runtime}</span>
                            <span class="pill pill-lane">{worker.lane ?? "all lanes"}</span>
                          </div>
                        </td>
                        <td>
                          <div class="worker-jobs-cell">
                            <span class="mono tabular">
                              {worker.activeJobs.length} / {worker.maxConcurrency}
                            </span>
                            <Show
                              when={worker.activeJobs.length > 0}
                              fallback={<span class="worker-meta">No active jobs</span>}
                            >
                              <div class="worker-job-chips">
                                <For each={worker.activeJobs}>
                                  {(job) => {
                                    const jobLabel = job.focus
                                      ? `${job.itemKey} (${job.focus})`
                                      : job.itemKey;
                                    return (
                                      <button
                                        type="button"
                                        class="worker-job-chip mono"
                                        aria-label={`${jobLabel} — inspect work item`}
                                        onClick={() => props.onSelectWorkItem(job.workItemId)}
                                      >
                                        {jobLabel}
                                      </button>
                                    );
                                  }}
                                </For>
                              </div>
                            </Show>
                          </div>
                        </td>
                        <td class="mono tabular">
                          {worker.completedCount} / {worker.failedCount}
                        </td>
                        <td class="tabular">
                          <time datetime={worker.lastHeartbeatAt} title={worker.lastHeartbeatAt}>
                            {formatTimestamp(worker.lastHeartbeatAt)}
                          </time>
                        </td>
                      </tr>
                    )}
                  </For>
                </tbody>
              </table>
            </section>
          </Show>
        </div>

        <section tabindex={0} aria-labelledby={rolesCaptionId} class="table-wrapper">
          <table class="roles-table">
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
              <For each={stats().roleRows}>
                {(row) => (
                  <tr>
                    <th scope="row">{ROLE_LABELS[row.role]}</th>
                    <td class="mono tabular">{row.actorCount}</td>
                    <td class="mono tabular">{row.activeLeases}</td>
                    <td class="mono tabular">{row.checkpointsCount}</td>
                    <td class="mono tabular">{row.turnsUsed}</td>
                    <td class="mono tabular">${row.costUsdUsed.toFixed(2)}</td>
                    <td class="mono tabular">{row.reviewFindingsCount}</td>
                    <td class="mono tabular">{row.approvalsDecidedCount}</td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </section>

        <section tabindex={0} aria-labelledby={budgetCaptionId} class="table-wrapper">
          <table class="budget-table">
            <caption id={budgetCaptionId}>
              Per-Item Budget Utilization ({stats().items.length})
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
              <For each={stats().items}>
                {(item) => (
                  <tr>
                    <th scope="row">
                      <button
                        type="button"
                        class="card-trigger"
                        onClick={() => props.onSelectWorkItem(item.id)}
                      >
                        <span class="mono">{item.itemKey}</span> — {item.title}
                      </button>
                    </th>
                    <td>
                      <StatusBadge status={item.status} />
                    </td>
                    <td class="mono tabular">
                      {item.attemptsUsed} / {item.budget.maxAttempts}
                    </td>
                    <td class="mono tabular">
                      {item.fixRoundsUsed} / {item.budget.maxFixRounds}
                    </td>
                    <td class="meter-cell">
                      <BudgetMeter
                        label="Turns"
                        used={item.turnsUsed}
                        max={item.budget.maxAgentTurns}
                        formatValue={(v) => String(v)}
                      />
                    </td>
                    <td class="meter-cell">
                      <BudgetMeter
                        label="USD"
                        used={item.costUsdUsed}
                        max={item.budget.maxCostUsd}
                        formatValue={(v) => `$${v.toFixed(2)}`}
                      />
                    </td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </section>
      </div>
    </section>
  );
}
