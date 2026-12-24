import { createEffect, createMemo, createSignal, createUniqueId, For, Show } from "solid-js";
import type {
  ActorRole,
  ProjectTelemetry,
  WorkerClientStatus,
  WorkerClientsResponse,
  WorkerLogEntry,
  WorkerLogLevel,
  WorkItemRecord,
} from "../api";
import {
  BudgetMeter,
  PILL_BASE,
  PILL_LANE,
  PILL_NEUTRAL,
  StatusBadge,
} from "../components/StatusBadge";
import { Button } from "../components/ui/Button";
import { cx } from "../components/ui/classes";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Coins,
  Cpu,
  RefreshCw,
  Terminal,
} from "../components/ui/icons";
import { WorkerLogsPanel } from "../components/WorkerLogsPanel";

interface TelemetryViewProps {
  telemetry: ProjectTelemetry;
  fallbackItems: readonly WorkItemRecord[];
  workerClients?: WorkerClientsResponse | null;
  projectKey?: string | null;
  projectId?: string | null;
  latestWorkerLogBatch?: { seq: number; entries: readonly WorkerLogEntry[] } | null;
  socketConnected?: boolean;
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
  idle: "bg-status-ready-bg text-status-ready-fg",
  busy: "bg-status-done-bg text-status-done-fg",
  draining: "bg-status-approval-bg text-status-approval-fg",
  disconnected: "bg-status-muted-bg text-status-muted-fg",
};

const WORKER_EVENT_LEVEL_CLASSES: Record<WorkerLogLevel, string> = {
  info: "bg-status-ready-bg text-status-ready-fg",
  warn: "bg-status-active-bg text-status-active-fg",
  error: "bg-status-quarantine-bg text-status-quarantine-fg",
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

export function TelemetryView(props: TelemetryViewProps) {
  const headingId = createUniqueId();
  const workersHeadingId = createUniqueId();
  const rolesCaptionId = createUniqueId();
  const budgetCaptionId = createUniqueId();

  const [selectedClientId, setSelectedClientId] = createSignal<string | null>(null);
  let logsPanelRef: HTMLDivElement | undefined;

  createEffect(
    () => props.projectId ?? null,
    () => {
      setSelectedClientId(null);
    }
  );

  const handleToggleWorkerLogs = (clientId: string) => {
    if (selectedClientId() === clientId) {
      setSelectedClientId(null);
      return;
    }
    setSelectedClientId(clientId);
    logsPanelRef?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
  };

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
    <section aria-labelledby={headingId} class="flex flex-col gap-5">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 id={headingId} class="m-0 text-xl font-semibold tracking-tight text-text-primary">
            Agent Telemetry &amp; Budget Dashboard
          </h1>
          <p class="mt-0.5 mb-0 text-xs text-text-secondary">
            <span class="tabular-nums">{props.telemetry.totalWorkItems}</span> total work items ·{" "}
            <span class="tabular-nums">{props.telemetry.activeLeases}</span> active lease(s) ·{" "}
            <span class="tabular-nums">{props.telemetry.pendingApprovals}</span> pending gate(s) ·{" "}
            <span class="tabular-nums">{props.telemetry.openPullRequests}</span> open PR(s)
          </p>
        </div>
      </div>

      <div class="grid grid-cols-2 gap-2.5 sm:gap-3 lg:grid-cols-5">
        <div class="flex flex-col gap-1.5 rounded-xl border border-border-subtle bg-surface p-3.5 sm:p-4 shadow-2xs">
          <div class="flex items-center justify-between gap-2 text-xs font-medium text-text-muted">
            <span>Pass Rate</span>
            <CheckCircle2 class="size-4 text-status-done-fg" aria-hidden="true" />
          </div>
          <div class="text-2xl font-semibold tracking-tight tabular-nums text-text-primary">
            {stats().passRate}
          </div>
          <div class="text-xs text-text-secondary tabular-nums">
            {stats().doneCount} done · {stats().quarantinedCount} quarantined
          </div>
        </div>

        <div class="flex flex-col gap-1.5 rounded-xl border border-border-subtle bg-surface p-3.5 sm:p-4 shadow-2xs">
          <div class="flex items-center justify-between gap-2 text-xs font-medium text-text-muted">
            <span>Avg Fix Rounds</span>
            <RefreshCw class="size-4 text-accent" aria-hidden="true" />
          </div>
          <div class="text-2xl font-semibold tracking-tight tabular-nums text-text-primary">
            {stats().avgFixRounds}
          </div>
          <div class="text-xs text-text-secondary tabular-nums">
            {props.telemetry.totals.fixRoundsUsed} total fix round(s)
          </div>
        </div>

        <div class="flex flex-col gap-1.5 rounded-xl border border-border-subtle bg-surface p-3.5 sm:p-4 shadow-2xs">
          <div class="flex items-center justify-between gap-2 text-xs font-medium text-text-muted">
            <span>Quarantine Rate</span>
            <AlertTriangle class="size-4 text-status-quarantine-fg" aria-hidden="true" />
          </div>
          <div class="text-2xl font-semibold tracking-tight tabular-nums text-text-primary">
            {stats().quarantineRate}
          </div>
          <div class="text-xs text-text-secondary tabular-nums">
            {stats().quarantinedCount} of {props.telemetry.totalWorkItems} work item(s)
          </div>
        </div>

        <div class="flex flex-col gap-1.5 rounded-xl border border-border-subtle bg-surface p-3.5 sm:p-4 shadow-2xs">
          <div class="flex items-center justify-between gap-2 text-xs font-medium text-text-muted">
            <span>Total Spend &amp; Turns</span>
            <Coins class="size-4 text-status-active-fg" aria-hidden="true" />
          </div>
          <div class="text-2xl font-semibold tracking-tight tabular-nums text-text-primary">
            ${props.telemetry.totals.costUsdUsed.toFixed(2)}
          </div>
          <div class="text-xs text-text-secondary tabular-nums">
            {props.telemetry.totals.turnsUsed} turns · {props.telemetry.totals.attemptsUsed} lease
            attempt(s)
          </div>
        </div>

        <div class="col-span-2 flex flex-col gap-1.5 rounded-xl border border-border-subtle bg-surface p-3.5 sm:p-4 shadow-2xs lg:col-span-1">
          <div class="flex items-center justify-between gap-2 text-xs font-medium text-text-muted">
            <span>Connected Workers</span>
            <Cpu class="size-4 text-accent" aria-hidden="true" />
          </div>
          <div class="text-2xl font-semibold tracking-tight tabular-nums text-text-primary">
            {stats().connectedCount}
          </div>
          <div class="text-xs text-text-secondary tabular-nums">
            {stats().idleCount} idle · {stats().busyCount} busy · {stats().drainingCount} draining ·{" "}
            {stats().builderCount} builder · {stats().reviewerCount} reviewer
          </div>
        </div>
      </div>

      <div class="flex flex-col gap-4">
        <div class="flex flex-col gap-3 rounded-xl border border-border-subtle bg-surface p-3.5 sm:p-4">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2
                id={workersHeadingId}
                class="m-0 flex items-center gap-2 text-sm font-semibold text-text-primary"
              >
                <Activity class="size-4 text-accent" aria-hidden="true" />
                <span>Connected Worker Clients</span>
              </h2>
              <p class="mt-0.5 mb-0 text-xs text-text-secondary tabular-nums">
                {stats().connectedCount} connected ({stats().idleCount} idle · {stats().busyCount}{" "}
                busy · {stats().drainingCount} draining) · {stats().builderCount} builder ·{" "}
                {stats().reviewerCount} reviewer
              </p>
            </div>
          </div>

          <Show
            when={stats().workers.length > 0}
            fallback={
              <div class="flex flex-col gap-2 rounded-lg border border-dashed border-border-strong bg-canvas p-4">
                <p class="m-0 text-sm font-semibold text-text-primary">
                  No worker clients are registered for this project yet.
                </p>
                <p class="m-0 text-xs text-text-muted">
                  Connect a local or remote builder daemon to execute ready tickets:
                </p>
                <pre class="m-0 overflow-x-auto rounded-md border border-border-subtle bg-surface p-2.5 font-mono text-xs text-text-primary">
                  <code>{stats().connectCommand}</code>
                </pre>
                <p class="mt-1 mb-0 text-xs text-text-muted">
                  Connect a reviewer daemon to evaluate submitted work items:
                </p>
                <pre class="m-0 overflow-x-auto rounded-md border border-border-subtle bg-surface p-2.5 font-mono text-xs text-text-primary">
                  <code>{stats().reviewerConnectCommand}</code>
                </pre>
              </div>
            }
          >
            <section
              tabindex={0}
              aria-labelledby={workersHeadingId}
              class="responsive-table-wrap overflow-x-auto rounded-lg border border-border-subtle"
            >
              <table data-responsive-table="true" class="w-full border-collapse text-left text-sm">
                <caption class="sr-only">
                  Connected Worker Clients ({stats().workers.length})
                </caption>
                <thead>
                  <tr class="border-b border-border-subtle bg-surface-muted/60 text-xs font-semibold text-text-secondary">
                    <th scope="col" class="px-3.5 py-2.5">
                      Worker
                    </th>
                    <th scope="col" class="px-3.5 py-2.5">
                      Status
                    </th>
                    <th scope="col" class="px-3.5 py-2.5">
                      Actor
                    </th>
                    <th scope="col" class="px-3.5 py-2.5">
                      Role / Runtime / Lane
                    </th>
                    <th scope="col" class="px-3.5 py-2.5">
                      Concurrency / Active Jobs
                    </th>
                    <th scope="col" class="px-3.5 py-2.5">
                      Completed / Failed
                    </th>
                    <th scope="col" class="px-3.5 py-2.5">
                      Last Heartbeat
                    </th>
                    <th scope="col" class="px-3.5 py-2.5">
                      Latest Event
                    </th>
                    <th scope="col" class="px-3.5 py-2.5">
                      Logs
                    </th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-border-subtle">
                  <For each={stats().workers}>
                    {(worker) => (
                      <tr class="transition-colors hover:bg-surface-muted/40">
                        <th scope="row" class="px-3.5 py-2.5 font-normal">
                          <div class="flex flex-col gap-0.5">
                            <span class="font-medium text-text-primary">{worker.clientName}</span>
                            <span class="font-mono text-xs text-text-muted">
                              {worker.hostname}
                              {worker.version ? ` · v${worker.version}` : ""}
                            </span>
                          </div>
                        </th>
                        <td data-label="Status" class="px-3.5 py-2.5 whitespace-nowrap">
                          <span
                            class={cx(PILL_BASE, WORKER_STATUS_PILL_CLASSES[worker.status])}
                            data-worker-status={worker.status}
                          >
                            {WORKER_STATUS_LABELS[worker.status]}
                          </span>
                        </td>
                        <td data-label="Actor" class="px-3.5 py-2.5">
                          <div class="flex flex-col gap-0.5">
                            <span class="text-sm text-text-primary">{worker.actorDisplayName}</span>
                            <span class="font-mono text-xs text-text-muted">{worker.actorId}</span>
                          </div>
                        </td>
                        <td data-label="Role / Runtime / Lane" data-stack="true" class="px-3.5 py-2.5">
                          <div class="flex flex-wrap items-center gap-1.5">
                            <span
                              class={cx(
                                PILL_BASE,
                                getWorkerRolePillClass(worker.role),
                                "font-mono"
                              )}
                              data-worker-role={worker.role}
                            >
                              {worker.role}
                            </span>
                            <Show when={worker.role === "reviewer"}>
                              <span class={cx(PILL_NEUTRAL, "font-mono")}>
                                {worker.reviewFocus ?? "code"}
                              </span>
                            </Show>
                            <Show when={worker.isAdvisory}>
                              <span
                                class={cx(PILL_BASE, "bg-status-active-bg text-status-active-fg")}
                              >
                                advisory
                              </span>
                            </Show>
                            <span class={cx(PILL_NEUTRAL, "font-mono")}>{worker.runtime}</span>
                            <span class={PILL_LANE}>{worker.lane ?? "all lanes"}</span>
                          </div>
                        </td>
                        <td data-label="Concurrency / Active Jobs" data-stack="true" class="px-3.5 py-2.5">
                          <div class="flex flex-col gap-1.5">
                            <span class="font-mono text-xs tabular-nums text-text-primary">
                              {worker.activeJobs.length} / {worker.maxConcurrency}
                            </span>
                            <Show
                              when={worker.activeJobs.length > 0}
                              fallback={<span class="text-xs text-text-muted">No active jobs</span>}
                            >
                              <div class="flex flex-wrap gap-1">
                                <For each={worker.activeJobs}>
                                  {(job) => {
                                    const jobLabel = job.focus
                                      ? `${job.itemKey} (${job.focus})`
                                      : job.itemKey;
                                    return (
                                      <button
                                        type="button"
                                        class="cursor-pointer rounded border border-accent/40 bg-accent-soft px-2 py-0.5 font-mono text-xs font-medium text-accent transition-colors hover:border-accent forced-colors:border-[Highlight]"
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
                        <td data-label="Completed / Failed" class="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-primary">
                          {worker.completedCount} / {worker.failedCount}
                        </td>
                        <td data-label="Last Heartbeat" class="px-3.5 py-2.5 text-xs tabular-nums text-text-secondary whitespace-nowrap">
                          <time datetime={worker.lastHeartbeatAt} title={worker.lastHeartbeatAt}>
                            {formatTimestamp(worker.lastHeartbeatAt)}
                          </time>
                        </td>
                        <td data-label="Latest Event" class="max-w-56 px-3.5 py-2.5 text-xs">
                          <Show
                            when={worker.lastEvent}
                            fallback={<span class="text-text-muted">No events yet</span>}
                          >
                            {(lastEvent) => (
                              <div class="flex flex-col gap-0.5">
                                <div class="flex flex-wrap items-center gap-1.5">
                                  <span class="font-mono font-medium text-text-primary">
                                    {lastEvent()}
                                  </span>
                                  <span
                                    class={cx(
                                      PILL_BASE,
                                      "px-1.5 py-0 font-mono text-[10px] uppercase",
                                      WORKER_EVENT_LEVEL_CLASSES[worker.lastEventLevel ?? "info"]
                                    )}
                                  >
                                    {worker.lastEventLevel ?? "info"}
                                  </span>
                                </div>
                                <Show when={worker.lastEventMessage}>
                                  {(msg) => (
                                    <span
                                      class="truncate text-text-secondary"
                                      title={msg()}
                                    >
                                      {msg()}
                                    </span>
                                  )}
                                </Show>
                                <Show when={worker.lastEventAt}>
                                  {(eventAt) => (
                                    <time
                                      datetime={eventAt()}
                                      title={eventAt()}
                                      class="tabular-nums text-[11px] text-text-muted"
                                    >
                                      {formatTimestamp(eventAt())}
                                    </time>
                                  )}
                                </Show>
                              </div>
                            )}
                          </Show>
                        </td>
                        <td data-label="Logs" class="px-3.5 py-2.5 whitespace-nowrap">
                          <Button
                            size="sm"
                            variant={selectedClientId() === worker.clientId ? "primary" : "default"}
                            aria-label={`Inspect logs for ${worker.clientName}`}
                            aria-pressed={selectedClientId() === worker.clientId ? "true" : "false"}
                            onClick={() => handleToggleWorkerLogs(worker.clientId)}
                          >
                            <Terminal class="size-3.5 shrink-0" aria-hidden="true" />
                            <span>Logs</span>
                          </Button>
                        </td>
                      </tr>
                    )}
                  </For>
                </tbody>
              </table>
            </section>
          </Show>
        </div>

        <Show when={props.projectId}>
          {(projectId) => (
            <div
              ref={(el) => {
                logsPanelRef = el;
              }}
            >
              <WorkerLogsPanel
                projectId={projectId()}
                workers={stats().workers}
                selectedClientId={selectedClientId()}
                onSelectClientId={setSelectedClientId}
                latestWorkerLogBatch={props.latestWorkerLogBatch}
                socketConnected={props.socketConnected}
                onSelectWorkItem={props.onSelectWorkItem}
              />
            </div>
          )}
        </Show>

        <section
          tabindex={0}
          aria-labelledby={rolesCaptionId}
          class="responsive-table-wrap overflow-x-auto rounded-xl border border-border-subtle bg-surface"
        >
          <table data-responsive-table="true" class="w-full border-collapse text-left text-sm">
            <caption
              id={rolesCaptionId}
              class="border-b border-border-subtle bg-surface-muted/40 px-4 py-2.5 text-left text-xs font-semibold text-text-secondary"
            >
              Actor Role Breakdown
            </caption>
            <thead>
              <tr class="border-b border-border-subtle bg-surface-muted/60 text-xs font-semibold text-text-secondary">
                <th scope="col" class="px-3.5 py-2.5">
                  Role
                </th>
                <th scope="col" class="px-3.5 py-2.5">
                  Actors
                </th>
                <th scope="col" class="px-3.5 py-2.5">
                  Active Leases
                </th>
                <th scope="col" class="px-3.5 py-2.5">
                  Checkpoints
                </th>
                <th scope="col" class="px-3.5 py-2.5">
                  Turns Used
                </th>
                <th scope="col" class="px-3.5 py-2.5">
                  Spend USD
                </th>
                <th scope="col" class="px-3.5 py-2.5">
                  Review Findings
                </th>
                <th scope="col" class="px-3.5 py-2.5">
                  Approvals Decided
                </th>
              </tr>
            </thead>
            <tbody class="divide-y divide-border-subtle">
              <For each={stats().roleRows}>
                {(row) => (
                  <tr class="transition-colors hover:bg-surface-muted/40">
                    <th scope="row" class="px-3.5 py-2.5 text-xs font-semibold text-text-primary">
                      {ROLE_LABELS[row.role]}
                    </th>
                    <td data-label="Actors" class="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-secondary">
                      {row.actorCount}
                    </td>
                    <td data-label="Active Leases" class="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-secondary">
                      {row.activeLeases}
                    </td>
                    <td data-label="Checkpoints" class="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-secondary">
                      {row.checkpointsCount}
                    </td>
                    <td data-label="Turns Used" class="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-secondary">
                      {row.turnsUsed}
                    </td>
                    <td data-label="Spend USD" class="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-primary">
                      ${row.costUsdUsed.toFixed(2)}
                    </td>
                    <td data-label="Review Findings" class="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-secondary">
                      {row.reviewFindingsCount}
                    </td>
                    <td data-label="Approvals Decided" class="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-secondary">
                      {row.approvalsDecidedCount}
                    </td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </section>

        <section
          tabindex={0}
          aria-labelledby={budgetCaptionId}
          class="responsive-table-wrap overflow-x-auto rounded-xl border border-border-subtle bg-surface"
        >
          <table data-responsive-table="true" class="w-full border-collapse text-left text-sm">
            <caption
              id={budgetCaptionId}
              class="border-b border-border-subtle bg-surface-muted/40 px-4 py-2.5 text-left text-xs font-semibold text-text-secondary"
            >
              Per-Item Budget Utilization ({stats().items.length})
            </caption>
            <thead>
              <tr class="border-b border-border-subtle bg-surface-muted/60 text-xs font-semibold text-text-secondary">
                <th scope="col" class="px-3.5 py-2.5">
                  Work Item
                </th>
                <th scope="col" class="px-3.5 py-2.5">
                  Status
                </th>
                <th scope="col" class="px-3.5 py-2.5">
                  Attempts
                </th>
                <th scope="col" class="px-3.5 py-2.5">
                  Fix Rounds
                </th>
                <th scope="col" class="px-3.5 py-2.5">
                  Agent Turns
                </th>
                <th scope="col" class="px-3.5 py-2.5">
                  Spend USD
                </th>
              </tr>
            </thead>
            <tbody class="divide-y divide-border-subtle">
              <For each={stats().items}>
                {(item) => (
                  <tr class="transition-colors hover:bg-surface-muted/40">
                    <th scope="row" class="px-3.5 py-2.5 font-normal">
                      <button
                        type="button"
                        class="cursor-pointer border-0 bg-transparent p-0 text-left text-sm font-medium text-text-primary hover:text-accent hover:underline"
                        onClick={() => props.onSelectWorkItem(item.id)}
                      >
                        <span class="font-mono text-xs text-text-secondary">{item.itemKey}</span> —{" "}
                        {item.title}
                      </button>
                    </th>
                    <td data-label="Status" class="px-3.5 py-2.5 whitespace-nowrap">
                      <StatusBadge status={item.status} />
                    </td>
                    <td data-label="Attempts" class="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-secondary">
                      {item.attemptsUsed} / {item.budget.maxAttempts}
                    </td>
                    <td data-label="Fix Rounds" class="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-secondary">
                      {item.fixRoundsUsed} / {item.budget.maxFixRounds}
                    </td>
                    <td data-label="Agent Turns" data-stack="true" class="min-w-40 px-3.5 py-2.5">
                      <BudgetMeter
                        label="Turns"
                        used={item.turnsUsed}
                        max={item.budget.maxAgentTurns}
                        formatValue={(v) => String(v)}
                      />
                    </td>
                    <td data-label="Spend USD" data-stack="true" class="min-w-40 px-3.5 py-2.5">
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
