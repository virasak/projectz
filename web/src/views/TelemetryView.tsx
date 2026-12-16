import { Activity, AlertTriangle, CheckCircle2, Coins, Cpu, RefreshCw } from "lucide-react";
import { useId } from "react";
import type {
  ActorRole,
  ProjectTelemetry,
  WorkerClientStatus,
  WorkerClientsResponse,
  WorkItemRecord,
} from "../api";
import {
  BudgetMeter,
  PILL_BASE,
  PILL_LANE,
  PILL_NEUTRAL,
  StatusBadge,
} from "../components/StatusBadge";
import { cx } from "../components/ui/classes";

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

const WORKER_STATUS_PILL_CLASSES: Record<WorkerClientStatus, string> = {
  idle: "bg-status-done-bg text-status-done-fg",
  busy: "bg-status-active-bg text-status-active-fg",
  draining: "bg-status-approval-bg text-status-approval-fg",
  disconnected: "bg-status-muted-bg text-status-muted-fg",
};

function getWorkerRolePillClass(role: string): string {
  return role === "reviewer"
    ? "bg-status-review-bg text-status-review-fg"
    : "bg-status-ready-bg text-status-ready-fg";
}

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
    <section aria-labelledby={headingId} className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1
            id={headingId}
            className="m-0 text-xl font-semibold tracking-tight text-text-primary"
          >
            Agent Telemetry &amp; Budget Dashboard
          </h1>
          <p className="mt-0.5 mb-0 text-xs text-text-secondary">
            <span className="tabular-nums">{telemetry.totalWorkItems}</span> total work items ·{" "}
            <span className="tabular-nums">{telemetry.activeLeases}</span> active lease(s) ·{" "}
            <span className="tabular-nums">{telemetry.pendingApprovals}</span> pending gate(s) ·{" "}
            <span className="tabular-nums">{telemetry.openPullRequests}</span> open PR(s)
          </p>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
        <div className="flex flex-col gap-1.5 rounded-xl border border-border-subtle bg-surface p-4 shadow-2xs">
          <div className="flex items-center justify-between gap-2 text-xs font-medium text-text-muted">
            <span>Pass Rate</span>
            <CheckCircle2 className="size-4 text-status-done-fg" aria-hidden="true" />
          </div>
          <div className="text-2xl font-semibold tracking-tight tabular-nums text-text-primary">
            {passRate}
          </div>
          <div className="text-xs text-text-secondary tabular-nums">
            {doneCount} done · {quarantinedCount} quarantined
          </div>
        </div>

        <div className="flex flex-col gap-1.5 rounded-xl border border-border-subtle bg-surface p-4 shadow-2xs">
          <div className="flex items-center justify-between gap-2 text-xs font-medium text-text-muted">
            <span>Avg Fix Rounds</span>
            <RefreshCw className="size-4 text-accent" aria-hidden="true" />
          </div>
          <div className="text-2xl font-semibold tracking-tight tabular-nums text-text-primary">
            {avgFixRounds}
          </div>
          <div className="text-xs text-text-secondary tabular-nums">
            {telemetry.totals.fixRoundsUsed} total fix round(s)
          </div>
        </div>

        <div className="flex flex-col gap-1.5 rounded-xl border border-border-subtle bg-surface p-4 shadow-2xs">
          <div className="flex items-center justify-between gap-2 text-xs font-medium text-text-muted">
            <span>Quarantine Rate</span>
            <AlertTriangle className="size-4 text-status-quarantine-fg" aria-hidden="true" />
          </div>
          <div className="text-2xl font-semibold tracking-tight tabular-nums text-text-primary">
            {quarantineRate}
          </div>
          <div className="text-xs text-text-secondary tabular-nums">
            {quarantinedCount} of {telemetry.totalWorkItems} work item(s)
          </div>
        </div>

        <div className="flex flex-col gap-1.5 rounded-xl border border-border-subtle bg-surface p-4 shadow-2xs">
          <div className="flex items-center justify-between gap-2 text-xs font-medium text-text-muted">
            <span>Total Spend &amp; Turns</span>
            <Coins className="size-4 text-status-active-fg" aria-hidden="true" />
          </div>
          <div className="text-2xl font-semibold tracking-tight tabular-nums text-text-primary">
            ${telemetry.totals.costUsdUsed.toFixed(2)}
          </div>
          <div className="text-xs text-text-secondary tabular-nums">
            {telemetry.totals.turnsUsed} turns · {telemetry.totals.attemptsUsed} lease attempt(s)
          </div>
        </div>

        <div className="flex flex-col gap-1.5 rounded-xl border border-border-subtle bg-surface p-4 shadow-2xs">
          <div className="flex items-center justify-between gap-2 text-xs font-medium text-text-muted">
            <span>Connected Workers</span>
            <Cpu className="size-4 text-accent" aria-hidden="true" />
          </div>
          <div className="text-2xl font-semibold tracking-tight tabular-nums text-text-primary">
            {connectedCount}
          </div>
          <div className="text-xs text-text-secondary tabular-nums">
            {idleCount} idle · {busyCount} busy · {drainingCount} draining · {builderCount} builder
            · {reviewerCount} reviewer
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2
                id={workersHeadingId}
                className="m-0 flex items-center gap-2 text-sm font-semibold text-text-primary"
              >
                <Activity className="size-4 text-accent" aria-hidden="true" />
                <span>Connected Worker Clients</span>
              </h2>
              <p className="mt-0.5 mb-0 text-xs text-text-secondary tabular-nums">
                {connectedCount} connected ({idleCount} idle · {busyCount} busy · {drainingCount}{" "}
                draining) · {builderCount} builder · {reviewerCount} reviewer
              </p>
            </div>
          </div>

          {workers.length === 0 ? (
            <div className="flex flex-col gap-2 rounded-lg border border-dashed border-border-strong bg-canvas p-4">
              <p className="m-0 text-sm font-semibold text-text-primary">
                No worker clients are registered for this project yet.
              </p>
              <p className="m-0 text-xs text-text-muted">
                Connect a local or remote builder daemon to execute ready tickets:
              </p>
              <pre className="m-0 overflow-x-auto rounded-md border border-border-subtle bg-surface p-2.5 font-mono text-xs text-text-primary">
                <code>{connectCommand}</code>
              </pre>
              <p className="mt-1 mb-0 text-xs text-text-muted">
                Connect a reviewer daemon to evaluate submitted work items:
              </p>
              <pre className="m-0 overflow-x-auto rounded-md border border-border-subtle bg-surface p-2.5 font-mono text-xs text-text-primary">
                <code>{reviewerConnectCommand}</code>
              </pre>
            </div>
          ) : (
            <section
              tabIndex={0}
              aria-labelledby={workersHeadingId}
              className="overflow-x-auto rounded-lg border border-border-subtle"
            >
              <table className="w-full border-collapse text-left text-sm">
                <caption className="sr-only">
                  Connected Worker Clients ({workers.length})
                </caption>
                <thead>
                  <tr className="border-b border-border-subtle bg-surface-muted/60 text-xs font-semibold text-text-secondary">
                    <th scope="col" className="px-3.5 py-2.5">
                      Worker
                    </th>
                    <th scope="col" className="px-3.5 py-2.5">
                      Status
                    </th>
                    <th scope="col" className="px-3.5 py-2.5">
                      Actor
                    </th>
                    <th scope="col" className="px-3.5 py-2.5">
                      Role / Runtime / Lane
                    </th>
                    <th scope="col" className="px-3.5 py-2.5">
                      Concurrency / Active Jobs
                    </th>
                    <th scope="col" className="px-3.5 py-2.5">
                      Completed / Failed
                    </th>
                    <th scope="col" className="px-3.5 py-2.5">
                      Last Heartbeat
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-subtle">
                  {workers.map((worker) => (
                    <tr key={worker.clientId} className="transition-colors hover:bg-surface-muted/40">
                      <th scope="row" className="px-3.5 py-2.5 font-normal">
                        <div className="flex flex-col gap-0.5">
                          <span className="font-medium text-text-primary">{worker.clientName}</span>
                          <span className="font-mono text-xs text-text-muted">
                            {worker.hostname}
                            {worker.version ? ` · v${worker.version}` : ""}
                          </span>
                        </div>
                      </th>
                      <td className="px-3.5 py-2.5 whitespace-nowrap">
                        <span
                          className={cx(PILL_BASE, WORKER_STATUS_PILL_CLASSES[worker.status])}
                          data-worker-status={worker.status}
                        >
                          {WORKER_STATUS_LABELS[worker.status]}
                        </span>
                      </td>
                      <td className="px-3.5 py-2.5">
                        <div className="flex flex-col gap-0.5">
                          <span className="text-sm text-text-primary">
                            {worker.actorDisplayName}
                          </span>
                          <span className="font-mono text-xs text-text-muted">
                            {worker.actorId}
                          </span>
                        </div>
                      </td>
                      <td className="px-3.5 py-2.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className={cx(
                              PILL_BASE,
                              getWorkerRolePillClass(worker.role),
                              "font-mono"
                            )}
                            data-worker-role={worker.role}
                          >
                            {worker.role}
                          </span>
                          {worker.role === "reviewer" ? (
                            <span className={cx(PILL_NEUTRAL, "font-mono")}>
                              {worker.reviewFocus ?? "code"}
                            </span>
                          ) : null}
                          {worker.isAdvisory ? (
                            <span className={cx(PILL_BASE, "bg-status-active-bg text-status-active-fg")}>
                              advisory
                            </span>
                          ) : null}
                          <span className={cx(PILL_NEUTRAL, "font-mono")}>{worker.runtime}</span>
                          <span className={PILL_LANE}>{worker.lane ?? "all lanes"}</span>
                        </div>
                      </td>
                      <td className="px-3.5 py-2.5">
                        <div className="flex flex-col gap-1.5">
                          <span className="font-mono text-xs tabular-nums text-text-primary">
                            {worker.activeJobs.length} / {worker.maxConcurrency}
                          </span>
                          {worker.activeJobs.length > 0 ? (
                            <div className="flex flex-wrap gap-1">
                              {worker.activeJobs.map((job) => {
                                const jobLabel = job.focus
                                  ? `${job.itemKey} (${job.focus})`
                                  : job.itemKey;
                                return (
                                  <button
                                    key={job.runId}
                                    type="button"
                                    className="cursor-pointer rounded border border-accent/40 bg-accent-soft px-2 py-0.5 font-mono text-xs font-medium text-accent transition-colors hover:border-accent forced-colors:border-[Highlight]"
                                    aria-label={`${jobLabel} — inspect work item`}
                                    onClick={() => onSelectWorkItem(job.workItemId)}
                                  >
                                    {jobLabel}
                                  </button>
                                );
                              })}
                            </div>
                          ) : (
                            <span className="text-xs text-text-muted">No active jobs</span>
                          )}
                        </div>
                      </td>
                      <td className="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-primary">
                        {worker.completedCount} / {worker.failedCount}
                      </td>
                      <td className="px-3.5 py-2.5 text-xs tabular-nums text-text-secondary whitespace-nowrap">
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

        <section
          tabIndex={0}
          aria-labelledby={rolesCaptionId}
          className="overflow-x-auto rounded-xl border border-border-subtle bg-surface"
        >
          <table className="w-full border-collapse text-left text-sm">
            <caption
              id={rolesCaptionId}
              className="border-b border-border-subtle bg-surface-muted/40 px-4 py-2.5 text-left text-xs font-semibold text-text-secondary"
            >
              Actor Role Breakdown
            </caption>
            <thead>
              <tr className="border-b border-border-subtle bg-surface-muted/60 text-xs font-semibold text-text-secondary">
                <th scope="col" className="px-3.5 py-2.5">
                  Role
                </th>
                <th scope="col" className="px-3.5 py-2.5">
                  Actors
                </th>
                <th scope="col" className="px-3.5 py-2.5">
                  Active Leases
                </th>
                <th scope="col" className="px-3.5 py-2.5">
                  Checkpoints
                </th>
                <th scope="col" className="px-3.5 py-2.5">
                  Turns Used
                </th>
                <th scope="col" className="px-3.5 py-2.5">
                  Spend USD
                </th>
                <th scope="col" className="px-3.5 py-2.5">
                  Review Findings
                </th>
                <th scope="col" className="px-3.5 py-2.5">
                  Approvals Decided
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-subtle">
              {roleRows.map((row) => (
                <tr key={row.role} className="transition-colors hover:bg-surface-muted/40">
                  <th scope="row" className="px-3.5 py-2.5 font-medium text-text-primary">
                    {ROLE_LABELS[row.role]}
                  </th>
                  <td className="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-secondary">
                    {row.actorCount}
                  </td>
                  <td className="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-secondary">
                    {row.activeLeases}
                  </td>
                  <td className="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-secondary">
                    {row.checkpointsCount}
                  </td>
                  <td className="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-secondary">
                    {row.turnsUsed}
                  </td>
                  <td className="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-primary">
                    ${row.costUsdUsed.toFixed(2)}
                  </td>
                  <td className="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-secondary">
                    {row.reviewFindingsCount}
                  </td>
                  <td className="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-secondary">
                    {row.approvalsDecidedCount}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>

        <section
          tabIndex={0}
          aria-labelledby={budgetCaptionId}
          className="overflow-x-auto rounded-xl border border-border-subtle bg-surface"
        >
          <table className="w-full border-collapse text-left text-sm">
            <caption
              id={budgetCaptionId}
              className="border-b border-border-subtle bg-surface-muted/40 px-4 py-2.5 text-left text-xs font-semibold text-text-secondary"
            >
              Per-Item Budget Utilization ({items.length})
            </caption>
            <thead>
              <tr className="border-b border-border-subtle bg-surface-muted/60 text-xs font-semibold text-text-secondary">
                <th scope="col" className="px-3.5 py-2.5">
                  Work Item
                </th>
                <th scope="col" className="px-3.5 py-2.5">
                  Status
                </th>
                <th scope="col" className="px-3.5 py-2.5">
                  Attempts
                </th>
                <th scope="col" className="px-3.5 py-2.5">
                  Fix Rounds
                </th>
                <th scope="col" className="px-3.5 py-2.5">
                  Agent Turns
                </th>
                <th scope="col" className="px-3.5 py-2.5">
                  Spend USD
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-subtle">
              {items.map((item) => (
                <tr key={item.id} className="transition-colors hover:bg-surface-muted/40">
                  <th scope="row" className="px-3.5 py-2.5 font-normal">
                    <button
                      type="button"
                      className="cursor-pointer border-0 bg-transparent p-0 text-left text-sm font-medium text-text-primary hover:text-accent hover:underline"
                      onClick={() => onSelectWorkItem(item.id)}
                    >
                      <span className="font-mono text-xs text-text-secondary">
                        {item.itemKey}
                      </span>{" "}
                      — {item.title}
                    </button>
                  </th>
                  <td className="px-3.5 py-2.5 whitespace-nowrap">
                    <StatusBadge status={item.status} />
                  </td>
                  <td className="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-secondary">
                    {item.attemptsUsed} / {item.budget.maxAttempts}
                  </td>
                  <td className="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-secondary">
                    {item.fixRoundsUsed} / {item.budget.maxFixRounds}
                  </td>
                  <td className="min-w-40 px-3.5 py-2.5">
                    <BudgetMeter
                      label="Turns"
                      used={item.turnsUsed}
                      max={item.budget.maxAgentTurns}
                      formatValue={(v) => String(v)}
                    />
                  </td>
                  <td className="min-w-40 px-3.5 py-2.5">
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
