import { createEffect, createMemo, createSignal, createUniqueId, For, Show } from "solid-js";
import { compareReleaseVersions, formatReleaseVersion } from "../../../src/domain/release-version";
import {
  type ActorRole,
  type ProjectTelemetry,
  pauseProjectWorkers,
  resumeProjectWorkers,
  stopProjectWorkerJob,
  type WorkerActiveJob,
  type WorkerClientRecord,
  type WorkerClientRole,
  type WorkerClientStatus,
  type WorkerClientsResponse,
  type WorkerLogEntry,
  type WorkerLogLevel,
  type WorkItemRecord,
} from "../api";
import {
  BANNER_TONE_CLASSES,
  BudgetMeter,
  PILL_BASE,
  PILL_LANE,
  PILL_NEUTRAL,
  ROLE_PILL_CLASSES,
  StatusBadge,
} from "../components/StatusBadge";
import { Button } from "../components/ui/Button";
import { cx } from "../components/ui/classes";
import { Dialog } from "../components/ui/Dialog";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Coins,
  Cpu,
  Pause,
  Play,
  RefreshCw,
  Terminal,
} from "../components/ui/icons";
import { PaginationBar } from "../components/ui/PaginationBar";
import { type TabNavItem, Tabs, TabsNavList, TabsPanel } from "../components/ui/Tabs";
import { WorkerLogsPanel } from "../components/WorkerLogsPanel";
import {
  formatModelEffortLabel,
  formatTimestamp,
  formatTokenBreakdownTitle,
  formatTokenCount,
  formatUsd,
} from "../lib/format";
import {
  DEFAULT_TABLE_PAGE_SIZE,
  formatPaginationRange,
  type PageSize,
  paginateItems,
} from "../lib/pagination";
import { countConnectedWorkersByRole } from "../lib/workerCounts";

interface TelemetryViewProps {
  telemetry: ProjectTelemetry;
  fallbackItems: readonly WorkItemRecord[];
  workerClients?: WorkerClientsResponse | null;
  projectKey?: string | null;
  projectId?: string | null;
  latestWorkerLogBatch?: { seq: number; entries: readonly WorkerLogEntry[] } | null;
  socketConnected?: boolean;
  canWriteProjects?: boolean;
  controlPlaneVersion?: string | null;
  onMutated?: (message: string) => void;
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

const WORKER_ROLE_PILL_CLASSES: Record<WorkerClientRole, string> = {
  builder: ROLE_PILL_CLASSES.builder_agent,
  reviewer: ROLE_PILL_CLASSES.reviewer_agent,
  triage: ROLE_PILL_CLASSES.triage_agent,
};

type WorkerStatusFilter = "online" | "offline" | "all";

function workerFilterCaption(filter: WorkerStatusFilter, count: number): string {
  if (filter === "online") {
    return `Online worker clients (${count})`;
  }
  if (filter === "offline") {
    return `Offline worker clients (${count})`;
  }
  return `All worker clients (${count})`;
}

function WorkerConnectGuidance(props: {
  connectCommand: string;
  reviewerConnectCommand: string;
  triageConnectCommand: string;
}) {
  return (
    <div class="flex flex-col gap-2 rounded-lg border border-dashed border-border-strong bg-canvas p-4">
      <p class="m-0 text-sm font-semibold text-text-primary">
        No worker clients are registered for this project yet.
      </p>
      <p class="m-0 text-xs text-text-muted">
        Connect a local or remote builder daemon to execute ready tickets:
      </p>
      <pre class="m-0 overflow-x-auto rounded-md border border-border-subtle bg-surface p-2.5 font-mono text-xs text-text-primary">
        <code>{props.connectCommand}</code>
      </pre>
      <p class="mt-1 mb-0 text-xs text-text-muted">
        Connect a reviewer daemon to evaluate submitted work items:
      </p>
      <pre class="m-0 overflow-x-auto rounded-md border border-border-subtle bg-surface p-2.5 font-mono text-xs text-text-primary">
        <code>{props.reviewerConnectCommand}</code>
      </pre>
      <p class="mt-1 mb-0 text-xs text-text-muted">
        Connect a triage backlog daemon to specify and triage backlog items:
      </p>
      <pre class="m-0 overflow-x-auto rounded-md border border-border-subtle bg-surface p-2.5 font-mono text-xs text-text-primary">
        <code>{props.triageConnectCommand}</code>
      </pre>
    </div>
  );
}

function OnlineWorkersEmpty(props: { offlineCount: number; onViewOffline: () => void }) {
  return (
    <div class="flex flex-col items-start gap-2 rounded-lg border border-dashed border-border-strong bg-canvas p-4">
      <p class="m-0 text-sm font-semibold text-text-primary">
        No active workers are currently connected.
      </p>
      <Button size="sm" data-action="view-offline-workers" onClick={props.onViewOffline}>
        View offline workers ({props.offlineCount})
      </Button>
    </div>
  );
}

function OfflineWorkersEmpty() {
  return (
    <p class="m-0 rounded-lg border border-dashed border-border-strong bg-canvas p-4 text-sm text-text-secondary">
      No offline workers recorded.
    </p>
  );
}

function releasePlane(version: string | null | undefined): string | null {
  const trimmed = version?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

function workerVersionLabel(version: string | null | undefined): string | null {
  if (!version) {
    return null;
  }
  return formatReleaseVersion(version);
}

function WorkerRosterTable(props: {
  headingId: string;
  caption: string;
  workers: readonly WorkerClientRecord[];
  controlPlaneVersion?: string | null;
  selectedClientId: string | null;
  logsDrawerOpen: boolean;
  canWriteProjects?: boolean;
  onRequestStopJob?: (worker: WorkerClientRecord, job: WorkerActiveJob) => void;
  onInspectLogs: (clientId: string) => void;
  onSelectWorkItem: (workItemId: string) => void;
}) {
  return (
    <section
      tabindex={0}
      aria-labelledby={props.headingId}
      class="responsive-table-wrap overflow-x-auto rounded-lg border border-border-subtle"
    >
      <table data-responsive-table="true" class="w-full border-collapse text-left text-sm">
        <caption class="sr-only">{props.caption}</caption>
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
          <For each={props.workers}>
            {(worker) => {
              const logsPressed = () =>
                props.logsDrawerOpen && props.selectedClientId === worker.clientId;
              const versionLabel = () => workerVersionLabel(worker.version);
              const plane = () => releasePlane(props.controlPlaneVersion);
              const behindPlane = () => {
                const controlPlane = plane();
                return (
                  controlPlane !== null &&
                  compareReleaseVersions(worker.version, controlPlane) === "behind"
                );
              };
              return (
                <tr class="transition-colors hover:bg-surface-muted/40">
                  <th scope="row" class="px-3.5 py-2.5 font-normal">
                    <div class="flex flex-col gap-0.5">
                      <span class="font-medium text-text-primary">{worker.clientName}</span>
                      <span class="flex flex-wrap items-center gap-1.5 font-mono text-xs text-text-muted">
                        <span>
                          {worker.hostname}
                          {versionLabel() ? ` · ${versionLabel()}` : ""}
                        </span>
                        <Show when={behindPlane() && versionLabel() && plane()}>
                          <span
                            role="img"
                            class={cx(PILL_BASE, "bg-status-approval-bg text-status-approval-fg")}
                            data-version-skew="behind"
                            aria-label={`Daemon ${versionLabel()} is behind control plane ${formatReleaseVersion(plane() ?? "")}`}
                          >
                            update CLI
                          </span>
                        </Show>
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
                        class={cx(PILL_BASE, WORKER_ROLE_PILL_CLASSES[worker.role], "font-mono")}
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
                        <span class={cx(PILL_BASE, "bg-status-active-bg text-status-active-fg")}>
                          advisory
                        </span>
                      </Show>
                      <span class={cx(PILL_NEUTRAL, "font-mono")}>{worker.runtime}</span>
                      <Show when={worker.model}>
                        {(model) => (
                          <span class={cx(PILL_NEUTRAL, "font-mono")} data-worker-model={model()}>
                            {model()}
                          </span>
                        )}
                      </Show>
                      <Show when={worker.effort}>
                        {(effort) => (
                          <span class={cx(PILL_NEUTRAL, "font-mono")} data-worker-effort={effort()}>
                            {effort()}
                          </span>
                        )}
                      </Show>
                      <span class={PILL_LANE}>{worker.lane ?? "all lanes"}</span>
                    </div>
                  </td>
                  <td
                    data-label="Concurrency / Active Jobs"
                    data-stack="true"
                    class="px-3.5 py-2.5"
                  >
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
                                <div class="inline-flex items-center gap-1">
                                  <button
                                    type="button"
                                    class="cursor-pointer rounded border border-accent/40 bg-accent-soft px-2 py-0.5 font-mono text-xs font-medium text-accent transition-colors hover:border-accent forced-colors:border-[Highlight]"
                                    aria-label={`${jobLabel} — inspect work item`}
                                    onClick={() => props.onSelectWorkItem(job.workItemId)}
                                  >
                                    {jobLabel}
                                  </button>
                                  <Show
                                    when={
                                      props.canWriteProjects === true && worker.connected === true
                                    }
                                  >
                                    <Button
                                      size="sm"
                                      variant="danger"
                                      class="h-6 px-1.5 text-[11px]"
                                      data-action="stop-worker-job"
                                      aria-label={`Stop ${jobLabel} on ${worker.clientName}`}
                                      onClick={() => props.onRequestStopJob?.(worker, job)}
                                    >
                                      Stop
                                    </Button>
                                  </Show>
                                </div>
                              );
                            }}
                          </For>
                        </div>
                      </Show>
                    </div>
                  </td>
                  <td
                    data-label="Completed / Failed"
                    class="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-primary"
                  >
                    {worker.completedCount} / {worker.failedCount}
                  </td>
                  <td
                    data-label="Last Heartbeat"
                    class="px-3.5 py-2.5 text-xs tabular-nums text-text-secondary whitespace-nowrap"
                  >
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
                              <span class="truncate text-text-secondary" title={msg()}>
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
                      variant={logsPressed() ? "primary" : "default"}
                      aria-label={`Inspect logs for ${worker.clientName}`}
                      aria-pressed={logsPressed() ? "true" : "false"}
                      onClick={() => props.onInspectLogs(worker.clientId)}
                    >
                      <Terminal class="size-3.5 shrink-0" aria-hidden="true" />
                      <span>Logs</span>
                    </Button>
                  </td>
                </tr>
              );
            }}
          </For>
        </tbody>
      </table>
    </section>
  );
}

function WorkerFilterPanel(props: {
  headingId: string;
  filter: WorkerStatusFilter;
  totalCount: number;
  rows: readonly WorkerClientRecord[];
  offlineCount: number;
  connectCommand: string;
  reviewerConnectCommand: string;
  triageConnectCommand: string;
  controlPlaneVersion?: string | null;
  selectedClientId: string | null;
  logsDrawerOpen: boolean;
  canWriteProjects?: boolean;
  onRequestStopJob?: (worker: WorkerClientRecord, job: WorkerActiveJob) => void;
  onViewOffline: () => void;
  onInspectLogs: (clientId: string) => void;
  onSelectWorkItem: (workItemId: string) => void;
}) {
  return (
    <Show
      when={props.totalCount > 0}
      fallback={
        <WorkerConnectGuidance
          connectCommand={props.connectCommand}
          reviewerConnectCommand={props.reviewerConnectCommand}
          triageConnectCommand={props.triageConnectCommand}
        />
      }
    >
      <Show
        when={props.rows.length > 0}
        fallback={
          props.filter === "online" ? (
            <OnlineWorkersEmpty
              offlineCount={props.offlineCount}
              onViewOffline={props.onViewOffline}
            />
          ) : props.filter === "offline" ? (
            <OfflineWorkersEmpty />
          ) : null
        }
      >
        <WorkerRosterTable
          headingId={props.headingId}
          caption={workerFilterCaption(props.filter, props.rows.length)}
          workers={props.rows}
          controlPlaneVersion={props.controlPlaneVersion}
          selectedClientId={props.selectedClientId}
          logsDrawerOpen={props.logsDrawerOpen}
          canWriteProjects={props.canWriteProjects}
          onRequestStopJob={props.onRequestStopJob}
          onInspectLogs={props.onInspectLogs}
          onSelectWorkItem={props.onSelectWorkItem}
        />
      </Show>
    </Show>
  );
}

export function TelemetryView(props: TelemetryViewProps) {
  const headingId = createUniqueId();
  const workersHeadingId = createUniqueId();
  const rolesCaptionId = createUniqueId();
  const modelUsageCaptionId = createUniqueId();
  const budgetCaptionId = createUniqueId();

  const [selectedClientId, setSelectedClientId] = createSignal<string | null>(null);
  const [workerStatusFilter, setWorkerStatusFilter] = createSignal<WorkerStatusFilter>("online");
  const [logsDrawerOpen, setLogsDrawerOpen] = createSignal(false);
  const [dispatchBusy, setDispatchBusy] = createSignal(false);
  const [dispatchError, setDispatchError] = createSignal<string | null>(null);
  const [pauseReason, setPauseReason] = createSignal("");
  const [stopTarget, setStopTarget] = createSignal<{
    worker: WorkerClientRecord;
    job: WorkerActiveJob;
  } | null>(null);
  const [stopReason, setStopReason] = createSignal("");
  const [stopBusy, setStopBusy] = createSignal(false);
  const [stopError, setStopError] = createSignal<string | null>(null);
  const [budgetPage, setBudgetPage] = createSignal(1);
  const [budgetPageSize, setBudgetPageSize] = createSignal<PageSize>(DEFAULT_TABLE_PAGE_SIZE);

  const canWriteProjects = () => props.canWriteProjects === true;
  const dispatchPaused = () => props.workerClients?.dispatchPaused === true;
  const dispatchPausedAt = () => props.workerClients?.dispatchPausedAt ?? null;
  const dispatchPausedBy = () => props.workerClients?.dispatchPausedBy ?? null;
  const dispatchPausedReason = () => props.workerClients?.dispatchPausedReason ?? null;

  createEffect(
    () => props.projectId ?? null,
    () => {
      setSelectedClientId(null);
      setLogsDrawerOpen(false);
      setWorkerStatusFilter("online");
      setDispatchError(null);
      setPauseReason("");
      setStopTarget(null);
      setStopReason("");
      setStopBusy(false);
      setStopError(null);
      setBudgetPage(1);
    }
  );

  const handlePauseWorkers = async () => {
    const projectId = props.projectId;
    if (!projectId || dispatchBusy()) {
      return;
    }
    setDispatchBusy(true);
    setDispatchError(null);
    try {
      const trimmedReason = pauseReason().trim();
      await pauseProjectWorkers(projectId, trimmedReason ? { reason: trimmedReason } : undefined);
      setPauseReason("");
      props.onMutated?.("Worker dispatch paused.");
    } catch (error) {
      setDispatchError(
        error instanceof Error ? error.message : "Failed to update worker dispatch state."
      );
    } finally {
      setDispatchBusy(false);
    }
  };

  const handleResumeWorkers = async () => {
    const projectId = props.projectId;
    if (!projectId || dispatchBusy()) {
      return;
    }
    setDispatchBusy(true);
    setDispatchError(null);
    try {
      await resumeProjectWorkers(projectId);
      props.onMutated?.("Worker dispatch resumed.");
    } catch (error) {
      setDispatchError(
        error instanceof Error ? error.message : "Failed to update worker dispatch state."
      );
    } finally {
      setDispatchBusy(false);
    }
  };

  const openStopJobDialog = (worker: WorkerClientRecord, job: WorkerActiveJob) => {
    setStopReason("");
    setStopError(null);
    setStopTarget({ worker, job });
  };

  const closeStopJobDialog = () => {
    if (stopBusy()) {
      return;
    }
    setStopTarget(null);
    setStopReason("");
    setStopError(null);
  };

  const handleConfirmStopJob = async () => {
    const projectId = props.projectId;
    const target = stopTarget();
    if (!projectId || !target || stopBusy()) {
      return;
    }
    setStopBusy(true);
    setStopError(null);
    try {
      const trimmedReason = stopReason().trim();
      await stopProjectWorkerJob(projectId, {
        clientId: target.worker.clientId,
        runId: target.job.runId,
        ...(trimmedReason ? { reason: trimmedReason } : {}),
      });
      setStopTarget(null);
      setStopReason("");
      setStopError(null);
      props.onMutated?.(
        `Stop requested for ${target.job.itemKey} on ${target.worker.clientName}.`
      );
    } catch (error) {
      setStopError(error instanceof Error ? error.message : "Failed to force stop worker job.");
    } finally {
      setStopBusy(false);
    }
  };

  const openWorkerLogs = (clientId: string) => {
    setSelectedClientId(clientId);
    setLogsDrawerOpen(true);
  };

  const openAllWorkerLogs = () => {
    setSelectedClientId(null);
    setLogsDrawerOpen(true);
  };

  const closeLogsDrawer = () => {
    setLogsDrawerOpen(false);
    setSelectedClientId(null);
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
    const modelUsageRows = telemetry.modelUsageBreakdown ?? [];

    const connectedCount = props.workerClients?.connectedCount ?? 0;
    const idleCount = props.workerClients?.idleCount ?? 0;
    const busyCount = props.workerClients?.busyCount ?? 0;
    const drainingCount = props.workerClients?.drainingCount ?? 0;
    const workers = props.workerClients?.workers ?? [];
    const roleCounts = countConnectedWorkersByRole(workers);
    const resolvedProjectKey = props.projectKey ?? "<PROJECT_KEY>";

    return {
      items,
      doneCount,
      quarantinedCount,
      passRate,
      avgFixRounds,
      quarantineRate,
      roleRows,
      modelUsageRows,
      connectedCount,
      idleCount,
      busyCount,
      drainingCount,
      workers,
      builderCount: roleCounts.builder,
      reviewerCount: roleCounts.reviewer,
      triageCount: roleCounts.triage,
      connectCommand: `npm run builder -- --url <origin> --project ${resolvedProjectKey} --token <BUILDER_TOKEN>`,
      reviewerConnectCommand: `npm run reviewer -- --url <origin> --project ${resolvedProjectKey} --token <REVIEWER_TOKEN> --focus code`,
      triageConnectCommand: `npm run triage -- --url <origin> --project ${resolvedProjectKey} --token <TRIAGE_TOKEN>`,
    };
  });

  const budgetSlice = createMemo(() => paginateItems(stats().items, budgetPage(), budgetPageSize()));

  createEffect(
    () => {
      const totalPages = budgetSlice().totalPages;
      return budgetPage() > totalPages ? totalPages : null;
    },
    (clampedPage) => {
      if (clampedPage !== null) {
        setBudgetPage(clampedPage);
      }
    }
  );

  const onlineWorkers = createMemo(() => stats().workers.filter((worker) => worker.connected));
  const offlineWorkers = createMemo(() => stats().workers.filter((worker) => !worker.connected));
  const behindDaemonCount = createMemo(() => {
    const plane = releasePlane(props.controlPlaneVersion);
    if (plane === null) {
      return 0;
    }
    let count = 0;
    for (const worker of stats().workers) {
      if (
        worker.status !== "disconnected" &&
        compareReleaseVersions(worker.version, plane) === "behind"
      ) {
        count += 1;
      }
    }
    return count;
  });
  const selectedWorker = createMemo(() => {
    const clientId = selectedClientId();
    if (clientId === null) {
      return null;
    }
    return stats().workers.find((worker) => worker.clientId === clientId) ?? null;
  });

  const workerFilterTabs: readonly TabNavItem<WorkerStatusFilter>[] = [
    {
      value: "online",
      label: "Online",
      badgeText: () => String(onlineWorkers().length),
      badgeTone: () => (onlineWorkers().length > 0 ? "done" : "neutral"),
    },
    {
      value: "offline",
      label: "Offline",
      badgeText: () => String(offlineWorkers().length),
      badgeTone: "neutral",
    },
    {
      value: "all",
      label: "All",
      badgeText: () => String(stats().workers.length),
      badgeTone: "neutral",
    },
  ];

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

        <Show when={canWriteProjects() && Boolean(props.projectId)}>
          <div class="flex flex-wrap items-center gap-2">
            <Show
              when={dispatchPaused()}
              fallback={
                <>
                  <input
                    type="text"
                    aria-label="Pause reason (optional)"
                    placeholder="Pause reason (optional)"
                    maxlength={300}
                    value={pauseReason()}
                    disabled={dispatchBusy()}
                    onInput={(e) => setPauseReason(e.currentTarget.value)}
                    class="h-8 w-52 rounded-md border border-border-subtle bg-surface px-2.5 text-xs text-text-primary placeholder:text-text-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                  />
                  <Button
                    variant="default"
                    size="sm"
                    data-action="pause-workers"
                    disabled={dispatchBusy()}
                    onClick={handlePauseWorkers}
                  >
                    <Pause class="size-3.5 shrink-0" aria-hidden="true" />
                    <span>{dispatchBusy() ? "Pausing…" : "Pause Workers"}</span>
                  </Button>
                </>
              }
            >
              <Button
                variant="primary"
                size="sm"
                data-action="resume-workers"
                disabled={dispatchBusy()}
                onClick={handleResumeWorkers}
              >
                <Play class="size-3.5 shrink-0" aria-hidden="true" />
                <span>{dispatchBusy() ? "Resuming…" : "Resume Workers"}</span>
              </Button>
            </Show>
          </div>
        </Show>
      </div>

      <Show when={dispatchError()}>
        {(msg) => (
          <div
            role="alert"
            class="rounded-lg border border-status-quarantine-fg/40 bg-status-quarantine-bg px-3.5 py-2 text-xs font-medium text-status-quarantine-fg"
          >
            {msg()}
          </div>
        )}
      </Show>

      <Show when={dispatchPaused()}>
        <div
          role="status"
          data-dispatch-paused-banner="true"
          class="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-status-active-fg/40 bg-status-active-bg/60 p-3.5 text-text-primary sm:p-4"
        >
          <div class="flex min-w-0 items-start gap-2.5">
            <Pause class="mt-0.5 size-4 shrink-0 text-status-active-fg" aria-hidden="true" />
            <div class="flex min-w-0 flex-col gap-0.5">
              <span class="text-sm font-semibold text-status-active-fg">Dispatch Paused</span>
              <p class="m-0 text-xs text-text-secondary">
                New task and review claims are halted.
                <Show when={dispatchPausedBy()}>{(actorId) => <> Paused by {actorId()}</>}</Show>
                <Show when={dispatchPausedAt()}>
                  {(ts) => (
                    <>
                      {" "}
                      at{" "}
                      <time datetime={ts()} title={ts()}>
                        {formatTimestamp(ts())}
                      </time>
                    </>
                  )}
                </Show>
                <Show when={dispatchPausedReason()}>{(reason) => <> · Reason: {reason()}</>}</Show>
              </p>
            </div>
          </div>
          <Show
            when={stats().busyCount > 0}
            fallback={
              <span class={cx(PILL_BASE, "bg-status-done-bg text-status-done-fg")}>
                0 busy — safe to upgrade
              </span>
            }
          >
            <span class={cx(PILL_BASE, "bg-status-active-bg text-status-active-fg tabular-nums")}>
              Draining: {stats().busyCount} busy {stats().busyCount === 1 ? "job" : "jobs"} in
              flight
            </span>
          </Show>
        </div>
      </Show>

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
          <div class="flex flex-wrap items-center gap-2">
            <Show
              when={
                props.telemetry.totals.costUsdUsed === 0 &&
                (props.telemetry.totals.unpricedRunCount ?? 0) > 0
              }
              fallback={
                <>
                  <span class="text-2xl font-semibold tracking-tight tabular-nums text-text-primary">
                    {formatUsd(props.telemetry.totals.costUsdUsed)}
                  </span>
                  <Show when={(props.telemetry.totals.unpricedRunCount ?? 0) > 0}>
                    <span
                      class={cx(PILL_BASE, "bg-status-active-bg text-status-active-fg")}
                      data-cost-source="unpriced"
                    >
                      +{props.telemetry.totals.unpricedRunCount} unpriced
                    </span>
                  </Show>
                </>
              }
            >
              <span class="text-2xl font-semibold tracking-tight text-text-primary">Unpriced</span>
              <span
                class={cx(PILL_BASE, "bg-status-active-bg text-status-active-fg")}
                data-cost-source="unpriced"
              >
                unpriced
              </span>
            </Show>
          </div>
          <div class="text-xs text-text-secondary tabular-nums">
            {props.telemetry.totals.turnsUsed} turns · {props.telemetry.totals.attemptsUsed} lease
            attempt(s)
          </div>
          <div
            class="text-[11px] text-text-muted tabular-nums"
            title={formatTokenBreakdownTitle(
              props.telemetry.totals.inputTokens ?? 0,
              props.telemetry.totals.outputTokens ?? 0,
              props.telemetry.totals.cachedTokens ?? 0
            )}
          >
            {formatTokenCount(props.telemetry.totals.inputTokens ?? 0)} in ·{" "}
            {formatTokenCount(props.telemetry.totals.outputTokens ?? 0)} out ·{" "}
            {formatTokenCount(props.telemetry.totals.cachedTokens ?? 0)} cached
            <Show when={(props.telemetry.totals.unpricedRunCount ?? 0) > 0}>
              {" "}
              · {props.telemetry.totals.unpricedRunCount} unpriced run(s)
            </Show>
          </div>
        </div>

        <div class="col-span-2 flex flex-col gap-1.5 rounded-xl border border-border-subtle bg-surface p-3.5 sm:p-4 shadow-2xs lg:col-span-1">
          <div class="flex items-center justify-between gap-2 text-xs font-medium text-text-muted">
            <span>Connected Workers</span>
            <Cpu class="size-4 text-accent" aria-hidden="true" />
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <span class="text-2xl font-semibold tracking-tight tabular-nums text-text-primary">
              {stats().connectedCount}
            </span>
            <Show when={dispatchPaused()}>
              <span
                data-dispatch-paused="true"
                class={cx(PILL_BASE, "bg-status-active-bg text-status-active-fg")}
              >
                <Pause class="size-3 shrink-0" aria-hidden="true" />
                <span>Paused</span>
              </span>
            </Show>
          </div>
          <div class="text-xs text-text-secondary tabular-nums">
            {stats().idleCount} idle · {stats().busyCount} busy · {stats().drainingCount} draining ·{" "}
            {stats().builderCount} builder · {stats().reviewerCount} reviewer ·{" "}
            {stats().triageCount} triage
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
                {stats().reviewerCount} reviewer · {stats().triageCount} triage
              </p>
            </div>
            <Show when={Boolean(props.projectId)}>
              <Button size="sm" data-action="open-all-worker-logs" onClick={openAllWorkerLogs}>
                <Terminal class="size-3.5 shrink-0" aria-hidden="true" />
                <span>All Logs</span>
              </Button>
            </Show>
          </div>

          <Show when={behindDaemonCount() > 0}>
            <div
              role="status"
              data-version-skew-banner="true"
              class={cx(
                "flex items-start gap-2 rounded-lg border px-3.5 py-2.5 text-sm font-medium",
                BANNER_TONE_CLASSES.warning
              )}
            >
              <AlertTriangle class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <span>
                {behindDaemonCount()} {behindDaemonCount() === 1 ? "daemon is" : "daemons are"}{" "}
                behind control plane{" "}
                {formatReleaseVersion(releasePlane(props.controlPlaneVersion) ?? "")}. Upgrade
                projectz-worker, projectz-builder, projectz-reviewer, projectz-triage, and
                projectz-onboard together.
              </span>
            </div>
          </Show>

          <Tabs
            value={workerStatusFilter()}
            onValueChange={setWorkerStatusFilter}
            class="flex flex-col gap-3"
          >
            <TabsNavList ariaLabel="Filter worker clients by status" items={workerFilterTabs} />
            <TabsPanel value="online">
              <Show when={workerStatusFilter() === "online"}>
                <WorkerFilterPanel
                  headingId={workersHeadingId}
                  filter="online"
                  totalCount={stats().workers.length}
                  rows={onlineWorkers()}
                  offlineCount={offlineWorkers().length}
                  connectCommand={stats().connectCommand}
                  reviewerConnectCommand={stats().reviewerConnectCommand}
                  triageConnectCommand={stats().triageConnectCommand}
                  controlPlaneVersion={props.controlPlaneVersion}
                  selectedClientId={selectedClientId()}
                  logsDrawerOpen={logsDrawerOpen()}
                  canWriteProjects={canWriteProjects()}
                  onRequestStopJob={openStopJobDialog}
                  onViewOffline={() => setWorkerStatusFilter("offline")}
                  onInspectLogs={openWorkerLogs}
                  onSelectWorkItem={props.onSelectWorkItem}
                />
              </Show>
            </TabsPanel>
            <TabsPanel value="offline">
              <Show when={workerStatusFilter() === "offline"}>
                <WorkerFilterPanel
                  headingId={workersHeadingId}
                  filter="offline"
                  totalCount={stats().workers.length}
                  rows={offlineWorkers()}
                  offlineCount={offlineWorkers().length}
                  connectCommand={stats().connectCommand}
                  reviewerConnectCommand={stats().reviewerConnectCommand}
                  triageConnectCommand={stats().triageConnectCommand}
                  controlPlaneVersion={props.controlPlaneVersion}
                  selectedClientId={selectedClientId()}
                  logsDrawerOpen={logsDrawerOpen()}
                  canWriteProjects={canWriteProjects()}
                  onRequestStopJob={openStopJobDialog}
                  onViewOffline={() => setWorkerStatusFilter("offline")}
                  onInspectLogs={openWorkerLogs}
                  onSelectWorkItem={props.onSelectWorkItem}
                />
              </Show>
            </TabsPanel>
            <TabsPanel value="all">
              <Show when={workerStatusFilter() === "all"}>
                <WorkerFilterPanel
                  headingId={workersHeadingId}
                  filter="all"
                  totalCount={stats().workers.length}
                  rows={stats().workers}
                  offlineCount={offlineWorkers().length}
                  connectCommand={stats().connectCommand}
                  reviewerConnectCommand={stats().reviewerConnectCommand}
                  triageConnectCommand={stats().triageConnectCommand}
                  controlPlaneVersion={props.controlPlaneVersion}
                  selectedClientId={selectedClientId()}
                  logsDrawerOpen={logsDrawerOpen()}
                  canWriteProjects={canWriteProjects()}
                  onRequestStopJob={openStopJobDialog}
                  onViewOffline={() => setWorkerStatusFilter("offline")}
                  onInspectLogs={openWorkerLogs}
                  onSelectWorkItem={props.onSelectWorkItem}
                />
              </Show>
            </TabsPanel>
          </Tabs>
        </div>

        <Dialog
          open={stopTarget() !== null}
          onOpenChange={(nextOpen) => {
            if (!nextOpen && !stopBusy()) {
              closeStopJobDialog();
            }
          }}
          title={stopTarget() ? `Force stop ${stopTarget()?.job.itemKey}?` : "Force stop job?"}
          description={
            stopTarget() ? (
              <>
                Terminates the running process group for{" "}
                <span class="font-mono font-medium text-text-primary">
                  {stopTarget()?.job.itemKey}
                </span>{" "}
                on{" "}
                <span class="font-medium text-text-primary">
                  {stopTarget()?.worker.clientName}
                </span>{" "}
                and releases the lease without crashing the worker daemon.
              </>
            ) : undefined
          }
          footer={
            <>
              <Button disabled={stopBusy()} onClick={closeStopJobDialog}>
                Cancel
              </Button>
              <Button
                variant="danger"
                data-action="confirm-stop-worker-job"
                disabled={stopBusy()}
                onClick={handleConfirmStopJob}
              >
                {stopBusy() ? "Stopping…" : "Force Stop"}
              </Button>
            </>
          }
        >
          <Show when={stopTarget()}>
            {(target) => (
              <div class="flex flex-col gap-3">
                <p class="m-0 text-xs text-text-secondary">
                  Active run <span class="font-mono text-text-primary">{target().job.runId}</span>{" "}
                  for <span class="font-mono text-text-primary">{target().job.itemKey}</span> on{" "}
                  <span class="font-medium text-text-primary">{target().worker.clientName}</span>{" "}
                  will be aborted. The worker stays connected for future tasks.
                </p>
                <label class="flex flex-col gap-1.5 text-xs font-medium text-text-secondary">
                  <span>Reason (optional)</span>
                  <input
                    type="text"
                    aria-label="Stop reason (optional)"
                    placeholder="Reason (optional)"
                    maxlength={300}
                    value={stopReason()}
                    disabled={stopBusy()}
                    onInput={(e) => setStopReason(e.currentTarget.value)}
                    class="h-9 w-full rounded-md border border-border-subtle bg-surface px-2.5 text-sm text-text-primary placeholder:text-text-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring disabled:opacity-50"
                  />
                </label>
                <Show when={stopError()}>
                  {(msg) => (
                    <div
                      role="alert"
                      class="rounded-lg border border-status-quarantine-fg/40 bg-status-quarantine-bg px-3 py-2 text-xs font-medium text-status-quarantine-fg"
                    >
                      {msg()}
                    </div>
                  )}
                </Show>
              </div>
            )}
          </Show>
        </Dialog>

        <Show when={props.projectId}>
          {(projectId) => (
            <Dialog
              variant="drawer"
              open={logsDrawerOpen()}
              onOpenChange={(nextOpen) => {
                if (!nextOpen) {
                  closeLogsDrawer();
                }
              }}
              title={
                selectedWorker()
                  ? `Worker Logs — ${selectedWorker()?.clientName}`
                  : selectedClientId()
                    ? `Worker Logs — ${selectedClientId()}`
                    : "Worker Activity & Logs"
              }
              description={
                selectedWorker()
                  ? `${selectedWorker()?.hostname}${workerVersionLabel(selectedWorker()?.version) ? ` · ${workerVersionLabel(selectedWorker()?.version)}` : ""} · ${selectedWorker()?.actorDisplayName}`
                  : "Live activity and recent logs across all project workers."
              }
              headerMeta={
                <div class="flex flex-wrap items-center gap-1.5">
                  <span
                    class={cx(
                      PILL_BASE,
                      props.socketConnected
                        ? "bg-status-done-bg text-status-done-fg"
                        : "bg-status-muted-bg text-status-muted-fg"
                    )}
                    data-stream-state={props.socketConnected ? "live" : "offline"}
                  >
                    <span
                      class={cx(
                        "size-1.5 rounded-full",
                        props.socketConnected ? "bg-status-done-fg" : "bg-status-muted-fg"
                      )}
                      aria-hidden="true"
                    />
                    {props.socketConnected ? "Live" : "Offline"}
                  </span>
                  <Show when={selectedWorker()}>
                    {(selected) => (
                      <>
                        <span
                          class={cx(PILL_BASE, WORKER_STATUS_PILL_CLASSES[selected().status])}
                          data-worker-status={selected().status}
                        >
                          {WORKER_STATUS_LABELS[selected().status]}
                        </span>
                        <span
                          class={cx(
                            PILL_BASE,
                            WORKER_ROLE_PILL_CLASSES[selected().role],
                            "font-mono"
                          )}
                          data-worker-role={selected().role}
                        >
                          {selected().role}
                        </span>
                        <span class={cx(PILL_NEUTRAL, "font-mono")}>{selected().runtime}</span>
                      </>
                    )}
                  </Show>
                </div>
              }
            >
              <Show when={logsDrawerOpen()}>
                <WorkerLogsPanel
                  embedded
                  projectId={projectId()}
                  workers={stats().workers}
                  selectedClientId={selectedClientId()}
                  onSelectClientId={setSelectedClientId}
                  latestWorkerLogBatch={props.latestWorkerLogBatch}
                  socketConnected={props.socketConnected}
                  onSelectWorkItem={(workItemId) => {
                    closeLogsDrawer();
                    props.onSelectWorkItem(workItemId);
                  }}
                />
              </Show>
            </Dialog>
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
                  Tokens (In / Out / Cached)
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
                {(row) => {
                  const inputTokens = () => row.inputTokens ?? 0;
                  const outputTokens = () => row.outputTokens ?? 0;
                  const cachedTokens = () => row.cachedTokens ?? 0;
                  const unpricedRuns = () => row.unpricedRunCount ?? 0;
                  const hasTokens = () =>
                    inputTokens() > 0 || outputTokens() > 0 || cachedTokens() > 0;
                  return (
                    <tr class="transition-colors hover:bg-surface-muted/40">
                      <th scope="row" class="px-3.5 py-2.5 text-xs font-semibold text-text-primary">
                        {ROLE_LABELS[row.role]}
                      </th>
                      <td
                        data-label="Actors"
                        class="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-secondary"
                      >
                        {row.actorCount}
                      </td>
                      <td
                        data-label="Active Leases"
                        class="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-secondary"
                      >
                        {row.activeLeases}
                      </td>
                      <td
                        data-label="Checkpoints"
                        class="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-secondary"
                      >
                        {row.checkpointsCount}
                      </td>
                      <td
                        data-label="Turns Used"
                        class="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-secondary"
                      >
                        {row.turnsUsed}
                      </td>
                      <td
                        data-label="Tokens (In / Out / Cached)"
                        data-stack="true"
                        class="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-secondary whitespace-nowrap"
                      >
                        <Show when={hasTokens()} fallback={<span>—</span>}>
                          <span
                            title={formatTokenBreakdownTitle(
                              inputTokens(),
                              outputTokens(),
                              cachedTokens()
                            )}
                          >
                            {formatTokenCount(inputTokens())} / {formatTokenCount(outputTokens())} /{" "}
                            {formatTokenCount(cachedTokens())}
                          </span>
                        </Show>
                      </td>
                      <td
                        data-label="Spend USD"
                        data-stack="true"
                        class="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-primary whitespace-nowrap"
                      >
                        <Show
                          when={row.costUsdUsed === 0 && unpricedRuns() > 0}
                          fallback={
                            <div class="flex flex-wrap items-center gap-1.5">
                              <span>{formatUsd(row.costUsdUsed)}</span>
                              <Show when={unpricedRuns() > 0}>
                                <span
                                  class={cx(
                                    PILL_BASE,
                                    "font-sans bg-status-active-bg text-status-active-fg"
                                  )}
                                  data-cost-source="unpriced"
                                >
                                  +{unpricedRuns()} unpriced
                                </span>
                              </Show>
                            </div>
                          }
                        >
                          <div class="flex flex-wrap items-center gap-1.5">
                            <span
                              class={cx(
                                PILL_BASE,
                                "font-sans bg-status-active-bg text-status-active-fg"
                              )}
                              data-cost-source="unpriced"
                            >
                              Unpriced
                            </span>
                            <span class="font-sans text-[11px] text-text-muted">
                              {unpricedRuns()} run(s)
                            </span>
                          </div>
                        </Show>
                      </td>
                      <td
                        data-label="Review Findings"
                        class="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-secondary"
                      >
                        {row.reviewFindingsCount}
                      </td>
                      <td
                        data-label="Approvals Decided"
                        class="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-secondary"
                      >
                        {row.approvalsDecidedCount}
                      </td>
                    </tr>
                  );
                }}
              </For>
            </tbody>
          </table>
        </section>

        <section
          tabindex={0}
          aria-labelledby={modelUsageCaptionId}
          class="responsive-table-wrap overflow-x-auto rounded-xl border border-border-subtle bg-surface"
        >
          <table data-responsive-table="true" class="w-full border-collapse text-left text-sm">
            <caption
              id={modelUsageCaptionId}
              class="border-b border-border-subtle bg-surface-muted/40 px-4 py-2.5 text-left text-xs font-semibold text-text-secondary"
            >
              Model &amp; Effort Breakdown ({stats().modelUsageRows.length})
            </caption>
            <thead>
              <tr class="border-b border-border-subtle bg-surface-muted/60 text-xs font-semibold text-text-secondary">
                <th scope="col" class="px-3.5 py-2.5">
                  Runtime
                </th>
                <th scope="col" class="px-3.5 py-2.5">
                  Model
                </th>
                <th scope="col" class="px-3.5 py-2.5">
                  Effort
                </th>
                <th scope="col" class="px-3.5 py-2.5">
                  Runs
                </th>
                <th scope="col" class="px-3.5 py-2.5">
                  Turns
                </th>
                <th scope="col" class="px-3.5 py-2.5">
                  Tokens (In / Out / Cached)
                </th>
                <th scope="col" class="px-3.5 py-2.5">
                  Spend USD
                </th>
              </tr>
            </thead>
            <tbody class="divide-y divide-border-subtle">
              <Show
                when={stats().modelUsageRows.length > 0}
                fallback={
                  <tr>
                    <td colspan={7} class="px-4 py-6 text-center text-xs text-text-muted">
                      No model usage recorded yet.
                    </td>
                  </tr>
                }
              >
                <For each={stats().modelUsageRows}>
                  {(row) => {
                    const hasTokens = () =>
                      row.inputTokens > 0 || row.outputTokens > 0 || row.cachedTokens > 0;
                    const unpricedRuns = () => row.unpricedRunCount;
                    return (
                      <tr class="transition-colors hover:bg-surface-muted/40">
                        <th scope="row" class="px-3.5 py-2.5 font-normal whitespace-nowrap">
                          <span class={cx(PILL_NEUTRAL, "font-mono")}>{row.runtime}</span>
                        </th>
                        <td
                          data-label="Model"
                          class="px-3.5 py-2.5 font-mono text-xs text-text-primary"
                        >
                          {row.model ?? "—"}
                        </td>
                        <td
                          data-label="Effort"
                          class="px-3.5 py-2.5 font-mono text-xs text-text-secondary whitespace-nowrap"
                        >
                          {row.effort ?? "—"}
                        </td>
                        <td
                          data-label="Runs"
                          class="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-secondary"
                        >
                          {row.runCount}
                        </td>
                        <td
                          data-label="Turns"
                          class="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-secondary"
                        >
                          {row.turnsUsed}
                        </td>
                        <td
                          data-label="Tokens (In / Out / Cached)"
                          data-stack="true"
                          class="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-secondary whitespace-nowrap"
                        >
                          <Show when={hasTokens()} fallback={<span>—</span>}>
                            <span
                              title={formatTokenBreakdownTitle(
                                row.inputTokens,
                                row.outputTokens,
                                row.cachedTokens
                              )}
                            >
                              {formatTokenCount(row.inputTokens)} /{" "}
                              {formatTokenCount(row.outputTokens)} /{" "}
                              {formatTokenCount(row.cachedTokens)}
                            </span>
                          </Show>
                        </td>
                        <td
                          data-label="Spend USD"
                          data-stack="true"
                          class="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-primary whitespace-nowrap"
                        >
                          <Show
                            when={row.costUsdUsed === 0 && unpricedRuns() > 0}
                            fallback={
                              <div class="flex flex-wrap items-center gap-1.5">
                                <span>{formatUsd(row.costUsdUsed)}</span>
                                <Show when={unpricedRuns() > 0}>
                                  <span
                                    class={cx(
                                      PILL_BASE,
                                      "font-sans bg-status-active-bg text-status-active-fg"
                                    )}
                                    data-cost-source="unpriced"
                                  >
                                    +{unpricedRuns()} unpriced
                                  </span>
                                </Show>
                              </div>
                            }
                          >
                            <div class="flex flex-wrap items-center gap-1.5">
                              <span
                                class={cx(
                                  PILL_BASE,
                                  "font-sans bg-status-active-bg text-status-active-fg"
                                )}
                                data-cost-source="unpriced"
                              >
                                Unpriced
                              </span>
                              <span class="font-sans text-[11px] text-text-muted">
                                {unpricedRuns()} run(s)
                              </span>
                            </div>
                          </Show>
                        </td>
                      </tr>
                    );
                  }}
                </For>
              </Show>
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
              Per-Item Budget Utilization (
              {stats().items.length === 0 ? "0" : formatPaginationRange(budgetSlice())})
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
                  Tokens
                </th>
                <th scope="col" class="px-3.5 py-2.5">
                  Spend USD
                </th>
              </tr>
            </thead>
            <tbody class="divide-y divide-border-subtle">
              <For each={budgetSlice().items}>
                {(item) => {
                  const itemUsage = () => props.telemetry.usageByWorkItemId?.[item.id];
                  const itemModelTags = () => props.telemetry.modelsByWorkItemId?.[item.id] ?? [];
                  const inputTokens = () => itemUsage()?.inputTokens ?? 0;
                  const outputTokens = () => itemUsage()?.outputTokens ?? 0;
                  const cachedTokens = () => itemUsage()?.cachedTokens ?? 0;
                  const unpricedRuns = () => itemUsage()?.unpricedRunCount ?? 0;
                  const hasTokens = () =>
                    inputTokens() > 0 || outputTokens() > 0 || cachedTokens() > 0;
                  return (
                    <tr class="transition-colors hover:bg-surface-muted/40">
                      <th scope="row" class="px-3.5 py-2.5 font-normal">
                        <button
                          type="button"
                          class="cursor-pointer border-0 bg-transparent p-0 text-left text-sm font-medium text-text-primary hover:text-accent hover:underline"
                          onClick={() => props.onSelectWorkItem(item.id)}
                        >
                          <span class="font-mono text-xs text-text-secondary">{item.itemKey}</span>{" "}
                          — {item.title}
                        </button>
                        <Show when={itemModelTags().length > 0}>
                          <div class="mt-1 flex flex-wrap gap-1">
                            <For each={itemModelTags()}>
                              {(tag) => {
                                const label = () =>
                                  formatModelEffortLabel(tag.runtime, tag.model, tag.effort);
                                return (
                                  <span
                                    class={cx(PILL_NEUTRAL, "px-1.5 py-0 font-mono text-[11px]")}
                                    data-model-tag={label()}
                                    title={`${tag.runCount} run(s)`}
                                  >
                                    {label()}
                                  </span>
                                );
                              }}
                            </For>
                          </div>
                        </Show>
                      </th>
                      <td data-label="Status" class="px-3.5 py-2.5 whitespace-nowrap">
                        <StatusBadge status={item.status} />
                      </td>
                      <td
                        data-label="Attempts"
                        class="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-secondary"
                      >
                        {item.attemptsUsed} / {item.budget.maxAttempts}
                      </td>
                      <td
                        data-label="Fix Rounds"
                        class="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-secondary"
                      >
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
                      <td
                        data-label="Tokens"
                        class="px-3.5 py-2.5 font-mono text-xs tabular-nums text-text-secondary whitespace-nowrap"
                      >
                        <Show when={hasTokens()} fallback={<span>—</span>}>
                          <span
                            title={formatTokenBreakdownTitle(
                              inputTokens(),
                              outputTokens(),
                              cachedTokens()
                            )}
                          >
                            {formatTokenCount(inputTokens())} / {formatTokenCount(outputTokens())} /{" "}
                            {formatTokenCount(cachedTokens())}
                          </span>
                        </Show>
                      </td>
                      <td data-label="Spend USD" data-stack="true" class="min-w-40 px-3.5 py-2.5">
                        <Show
                          when={item.costUsdUsed === 0 && unpricedRuns() > 0}
                          fallback={
                            <div class="flex flex-col gap-1">
                              <BudgetMeter
                                label="USD"
                                used={item.costUsdUsed}
                                max={item.budget.maxCostUsd}
                                formatValue={formatUsd}
                              />
                              <Show when={unpricedRuns() > 0}>
                                <span
                                  class={cx(
                                    PILL_BASE,
                                    "w-fit bg-status-active-bg text-status-active-fg"
                                  )}
                                  data-cost-source="unpriced"
                                >
                                  +{unpricedRuns()} unpriced
                                </span>
                              </Show>
                            </div>
                          }
                        >
                          <div class="flex flex-wrap items-center gap-1.5 text-xs">
                            <span
                              class={cx(PILL_BASE, "bg-status-active-bg text-status-active-fg")}
                              data-cost-source="unpriced"
                            >
                              Unpriced
                            </span>
                            <span class="text-[11px] text-text-muted tabular-nums">
                              {unpricedRuns()} unpriced run(s) · max{" "}
                              {formatUsd(item.budget.maxCostUsd)}
                            </span>
                          </div>
                        </Show>
                      </td>
                    </tr>
                  );
                }}
              </For>
            </tbody>
          </table>
        </section>
        <PaginationBar
          ariaLabel="Per-item budget pagination"
          page={budgetSlice().page}
          pageSize={budgetPageSize()}
          totalItems={stats().items.length}
          defaultPageSize={DEFAULT_TABLE_PAGE_SIZE}
          showPageSizeSelect={true}
          onPageChange={(next) => setBudgetPage(next)}
          onPageSizeChange={(next) => {
            setBudgetPageSize(next);
            setBudgetPage(1);
          }}
        />
      </div>
    </section>
  );
}
