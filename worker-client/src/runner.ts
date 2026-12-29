import { randomUUID } from "node:crypto";
import type { UsageReportInput, UsageReportResponse } from "../../src/domain/schemas";
import type {
  ReleaseReviewResponse,
  RenewReviewResponse,
  WorkerActiveJob,
  WorkerBacklogTicket,
  WorkerReadyTicket,
  WorkerReviewTicket,
  WorkerServerToClientMessage,
} from "../../src/domain/worker-protocol";
import {
  type ClaimBacklogTaskOutcome,
  type ClaimReviewOutcome,
  type ClaimTaskOutcome,
  ProjectzApiClient,
  ProjectzApiError,
  type RenewLeaseResult,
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
  buildDefaultBranchName,
  buildPmAgentPrompt,
  buildReviewerAgentPrompt,
  buildSpawnCommand,
  buildWorkerAgentPrompt,
  getEffortWarning,
  type PreClaimResult,
  type PreparedReviewWorktree,
  prepareReviewWorktree,
  prepareWorktreeIfConfigured,
  type SpawnAgentProcessOptions,
  type SpawnedAgentHandle,
  spawnAgentProcess,
} from "./spawner";
import {
  WorkerWebSocketClient,
  type WorkerWebSocketFactory,
  type WorkerWebSocketLike,
} from "./ws-client";

export interface WorkerApiClientLike {
  resolveProject(projectIdOrKey: string): Promise<ResolvedProject>;
  listReadyTasks(projectId: string, lane?: string): Promise<WorkerReadyTicket[]>;
  claimTask(workItemId: string, ttlSeconds?: number): Promise<ClaimTaskOutcome>;
  renewLease(
    workItemId: string,
    fencingToken: number,
    ttlSeconds?: number
  ): Promise<RenewLeaseResult>;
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
  reportUsage?(workItemId: string, input: UsageReportInput): Promise<UsageReportResponse>;
}

export interface WorkerSpawnerLike {
  prepareWorktree?: (
    config: Pick<WorkerClientConfig, "repoDir" | "worktreeDir">,
    branchName: string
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
  stopGraceMs?: number;
  stopKillGraceMs?: number;
  cooldownMs?: number;
  version?: string;
}

export interface WorkerRunSummary {
  completedCount: number;
  failedCount: number;
}

interface ActiveJobState {
  job: WorkerActiveJob;
  leaseRenewal: LeaseRenewalController | null;
  leaseLost: boolean;
  handle: SpawnedAgentHandle | null;
  donePromise: Promise<void>;
  resolveDone: () => void;
}

interface LeaseRenewalController {
  stop(): void;
}

interface StartLeaseRenewalOptions {
  renew: () => Promise<unknown>;
  ttlSeconds: number;
  logger: WorkerLogger;
  failEvent: string;
  logFields: Record<string, unknown>;
  onPermanentLoss: (error: ProjectzApiError) => void;
}

const DEFAULT_COOLDOWN_MS = 15_000;
const DEFAULT_STOP_GRACE_MS = 15_000;
const DEFAULT_STOP_KILL_GRACE_MS = 5_000;
const LEASE_RENEW_RETRY_DELAYS_MS = [1_000, 2_000, 4_000] as const;
const PERMANENT_LEASE_ERROR_STATUSES = new Set([401, 403, 404, 409]);

async function waitWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  const timedOut = await Promise.race([
    promise.then(() => false),
    new Promise<boolean>((resolve) => {
      timeoutId = setTimeout(() => resolve(true), timeoutMs);
    }),
  ]);
  if (timeoutId !== null) {
    clearTimeout(timeoutId);
  }
  return timedOut;
}

function computeLeaseRenewIntervalMs(ttlSeconds: number): number {
  return Math.max(10_000, Math.floor((ttlSeconds * 1_000) / 3));
}

function isPermanentLeaseError(error: unknown): error is ProjectzApiError {
  return error instanceof ProjectzApiError && PERMANENT_LEASE_ERROR_STATUSES.has(error.status);
}

function isTransientLeaseError(error: unknown): boolean {
  if (error instanceof ProjectzApiError) {
    return error.status === 429 || error.status >= 500;
  }
  return true;
}

function startLeaseRenewal(options: StartLeaseRenewalOptions): LeaseRenewalController {
  const intervalMs = computeLeaseRenewIntervalMs(options.ttlSeconds);
  let stopped = false;
  let retryAttempt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const stop = (): void => {
    stopped = true;
    clearTimer();
  };

  // Chained setTimeout prevents overlapping renewal requests and preserves exact backoff delays.
  const schedule = (delayMs: number): void => {
    clearTimer();
    if (stopped) {
      return;
    }
    timer = setTimeout(() => {
      void runAttempt();
    }, delayMs);
  };

  const runAttempt = async (): Promise<void> => {
    timer = null;
    if (stopped) {
      return;
    }
    try {
      await options.renew();
      if (stopped) {
        return;
      }
      retryAttempt = 0;
      schedule(intervalMs);
    } catch (error: unknown) {
      if (stopped) {
        return;
      }
      if (isPermanentLeaseError(error)) {
        stop();
        options.logger.warn(options.failEvent, {
          ...options.logFields,
          status: error.status,
          code: error.code,
          permanent: true,
          error,
        });
        options.onPermanentLoss(error);
        return;
      }
      if (isTransientLeaseError(error)) {
        if (retryAttempt < LEASE_RENEW_RETRY_DELAYS_MS.length) {
          const retryDelayMs =
            LEASE_RENEW_RETRY_DELAYS_MS[retryAttempt] ?? LEASE_RENEW_RETRY_DELAYS_MS[0];
          retryAttempt += 1;
          options.logger.warn(options.failEvent, {
            ...options.logFields,
            transient: true,
            attempt: retryAttempt,
            maxRetries: LEASE_RENEW_RETRY_DELAYS_MS.length,
            retryDelayMs,
            error,
          });
          schedule(retryDelayMs);
          return;
        }
        options.logger.warn(options.failEvent, {
          ...options.logFields,
          transient: true,
          attempt: retryAttempt,
          maxRetries: LEASE_RENEW_RETRY_DELAYS_MS.length,
          retriesExhausted: true,
          retryDelayMs: intervalMs,
          error,
        });
        retryAttempt = 0;
        schedule(intervalMs);
        return;
      }
      options.logger.warn(options.failEvent, {
        ...options.logFields,
        transient: false,
        error,
      });
      retryAttempt = 0;
      schedule(intervalMs);
    }
  };

  schedule(intervalMs);
  return { stop };
}

function buildSortedQueue<T extends { priority: number }>(
  items: readonly T[],
  getKey: (item: T) => string,
  isEligible: (item: T) => boolean
): T[] {
  const seen = new Set<string>();
  const next: T[] = [];
  for (const item of items) {
    const key = getKey(item);
    if (seen.has(key) || !isEligible(item)) {
      continue;
    }
    seen.add(key);
    next.push(item);
  }
  next.sort((a, b) => a.priority - b.priority);
  return next;
}

function enqueueIntoQueue<T extends { priority: number }>(
  queue: T[],
  item: T,
  getKey: (entry: T) => string
): void {
  const key = getKey(item);
  if (queue.some((existing) => getKey(existing) === key)) {
    return;
  }
  queue.push(item);
  queue.sort((a, b) => a.priority - b.priority);
}

export class WorkerClientRunner {
  private readonly config: WorkerClientConfig;
  private readonly api: WorkerApiClientLike;
  private readonly wsFactory: WorkerWebSocketFactory | undefined;
  private readonly prepareWorktree: (
    config: Pick<WorkerClientConfig, "repoDir" | "worktreeDir">,
    branchName: string
  ) => Promise<string>;
  private readonly prepareReviewWorktreeFn: (
    config: Pick<WorkerClientConfig, "repoDir" | "worktreeDir" | "baseBranch">,
    ticket: Pick<WorkerReviewTicket, "itemKey" | "focus" | "headSha" | "branchName" | "prNumber">
  ) => Promise<PreparedReviewWorktree>;
  private readonly spawnAgent: (options: SpawnAgentProcessOptions) => SpawnedAgentHandle;
  private readonly logger: WorkerLogger;
  private readonly logForwarder: WorkerLogForwarder;
  private readonly stopGraceMs: number;
  private readonly stopKillGraceMs: number;
  private readonly cooldownMs: number;
  private readonly version: string;

  private project: ResolvedProject | null = null;
  private wsClient: WorkerWebSocketClient | null = null;
  private fallbackPollTimer: ReturnType<typeof setInterval> | null = null;

  private pendingQueue: WorkerReadyTicket[] = [];
  private pendingReviewQueue: WorkerReviewTicket[] = [];
  private readonly backlogQueue = new Map<string, WorkerBacklogTicket>();
  private readonly inFlightBacklogClaims = new Set<string>();
  private readonly activeJobs = new Map<string, ActiveJobState>();
  private readonly cooldownUntil = new Map<string, number>();

  private completedCount = 0;
  private failedCount = 0;
  private draining = false;
  private onceDispatched = false;

  private isDrainingQueue = false;
  private drainRequested = false;
  private activeDrainPromise: Promise<void> | null = null;

  private runPromise: Promise<WorkerRunSummary> | null = null;
  private resolveRun: ((summary: WorkerRunSummary) => void) | null = null;
  private stopPromise: Promise<void> | null = null;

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
    this.logForwarder = new WorkerLogForwarder({
      canSend: () => this.wsClient?.isReady() ?? false,
      sendBatch: (entries) => this.wsClient?.sendLogs(entries) ?? false,
    });
    const baseLogger = deps.logger ?? createConsoleWorkerLogger();
    this.logger = createForwardingWorkerLogger(baseLogger, (entry) => {
      this.logForwarder.enqueue(entry);
    });
    this.stopGraceMs = deps.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;
    this.stopKillGraceMs = deps.stopKillGraceMs ?? DEFAULT_STOP_KILL_GRACE_MS;
    this.cooldownMs = deps.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.version = deps.version ?? "0.1.0";
  }

  async start(): Promise<WorkerRunSummary> {
    if (this.runPromise) {
      return this.runPromise;
    }

    const project = await this.api.resolveProject(this.config.project);
    this.project = project;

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
      maxConcurrency: this.getEffectiveConcurrency(),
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

    this.runPromise = new Promise<WorkerRunSummary>((resolve) => {
      this.resolveRun = resolve;
    });

    if (this.draining) {
      this.finishRun();
      return this.runPromise;
    }

    if (this.config.dryRun && this.config.role === "pm" && this.api.listBacklogTasks) {
      const tickets = await this.api.listBacklogTasks(project.id, this.config.lane, 50);
      const sorted = [...tickets]
        .filter((ticket) => this.config.lane === undefined || ticket.lane === this.config.lane)
        .sort((a, b) => a.priority - b.priority);
      for (const ticket of sorted) {
        if (this.config.once && this.onceDispatched) {
          break;
        }
        this.handleDryRunPmTicket(project, ticket);
      }
      this.finishRun();
      return this.runPromise;
    }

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

    if (this.config.pollFallbackMs > 0) {
      this.fallbackPollTimer = setInterval(() => {
        if (this.draining) {
          return;
        }
        if (this.activeJobs.size < this.getEffectiveConcurrency()) {
          this.wsClient?.sendSyncReady();
        }
      }, this.config.pollFallbackMs);
    }

    return this.runPromise;
  }

  async stop(reason = "shutdown"): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }

    this.stopPromise = this.performStop(reason);
    return this.stopPromise;
  }

  private async performStop(reason: string): Promise<void> {
    this.draining = true;
    this.pendingQueue = [];
    this.pendingReviewQueue = [];
    this.backlogQueue.clear();

    if (this.fallbackPollTimer !== null) {
      clearInterval(this.fallbackPollTimer);
      this.fallbackPollTimer = null;
    }

    if (this.activeDrainPromise) {
      await this.activeDrainPromise;
    }

    if (this.activeJobs.size > 0) {
      this.sendStatusUpdate("draining");
      await this.waitForActiveJobsWithGrace();
    }

    this.logForwarder.flush();
    this.wsClient?.close(1000, reason);
    this.wsClient = null;
    this.logForwarder.dispose();
    this.finishRun();
  }

  private async waitForActiveJobsWithGrace(): Promise<void> {
    const activeStates = [...this.activeJobs.values()];
    if (activeStates.length === 0) {
      return;
    }

    const allDone = Promise.allSettled(activeStates.map((state) => state.donePromise));
    const graceTimedOut = await waitWithTimeout(allDone, this.stopGraceMs);
    if (!graceTimedOut) {
      return;
    }

    this.logger.warn("worker_stop_grace_timeout", {
      clientId: this.config.clientId,
      activeCount: this.activeJobs.size,
      killGraceMs: this.stopKillGraceMs,
    });
    for (const state of this.activeJobs.values()) {
      state.handle?.terminate("SIGTERM");
    }

    const killTimedOut = await waitWithTimeout(allDone, this.stopKillGraceMs);
    if (!killTimedOut) {
      return;
    }

    this.logger.warn("worker_stop_force_kill", {
      clientId: this.config.clientId,
      activeCount: this.activeJobs.size,
      killGraceMs: this.stopKillGraceMs,
    });
    for (const state of this.activeJobs.values()) {
      state.handle?.terminate("SIGKILL");
    }

    const finalTimedOut = await waitWithTimeout(allDone, this.stopKillGraceMs);
    if (finalTimedOut) {
      this.logger.error("worker_stop_kill_timeout", {
        clientId: this.config.clientId,
        activeCount: this.activeJobs.size,
        waitMs: this.stopKillGraceMs,
      });
    }
  }

  private finishRun(): void {
    if (this.resolveRun) {
      const resolve = this.resolveRun;
      this.resolveRun = null;
      resolve({
        completedCount: this.completedCount,
        failedCount: this.failedCount,
      });
    }
  }

  private getEffectiveConcurrency(): number {
    return this.config.once ? 1 : this.config.maxConcurrency;
  }

  private getActiveJobsSnapshot(): WorkerActiveJob[] {
    return [...this.activeJobs.values()].map((state) => ({ ...state.job }));
  }

  private getStatusSnapshot(): {
    status: "idle" | "busy" | "draining";
    activeJobs: WorkerActiveJob[];
    completedCount: number;
    failedCount: number;
  } {
    const activeJobs = this.getActiveJobsSnapshot();
    const status = this.draining
      ? activeJobs.length > 0
        ? "draining"
        : "idle"
      : activeJobs.length > 0
        ? "busy"
        : "idle";
    return {
      status,
      activeJobs,
      completedCount: this.completedCount,
      failedCount: this.failedCount,
    };
  }

  private sendStatusUpdate(forcedStatus?: "idle" | "busy" | "draining"): void {
    const snapshot = this.getStatusSnapshot();
    this.wsClient?.sendStatus({
      ...snapshot,
      status: forcedStatus ?? snapshot.status,
    });
  }

  private handleServerMessage(message: WorkerServerToClientMessage): void {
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
        if (this.config.role === "reviewer") {
          this.replacePendingReviewQueue(message.reviewTickets);
        } else if (this.config.role === "pm") {
          this.replaceBacklogQueue(message.backlogTickets);
        } else {
          this.replacePendingQueue(message.readyTickets);
        }
        void this.drainQueue().then(() => {
          this.maybeStopForOnce();
        });
        break;
      }

      case "ready_snapshot": {
        if (this.config.role === "builder") {
          this.replacePendingQueue(message.readyTickets);
          void this.drainQueue().then(() => {
            this.maybeStopForOnce();
          });
        }
        break;
      }

      case "ticket_ready": {
        if (this.config.role === "builder") {
          this.enqueueTicket(message.ticket);
          void this.drainQueue();
        }
        break;
      }

      case "review_snapshot": {
        if (this.config.role === "reviewer") {
          this.replacePendingReviewQueue(message.reviewTickets);
          void this.drainQueue().then(() => {
            this.maybeStopForOnce();
          });
        }
        break;
      }

      case "review_ready": {
        if (this.config.role === "reviewer") {
          this.enqueueReviewTicket(message.ticket);
          void this.drainQueue();
        }
        break;
      }

      case "backlog_snapshot": {
        if (this.config.role === "pm") {
          this.replaceBacklogQueue(message.backlogTickets);
          void this.drainQueue().then(() => {
            this.maybeStopForOnce();
          });
        }
        break;
      }

      case "backlog_ready": {
        if (this.config.role === "pm") {
          this.enqueueBacklogTicket(message.ticket);
          void this.drainQueue();
        }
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

  private reviewKey(ticket: Pick<WorkerReviewTicket, "workItemId" | "focus" | "headSha">): string {
    return `${ticket.workItemId}:${ticket.focus}:${ticket.headSha}`;
  }

  private isOnCooldown(key: string, nowMs: number): boolean {
    const cooldownTarget = this.cooldownUntil.get(key);
    if (cooldownTarget === undefined) {
      return false;
    }
    if (cooldownTarget > nowMs) {
      return true;
    }
    this.cooldownUntil.delete(key);
    return false;
  }

  private isTicketEligible(ticket: WorkerReadyTicket, nowMs: number): boolean {
    if (this.config.lane !== undefined && ticket.lane !== this.config.lane) {
      return false;
    }
    if (this.inFlightBacklogClaims.has(ticket.workItemId)) {
      return false;
    }
    if (this.activeJobs.has(ticket.workItemId)) {
      return false;
    }
    return !this.isOnCooldown(ticket.workItemId, nowMs);
  }

  private isReviewTicketEligible(ticket: WorkerReviewTicket, nowMs: number): boolean {
    if (this.config.lane !== undefined && ticket.lane !== this.config.lane) {
      return false;
    }
    if (ticket.focus !== this.config.reviewFocus) {
      return false;
    }
    const key = this.reviewKey(ticket);
    if (this.activeJobs.has(key)) {
      return false;
    }
    return !this.isOnCooldown(key, nowMs);
  }

  private replacePendingQueue(tickets: WorkerReadyTicket[]): void {
    if (this.draining) {
      return;
    }
    const nowMs = Date.now();
    this.pendingQueue = buildSortedQueue(
      tickets,
      (ticket) => ticket.workItemId,
      (ticket) => this.isTicketEligible(ticket, nowMs)
    );
  }

  private enqueueTicket(ticket: WorkerReadyTicket): void {
    if (this.draining || !this.isTicketEligible(ticket, Date.now())) {
      return;
    }
    enqueueIntoQueue(this.pendingQueue, ticket, (entry) => entry.workItemId);
  }

  private replacePendingReviewQueue(tickets: WorkerReviewTicket[]): void {
    if (this.draining) {
      return;
    }
    const nowMs = Date.now();
    this.pendingReviewQueue = buildSortedQueue(
      tickets,
      (ticket) => this.reviewKey(ticket),
      (ticket) => this.isReviewTicketEligible(ticket, nowMs)
    );
  }

  private enqueueReviewTicket(ticket: WorkerReviewTicket): void {
    if (this.draining || !this.isReviewTicketEligible(ticket, Date.now())) {
      return;
    }
    enqueueIntoQueue(this.pendingReviewQueue, ticket, (entry) => this.reviewKey(entry));
  }

  private isBacklogTicketEligible(ticket: WorkerBacklogTicket, nowMs: number): boolean {
    if (ticket.status !== "backlog") {
      return false;
    }
    if (this.config.lane !== undefined && ticket.lane !== this.config.lane) {
      return false;
    }
    if (this.inFlightBacklogClaims.has(ticket.workItemId)) {
      return false;
    }
    if (this.activeJobs.has(ticket.workItemId)) {
      return false;
    }
    return !this.isOnCooldown(ticket.workItemId, nowMs);
  }

  private replaceBacklogQueue(tickets: WorkerBacklogTicket[]): void {
    if (this.draining) {
      return;
    }
    const nowMs = Date.now();
    this.backlogQueue.clear();
    for (const ticket of tickets) {
      if (this.isBacklogTicketEligible(ticket, nowMs)) {
        this.backlogQueue.set(ticket.workItemId, ticket);
      }
    }
  }

  private enqueueBacklogTicket(ticket: WorkerBacklogTicket): void {
    if (this.draining || !this.isBacklogTicketEligible(ticket, Date.now())) {
      return;
    }
    this.backlogQueue.set(ticket.workItemId, ticket);
  }

  private shiftNextBacklogTicket(): WorkerBacklogTicket | undefined {
    let best: WorkerBacklogTicket | undefined;
    for (const ticket of this.backlogQueue.values()) {
      if (!best || ticket.priority < best.priority) {
        best = ticket;
      }
    }
    if (best) {
      this.backlogQueue.delete(best.workItemId);
    }
    return best;
  }

  private maybeStopForOnce(): void {
    if (!this.config.once || this.draining) {
      return;
    }
    const pendingCount =
      this.config.role === "pm"
        ? this.backlogQueue.size
        : this.config.role === "reviewer"
          ? this.pendingReviewQueue.length
          : this.pendingQueue.length;
    if (this.activeJobs.size === 0 && (this.onceDispatched || pendingCount === 0)) {
      void this.stop("once_completed");
    }
  }

  private drainQueue(): Promise<void> {
    if (this.isDrainingQueue) {
      this.drainRequested = true;
      return this.activeDrainPromise ?? Promise.resolve();
    }

    this.isDrainingQueue = true;
    const drainWork = this.runDrainLoop().finally(() => {
      this.isDrainingQueue = false;
      this.activeDrainPromise = null;
      if (this.drainRequested && !this.draining) {
        this.drainRequested = false;
        void this.drainQueue();
      }
    });
    this.activeDrainPromise = drainWork;
    return drainWork;
  }

  private async runDrainLoop(): Promise<void> {
    const project = this.project;
    if (!project) {
      return;
    }

    const concurrencyLimit = this.getEffectiveConcurrency();

    if (this.config.role === "reviewer") {
      await this.runReviewerDrainLoop(project, concurrencyLimit);
      return;
    }

    if (this.config.role === "pm") {
      await this.runPmDrainLoop(project, concurrencyLimit);
      return;
    }

    while (
      !this.draining &&
      this.activeJobs.size < concurrencyLimit &&
      this.pendingQueue.length > 0
    ) {
      if (this.config.once && this.onceDispatched) {
        break;
      }

      const ticket = this.pendingQueue.shift();
      if (!ticket) {
        break;
      }

      if (!this.isTicketEligible(ticket, Date.now())) {
        continue;
      }

      if (this.config.dryRun) {
        this.handleDryRunTicket(project, ticket);
        continue;
      }

      let claimResult: PreClaimResult | null = null;
      if (this.config.claimMode === "client") {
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
          this.cooldownUntil.set(ticket.workItemId, Date.now() + this.cooldownMs);
          continue;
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
          } else {
            this.logger.warn("worker_claim_failed", {
              clientId: this.config.clientId,
              workItemId: ticket.workItemId,
              itemKey: ticket.itemKey,
              status: outcome.status,
              code: outcome.code,
              message: outcome.message,
            });
            this.cooldownUntil.set(ticket.workItemId, Date.now() + this.cooldownMs);
          }
          continue;
        }

        claimResult = {
          fencingToken: outcome.fencingToken,
          expiresAt: outcome.expiresAt,
          recommendedBranch: outcome.recommendedBranch,
        };
      }

      if (this.draining) {
        break;
      }

      this.launchJob(project, ticket, claimResult);
    }
  }

  private async runPmDrainLoop(project: ResolvedProject, concurrencyLimit: number): Promise<void> {
    while (
      !this.draining &&
      this.activeJobs.size < concurrencyLimit &&
      this.backlogQueue.size > 0
    ) {
      if (this.config.once && this.onceDispatched) {
        break;
      }

      const ticket = this.shiftNextBacklogTicket();
      if (!ticket) {
        break;
      }

      if (!this.isBacklogTicketEligible(ticket, Date.now())) {
        continue;
      }

      if (this.config.dryRun) {
        this.handleDryRunPmTicket(project, ticket);
        continue;
      }

      let preClaimed = false;
      if (this.config.claimMode === "client") {
        if (!this.api.claimBacklogTask) {
          throw new Error("Configured API client does not support claimBacklogTask");
        }
        let outcome: ClaimBacklogTaskOutcome;
        this.inFlightBacklogClaims.add(ticket.workItemId);
        try {
          outcome = await this.api.claimBacklogTask(ticket.workItemId, this.config.leaseTtlSeconds);
        } catch (error) {
          this.logger.error("worker_pm_claim_error", {
            clientId: this.config.clientId,
            workItemId: ticket.workItemId,
            itemKey: ticket.itemKey,
            error,
          });
          await this.releaseBacklogTaskBestEffort(ticket.workItemId);
          this.cooldownUntil.set(ticket.workItemId, Date.now() + this.cooldownMs);
          continue;
        } finally {
          this.inFlightBacklogClaims.delete(ticket.workItemId);
        }

        if (!outcome.ok) {
          if (outcome.conflict) {
            this.logger.info("worker_pm_claim_conflict", {
              clientId: this.config.clientId,
              workItemId: ticket.workItemId,
              itemKey: ticket.itemKey,
              status: outcome.status,
              code: outcome.code,
              message: outcome.message,
            });
          } else {
            this.logger.warn("worker_pm_claim_failed", {
              clientId: this.config.clientId,
              workItemId: ticket.workItemId,
              itemKey: ticket.itemKey,
              status: outcome.status,
              code: outcome.code,
              message: outcome.message,
            });
          }
          this.cooldownUntil.set(ticket.workItemId, Date.now() + this.cooldownMs);
          continue;
        }

        preClaimed = true;
      }

      if (this.draining) {
        if (preClaimed) {
          await this.releaseBacklogTaskBestEffort(ticket.workItemId);
        }
        break;
      }

      this.launchPmJob(project, ticket, preClaimed);
    }
  }

  private handleDryRunPmTicket(project: ResolvedProject, ticket: WorkerBacklogTicket): void {
    const prompt = buildPmAgentPrompt({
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
    const commandPreview =
      this.config.runtime === "custom" && !this.config.customCmd
        ? { bin: "<custom-cmd-not-set>", args: [] }
        : buildSpawnCommand(this.config, {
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

    this.logger.info("worker_dry_run_pm_ticket", {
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
    this.completedCount += 1;
    this.onceDispatched = true;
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

  private launchPmJob(
    project: ResolvedProject,
    ticket: WorkerBacklogTicket,
    preClaimed: boolean
  ): void {
    const runId = randomUUID();
    const startedAt = new Date().toISOString();

    let resolveDone = (): void => {};
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const activeState: ActiveJobState = {
      job: {
        runId,
        workItemId: ticket.workItemId,
        itemKey: ticket.itemKey,
        startedAt,
        fencingToken: null,
        pid: null,
        branch: null,
      },
      leaseRenewal: null,
      leaseLost: false,
      handle: null,
      donePromise,
      resolveDone,
    };

    this.activeJobs.set(ticket.workItemId, activeState);
    if (this.config.once) {
      this.onceDispatched = true;
    }

    this.sendStatusUpdate("busy");
    this.logger.info("worker_pm_job_started", {
      clientId: this.config.clientId,
      runId,
      workItemId: ticket.workItemId,
      itemKey: ticket.itemKey,
      preClaimed,
    });

    void this.executePmJob(project, ticket, preClaimed, activeState);
  }

  private async executePmJob(
    project: ResolvedProject,
    ticket: WorkerBacklogTicket,
    preClaimed: boolean,
    activeState: ActiveJobState
  ): Promise<void> {
    let succeeded = false;
    try {
      if (preClaimed && this.config.claimMode === "client" && this.api.renewBacklogLease) {
        const renewBacklogLease = this.api.renewBacklogLease.bind(this.api);
        const logFields = {
          clientId: this.config.clientId,
          runId: activeState.job.runId,
          workItemId: ticket.workItemId,
          itemKey: ticket.itemKey,
        };
        activeState.leaseRenewal = startLeaseRenewal({
          renew: () => renewBacklogLease(ticket.workItemId, this.config.leaseTtlSeconds),
          ttlSeconds: this.config.leaseTtlSeconds,
          logger: this.logger,
          failEvent: "pm_lease_renew_failed",
          logFields,
          onPermanentLoss: (error) => {
            if (error.status === 409) {
              // Item may have just transitioned out of specifying (e.g. to ready/blocked)
              // right before this renewal tick; stop renewing without killing the agent.
              return;
            }
            activeState.leaseLost = true;
            this.logger.error("pm_lease_lost", {
              ...logFields,
              status: error.status,
              code: error.code,
              terminatingAgent: activeState.handle !== null,
              error,
            });
            activeState.handle?.terminate("SIGTERM");
          },
        });
      }

      const prompt = buildPmAgentPrompt({
        skill: this.config.skill,
        skillPath: this.config.skillPath,
        mcpServer: this.config.mcpServer,
        url: this.config.url,
        mcpUrl: `${this.config.url}/mcp`,
        projectId: project.id,
        projectKey: project.key,
        ticket,
        claimMode: this.config.claimMode,
        preClaimed,
      });

      const handle = this.spawnAgent({
        runId: activeState.job.runId,
        config: this.config,
        project,
        ticket,
        claimResult: null,
        cwd: this.config.repoDir,
        branch: "",
        prompt,
        logger: this.logger,
      });

      activeState.handle = handle;
      if (handle.pid !== null) {
        activeState.job.pid = handle.pid;
        this.sendStatusUpdate();
      }
      this.logger.info("worker_pm_agent_spawned", {
        clientId: this.config.clientId,
        runId: activeState.job.runId,
        workItemId: ticket.workItemId,
        itemKey: ticket.itemKey,
        pid: handle.pid,
        runtime: this.config.runtime,
      });

      const exit = await handle.completion;
      await this.reportUsageBestEffort(ticket.workItemId, ticket.itemKey, exit.usage, null);
      succeeded = !activeState.leaseLost && exit.exitCode === 0 && !exit.signal && !exit.error;

      const exitFields = {
        clientId: this.config.clientId,
        runId: activeState.job.runId,
        workItemId: ticket.workItemId,
        itemKey: ticket.itemKey,
        exitCode: exit.exitCode,
        signal: exit.signal,
        error: exit.error,
      };
      if (succeeded) {
        this.logger.info("worker_pm_agent_exited", exitFields);
      } else {
        this.logger.error("worker_pm_agent_exited", exitFields);
      }
    } catch (error) {
      this.logger.error("worker_pm_job_failed", {
        clientId: this.config.clientId,
        runId: activeState.job.runId,
        workItemId: ticket.workItemId,
        itemKey: ticket.itemKey,
        error,
      });
    } finally {
      activeState.leaseRenewal?.stop();
      activeState.leaseRenewal = null;

      if (preClaimed && this.config.claimMode === "client") {
        const released = await this.releaseBacklogTaskBestEffort(ticket.workItemId);
        if (succeeded && released) {
          this.logger.warn("pm_agent_exited_without_transition", {
            clientId: this.config.clientId,
            runId: activeState.job.runId,
            workItemId: ticket.workItemId,
            itemKey: ticket.itemKey,
          });
          succeeded = false;
        } else if (!succeeded && !released) {
          this.logger.warn("pm_release_backlog_failed", {
            clientId: this.config.clientId,
            runId: activeState.job.runId,
            workItemId: ticket.workItemId,
            itemKey: ticket.itemKey,
          });
        }
      }

      this.activeJobs.delete(ticket.workItemId);
      if (succeeded) {
        this.completedCount += 1;
      } else {
        this.failedCount += 1;
        this.cooldownUntil.set(ticket.workItemId, Date.now() + this.cooldownMs);
      }

      this.sendStatusUpdate();
      activeState.resolveDone();

      if (this.config.once) {
        if (this.activeJobs.size === 0) {
          void this.stop("once_completed");
        }
      } else if (!this.draining) {
        void this.drainQueue();
      }
    }
  }

  private async runReviewerDrainLoop(
    project: ResolvedProject,
    concurrencyLimit: number
  ): Promise<void> {
    while (
      !this.draining &&
      this.activeJobs.size < concurrencyLimit &&
      this.pendingReviewQueue.length > 0
    ) {
      if (this.config.once && this.onceDispatched) {
        break;
      }

      const ticket = this.pendingReviewQueue.shift();
      if (!ticket) {
        break;
      }

      if (!this.isReviewTicketEligible(ticket, Date.now())) {
        continue;
      }

      if (this.config.dryRun) {
        this.handleDryRunReviewTicket(project, ticket);
        continue;
      }

      const jobKey = this.reviewKey(ticket);
      let reviewLeaseId: string | null = null;
      if (this.config.claimMode === "client") {
        if (!this.api.claimReview) {
          throw new Error("Configured API client does not support claimReview");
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
          this.cooldownUntil.set(jobKey, Date.now() + this.cooldownMs);
          continue;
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
            this.cooldownUntil.set(jobKey, Date.now() + this.cooldownMs);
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
            this.cooldownUntil.set(jobKey, Date.now() + this.cooldownMs);
          }
          continue;
        }

        reviewLeaseId = outcome.lease.leaseId;
      }

      if (this.draining) {
        if (reviewLeaseId !== null) {
          await this.releaseReviewBestEffort(ticket.workItemId, reviewLeaseId, "worker_draining");
        }
        break;
      }

      this.launchReviewJob(project, ticket, reviewLeaseId);
    }
  }

  private handleDryRunReviewTicket(project: ResolvedProject, ticket: WorkerReviewTicket): void {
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
    const commandPreview =
      this.config.runtime === "custom" && !this.config.customCmd
        ? { bin: "<custom-cmd-not-set>", args: [] }
        : buildSpawnCommand(this.config, {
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
    this.completedCount += 1;
    this.onceDispatched = true;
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

  private async reportUsageBestEffort(
    workItemId: string,
    itemKey: string,
    usage: UsageReportInput | undefined,
    reviewFocus: string | null
  ): Promise<void> {
    if (!usage || !this.api.reportUsage) {
      return;
    }
    const payload: UsageReportInput = {
      ...usage,
      reviewFocus: usage.reviewFocus ?? reviewFocus,
    };
    try {
      const response = await this.api.reportUsage(workItemId, payload);
      this.logger.info("worker_usage_reported", {
        clientId: this.config.clientId,
        runId: payload.runId,
        workItemId,
        itemKey,
        runtime: payload.runtime,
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
    } catch (error) {
      this.logger.warn("worker_usage_report_failed", {
        clientId: this.config.clientId,
        runId: payload.runId,
        workItemId,
        itemKey,
        runtime: payload.runtime,
        error,
      });
    }
  }

  private attachLeaseRenewal(
    activeState: ActiveJobState,
    options: {
      renew: () => Promise<unknown>;
      failEvent: string;
      lostEvent: string;
      logFields: Record<string, unknown>;
    }
  ): void {
    activeState.leaseRenewal = startLeaseRenewal({
      renew: options.renew,
      ttlSeconds: this.config.leaseTtlSeconds,
      logger: this.logger,
      failEvent: options.failEvent,
      logFields: options.logFields,
      onPermanentLoss: (error) => {
        activeState.leaseLost = true;
        this.logger.error(options.lostEvent, {
          ...options.logFields,
          status: error.status,
          code: error.code,
          terminatingAgent: activeState.handle !== null,
          error,
        });
        activeState.handle?.terminate("SIGTERM");
      },
    });
  }

  private launchReviewJob(
    project: ResolvedProject,
    ticket: WorkerReviewTicket,
    reviewLeaseId: string | null
  ): void {
    const runId = randomUUID();
    const jobKey = this.reviewKey(ticket);
    const startedAt = new Date().toISOString();

    let resolveDone = (): void => {};
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const activeState: ActiveJobState = {
      job: {
        runId,
        workItemId: ticket.workItemId,
        itemKey: ticket.itemKey,
        startedAt,
        fencingToken: null,
        pid: null,
        branch: ticket.branchName,
        focus: ticket.focus,
        reviewedSha: ticket.headSha,
      },
      leaseRenewal: null,
      leaseLost: false,
      handle: null,
      donePromise,
      resolveDone,
    };

    if (this.config.claimMode === "client" && reviewLeaseId !== null && this.api.renewReview) {
      const leaseId = reviewLeaseId;
      const renewReview = this.api.renewReview.bind(this.api);
      this.attachLeaseRenewal(activeState, {
        renew: () => renewReview(ticket.workItemId, leaseId, this.config.leaseTtlSeconds),
        failEvent: "worker_review_lease_renew_failed",
        lostEvent: "worker_review_lease_lost",
        logFields: {
          clientId: this.config.clientId,
          runId,
          workItemId: ticket.workItemId,
          itemKey: ticket.itemKey,
          focus: ticket.focus,
          leaseId,
        },
      });
    }

    this.activeJobs.set(jobKey, activeState);
    if (this.config.once) {
      this.onceDispatched = true;
    }

    this.sendStatusUpdate("busy");
    this.logger.info("worker_review_job_started", {
      clientId: this.config.clientId,
      runId,
      workItemId: ticket.workItemId,
      itemKey: ticket.itemKey,
      focus: ticket.focus,
      reviewedSha: ticket.headSha,
    });
    void this.executeReviewJob(project, ticket, reviewLeaseId, jobKey, activeState);
  }

  private async executeReviewJob(
    project: ResolvedProject,
    ticket: WorkerReviewTicket,
    reviewLeaseId: string | null,
    jobKey: string,
    activeState: ActiveJobState
  ): Promise<void> {
    let succeeded = false;
    let prepared: PreparedReviewWorktree | null = null;
    try {
      prepared = await this.prepareReviewWorktreeFn(this.config, ticket);
      if (activeState.leaseLost) {
        return;
      }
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
        reviewedSha: prepared.reviewedSha,
        baseSha: prepared.baseSha,
        frozenDefaultSha: prepared.frozenDefaultSha,
        reviewLeaseId,
      });

      const handle = this.spawnAgent({
        runId: activeState.job.runId,
        config: this.config,
        project,
        ticket,
        claimResult: null,
        reviewContext: {
          role: this.config.role,
          reviewFocus: ticket.focus,
          isAdvisory: this.config.isAdvisory,
          reviewedSha: prepared.reviewedSha,
          baseSha: prepared.baseSha,
          frozenDefaultSha: prepared.frozenDefaultSha,
          reviewLeaseId,
        },
        cwd: prepared.cwd,
        branch: ticket.branchName ?? "",
        prompt,
        logger: this.logger,
      });

      activeState.handle = handle;
      if (handle.pid !== null) {
        activeState.job.pid = handle.pid;
        this.sendStatusUpdate();
      }
      this.logger.info("worker_review_agent_spawned", {
        clientId: this.config.clientId,
        runId: activeState.job.runId,
        workItemId: ticket.workItemId,
        itemKey: ticket.itemKey,
        focus: ticket.focus,
        reviewedSha: prepared.reviewedSha,
        pid: handle.pid,
        runtime: this.config.runtime,
      });

      const exit = await handle.completion;
      await this.reportUsageBestEffort(ticket.workItemId, ticket.itemKey, exit.usage, ticket.focus);
      succeeded = !activeState.leaseLost && exit.exitCode === 0 && !exit.error;

      const exitFields = {
        clientId: this.config.clientId,
        runId: activeState.job.runId,
        workItemId: ticket.workItemId,
        itemKey: ticket.itemKey,
        focus: ticket.focus,
        reviewedSha: prepared.reviewedSha,
        exitCode: exit.exitCode,
        signal: exit.signal,
        error: exit.error,
      };
      if (succeeded) {
        this.logger.info("worker_review_agent_exited", exitFields);
      } else {
        this.logger.error("worker_review_agent_exited", exitFields);
      }
    } catch (error) {
      this.logger.error("worker_review_job_failed", {
        clientId: this.config.clientId,
        runId: activeState.job.runId,
        workItemId: ticket.workItemId,
        itemKey: ticket.itemKey,
        focus: ticket.focus,
        error,
      });
    } finally {
      activeState.leaseRenewal?.stop();
      activeState.leaseRenewal = null;

      if (prepared !== null) {
        try {
          await prepared.cleanup();
        } catch (cleanupError) {
          this.logger.warn("worker_review_worktree_cleanup_failed", {
            clientId: this.config.clientId,
            workItemId: ticket.workItemId,
            itemKey: ticket.itemKey,
            error: cleanupError,
          });
        }
      }

      if (!succeeded && !activeState.leaseLost && reviewLeaseId !== null) {
        await this.releaseReviewBestEffort(ticket.workItemId, reviewLeaseId, "agent_failed");
      }

      this.activeJobs.delete(jobKey);
      if (succeeded) {
        this.completedCount += 1;
      } else {
        this.failedCount += 1;
        this.cooldownUntil.set(jobKey, Date.now() + this.cooldownMs);
      }

      this.sendStatusUpdate();
      activeState.resolveDone();

      if (this.config.once) {
        if (this.activeJobs.size === 0) {
          void this.stop("once_completed");
        }
      } else if (!this.draining) {
        void this.drainQueue();
      }
    }
  }

  private handleDryRunTicket(project: ResolvedProject, ticket: WorkerReadyTicket): void {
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
    const commandPreview =
      this.config.runtime === "custom" && !this.config.customCmd
        ? { bin: "<custom-cmd-not-set>", args: [] }
        : buildSpawnCommand(this.config, {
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
    this.completedCount += 1;
    this.onceDispatched = true;
  }

  private launchJob(
    project: ResolvedProject,
    ticket: WorkerReadyTicket,
    claimResult: PreClaimResult | null
  ): void {
    const runId = randomUUID();
    const branch = claimResult?.recommendedBranch ?? buildDefaultBranchName(ticket);
    const startedAt = new Date().toISOString();

    let resolveDone = (): void => {};
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const activeState: ActiveJobState = {
      job: {
        runId,
        workItemId: ticket.workItemId,
        itemKey: ticket.itemKey,
        startedAt,
        fencingToken: claimResult?.fencingToken ?? null,
        pid: null,
        branch,
      },
      leaseRenewal: null,
      leaseLost: false,
      handle: null,
      donePromise,
      resolveDone,
    };

    if (this.config.claimMode === "client" && claimResult !== null) {
      const fencingToken = claimResult.fencingToken;
      this.attachLeaseRenewal(activeState, {
        renew: () =>
          this.api.renewLease(ticket.workItemId, fencingToken, this.config.leaseTtlSeconds),
        failEvent: "worker_lease_renew_failed",
        lostEvent: "worker_lease_lost",
        logFields: {
          clientId: this.config.clientId,
          runId,
          workItemId: ticket.workItemId,
          itemKey: ticket.itemKey,
          fencingToken,
        },
      });
    }

    this.activeJobs.set(ticket.workItemId, activeState);
    if (this.config.once) {
      this.onceDispatched = true;
    }

    this.sendStatusUpdate("busy");
    this.logger.info("worker_job_started", {
      clientId: this.config.clientId,
      runId,
      workItemId: ticket.workItemId,
      itemKey: ticket.itemKey,
      branch,
      fencingToken: claimResult?.fencingToken ?? null,
    });

    void this.executeJob(project, ticket, claimResult, activeState);
  }

  private async executeJob(
    project: ResolvedProject,
    ticket: WorkerReadyTicket,
    claimResult: PreClaimResult | null,
    activeState: ActiveJobState
  ): Promise<void> {
    let succeeded = false;
    try {
      const branch = activeState.job.branch ?? buildDefaultBranchName(ticket);
      const cwd = await this.prepareWorktree(this.config, branch);
      if (activeState.leaseLost) {
        return;
      }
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
        claimResult,
      });

      const handle = this.spawnAgent({
        runId: activeState.job.runId,
        config: this.config,
        project,
        ticket,
        claimResult,
        cwd,
        branch,
        prompt,
        logger: this.logger,
      });

      activeState.handle = handle;
      if (handle.pid !== null) {
        activeState.job.pid = handle.pid;
        this.sendStatusUpdate();
      }
      this.logger.info("worker_agent_spawned", {
        clientId: this.config.clientId,
        runId: activeState.job.runId,
        workItemId: ticket.workItemId,
        itemKey: ticket.itemKey,
        pid: handle.pid,
        branch,
        runtime: this.config.runtime,
      });

      const exit = await handle.completion;
      await this.reportUsageBestEffort(ticket.workItemId, ticket.itemKey, exit.usage, null);
      succeeded = !activeState.leaseLost && exit.exitCode === 0 && !exit.error;

      const exitFields = {
        clientId: this.config.clientId,
        runId: activeState.job.runId,
        workItemId: ticket.workItemId,
        itemKey: ticket.itemKey,
        exitCode: exit.exitCode,
        signal: exit.signal,
        error: exit.error,
      };
      if (succeeded) {
        this.logger.info("worker_agent_exited", exitFields);
      } else {
        this.logger.error("worker_agent_exited", exitFields);
      }
    } catch (error) {
      this.logger.error("worker_job_failed", {
        clientId: this.config.clientId,
        runId: activeState.job.runId,
        workItemId: ticket.workItemId,
        itemKey: ticket.itemKey,
        error,
      });
    } finally {
      activeState.leaseRenewal?.stop();
      activeState.leaseRenewal = null;

      this.activeJobs.delete(ticket.workItemId);
      if (succeeded) {
        this.completedCount += 1;
      } else {
        this.failedCount += 1;
        this.cooldownUntil.set(ticket.workItemId, Date.now() + this.cooldownMs);
      }

      this.sendStatusUpdate();
      activeState.resolveDone();

      if (this.config.once) {
        if (this.activeJobs.size === 0) {
          void this.stop("once_completed");
        }
      } else if (!this.draining) {
        void this.drainQueue();
      }
    }
  }
}

export type { WorkerWebSocketLike };
