import { randomUUID } from "node:crypto";
import { type ExecutableEffect, initialTransition, transition } from "xstate";
import { compareReleaseVersions } from "../../src/domain/release-version";
import type {
  ReleaseLeaseResponse,
  UsageReportInput,
  UsageReportResponse,
} from "../../src/domain/schemas";
import type {
  ReleaseReviewResponse,
  RenewReviewResponse,
  WorkerActiveJob,
  WorkerBacklogTicket,
  WorkerReadyTicket,
  WorkerReviewTicket,
  WorkerServerToClientMessage,
} from "../../src/domain/worker-protocol";
import { resolveEffectiveModelAndEffort } from "./agents/helpers";
import { createDefaultAgentProcess } from "./agents/process";
import { getCodingAgentAdapter } from "./agents/registry";
import type { AgentProcessAccess } from "./agents/types";
import {
  type ClaimBacklogTaskOutcome,
  type ClaimReviewOutcome,
  type ClaimTaskOutcome,
  ProjectzApiClient,
  ProjectzApiError,
  type RenewLeaseResult,
  type ReportUsageOptions,
  type ResolvedProject,
} from "./api-client";
import type { WorkerClientConfig } from "./config";
import {
  createConsoleWorkerLogger,
  createForwardingWorkerLogger,
  WorkerLogForwarder,
  type WorkerLogger,
} from "./logger";
import {
  classifyLeaseError,
  type WorkerJobEmittedEvent,
  type WorkerJobMachineEvent,
  type WorkerJobSnapshot,
  workerJobMachine,
} from "./machines/workerJobMachine";
import {
  deriveHeartbeatStatus,
  getEffectiveConcurrency,
  type WorkerHeartbeatStatus,
  type WorkerQueueEntry,
  type WorkerRunnerEmittedEvent,
  type WorkerRunnerMachineEvent,
  type WorkerRunnerSnapshot,
  workerRunnerMachine,
} from "./machines/workerRunnerMachine";
import { buildReviewerAgentPrompt, buildTriageAgentPrompt, buildWorkerAgentPrompt } from "./prompts";
import {
  buildDefaultBranchName,
  buildSpawnCommand,
  getEffortWarning,
  type PreClaimResult,
  type PreparedReviewWorktree,
  prepareReviewWorktree,
  prepareWorktreeIfConfigured,
  type SpawnAgentProcessOptions,
  type SpawnCommandContext,
  type SpawnCommandSpec,
  type SpawnedAgentHandle,
  spawnAgentProcess,
} from "./spawner";
import {
  WorkerWebSocketClient,
  type WorkerWebSocketFactory,
  type WorkerWebSocketLike,
} from "./ws-client";

const USAGE_REPORT_RETRY_DELAYS_MS = [1_000, 2_000] as const;
const USAGE_REPORT_TOTAL_TIMEOUT_MS = 20_000;

function isRetryableUsageError(error: unknown): boolean {
  const status = error instanceof ProjectzApiError ? error.status : null;
  return classifyLeaseError(status) === "transient";
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export interface WorkerApiClientLike {
  resolveProject(projectIdOrKey: string): Promise<ResolvedProject>;
  listReadyTasks(projectId: string, lane?: string): Promise<WorkerReadyTicket[]>;
  claimTask(workItemId: string, ttlSeconds?: number): Promise<ClaimTaskOutcome>;
  renewLease(
    workItemId: string,
    fencingToken: number,
    ttlSeconds?: number
  ): Promise<RenewLeaseResult>;
  releaseLease?(
    workItemId: string,
    fencingToken: number,
    reason?: string
  ): Promise<ReleaseLeaseResponse>;
  listReviewTasks?(
    projectId: string,
    options?: { focus?: string; lane?: string; limit?: number }
  ): Promise<WorkerReviewTicket[]>;
  claimReview?(
    workItemId: string,
    input: { focus?: string; reviewedSha: string; ttlSeconds?: number }
  ): Promise<ClaimReviewOutcome>;
  renewReview?(
    workItemId: string,
    leaseId: string,
    ttlSeconds?: number
  ): Promise<RenewReviewResponse>;
  releaseReview?(
    workItemId: string,
    leaseId: string,
    reason?: string
  ): Promise<ReleaseReviewResponse>;
  listBacklogTasks?(
    projectId: string,
    lane?: string,
    limit?: number
  ): Promise<WorkerBacklogTicket[]>;
  claimBacklogTask?(workItemId: string, ttlSeconds?: number): Promise<ClaimBacklogTaskOutcome>;
  renewBacklogLease?(workItemId: string, ttlSeconds?: number): Promise<void>;
  releaseBacklogTask?(workItemId: string): Promise<boolean>;
  reportUsage?(
    workItemId: string,
    input: UsageReportInput,
    options?: ReportUsageOptions
  ): Promise<UsageReportResponse>;
}

export interface WorkerSpawnerLike {
  prepareWorktree?: (
    config: Pick<WorkerClientConfig, "repoDir" | "worktreeDir"> & { baseBranch?: string },
    branchName: string,
    options?: { logger?: WorkerLogger }
  ) => Promise<string>;
  prepareReviewWorktree?: (
    config: Pick<WorkerClientConfig, "repoDir" | "worktreeDir" | "baseBranch">,
    ticket: Pick<WorkerReviewTicket, "itemKey" | "focus" | "headSha" | "branchName" | "prNumber">
  ) => Promise<PreparedReviewWorktree>;
  spawnAgent?: (options: SpawnAgentProcessOptions) => SpawnedAgentHandle;
}

export interface WorkerRunnerDeps {
  api?: WorkerApiClientLike;
  wsFactory?: WorkerWebSocketFactory;
  spawner?: WorkerSpawnerLike;
  logger?: WorkerLogger;
  agentProcess?: AgentProcessAccess;
  stopGraceMs?: number;
  stopKillGraceMs?: number;
  cooldownMs?: number;
  version?: string;
}

export interface WorkerRunSummary {
  completedCount: number;
  failedCount: number;
}

interface PendingExitUsage {
  usage: UsageReportInput | undefined;
  reviewFocus: string | null;
  exitError?: Error;
}

interface JobRuntimeState {
  entry: WorkerQueueEntry;
  project: ResolvedProject;
  claimResult: PreClaimResult | null;
  snapshot: WorkerJobSnapshot;
  eventQueue: WorkerJobMachineEvent[];
  dispatching: boolean;
  leaseRenewTimer: ReturnType<typeof setTimeout> | null;
  forceStopKillTimer: ReturnType<typeof setTimeout> | null;
  handle: SpawnedAgentHandle | null;
  pendingExitUsage: PendingExitUsage | null;
  preparedCwd: string | null;
  preparedReviewWorktree: PreparedReviewWorktree | null;
  donePromise: Promise<void>;
  resolveDone: () => void;
}

interface RoleLogNames {
  leaseRenewFailed: string;
  leaseLost: string;
  jobStarted: string;
  agentSpawned: string;
  agentExited: string;
  jobFailed: string;
}

const DEFAULT_COOLDOWN_MS = 15_000;
const DEFAULT_STOP_GRACE_MS = 15_000;
const DEFAULT_STOP_KILL_GRACE_MS = 5_000;

function getRoleLogNames(role: WorkerClientConfig["role"]): RoleLogNames {
  if (role === "reviewer") {
    return {
      leaseRenewFailed: "worker_review_lease_renew_failed",
      leaseLost: "worker_review_lease_lost",
      jobStarted: "worker_review_job_started",
      agentSpawned: "worker_review_agent_spawned",
      agentExited: "worker_review_agent_exited",
      jobFailed: "worker_review_job_failed",
    };
  }
  if (role === "triage") {
    return {
      leaseRenewFailed: "triage_lease_renew_failed",
      leaseLost: "triage_lease_lost",
      jobStarted: "worker_triage_job_started",
      agentSpawned: "worker_triage_agent_spawned",
      agentExited: "worker_triage_agent_exited",
      jobFailed: "worker_triage_job_failed",
    };
  }
  return {
    leaseRenewFailed: "worker_lease_renew_failed",
    leaseLost: "worker_lease_lost",
    jobStarted: "worker_job_started",
    agentSpawned: "worker_agent_spawned",
    agentExited: "worker_agent_exited",
    jobFailed: "worker_job_failed",
  };
}

function isEmitEffect<TEvent extends { type: string }>(
  effect: ExecutableEffect
): effect is Extract<ExecutableEffect, { kind: "emit" }> & { event: TEvent } {
  return effect.kind === "emit";
}

function buildLeaseLogFields(clientId: string, state: JobRuntimeState): Record<string, unknown> {
  const { context } = state.snapshot;
  const base: Record<string, unknown> = {
    clientId,
    runId: context.runId,
    workItemId: context.workItemId,
    itemKey: context.itemKey,
  };
  if (state.entry.role === "reviewer") {
    return {
      ...base,
      focus: state.entry.ticket.focus,
      leaseId: context.reviewLeaseId,
    };
  }
  if (state.entry.role === "builder") {
    return {
      ...base,
      fencingToken: context.fencingToken,
    };
  }
  return base;
}

function readHealthVersion(body: unknown): string | null {
  if (typeof body !== "object" || body === null || !("version" in body)) {
    return null;
  }
  const version = body.version;
  if (typeof version !== "string") {
    return null;
  }
  const trimmed = version.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export class WorkerClientRunner {
  private readonly config: WorkerClientConfig;
  private readonly api: WorkerApiClientLike;
  private readonly wsFactory: WorkerWebSocketFactory | undefined;
  private readonly prepareWorktree: (
    config: Pick<WorkerClientConfig, "repoDir" | "worktreeDir"> & { baseBranch?: string },
    branchName: string,
    options?: { logger?: WorkerLogger }
  ) => Promise<string>;
  private readonly prepareReviewWorktreeFn: (
    config: Pick<WorkerClientConfig, "repoDir" | "worktreeDir" | "baseBranch">,
    ticket: Pick<WorkerReviewTicket, "itemKey" | "focus" | "headSha" | "branchName" | "prNumber">
  ) => Promise<PreparedReviewWorktree>;
  private readonly spawnAgent: (options: SpawnAgentProcessOptions) => SpawnedAgentHandle;
  private readonly agentProcess: AgentProcessAccess;
  private readonly logger: WorkerLogger;
  private readonly logForwarder: WorkerLogForwarder;
  private readonly version: string;

  private runnerSnapshot: WorkerRunnerSnapshot;
  private readonly runnerEventQueue: WorkerRunnerMachineEvent[] = [];
  private dispatchingRunnerEvent = false;

  private wsClient: WorkerWebSocketClient | null = null;
  private versionSkewAbort: AbortController | null = null;
  private versionSkewTimer: ReturnType<typeof setTimeout> | null = null;
  private fallbackPollTimer: ReturnType<typeof setInterval> | null = null;
  private stopTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly jobStates = new Map<string, JobRuntimeState>();

  private runPromise: Promise<WorkerRunSummary> | null = null;
  private resolveRun: ((summary: WorkerRunSummary) => void) | null = null;
  private rejectRun: ((error: unknown) => void) | null = null;
  private stopPromise: Promise<void> | null = null;
  private resolveStop: (() => void) | null = null;

  constructor(config: WorkerClientConfig, deps: WorkerRunnerDeps = {}) {
    this.config = config;
    this.api =
      deps.api ??
      new ProjectzApiClient({
        baseUrl: config.url,
        token: config.token,
        devActorId: config.devActorId,
      });
    this.wsFactory = deps.wsFactory;
    this.prepareWorktree = deps.spawner?.prepareWorktree ?? prepareWorktreeIfConfigured;
    this.prepareReviewWorktreeFn = deps.spawner?.prepareReviewWorktree ?? prepareReviewWorktree;
    this.spawnAgent = deps.spawner?.spawnAgent ?? spawnAgentProcess;
    this.agentProcess = deps.agentProcess ?? createDefaultAgentProcess();
    this.logForwarder = new WorkerLogForwarder({
      canSend: () => this.wsClient?.isReady() ?? false,
      sendBatch: (entries) => this.wsClient?.sendLogs(entries) ?? false,
    });
    const baseLogger = deps.logger ?? createConsoleWorkerLogger();
    this.logger = createForwardingWorkerLogger(baseLogger, (entry) => {
      this.logForwarder.enqueue(entry);
    });
    this.version = deps.version ?? "0.1.0";

    const [initialSnapshot] = initialTransition(workerRunnerMachine, {
      role: config.role,
      lane: config.lane ?? null,
      reviewFocus: config.reviewFocus ?? null,
      once: config.once,
      dryRun: config.dryRun,
      maxConcurrency: config.maxConcurrency,
      claimMode: config.claimMode,
      cooldownMs: deps.cooldownMs ?? DEFAULT_COOLDOWN_MS,
      pollFallbackMs: config.pollFallbackMs,
      supportsListBacklogTasks: Boolean(this.api.listBacklogTasks),
      stopGraceMs: deps.stopGraceMs ?? DEFAULT_STOP_GRACE_MS,
      stopKillGraceMs: deps.stopKillGraceMs ?? DEFAULT_STOP_KILL_GRACE_MS,
    });
    this.runnerSnapshot = initialSnapshot;
  }

  async start(): Promise<WorkerRunSummary> {
    if (this.runPromise) {
      return this.runPromise;
    }

    if (!this.runnerSnapshot.matches("stopped")) {
      await getCodingAgentAdapter(this.config.runtime).validateStartup(
        {
          agentBin: this.config.agentBin,
          customCmd: this.config.customCmd,
          model: this.config.model,
          effort: this.config.effort,
          dryRun: this.config.dryRun,
        },
        this.agentProcess
      );
    }

    this.runPromise = new Promise<WorkerRunSummary>((resolve, reject) => {
      this.resolveRun = resolve;
      this.rejectRun = reject;
    });

    if (this.runnerSnapshot.matches("stopped")) {
      this.finishRun();
      return this.runPromise;
    }

    this.dispatchRunnerEvent({ type: "START" });
    return this.runPromise;
  }

  async stop(reason = "shutdown"): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }

    this.stopPromise = new Promise<void>((resolve) => {
      this.resolveStop = resolve;
    });
    this.dispatchRunnerEvent({ type: "STOP", reason });
    return this.stopPromise;
  }

  private dispatchRunnerEvent(event: WorkerRunnerMachineEvent): void {
    // Iterative FIFO queue avoids recursive reentrancy across chained emitted effects.
    this.runnerEventQueue.push(event);
    if (this.dispatchingRunnerEvent) {
      return;
    }
    this.dispatchingRunnerEvent = true;
    try {
      while (this.runnerEventQueue.length > 0) {
        const nextEvent = this.runnerEventQueue.shift();
        if (!nextEvent) {
          continue;
        }
        const [nextSnapshot, effects] = transition(
          workerRunnerMachine,
          this.runnerSnapshot,
          nextEvent
        );
        this.runnerSnapshot = nextSnapshot;
        this.handleRunnerEffects(effects);
      }
    } finally {
      this.dispatchingRunnerEvent = false;
    }
  }

  private handleRunnerEffects(effects: readonly ExecutableEffect[]): void {
    for (const effect of effects) {
      if (!isEmitEffect<WorkerRunnerEmittedEvent>(effect)) {
        continue;
      }
      const emitted = effect.event;
      switch (emitted.type) {
        case "RESOLVE_PROJECT":
          void this.resolveProject();
          break;
        case "FINISH_RUN":
          this.finishRun();
          break;
        case "RUN_DRY_RUN_TRIAGE":
          void this.runDryRunTriage(emitted.project);
          break;
        case "CONNECT_WS":
          this.connectWebSocket(emitted.project);
          break;
        case "START_FALLBACK_POLL":
          this.startFallbackPoll();
          break;
        case "STOP_FALLBACK_POLL":
          this.stopFallbackPoll();
          break;
        case "SEND_SYNC_READY":
          this.wsClient?.sendSyncReady();
          break;
        case "SEND_STATUS":
          this.sendStatusUpdate(emitted.status);
          break;
        case "DISPATCH_DRY_RUN_TICKET":
          this.handleDryRunEntry(emitted.entry);
          break;
        case "CLAIM_AND_LAUNCH":
          void this.runClaimAndLaunch(emitted.entry);
          break;
        case "LAUNCH_JOB":
          this.launchJob(
            emitted.entry,
            emitted.claimResult,
            emitted.reviewLeaseId,
            emitted.preClaimed
          );
          break;
        case "REQUEST_DRAIN":
          this.runnerEventQueue.push({ type: "DRAIN_STEP", nowMs: Date.now() });
          break;
        case "START_GRACE_TIMER":
          this.clearStopTimer();
          this.stopTimer = setTimeout(() => {
            this.stopTimer = null;
            this.dispatchRunnerEvent({ type: "STOP_GRACE_TIMEOUT" });
          }, emitted.delayMs);
          break;
        case "START_KILL_TIMER":
          this.clearStopTimer();
          this.stopTimer = setTimeout(() => {
            this.stopTimer = null;
            this.dispatchRunnerEvent({ type: "STOP_KILL_TIMEOUT" });
          }, emitted.delayMs);
          break;
        case "CLEAR_STOP_TIMER":
          this.clearStopTimer();
          break;
        case "TERMINATE_ACTIVE_JOBS":
          this.terminateActiveJobs(emitted.signal, emitted.activeCount, emitted.killGraceMs);
          break;
        case "LOG_KILL_TIMEOUT":
          this.logger.error("worker_stop_kill_timeout", {
            clientId: this.config.clientId,
            activeCount: emitted.activeCount,
            waitMs: emitted.waitMs,
          });
          break;
        case "FINALIZE_STOP":
          this.finalizeStop(emitted.reason);
          break;
        default: {
          const _exhaustive: never = emitted;
          void _exhaustive;
          break;
        }
      }
    }
  }

  private async resolveProject(): Promise<void> {
    let project: ResolvedProject;
    try {
      project = await this.api.resolveProject(this.config.project);
    } catch (error) {
      const reject = this.rejectRun;
      this.rejectRun = null;
      this.resolveRun = null;
      reject?.(error);
      this.dispatchRunnerEvent({ type: "PROJECT_RESOLVE_FAILED" });
      return;
    }

    this.logger.info("worker_project_resolved", {
      clientId: this.config.clientId,
      projectId: project.id,
      projectKey: project.key,
      role: this.config.role,
      reviewFocus: this.config.role === "reviewer" ? this.config.reviewFocus : null,
      isAdvisory: this.config.role === "reviewer" ? this.config.isAdvisory : false,
      runtime: this.config.runtime,
      model: this.config.model ?? null,
      effort: this.config.effort ?? null,
      agentBin: this.config.agentBin ?? null,
      agentArgsCount: this.config.agentArgs.length,
      skill: this.config.skill,
      mcpServer: this.config.mcpServer,
      claimMode: this.config.claimMode,
      maxConcurrency: getEffectiveConcurrency(this.config),
    });

    const effortWarning = getEffortWarning(this.config.runtime, this.config.effort);
    if (effortWarning !== null) {
      this.logger.warn("worker_effort_ignored", {
        clientId: this.config.clientId,
        runtime: this.config.runtime,
        effort: this.config.effort,
        message: effortWarning,
      });
    }

    this.dispatchRunnerEvent({ type: "PROJECT_RESOLVED", project });
  }

  private async runDryRunTriage(project: ResolvedProject): Promise<void> {
    if (!this.api.listBacklogTasks) {
      this.dispatchRunnerEvent({ type: "DRY_RUN_TRIAGE_TICKETS", tickets: [] });
      return;
    }
    try {
      const tickets = await this.api.listBacklogTasks(project.id, this.config.lane, 50);
      this.dispatchRunnerEvent({ type: "DRY_RUN_TRIAGE_TICKETS", tickets });
    } catch (error) {
      const reject = this.rejectRun;
      this.rejectRun = null;
      this.resolveRun = null;
      reject?.(error);
      this.dispatchRunnerEvent({ type: "DRY_RUN_TRIAGE_FAILED" });
    }
  }

  private connectWebSocket(project: ResolvedProject): void {
    const adapter = getCodingAgentAdapter(this.config.runtime);
    const { model, effort } = resolveEffectiveModelAndEffort(this.config, adapter);
    const wsClient = new WorkerWebSocketClient({
      baseUrl: this.config.url,
      projectId: project.id,
      clientId: this.config.clientId,
      name: this.config.name,
      hostname: this.config.hostname,
      lane: this.config.lane,
      role: this.config.role,
      reviewFocus: this.config.reviewFocus,
      isAdvisory: this.config.isAdvisory,
      runtime: this.config.runtime,
      model: model ?? undefined,
      effort: effort ?? undefined,
      maxConcurrency: this.config.maxConcurrency,
      version: this.version,
      token: this.config.token,
      devActorId: this.config.devActorId,
      statusSupplier: () => this.getStatusSnapshot(),
      onMessage: (message) => {
        this.handleServerMessage(message);
      },
      onOpen: () => {
        this.logger.info("worker_ws_connected", {
          clientId: this.config.clientId,
          projectId: project.id,
        });
        this.warnIfControlPlaneVersionSkew();
      },
      onClose: (info) => {
        this.logger.info("worker_ws_closed", {
          clientId: this.config.clientId,
          code: info.code,
          reason: info.reason,
        });
      },
      onError: (error) => {
        this.logger.warn("worker_ws_error", {
          clientId: this.config.clientId,
          error,
        });
      },
      logger: this.logger,
      webSocketFactory: this.wsFactory,
    });

    this.wsClient = wsClient;
    wsClient.connect();
  }

  private startFallbackPoll(): void {
    this.stopFallbackPoll();
    if (this.config.pollFallbackMs <= 0) {
      return;
    }
    this.fallbackPollTimer = setInterval(() => {
      this.dispatchRunnerEvent({ type: "FALLBACK_POLL_TICK" });
    }, this.config.pollFallbackMs);
  }

  private stopFallbackPoll(): void {
    if (this.fallbackPollTimer !== null) {
      clearInterval(this.fallbackPollTimer);
      this.fallbackPollTimer = null;
    }
  }

  private clearStopTimer(): void {
    if (this.stopTimer !== null) {
      clearTimeout(this.stopTimer);
      this.stopTimer = null;
    }
  }

  private terminateActiveJobs(
    signal: "SIGTERM" | "SIGKILL",
    activeCount: number,
    killGraceMs: number
  ): void {
    if (signal === "SIGTERM") {
      this.logger.warn("worker_stop_grace_timeout", {
        clientId: this.config.clientId,
        activeCount,
        killGraceMs,
      });
    } else {
      this.logger.warn("worker_stop_force_kill", {
        clientId: this.config.clientId,
        activeCount,
        killGraceMs,
      });
    }
    for (const state of this.jobStates.values()) {
      state.handle?.terminate(signal);
    }
  }

  private warnIfControlPlaneVersionSkew(): void {
    this.versionSkewAbort?.abort();
    if (this.versionSkewTimer !== null) {
      clearTimeout(this.versionSkewTimer);
      this.versionSkewTimer = null;
    }
    const controller = new AbortController();
    this.versionSkewAbort = controller;
    const timeout = setTimeout(() => {
      controller.abort();
    }, 5_000);
    this.versionSkewTimer = timeout;
    const baseUrl = this.config.url.replace(/\/+$/, "");
    void (async () => {
      try {
        const response = await fetch(`${baseUrl}/api/v1/health`, { signal: controller.signal });
        if (!response.ok) {
          return;
        }
        const version = readHealthVersion(await response.json());
        if (version === null) {
          return;
        }
        if (compareReleaseVersions(this.version, version) === "behind") {
          this.logger.warn("control_plane_version_skew", {
            clientVersion: this.version,
            controlPlaneVersion: version,
          });
        }
      } catch {
        // Version skew is informational. A failed health request must leave the socket up.
      } finally {
        if (this.versionSkewTimer === timeout) {
          clearTimeout(timeout);
          this.versionSkewTimer = null;
        }
        if (this.versionSkewAbort === controller) {
          this.versionSkewAbort = null;
        }
      }
    })();
  }

  private finalizeStop(reason: string): void {
    this.versionSkewAbort?.abort();
    this.versionSkewAbort = null;
    if (this.versionSkewTimer !== null) {
      clearTimeout(this.versionSkewTimer);
      this.versionSkewTimer = null;
    }
    this.clearStopTimer();
    this.stopFallbackPoll();
    this.logForwarder.flush();
    this.wsClient?.close(1000, reason);
    this.wsClient = null;
    this.logForwarder.dispose();
    this.dispatchRunnerEvent({ type: "FINALIZE_DONE" });
  }

  private finishRun(): void {
    const { completedCount, failedCount } = this.runnerSnapshot.context;
    if (this.resolveRun) {
      const resolve = this.resolveRun;
      this.resolveRun = null;
      this.rejectRun = null;
      resolve({ completedCount, failedCount });
    }
    if (this.resolveStop) {
      const resolve = this.resolveStop;
      this.resolveStop = null;
      resolve();
    }
  }

  private getActiveJobsSnapshot(): WorkerActiveJob[] {
    return Object.values(this.runnerSnapshot.context.activeJobs).map((job) => ({ ...job }));
  }

  private getStatusSnapshot(): {
    status: WorkerHeartbeatStatus;
    activeJobs: WorkerActiveJob[];
    completedCount: number;
    failedCount: number;
  } {
    const { context } = this.runnerSnapshot;
    const activeJobs = this.getActiveJobsSnapshot();
    return {
      status: deriveHeartbeatStatus({
        draining: context.stopRequested,
        activeJobCount: activeJobs.length,
      }),
      activeJobs,
      completedCount: context.completedCount,
      failedCount: context.failedCount,
    };
  }

  private sendStatusUpdate(forcedStatus?: WorkerHeartbeatStatus): void {
    const snapshot = this.getStatusSnapshot();
    this.wsClient?.sendStatus({
      ...snapshot,
      status: forcedStatus ?? snapshot.status,
    });
  }

  private handleServerMessage(message: WorkerServerToClientMessage): void {
    const nowMs = Date.now();
    switch (message.kind) {
      case "worker_registered": {
        this.logger.info("worker_registered", {
          clientId: message.clientId,
          actorId: message.actorId,
          role: this.config.role,
          readyCount: message.readyTickets.length,
          reviewCount: message.reviewTickets.length,
          backlogCount: message.backlogTickets.length,
        });
        this.logForwarder.flush();
        this.dispatchRunnerEvent({
          type: "SERVER_REGISTERED",
          readyTickets: message.readyTickets,
          reviewTickets: message.reviewTickets,
          backlogTickets: message.backlogTickets,
          nowMs,
        });
        break;
      }

      case "ready_snapshot": {
        this.dispatchRunnerEvent({
          type: "READY_SNAPSHOT",
          tickets: message.readyTickets,
          nowMs,
        });
        break;
      }

      case "ticket_ready": {
        this.dispatchRunnerEvent({
          type: "TICKET_READY",
          ticket: message.ticket,
          nowMs,
        });
        break;
      }

      case "review_snapshot": {
        this.dispatchRunnerEvent({
          type: "REVIEW_SNAPSHOT",
          tickets: message.reviewTickets,
          nowMs,
        });
        break;
      }

      case "review_ready": {
        this.dispatchRunnerEvent({
          type: "REVIEW_READY",
          ticket: message.ticket,
          nowMs,
        });
        break;
      }

      case "backlog_snapshot": {
        this.dispatchRunnerEvent({
          type: "BACKLOG_SNAPSHOT",
          tickets: message.backlogTickets,
          nowMs,
        });
        break;
      }

      case "backlog_ready": {
        this.dispatchRunnerEvent({
          type: "BACKLOG_READY",
          ticket: message.ticket,
          nowMs,
        });
        break;
      }

      case "stop_job": {
        let targetState: JobRuntimeState | null = null;
        for (const state of this.jobStates.values()) {
          if (state.snapshot.context.runId === message.runId) {
            targetState = state;
            break;
          }
        }
        if (!targetState) {
          this.logger.warn("worker_stop_job_ignored", {
            clientId: message.clientId,
            runId: message.runId,
            workItemId: message.workItemId,
            itemKey: message.itemKey,
          });
          break;
        }
        this.logger.info("worker_job_stop_requested", {
          clientId: message.clientId,
          runId: message.runId,
          workItemId: message.workItemId,
          itemKey: message.itemKey,
          requestedBy: message.requestedBy,
          reason: message.reason,
        });
        this.dispatchJobEvent(targetState, { type: "FORCE_STOP", reason: message.reason });
        break;
      }

      case "pong": {
        break;
      }

      case "error": {
        this.logger.warn("worker_server_error", {
          clientId: this.config.clientId,
          code: message.code,
          message: message.message,
        });
        break;
      }

      default: {
        const _exhaustive: never = message;
        void _exhaustive;
        break;
      }
    }
  }

  private previewCommand(context: SpawnCommandContext): SpawnCommandSpec {
    const adapter = getCodingAgentAdapter(this.config.runtime);
    const validationError = adapter.validateConfig?.(this.config);
    if (validationError && adapter.dryRunPlaceholderBin) {
      return { bin: adapter.dryRunPlaceholderBin, args: [] };
    }
    return buildSpawnCommand(this.config, context);
  }

  private handleDryRunEntry(entry: WorkerQueueEntry): void {
    const project = this.runnerSnapshot.context.project;
    if (!project) {
      return;
    }

    if (entry.role === "triage") {
      const { ticket } = entry;
      const prompt = buildTriageAgentPrompt({
        skill: this.config.skill,
        skillPath: this.config.skillPath,
        mcpServer: this.config.mcpServer,
        url: this.config.url,
        mcpUrl: `${this.config.url}/mcp`,
        projectId: project.id,
        projectKey: project.key,
        ticket,
        claimMode: this.config.claimMode,
        preClaimed: false,
      });
      const commandPreview = this.previewCommand({
        prompt,
        workItemId: ticket.workItemId,
        itemKey: ticket.itemKey,
        projectId: project.id,
        projectKey: project.key,
        branch: "",
        repoDir: this.config.repoDir,
        mcpServer: this.config.mcpServer,
        model: this.config.model ?? null,
        fencingToken: null,
      });
      this.logger.info("worker_dry_run_triage_ticket", {
        clientId: this.config.clientId,
        workItemId: ticket.workItemId,
        itemKey: ticket.itemKey,
        title: ticket.title,
        lane: ticket.lane,
        runtime: this.config.runtime,
        model: this.config.model ?? null,
        effort: this.config.effort ?? null,
        agentArgsCount: this.config.agentArgs.length,
        commandBin: commandPreview.bin,
        commandArgsCount: commandPreview.args.length,
      });
      return;
    }

    if (entry.role === "reviewer") {
      const { ticket } = entry;
      const branch = ticket.branchName ?? "";
      const prompt = buildReviewerAgentPrompt({
        skill: this.config.skill,
        skillPath: this.config.skillPath,
        mcpServer: this.config.mcpServer,
        url: this.config.url,
        mcpUrl: `${this.config.url}/mcp`,
        projectId: project.id,
        projectKey: project.key,
        ticket,
        isAdvisory: this.config.isAdvisory,
        reviewedSha: ticket.headSha,
        baseSha: "",
        frozenDefaultSha: "",
        reviewLeaseId: null,
      });
      const commandPreview = this.previewCommand({
        prompt,
        workItemId: ticket.workItemId,
        itemKey: ticket.itemKey,
        projectId: project.id,
        projectKey: project.key,
        branch,
        repoDir: this.config.repoDir,
        mcpServer: this.config.mcpServer,
        model: this.config.model ?? null,
        fencingToken: null,
        reviewedSha: ticket.headSha,
        baseSha: "",
        frozenDefaultSha: "",
        reviewFocus: ticket.focus,
      });
      this.logger.info("worker_dry_run_review_ticket", {
        clientId: this.config.clientId,
        workItemId: ticket.workItemId,
        itemKey: ticket.itemKey,
        title: ticket.title,
        focus: ticket.focus,
        isAdvisory: this.config.isAdvisory,
        reviewedSha: ticket.headSha,
        branch,
        runtime: this.config.runtime,
        model: this.config.model ?? null,
        effort: this.config.effort ?? null,
        agentArgsCount: this.config.agentArgs.length,
        commandBin: commandPreview.bin,
        commandArgsCount: commandPreview.args.length,
      });
      return;
    }

    const { ticket } = entry;
    const branch = buildDefaultBranchName(ticket);
    const prompt = buildWorkerAgentPrompt({
      skill: this.config.skill,
      skillPath: this.config.skillPath,
      mcpServer: this.config.mcpServer,
      url: this.config.url,
      mcpUrl: `${this.config.url}/mcp`,
      projectId: project.id,
      projectKey: project.key,
      ticket,
      claimMode: this.config.claimMode,
      claimResult: null,
    });
    const commandPreview = this.previewCommand({
      prompt,
      workItemId: ticket.workItemId,
      itemKey: ticket.itemKey,
      projectId: project.id,
      projectKey: project.key,
      branch,
      repoDir: this.config.repoDir,
      mcpServer: this.config.mcpServer,
      model: this.config.model ?? null,
      fencingToken: null,
    });
    this.logger.info("worker_dry_run_ticket", {
      clientId: this.config.clientId,
      workItemId: ticket.workItemId,
      itemKey: ticket.itemKey,
      title: ticket.title,
      branch,
      runtime: this.config.runtime,
      model: this.config.model ?? null,
      effort: this.config.effort ?? null,
      agentArgsCount: this.config.agentArgs.length,
      commandBin: commandPreview.bin,
      commandArgsCount: commandPreview.args.length,
    });
  }

  private async runClaimAndLaunch(entry: WorkerQueueEntry): Promise<void> {
    if (entry.role === "reviewer") {
      await this.runReviewerClaim(entry);
      return;
    }
    if (entry.role === "triage") {
      await this.runTriageClaim(entry);
      return;
    }
    await this.runBuilderClaim(entry);
  }

  private async runBuilderClaim(
    entry: Extract<WorkerQueueEntry, { role: "builder" }>
  ): Promise<void> {
    const { ticket } = entry;
    let outcome: ClaimTaskOutcome;
    try {
      outcome = await this.api.claimTask(ticket.workItemId, this.config.leaseTtlSeconds);
    } catch (error) {
      this.logger.error("worker_claim_error", {
        clientId: this.config.clientId,
        workItemId: ticket.workItemId,
        itemKey: ticket.itemKey,
        error,
      });
      if (this.runnerSnapshot.context.stopRequested) {
        this.dispatchRunnerEvent({ type: "CLAIM_DRAINED", key: entry.key });
        return;
      }
      this.dispatchRunnerEvent({ type: "CLAIM_ERROR", key: entry.key, nowMs: Date.now() });
      return;
    }

    if (this.runnerSnapshot.context.stopRequested) {
      if (outcome.ok) {
        await this.releaseLeaseBestEffort(
          ticket.workItemId,
          ticket.itemKey,
          outcome.fencingToken,
          "worker_draining"
        );
      }
      this.dispatchRunnerEvent({ type: "CLAIM_DRAINED", key: entry.key });
      return;
    }

    if (!outcome.ok) {
      if (outcome.conflict) {
        this.logger.info("worker_claim_conflict", {
          clientId: this.config.clientId,
          workItemId: ticket.workItemId,
          itemKey: ticket.itemKey,
          status: outcome.status,
          code: outcome.code,
          message: outcome.message,
        });
        this.dispatchRunnerEvent({ type: "CLAIM_CONFLICT", key: entry.key, nowMs: Date.now() });
      } else {
        this.logger.warn("worker_claim_failed", {
          clientId: this.config.clientId,
          workItemId: ticket.workItemId,
          itemKey: ticket.itemKey,
          status: outcome.status,
          code: outcome.code,
          message: outcome.message,
        });
        this.dispatchRunnerEvent({ type: "CLAIM_FAILED", key: entry.key, nowMs: Date.now() });
      }
      return;
    }

    this.dispatchRunnerEvent({
      type: "CLAIM_SUCCEEDED",
      key: entry.key,
      entry,
      claimResult: {
        fencingToken: outcome.fencingToken,
        expiresAt: outcome.expiresAt,
        recommendedBranch: outcome.recommendedBranch,
      },
      reviewLeaseId: null,
      preClaimed: false,
      nowMs: Date.now(),
    });
  }

  private async runReviewerClaim(
    entry: Extract<WorkerQueueEntry, { role: "reviewer" }>
  ): Promise<void> {
    const { ticket } = entry;
    if (!this.api.claimReview) {
      this.logger.error("worker_review_claim_error", {
        clientId: this.config.clientId,
        workItemId: ticket.workItemId,
        itemKey: ticket.itemKey,
        focus: ticket.focus,
        reviewedSha: ticket.headSha,
        error: new Error("Configured API client does not support claimReview"),
      });
      if (this.runnerSnapshot.context.stopRequested) {
        this.dispatchRunnerEvent({ type: "CLAIM_DRAINED", key: entry.key });
        return;
      }
      this.dispatchRunnerEvent({ type: "CLAIM_ERROR", key: entry.key, nowMs: Date.now() });
      return;
    }

    let outcome: ClaimReviewOutcome;
    try {
      outcome = await this.api.claimReview(ticket.workItemId, {
        focus: ticket.focus,
        reviewedSha: ticket.headSha,
        ttlSeconds: this.config.leaseTtlSeconds,
      });
    } catch (error) {
      this.logger.error("worker_review_claim_error", {
        clientId: this.config.clientId,
        workItemId: ticket.workItemId,
        itemKey: ticket.itemKey,
        focus: ticket.focus,
        reviewedSha: ticket.headSha,
        error,
      });
      if (this.runnerSnapshot.context.stopRequested) {
        this.dispatchRunnerEvent({ type: "CLAIM_DRAINED", key: entry.key });
        return;
      }
      this.dispatchRunnerEvent({ type: "CLAIM_ERROR", key: entry.key, nowMs: Date.now() });
      return;
    }

    if (this.runnerSnapshot.context.stopRequested) {
      if (outcome.ok) {
        await this.releaseReviewBestEffort(
          ticket.workItemId,
          outcome.lease.leaseId,
          "worker_draining"
        );
      }
      this.dispatchRunnerEvent({ type: "CLAIM_DRAINED", key: entry.key });
      return;
    }

    if (!outcome.ok) {
      if (outcome.actorSeparation) {
        this.logger.warn("worker_review_actor_separation", {
          clientId: this.config.clientId,
          workItemId: ticket.workItemId,
          itemKey: ticket.itemKey,
          focus: ticket.focus,
          reviewedSha: ticket.headSha,
          status: outcome.status,
          code: outcome.code,
          message: outcome.message,
        });
        this.dispatchRunnerEvent({
          type: "CLAIM_ACTOR_SEPARATION",
          key: entry.key,
          nowMs: Date.now(),
        });
      } else if (outcome.conflict) {
        this.logger.info("worker_review_claim_conflict", {
          clientId: this.config.clientId,
          workItemId: ticket.workItemId,
          itemKey: ticket.itemKey,
          focus: ticket.focus,
          reviewedSha: ticket.headSha,
          status: outcome.status,
          code: outcome.code,
          message: outcome.message,
        });
        this.dispatchRunnerEvent({ type: "CLAIM_CONFLICT", key: entry.key, nowMs: Date.now() });
      } else {
        this.logger.warn("worker_review_claim_failed", {
          clientId: this.config.clientId,
          workItemId: ticket.workItemId,
          itemKey: ticket.itemKey,
          focus: ticket.focus,
          reviewedSha: ticket.headSha,
          status: outcome.status,
          code: outcome.code,
          message: outcome.message,
        });
        this.dispatchRunnerEvent({ type: "CLAIM_FAILED", key: entry.key, nowMs: Date.now() });
      }
      return;
    }

    this.dispatchRunnerEvent({
      type: "CLAIM_SUCCEEDED",
      key: entry.key,
      entry,
      claimResult: null,
      reviewLeaseId: outcome.lease.leaseId,
      preClaimed: false,
      nowMs: Date.now(),
    });
  }

  private async runTriageClaim(entry: Extract<WorkerQueueEntry, { role: "triage" }>): Promise<void> {
    const { ticket } = entry;
    if (!this.api.claimBacklogTask) {
      this.logger.error("worker_triage_claim_error", {
        clientId: this.config.clientId,
        workItemId: ticket.workItemId,
        itemKey: ticket.itemKey,
        error: new Error("Configured API client does not support claimBacklogTask"),
      });
      if (this.runnerSnapshot.context.stopRequested) {
        this.dispatchRunnerEvent({ type: "CLAIM_DRAINED", key: entry.key });
        return;
      }
      this.dispatchRunnerEvent({ type: "CLAIM_ERROR", key: entry.key, nowMs: Date.now() });
      return;
    }

    let outcome: ClaimBacklogTaskOutcome;
    try {
      outcome = await this.api.claimBacklogTask(ticket.workItemId, this.config.leaseTtlSeconds);
    } catch (error) {
      this.logger.error("worker_triage_claim_error", {
        clientId: this.config.clientId,
        workItemId: ticket.workItemId,
        itemKey: ticket.itemKey,
        error,
      });
      await this.releaseBacklogTaskBestEffort(ticket.workItemId);
      if (this.runnerSnapshot.context.stopRequested) {
        this.dispatchRunnerEvent({ type: "CLAIM_DRAINED", key: entry.key });
        return;
      }
      this.dispatchRunnerEvent({ type: "CLAIM_ERROR", key: entry.key, nowMs: Date.now() });
      return;
    }

    if (this.runnerSnapshot.context.stopRequested) {
      if (outcome.ok) {
        await this.releaseBacklogTaskBestEffort(ticket.workItemId);
      }
      this.dispatchRunnerEvent({ type: "CLAIM_DRAINED", key: entry.key });
      return;
    }

    if (!outcome.ok) {
      if (outcome.conflict) {
        this.logger.info("worker_triage_claim_conflict", {
          clientId: this.config.clientId,
          workItemId: ticket.workItemId,
          itemKey: ticket.itemKey,
          status: outcome.status,
          code: outcome.code,
          message: outcome.message,
        });
        this.dispatchRunnerEvent({ type: "CLAIM_CONFLICT", key: entry.key, nowMs: Date.now() });
      } else {
        this.logger.warn("worker_triage_claim_failed", {
          clientId: this.config.clientId,
          workItemId: ticket.workItemId,
          itemKey: ticket.itemKey,
          status: outcome.status,
          code: outcome.code,
          message: outcome.message,
        });
        this.dispatchRunnerEvent({ type: "CLAIM_FAILED", key: entry.key, nowMs: Date.now() });
      }
      return;
    }

    this.dispatchRunnerEvent({
      type: "CLAIM_SUCCEEDED",
      key: entry.key,
      entry,
      claimResult: null,
      reviewLeaseId: null,
      preClaimed: true,
      nowMs: Date.now(),
    });
  }

  private launchJob(
    entry: WorkerQueueEntry,
    claimResult: PreClaimResult | null,
    reviewLeaseId: string | null,
    preClaimed: boolean
  ): void {
    const project = this.runnerSnapshot.context.project;
    if (!project) {
      return;
    }

    const runId = randomUUID();
    const startedAt = new Date().toISOString();
    const branch =
      entry.role === "builder"
        ? (claimResult?.recommendedBranch ?? buildDefaultBranchName(entry.ticket))
        : entry.role === "reviewer"
          ? entry.ticket.branchName
          : null;

    const job: WorkerActiveJob =
      entry.role === "reviewer"
        ? {
            runId,
            workItemId: entry.ticket.workItemId,
            itemKey: entry.ticket.itemKey,
            startedAt,
            fencingToken: null,
            pid: null,
            branch,
            focus: entry.ticket.focus,
            reviewedSha: entry.ticket.headSha,
          }
        : {
            runId,
            workItemId: entry.ticket.workItemId,
            itemKey: entry.ticket.itemKey,
            startedAt,
            fencingToken: entry.role === "builder" ? (claimResult?.fencingToken ?? null) : null,
            pid: null,
            branch,
          };

    const hasLeaseRenewer =
      entry.role === "builder"
        ? this.config.claimMode === "client" && claimResult !== null
        : entry.role === "reviewer"
          ? this.config.claimMode === "client" &&
            reviewLeaseId !== null &&
            Boolean(this.api.renewReview)
          : preClaimed && this.config.claimMode === "client" && Boolean(this.api.renewBacklogLease);

    const [jobSnapshot] = initialTransition(workerJobMachine, {
      role: entry.role,
      runId,
      jobKey: entry.key,
      workItemId: entry.ticket.workItemId,
      itemKey: entry.ticket.itemKey,
      claimMode: this.config.claimMode,
      leaseTtlSeconds: this.config.leaseTtlSeconds,
      hasLeaseRenewer,
      preClaimed,
      fencingToken: entry.role === "builder" ? (claimResult?.fencingToken ?? null) : null,
      reviewLeaseId,
      branch,
      stopKillGraceMs: this.runnerSnapshot.context.stopKillGraceMs,
    });

    let resolveDone = (): void => {};
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const state: JobRuntimeState = {
      entry,
      project,
      claimResult,
      snapshot: jobSnapshot,
      eventQueue: [],
      dispatching: false,
      leaseRenewTimer: null,
      forceStopKillTimer: null,
      handle: null,
      pendingExitUsage: null,
      preparedCwd: null,
      preparedReviewWorktree: null,
      donePromise,
      resolveDone,
    };

    this.jobStates.set(entry.key, state);
    this.dispatchRunnerEvent({ type: "JOB_STARTED", key: entry.key, job });

    const logNames = getRoleLogNames(entry.role);
    if (entry.role === "builder") {
      this.logger.info(logNames.jobStarted, {
        clientId: this.config.clientId,
        runId,
        workItemId: entry.ticket.workItemId,
        itemKey: entry.ticket.itemKey,
        branch,
        fencingToken: claimResult?.fencingToken ?? null,
      });
    } else if (entry.role === "reviewer") {
      this.logger.info(logNames.jobStarted, {
        clientId: this.config.clientId,
        runId,
        workItemId: entry.ticket.workItemId,
        itemKey: entry.ticket.itemKey,
        focus: entry.ticket.focus,
        reviewedSha: entry.ticket.headSha,
      });
    } else {
      this.logger.info(logNames.jobStarted, {
        clientId: this.config.clientId,
        runId,
        workItemId: entry.ticket.workItemId,
        itemKey: entry.ticket.itemKey,
        preClaimed,
      });
    }

    if (
      this.config.claimMode === "client" &&
      (claimResult !== null || reviewLeaseId !== null || preClaimed)
    ) {
      this.dispatchJobEvent(state, {
        type: "CLAIM_SUCCEEDED",
        fencingToken: entry.role === "builder" ? (claimResult?.fencingToken ?? null) : null,
        reviewLeaseId,
        preClaimed,
        branch,
        hasLeaseRenewer,
      });
    } else {
      this.dispatchJobEvent(state, { type: "SKIP_CLAIM" });
    }
  }

  private dispatchJobEvent(state: JobRuntimeState, event: WorkerJobMachineEvent): void {
    state.eventQueue.push(event);
    if (state.dispatching) {
      return;
    }
    state.dispatching = true;
    try {
      while (state.eventQueue.length > 0) {
        const nextEvent = state.eventQueue.shift();
        if (!nextEvent) {
          continue;
        }
        const wasFinalizing = state.snapshot.matches("finalizing");
        const [nextSnapshot, effects] = transition(workerJobMachine, state.snapshot, nextEvent);
        state.snapshot = nextSnapshot;
        this.handleJobEffects(state, effects, !wasFinalizing && nextSnapshot.matches("finalizing"));
      }
    } finally {
      state.dispatching = false;
    }
  }

  private handleJobEffects(
    state: JobRuntimeState,
    effects: readonly ExecutableEffect[],
    enteredFinalizing: boolean
  ): void {
    const logNames = getRoleLogNames(state.entry.role);
    let needsReportUsage = false;
    let deferredExitLog: Extract<WorkerJobEmittedEvent, { type: "LOG_AGENT_EXIT" }> | null = null;
    let needsCleanupReviewWorktree = false;
    let releaseReviewReason: "agent_failed" | "operator_force_stop" | null = null;
    let needsReleaseBacklog = false;

    for (const effect of effects) {
      if (!isEmitEffect<WorkerJobEmittedEvent>(effect)) {
        continue;
      }
      const emitted = effect.event;
      switch (emitted.type) {
        case "PREPARE_WORKTREE":
          void this.runPrepareWorktree(state);
          break;
        case "SPAWN_AGENT":
          this.runSpawnAgent(state);
          break;
        case "SCHEDULE_LEASE_RENEW":
          this.scheduleLeaseRenew(state, emitted.delayMs);
          break;
        case "CLEAR_LEASE_RENEW_TIMER":
          this.clearLeaseRenewTimer(state);
          break;
        case "LOG_LEASE_RENEW_FAILED": {
          const fields: Record<string, unknown> = {
            ...buildLeaseLogFields(this.config.clientId, state),
            error: emitted.error,
          };
          if (emitted.permanent) {
            fields.status = emitted.status;
            fields.code = emitted.code;
            fields.permanent = true;
          } else if (emitted.transient) {
            fields.transient = true;
            fields.attempt = emitted.attempt;
            fields.maxRetries = emitted.maxRetries;
            if (emitted.retriesExhausted) {
              fields.retriesExhausted = true;
            }
            fields.retryDelayMs = emitted.retryDelayMs;
          } else {
            fields.transient = false;
          }
          this.logger.warn(logNames.leaseRenewFailed, fields);
          break;
        }
        case "LOG_LEASE_LOST":
          this.logger.error(logNames.leaseLost, {
            ...buildLeaseLogFields(this.config.clientId, state),
            status: emitted.status,
            code: emitted.code,
            terminatingAgent: emitted.terminatingAgent,
            error: emitted.error,
          });
          break;
        case "TERMINATE_AGENT":
          state.handle?.terminate(emitted.signal);
          break;
        case "SCHEDULE_FORCE_STOP_KILL":
          this.clearForceStopKillTimer(state);
          state.forceStopKillTimer = setTimeout(() => {
            state.forceStopKillTimer = null;
            this.dispatchJobEvent(state, { type: "FORCE_STOP_KILL_TIMEOUT" });
          }, emitted.delayMs);
          break;
        case "CLEAR_FORCE_STOP_KILL_TIMER":
          this.clearForceStopKillTimer(state);
          break;
        case "REPORT_USAGE":
          needsReportUsage = true;
          break;
        case "LOG_AGENT_EXIT":
          if (needsReportUsage) {
            deferredExitLog = emitted;
          } else {
            this.logAgentExit(state, emitted);
          }
          break;
        case "CLEANUP_REVIEW_WORKTREE":
          needsCleanupReviewWorktree = true;
          break;
        case "RELEASE_REVIEW_LEASE":
          releaseReviewReason = emitted.reason;
          break;
        case "RELEASE_BACKLOG_TASK":
          needsReleaseBacklog = true;
          break;
        case "LOG_TRIAGE_EXITED_WITHOUT_TRANSITION":
          this.logger.warn("triage_agent_exited_without_transition", {
            clientId: this.config.clientId,
            runId: state.snapshot.context.runId,
            workItemId: state.entry.ticket.workItemId,
            itemKey: state.entry.ticket.itemKey,
          });
          break;
        case "LOG_TRIAGE_RELEASE_FAILED":
          this.logger.warn("triage_release_backlog_failed", {
            clientId: this.config.clientId,
            runId: state.snapshot.context.runId,
            workItemId: state.entry.ticket.workItemId,
            itemKey: state.entry.ticket.itemKey,
          });
          break;
        case "JOB_FINISHED":
          this.clearLeaseRenewTimer(state);
          this.clearForceStopKillTimer(state);
          if (emitted.outcome === "stopped") {
            this.logger.info("worker_job_stopped", {
              clientId: this.config.clientId,
              runId: state.snapshot.context.runId,
              workItemId: state.entry.ticket.workItemId,
              itemKey: state.entry.ticket.itemKey,
              reason: state.snapshot.context.stopReason,
            });
          }
          this.jobStates.delete(state.entry.key);
          this.dispatchRunnerEvent({
            type: "JOB_FINISHED",
            key: state.entry.key,
            outcome: emitted.outcome,
            nowMs: Date.now(),
          });
          state.resolveDone();
          break;
        default: {
          const _exhaustive: never = emitted;
          void _exhaustive;
          break;
        }
      }
    }

    if (
      enteredFinalizing &&
      (needsReportUsage ||
        needsReleaseBacklog ||
        needsCleanupReviewWorktree ||
        releaseReviewReason !== null)
    ) {
      void this.runJobFinalization(state, {
        needsReportUsage,
        deferredExitLog,
        needsReleaseBacklog,
        needsCleanupReviewWorktree,
        releaseReviewReason,
      });
    } else if (enteredFinalizing && !state.snapshot.context.backlogReleasePending) {
      state.eventQueue.push({ type: "FINALIZE_COMPLETE" });
    }
  }

  private logAgentExit(
    state: JobRuntimeState,
    emitted: Extract<WorkerJobEmittedEvent, { type: "LOG_AGENT_EXIT" }>
  ): void {
    const logNames = getRoleLogNames(state.entry.role);
    const exitFields: Record<string, unknown> = {
      clientId: this.config.clientId,
      runId: state.snapshot.context.runId,
      workItemId: state.entry.ticket.workItemId,
      itemKey: state.entry.ticket.itemKey,
      ...(state.entry.role === "reviewer"
        ? {
            focus: state.entry.ticket.focus,
            reviewedSha: state.preparedReviewWorktree?.reviewedSha ?? state.entry.ticket.headSha,
          }
        : {}),
      exitCode: emitted.exitCode,
      signal: emitted.signal,
      error: emitted.error ?? undefined,
    };
    if (emitted.succeeded) {
      this.logger.info(logNames.agentExited, exitFields);
    } else {
      this.logger.error(logNames.agentExited, exitFields);
    }
  }

  private scheduleLeaseRenew(state: JobRuntimeState, delayMs: number): void {
    this.clearLeaseRenewTimer(state);
    state.leaseRenewTimer = setTimeout(() => {
      void this.runLeaseRenewal(state);
    }, delayMs);
  }

  private clearLeaseRenewTimer(state: JobRuntimeState): void {
    if (state.leaseRenewTimer !== null) {
      clearTimeout(state.leaseRenewTimer);
      state.leaseRenewTimer = null;
    }
  }

  private clearForceStopKillTimer(state: JobRuntimeState): void {
    if (state.forceStopKillTimer !== null) {
      clearTimeout(state.forceStopKillTimer);
      state.forceStopKillTimer = null;
    }
  }

  private async runLeaseRenewal(state: JobRuntimeState): Promise<void> {
    state.leaseRenewTimer = null;
    const { context } = state.snapshot;
    if (context.leaseStatus !== "active" || !context.leaseRenewTimerActive) {
      return;
    }

    try {
      if (state.entry.role === "builder") {
        if (context.fencingToken === null) {
          return;
        }
        await this.api.renewLease(
          state.entry.ticket.workItemId,
          context.fencingToken,
          this.config.leaseTtlSeconds
        );
      } else if (state.entry.role === "reviewer") {
        if (context.reviewLeaseId === null || !this.api.renewReview) {
          return;
        }
        await this.api.renewReview(
          state.entry.ticket.workItemId,
          context.reviewLeaseId,
          this.config.leaseTtlSeconds
        );
      } else {
        if (!this.api.renewBacklogLease) {
          return;
        }
        await this.api.renewBacklogLease(
          state.entry.ticket.workItemId,
          this.config.leaseTtlSeconds
        );
      }
      this.dispatchJobEvent(state, { type: "LEASE_RENEW_SUCCEEDED" });
    } catch (error) {
      const status = error instanceof ProjectzApiError ? error.status : null;
      const code = error instanceof ProjectzApiError ? error.code : null;
      this.dispatchJobEvent(state, { type: "LEASE_RENEW_FAILED", status, code, error });
    }
  }

  private logJobError(state: JobRuntimeState, error: unknown): void {
    const logNames = getRoleLogNames(state.entry.role);
    this.logger.error(logNames.jobFailed, {
      clientId: this.config.clientId,
      runId: state.snapshot.context.runId,
      workItemId: state.entry.ticket.workItemId,
      itemKey: state.entry.ticket.itemKey,
      ...(state.entry.role === "reviewer" ? { focus: state.entry.ticket.focus } : {}),
      error,
    });
  }

  private async runPrepareWorktree(state: JobRuntimeState): Promise<void> {
    if (state.entry.role === "triage") {
      state.preparedCwd = this.config.repoDir;
      if (state.snapshot.context.forceStopped) {
        return;
      }
      this.dispatchJobEvent(state, { type: "WORKTREE_PREPARED" });
      return;
    }

    if (state.entry.role === "reviewer") {
      try {
        const prepared = await this.prepareReviewWorktreeFn(this.config, state.entry.ticket);
        if (state.snapshot.context.forceStopped) {
          try {
            await prepared.cleanup();
          } catch (cleanupError) {
            this.logger.warn("worker_review_worktree_cleanup_failed", {
              clientId: this.config.clientId,
              workItemId: state.entry.ticket.workItemId,
              itemKey: state.entry.ticket.itemKey,
              error: cleanupError,
            });
          }
          return;
        }
        state.preparedReviewWorktree = prepared;
        state.preparedCwd = prepared.cwd;
        this.dispatchJobEvent(state, { type: "WORKTREE_PREPARED", hasReviewWorktree: true });
      } catch (error) {
        this.logJobError(state, error);
        this.dispatchJobEvent(state, {
          type: "JOB_ERROR",
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }

    try {
      const branch = state.snapshot.context.branch ?? buildDefaultBranchName(state.entry.ticket);
      const cwd = await this.prepareWorktree(this.config, branch, { logger: this.logger });
      if (state.snapshot.context.forceStopped) {
        return;
      }
      state.preparedCwd = cwd;
      this.dispatchJobEvent(state, { type: "WORKTREE_PREPARED", branch });
    } catch (error) {
      this.logJobError(state, error);
      this.dispatchJobEvent(state, {
        type: "JOB_ERROR",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private runSpawnAgent(state: JobRuntimeState): void {
    const logNames = getRoleLogNames(state.entry.role);
    const { context } = state.snapshot;
    try {
      let handle: SpawnedAgentHandle;
      if (state.entry.role === "reviewer") {
        const prepared = state.preparedReviewWorktree;
        if (!prepared) {
          throw new Error("Review worktree was not prepared before spawning agent");
        }
        const prompt = buildReviewerAgentPrompt({
          skill: this.config.skill,
          skillPath: this.config.skillPath,
          mcpServer: this.config.mcpServer,
          url: this.config.url,
          mcpUrl: `${this.config.url}/mcp`,
          projectId: state.project.id,
          projectKey: state.project.key,
          ticket: state.entry.ticket,
          isAdvisory: this.config.isAdvisory,
          reviewedSha: prepared.reviewedSha,
          baseSha: prepared.baseSha,
          frozenDefaultSha: prepared.frozenDefaultSha,
          reviewLeaseId: context.reviewLeaseId,
        });
        handle = this.spawnAgent({
          runId: context.runId,
          config: this.config,
          project: state.project,
          ticket: state.entry.ticket,
          claimResult: null,
          reviewContext: {
            role: this.config.role,
            reviewFocus: state.entry.ticket.focus,
            isAdvisory: this.config.isAdvisory,
            reviewedSha: prepared.reviewedSha,
            baseSha: prepared.baseSha,
            frozenDefaultSha: prepared.frozenDefaultSha,
            reviewLeaseId: context.reviewLeaseId,
          },
          cwd: prepared.cwd,
          branch: state.entry.ticket.branchName ?? "",
          prompt,
          logger: this.logger,
        });
        state.handle = handle;
        this.dispatchJobEvent(state, { type: "AGENT_SPAWNED", pid: handle.pid });
        if (handle.pid !== null) {
          this.dispatchRunnerEvent({
            type: "JOB_PID_UPDATED",
            key: state.entry.key,
            pid: handle.pid,
          });
        }
        this.logger.info(logNames.agentSpawned, {
          clientId: this.config.clientId,
          runId: context.runId,
          workItemId: state.entry.ticket.workItemId,
          itemKey: state.entry.ticket.itemKey,
          focus: state.entry.ticket.focus,
          reviewedSha: prepared.reviewedSha,
          pid: handle.pid,
          runtime: this.config.runtime,
        });
      } else if (state.entry.role === "triage") {
        const prompt = buildTriageAgentPrompt({
          skill: this.config.skill,
          skillPath: this.config.skillPath,
          mcpServer: this.config.mcpServer,
          url: this.config.url,
          mcpUrl: `${this.config.url}/mcp`,
          projectId: state.project.id,
          projectKey: state.project.key,
          ticket: state.entry.ticket,
          claimMode: this.config.claimMode,
          preClaimed: context.preClaimed,
        });
        handle = this.spawnAgent({
          runId: context.runId,
          config: this.config,
          project: state.project,
          ticket: state.entry.ticket,
          claimResult: null,
          cwd: this.config.repoDir,
          branch: "",
          prompt,
          logger: this.logger,
        });
        state.handle = handle;
        this.dispatchJobEvent(state, { type: "AGENT_SPAWNED", pid: handle.pid });
        if (handle.pid !== null) {
          this.dispatchRunnerEvent({
            type: "JOB_PID_UPDATED",
            key: state.entry.key,
            pid: handle.pid,
          });
        }
        this.logger.info(logNames.agentSpawned, {
          clientId: this.config.clientId,
          runId: context.runId,
          workItemId: state.entry.ticket.workItemId,
          itemKey: state.entry.ticket.itemKey,
          pid: handle.pid,
          runtime: this.config.runtime,
        });
      } else {
        const branch = context.branch ?? buildDefaultBranchName(state.entry.ticket);
        const prompt = buildWorkerAgentPrompt({
          skill: this.config.skill,
          skillPath: this.config.skillPath,
          mcpServer: this.config.mcpServer,
          url: this.config.url,
          mcpUrl: `${this.config.url}/mcp`,
          projectId: state.project.id,
          projectKey: state.project.key,
          ticket: state.entry.ticket,
          claimMode: this.config.claimMode,
          claimResult: state.claimResult,
        });
        handle = this.spawnAgent({
          runId: context.runId,
          config: this.config,
          project: state.project,
          ticket: state.entry.ticket,
          claimResult: state.claimResult,
          cwd: state.preparedCwd ?? this.config.repoDir,
          branch,
          prompt,
          logger: this.logger,
        });
        state.handle = handle;
        this.dispatchJobEvent(state, { type: "AGENT_SPAWNED", pid: handle.pid });
        if (handle.pid !== null) {
          this.dispatchRunnerEvent({
            type: "JOB_PID_UPDATED",
            key: state.entry.key,
            pid: handle.pid,
          });
        }
        this.logger.info(logNames.agentSpawned, {
          clientId: this.config.clientId,
          runId: context.runId,
          workItemId: state.entry.ticket.workItemId,
          itemKey: state.entry.ticket.itemKey,
          pid: handle.pid,
          branch,
          runtime: this.config.runtime,
        });
      }
      void this.waitForAgentExit(state, handle);
    } catch (error) {
      this.logJobError(state, error);
      state.eventQueue.push({
        type: "JOB_ERROR",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async waitForAgentExit(
    state: JobRuntimeState,
    handle: SpawnedAgentHandle
  ): Promise<void> {
    try {
      const exit = await handle.completion;
      if (state.handle === handle) {
        state.handle = null;
      }
      const reviewFocus = state.entry.role === "reviewer" ? state.entry.ticket.focus : null;
      const hasUsage = Boolean(exit.usage && this.api.reportUsage);
      state.pendingExitUsage = hasUsage
        ? { usage: exit.usage, reviewFocus, exitError: exit.error }
        : null;
      this.dispatchJobEvent(state, {
        type: "AGENT_EXITED",
        exitCode: exit.exitCode,
        signal: exit.signal,
        error: exit.error ?? null,
        hasUsage,
      });
    } catch (error) {
      if (state.handle === handle) {
        state.handle = null;
      }
      this.logJobError(state, error);
      this.dispatchJobEvent(state, {
        type: "JOB_ERROR",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async runJobFinalization(
    state: JobRuntimeState,
    actions: {
      needsReportUsage: boolean;
      deferredExitLog: Extract<WorkerJobEmittedEvent, { type: "LOG_AGENT_EXIT" }> | null;
      needsReleaseBacklog: boolean;
      needsCleanupReviewWorktree: boolean;
      releaseReviewReason: "agent_failed" | "operator_force_stop" | null;
    }
  ): Promise<void> {
    if (actions.needsReportUsage) {
      const pending = state.pendingExitUsage;
      state.pendingExitUsage = null;
      if (pending) {
        await this.reportUsageBestEffort(
          state.entry.ticket.workItemId,
          state.entry.ticket.itemKey,
          pending.usage,
          pending.reviewFocus,
          pending.exitError
        );
      }
      if (actions.deferredExitLog) {
        this.logAgentExit(state, actions.deferredExitLog);
      }
    }

    if (actions.needsReleaseBacklog) {
      const released = await this.releaseBacklogTaskBestEffort(state.entry.ticket.workItemId);
      this.dispatchJobEvent(state, { type: "BACKLOG_RELEASE_RESULT", released });
      return;
    }

    if (actions.needsCleanupReviewWorktree && state.preparedReviewWorktree !== null) {
      try {
        await state.preparedReviewWorktree.cleanup();
      } catch (cleanupError) {
        this.logger.warn("worker_review_worktree_cleanup_failed", {
          clientId: this.config.clientId,
          workItemId: state.entry.ticket.workItemId,
          itemKey: state.entry.ticket.itemKey,
          error: cleanupError,
        });
      }
    }

    if (actions.releaseReviewReason !== null && state.snapshot.context.reviewLeaseId !== null) {
      await this.releaseReviewBestEffort(
        state.entry.ticket.workItemId,
        state.snapshot.context.reviewLeaseId,
        actions.releaseReviewReason
      );
    }

    this.dispatchJobEvent(state, { type: "FINALIZE_COMPLETE" });
  }

  private async releaseLeaseBestEffort(
    workItemId: string,
    itemKey: string,
    fencingToken: number,
    reason: string
  ): Promise<void> {
    if (!this.api.releaseLease) {
      return;
    }
    try {
      await this.api.releaseLease(workItemId, fencingToken, reason);
    } catch (error) {
      this.logger.warn("worker_lease_release_failed", {
        clientId: this.config.clientId,
        workItemId,
        itemKey,
        fencingToken,
        reason,
        error,
      });
    }
  }

  private async releaseBacklogTaskBestEffort(workItemId: string): Promise<boolean> {
    if (!this.api.releaseBacklogTask) {
      return false;
    }
    try {
      return await this.api.releaseBacklogTask(workItemId);
    } catch {
      // Ignore errors: the agent may have already moved the item to ready or blocked.
      return false;
    }
  }

  private async releaseReviewBestEffort(
    workItemId: string,
    leaseId: string,
    reason: string
  ): Promise<void> {
    if (!this.api.releaseReview) {
      return;
    }
    try {
      await this.api.releaseReview(workItemId, leaseId, reason);
    } catch {
      // Ignore errors when the lease was already released or consumed by submit_review_verdict.
    }
  }

  private callReportUsageWithTimeout(
    workItemId: string,
    payload: UsageReportInput,
    timeoutMs: number
  ): Promise<UsageReportResponse> {
    const reportUsage = this.api.reportUsage;
    if (!reportUsage) {
      return Promise.reject(new Error("reportUsage is not configured"));
    }
    const timeoutError = new DOMException(
      `Request timed out after ${timeoutMs}ms`,
      "TimeoutError"
    );
    // Start reportUsage before registering the outer timer so ProjectzApiClient's
    // internal AbortController timer fires first on identical deadlines.
    let pending: Promise<UsageReportResponse>;
    try {
      pending = Promise.resolve(reportUsage.call(this.api, workItemId, payload, { timeoutMs }));
    } catch (error) {
      pending = Promise.reject(error);
    }
    void pending.catch(() => {});

    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;

    const result = new Promise<UsageReportResponse>((resolve, reject) => {
      timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        reject(timeoutError);
      }, timeoutMs);

      void pending.then(
        (value) => {
          if (settled) {
            return;
          }
          settled = true;
          resolve(value);
        },
        (error: unknown) => {
          if (settled) {
            return;
          }
          settled = true;
          reject(error);
        }
      );
    });

    return result.finally(() => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    });
  }

  private async reportUsageBestEffort(
    workItemId: string,
    itemKey: string,
    usage: UsageReportInput | undefined,
    reviewFocus: string | null,
    exitError?: Error
  ): Promise<void> {
    if (!usage || !this.api.reportUsage) {
      return;
    }
    const isEmptyUsage =
      usage.turnsDelta === 0 &&
      usage.inputTokens === 0 &&
      usage.outputTokens === 0 &&
      usage.cachedTokens === 0 &&
      usage.costUsdDelta === 0;
    if (exitError && isEmptyUsage) {
      return;
    }
    const payload: UsageReportInput = {
      ...usage,
      reviewFocus: usage.reviewFocus ?? reviewFocus,
    };
    const deadlineMs = Date.now() + USAGE_REPORT_TOTAL_TIMEOUT_MS;
    const maxAttempts = USAGE_REPORT_RETRY_DELAYS_MS.length + 1;
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) {
        lastError ??= new DOMException(
          `Request timed out after ${USAGE_REPORT_TOTAL_TIMEOUT_MS}ms`,
          "TimeoutError"
        );
        break;
      }
      try {
        const response = await this.callReportUsageWithTimeout(workItemId, payload, remainingMs);
        this.logger.info("worker_usage_reported", {
          clientId: this.config.clientId,
          runId: payload.runId,
          workItemId,
          itemKey,
          runtime: payload.runtime,
          model: payload.model ?? null,
          effort: payload.effort ?? null,
          costSource: payload.costSource,
          costUsdDelta: payload.costUsdDelta,
          turnsDelta: payload.turnsDelta,
          inputTokens: payload.inputTokens,
          outputTokens: payload.outputTokens,
          cachedTokens: payload.cachedTokens,
          deduplicated: response.deduplicated,
          budgetExceeded: response.budgetExceeded,
          status: response.status,
        });
        return;
      } catch (error) {
        lastError = error;
        if (attempt >= maxAttempts || !isRetryableUsageError(error)) {
          break;
        }
        const retryDelayMs = USAGE_REPORT_RETRY_DELAYS_MS[attempt - 1];
        if (retryDelayMs === undefined || deadlineMs - Date.now() <= retryDelayMs) {
          break;
        }
        await sleepMs(retryDelayMs);
      }
    }

    this.logger.warn("worker_usage_report_failed", {
      clientId: this.config.clientId,
      runId: payload.runId,
      workItemId,
      itemKey,
      runtime: payload.runtime,
      model: payload.model ?? null,
      effort: payload.effort ?? null,
      error: lastError,
    });
  }
}

export type { WorkerWebSocketLike };
