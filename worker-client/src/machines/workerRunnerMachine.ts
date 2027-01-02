import { createMachine, type SnapshotFrom, types } from "xstate";
import type {
  WorkerActiveJob,
  WorkerBacklogTicket,
  WorkerClientRole,
  WorkerReadyTicket,
  WorkerReviewTicket,
} from "../../../src/domain/worker-protocol";
import type { ResolvedProject } from "../api-client";
import type { PreClaimResult } from "../spawner";

export type WorkerHeartbeatStatus = "idle" | "busy" | "draining";

export type WorkerQueueEntry =
  | { role: "builder"; key: string; priority: number; ticket: WorkerReadyTicket }
  | { role: "reviewer"; key: string; priority: number; ticket: WorkerReviewTicket }
  | { role: "triage"; key: string; priority: number; ticket: WorkerBacklogTicket };

export interface WorkerRunnerMachineInput {
  role: WorkerClientRole;
  lane?: string | null;
  reviewFocus?: string | null;
  once: boolean;
  dryRun: boolean;
  maxConcurrency: number;
  claimMode: "client" | "agent";
  cooldownMs: number;
  pollFallbackMs: number;
  supportsListBacklogTasks: boolean;
  stopGraceMs: number;
  stopKillGraceMs: number;
}

export interface WorkerRunnerMachineContext {
  role: WorkerClientRole;
  lane: string | null;
  reviewFocus: string | null;
  once: boolean;
  dryRun: boolean;
  maxConcurrency: number;
  claimMode: "client" | "agent";
  cooldownMs: number;
  pollFallbackMs: number;
  supportsListBacklogTasks: boolean;
  stopGraceMs: number;
  stopKillGraceMs: number;
  project: ResolvedProject | null;
  stopRequested: boolean;
  stopReason: string | null;
  onceDispatched: boolean;
  drainActive: boolean;
  drainQueued: boolean;
  checkOnceAfterDrain: boolean;
  queue: readonly WorkerQueueEntry[];
  inFlightClaims: readonly string[];
  activeJobs: Record<string, WorkerActiveJob>;
  cooldownUntil: Record<string, number>;
  completedCount: number;
  failedCount: number;
}

export type WorkerRunnerMachineEvent =
  | { type: "START" }
  | { type: "PROJECT_RESOLVED"; project: ResolvedProject }
  | { type: "PROJECT_RESOLVE_FAILED" }
  | { type: "DRY_RUN_TRIAGE_TICKETS"; tickets: readonly WorkerBacklogTicket[] }
  | { type: "DRY_RUN_TRIAGE_FAILED" }
  | {
      type: "SERVER_REGISTERED";
      readyTickets: readonly WorkerReadyTicket[];
      reviewTickets: readonly WorkerReviewTicket[];
      backlogTickets: readonly WorkerBacklogTicket[];
      nowMs: number;
    }
  | { type: "READY_SNAPSHOT"; tickets: readonly WorkerReadyTicket[]; nowMs: number }
  | { type: "TICKET_READY"; ticket: WorkerReadyTicket; nowMs: number }
  | { type: "REVIEW_SNAPSHOT"; tickets: readonly WorkerReviewTicket[]; nowMs: number }
  | { type: "REVIEW_READY"; ticket: WorkerReviewTicket; nowMs: number }
  | { type: "BACKLOG_SNAPSHOT"; tickets: readonly WorkerBacklogTicket[]; nowMs: number }
  | { type: "BACKLOG_READY"; ticket: WorkerBacklogTicket; nowMs: number }
  | { type: "FALLBACK_POLL_TICK" }
  | { type: "DRAIN_STEP"; nowMs: number }
  | {
      type: "CLAIM_SUCCEEDED";
      key: string;
      entry: WorkerQueueEntry;
      claimResult: PreClaimResult | null;
      reviewLeaseId: string | null;
      preClaimed: boolean;
      nowMs: number;
    }
  | { type: "CLAIM_ERROR"; key: string; nowMs: number }
  | { type: "CLAIM_FAILED"; key: string; nowMs: number }
  | { type: "CLAIM_CONFLICT"; key: string; nowMs: number }
  | { type: "CLAIM_ACTOR_SEPARATION"; key: string; nowMs: number }
  | { type: "CLAIM_DRAINED"; key: string }
  | { type: "JOB_STARTED"; key: string; job: WorkerActiveJob }
  | { type: "JOB_PID_UPDATED"; key: string; pid: number }
  | { type: "JOB_FINISHED"; key: string; outcome: "succeeded" | "failed" | "stopped"; nowMs: number }
  | { type: "STOP"; reason: string }
  | { type: "STOP_GRACE_TIMEOUT" }
  | { type: "STOP_KILL_TIMEOUT" }
  | { type: "FINALIZE_DONE" };

export type WorkerRunnerEmittedEvent =
  | { type: "RESOLVE_PROJECT" }
  | { type: "RUN_DRY_RUN_TRIAGE"; project: ResolvedProject }
  | { type: "CONNECT_WS"; project: ResolvedProject }
  | { type: "START_FALLBACK_POLL" }
  | { type: "STOP_FALLBACK_POLL" }
  | { type: "SEND_SYNC_READY" }
  | { type: "SEND_STATUS"; status: WorkerHeartbeatStatus }
  | { type: "DISPATCH_DRY_RUN_TICKET"; entry: WorkerQueueEntry }
  | { type: "CLAIM_AND_LAUNCH"; entry: WorkerQueueEntry }
  | {
      type: "LAUNCH_JOB";
      entry: WorkerQueueEntry;
      claimResult: PreClaimResult | null;
      reviewLeaseId: string | null;
      preClaimed: boolean;
    }
  | { type: "REQUEST_DRAIN" }
  | { type: "START_GRACE_TIMER"; delayMs: number }
  | { type: "START_KILL_TIMER"; delayMs: number }
  | { type: "CLEAR_STOP_TIMER" }
  | {
      type: "TERMINATE_ACTIVE_JOBS";
      signal: "SIGTERM" | "SIGKILL";
      activeCount: number;
      killGraceMs: number;
    }
  | { type: "LOG_KILL_TIMEOUT"; activeCount: number; waitMs: number }
  | { type: "FINALIZE_STOP"; reason: string }
  | { type: "FINISH_RUN" };

type EventPayload<T extends WorkerRunnerMachineEvent["type"]> = Omit<
  Extract<WorkerRunnerMachineEvent, { type: T }>,
  "type"
>;

type EmittedPayload<T extends WorkerRunnerEmittedEvent["type"]> = Omit<
  Extract<WorkerRunnerEmittedEvent, { type: T }>,
  "type"
>;

type EmitFn = { emit: (event: WorkerRunnerEmittedEvent) => void };

export function getEffectiveConcurrency(config: {
  once: boolean;
  maxConcurrency: number;
}): number {
  return config.once ? 1 : config.maxConcurrency;
}

export function deriveHeartbeatStatus(input: {
  draining: boolean;
  activeJobCount: number;
}): WorkerHeartbeatStatus {
  if (input.draining) {
    return input.activeJobCount > 0 ? "draining" : "idle";
  }
  return input.activeJobCount > 0 ? "busy" : "idle";
}

export function buildWorkerJobKey(
  role: "builder",
  ticket: Pick<WorkerReadyTicket, "workItemId">
): string;
export function buildWorkerJobKey(
  role: "reviewer",
  ticket: Pick<WorkerReviewTicket, "workItemId" | "focus" | "headSha">
): string;
export function buildWorkerJobKey(
  role: "triage",
  ticket: Pick<WorkerBacklogTicket, "workItemId">
): string;
export function buildWorkerJobKey(
  role: WorkerClientRole,
  ticket:
    | Pick<WorkerReadyTicket, "workItemId">
    | Pick<WorkerReviewTicket, "workItemId" | "focus" | "headSha">
    | Pick<WorkerBacklogTicket, "workItemId">
): string;
export function buildWorkerJobKey(
  role: WorkerClientRole,
  ticket:
    | Pick<WorkerReadyTicket, "workItemId">
    | Pick<WorkerReviewTicket, "workItemId" | "focus" | "headSha">
    | Pick<WorkerBacklogTicket, "workItemId">
): string {
  if (role === "reviewer" && "focus" in ticket && "headSha" in ticket) {
    return `${ticket.workItemId}:${ticket.focus}:${ticket.headSha}`;
  }
  return ticket.workItemId;
}

function pruneExpiredCooldowns(
  cooldownUntil: Record<string, number>,
  nowMs: number
): Record<string, number> {
  let pruned: Record<string, number> | null = null;
  for (const [key, until] of Object.entries(cooldownUntil)) {
    if (until <= nowMs) {
      if (pruned === null) {
        pruned = { ...cooldownUntil };
      }
      delete pruned[key];
    }
  }
  return pruned ?? cooldownUntil;
}

function isOnCooldown(cooldownUntil: Record<string, number>, key: string, nowMs: number): boolean {
  const target = cooldownUntil[key];
  return target !== undefined && target > nowMs;
}

function withCooldown(
  cooldownUntil: Record<string, number>,
  key: string,
  nowMs: number,
  cooldownMs: number
): Record<string, number> {
  return {
    ...cooldownUntil,
    [key]: nowMs + cooldownMs,
  };
}

function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!Object.hasOwn(record, key)) {
    return record;
  }
  const next = { ...record };
  delete next[key];
  return next;
}

function removeClaimKey(inFlightClaims: readonly string[], key: string): readonly string[] {
  if (!inFlightClaims.includes(key)) {
    return inFlightClaims;
  }
  return inFlightClaims.filter((item) => item !== key);
}

function toQueueEntry(ticket: WorkerReadyTicket, role: "builder"): WorkerQueueEntry;
function toQueueEntry(ticket: WorkerReviewTicket, role: "reviewer"): WorkerQueueEntry;
function toQueueEntry(ticket: WorkerBacklogTicket, role: "triage"): WorkerQueueEntry;
function toQueueEntry(
  ticket: WorkerReadyTicket | WorkerReviewTicket | WorkerBacklogTicket,
  role: WorkerClientRole
): WorkerQueueEntry {
  if (role === "reviewer") {
    const reviewTicket = ticket as WorkerReviewTicket;
    return {
      role: "reviewer",
      key: buildWorkerJobKey("reviewer", reviewTicket),
      priority: reviewTicket.priority,
      ticket: reviewTicket,
    };
  }
  if (role === "triage") {
    const backlogTicket = ticket as WorkerBacklogTicket;
    return {
      role: "triage",
      key: buildWorkerJobKey("triage", backlogTicket),
      priority: backlogTicket.priority,
      ticket: backlogTicket,
    };
  }
  const readyTicket = ticket as WorkerReadyTicket;
  return {
    role: "builder",
    key: buildWorkerJobKey("builder", readyTicket),
    priority: readyTicket.priority,
    ticket: readyTicket,
  };
}

function isEntryEligible(
  context: WorkerRunnerMachineContext,
  entry: WorkerQueueEntry,
  cooldownUntil: Record<string, number>,
  nowMs: number
): boolean {
  if (context.lane !== null && entry.ticket.lane !== context.lane) {
    return false;
  }
  if (entry.role === "reviewer" && entry.ticket.focus !== context.reviewFocus) {
    return false;
  }
  if (entry.role === "triage" && entry.ticket.status !== "backlog") {
    return false;
  }
  if (context.inFlightClaims.includes(entry.key)) {
    return false;
  }
  if (Object.hasOwn(context.activeJobs, entry.key)) {
    return false;
  }
  return !isOnCooldown(cooldownUntil, entry.key, nowMs);
}

function buildSortedQueue(
  context: WorkerRunnerMachineContext,
  entries: readonly WorkerQueueEntry[],
  cooldownUntil: Record<string, number>,
  nowMs: number
): readonly WorkerQueueEntry[] {
  const seen = new Set<string>();
  const next: WorkerQueueEntry[] = [];
  for (const entry of entries) {
    if (seen.has(entry.key) || !isEntryEligible(context, entry, cooldownUntil, nowMs)) {
      continue;
    }
    seen.add(entry.key);
    next.push(entry);
  }
  next.sort((a, b) => a.priority - b.priority);
  return next;
}

function enqueueEntry(
  context: WorkerRunnerMachineContext,
  entry: WorkerQueueEntry,
  cooldownUntil: Record<string, number>,
  nowMs: number
): readonly WorkerQueueEntry[] {
  if (!isEntryEligible(context, entry, cooldownUntil, nowMs)) {
    return context.queue;
  }
  if (entry.role === "triage") {
    const filtered = context.queue.filter((existing) => existing.key !== entry.key);
    filtered.push(entry);
    filtered.sort((a, b) => a.priority - b.priority);
    return filtered;
  }
  if (context.queue.some((existing) => existing.key === entry.key)) {
    return context.queue;
  }
  const next = [...context.queue, entry];
  next.sort((a, b) => a.priority - b.priority);
  return next;
}

function handleClaimSettled(
  context: WorkerRunnerMachineContext,
  key: string,
  applyCooldown: boolean,
  nowMs: number,
  enq: EmitFn
): { target?: string; context: Partial<WorkerRunnerMachineContext> } {
  const inFlightClaims = removeClaimKey(context.inFlightClaims, key);
  const cooldownUntil = applyCooldown
    ? withCooldown(context.cooldownUntil, key, nowMs, context.cooldownMs)
    : context.cooldownUntil;
  const shouldDrain = context.drainQueued || context.queue.length > 0;
  if (shouldDrain) {
    enq.emit({ type: "REQUEST_DRAIN" });
    return {
      context: {
        inFlightClaims,
        cooldownUntil,
        drainActive: false,
        drainQueued: false,
      },
    };
  }
  if (
    context.checkOnceAfterDrain &&
    context.once &&
    Object.keys(context.activeJobs).length === 0 &&
    (context.onceDispatched || context.queue.length === 0)
  ) {
    enq.emit({ type: "STOP_FALLBACK_POLL" });
    enq.emit({ type: "FINALIZE_STOP", reason: "once_completed" });
    return {
      target: "#workerRunner.draining.finalizing",
      context: {
        inFlightClaims,
        cooldownUntil,
        drainActive: false,
        drainQueued: false,
        checkOnceAfterDrain: false,
        stopRequested: true,
        stopReason: "once_completed",
        queue: [],
      },
    };
  }
  return {
    context: {
      inFlightClaims,
      cooldownUntil,
      drainActive: false,
      drainQueued: false,
      checkOnceAfterDrain: false,
    },
  };
}

function handleJobFinishedWhileDraining(
  context: WorkerRunnerMachineContext,
  event: Extract<WorkerRunnerMachineEvent, { type: "JOB_FINISHED" }>,
  clearTimerAndFinalizeIfEmpty: boolean,
  enq: EmitFn
): { target?: string; context: Partial<WorkerRunnerMachineContext> } {
  const activeJobs = withoutKey(context.activeJobs, event.key);
  const remainingCount = Object.keys(activeJobs).length;
  const completedCount = context.completedCount + (event.outcome === "succeeded" ? 1 : 0);
  const failedCount = context.failedCount + (event.outcome === "failed" ? 1 : 0);
  const cooldownUntil =
    event.outcome === "failed"
      ? withCooldown(context.cooldownUntil, event.key, event.nowMs, context.cooldownMs)
      : context.cooldownUntil;

  enq.emit({
    type: "SEND_STATUS",
    status: deriveHeartbeatStatus({ draining: true, activeJobCount: remainingCount }),
  });

  if (clearTimerAndFinalizeIfEmpty && remainingCount === 0) {
    enq.emit({ type: "CLEAR_STOP_TIMER" });
    enq.emit({ type: "FINALIZE_STOP", reason: context.stopReason ?? "shutdown" });
    return {
      target: "#workerRunner.draining.finalizing",
      context: {
        activeJobs,
        completedCount,
        failedCount,
        cooldownUntil,
      },
    };
  }

  return {
    context: {
      activeJobs,
      completedCount,
      failedCount,
      cooldownUntil,
    },
  };
}

function handleJobPidUpdated(
  context: WorkerRunnerMachineContext,
  event: Extract<WorkerRunnerMachineEvent, { type: "JOB_PID_UPDATED" }>,
  enq: EmitFn
): { context: Partial<WorkerRunnerMachineContext> } | undefined {
  const existing = context.activeJobs[event.key];
  if (!existing) {
    return undefined;
  }
  const activeJobs: Record<string, WorkerActiveJob> = {
    ...context.activeJobs,
    [event.key]: {
      ...existing,
      pid: event.pid,
    },
  };
  enq.emit({
    type: "SEND_STATUS",
    status: deriveHeartbeatStatus({
      draining: context.stopRequested,
      activeJobCount: Object.keys(activeJobs).length,
    }),
  });
  return { context: { activeJobs } };
}

export const workerRunnerMachine = createMachine({
  id: "workerRunner",
  initial: "idle",
  schemas: {
    context: types<WorkerRunnerMachineContext>(),
    input: types<WorkerRunnerMachineInput>(),
    events: {
      START: types<void>(),
      PROJECT_RESOLVED: types<EventPayload<"PROJECT_RESOLVED">>(),
      PROJECT_RESOLVE_FAILED: types<void>(),
      DRY_RUN_TRIAGE_TICKETS: types<EventPayload<"DRY_RUN_TRIAGE_TICKETS">>(),
      DRY_RUN_TRIAGE_FAILED: types<void>(),
      SERVER_REGISTERED: types<EventPayload<"SERVER_REGISTERED">>(),
      READY_SNAPSHOT: types<EventPayload<"READY_SNAPSHOT">>(),
      TICKET_READY: types<EventPayload<"TICKET_READY">>(),
      REVIEW_SNAPSHOT: types<EventPayload<"REVIEW_SNAPSHOT">>(),
      REVIEW_READY: types<EventPayload<"REVIEW_READY">>(),
      BACKLOG_SNAPSHOT: types<EventPayload<"BACKLOG_SNAPSHOT">>(),
      BACKLOG_READY: types<EventPayload<"BACKLOG_READY">>(),
      FALLBACK_POLL_TICK: types<void>(),
      DRAIN_STEP: types<EventPayload<"DRAIN_STEP">>(),
      CLAIM_SUCCEEDED: types<EventPayload<"CLAIM_SUCCEEDED">>(),
      CLAIM_ERROR: types<EventPayload<"CLAIM_ERROR">>(),
      CLAIM_FAILED: types<EventPayload<"CLAIM_FAILED">>(),
      CLAIM_CONFLICT: types<EventPayload<"CLAIM_CONFLICT">>(),
      CLAIM_ACTOR_SEPARATION: types<EventPayload<"CLAIM_ACTOR_SEPARATION">>(),
      CLAIM_DRAINED: types<EventPayload<"CLAIM_DRAINED">>(),
      JOB_STARTED: types<EventPayload<"JOB_STARTED">>(),
      JOB_PID_UPDATED: types<EventPayload<"JOB_PID_UPDATED">>(),
      JOB_FINISHED: types<EventPayload<"JOB_FINISHED">>(),
      STOP: types<EventPayload<"STOP">>(),
      STOP_GRACE_TIMEOUT: types<void>(),
      STOP_KILL_TIMEOUT: types<void>(),
      FINALIZE_DONE: types<void>(),
    },
    emitted: {
      RESOLVE_PROJECT: types<void>(),
      RUN_DRY_RUN_TRIAGE: types<EmittedPayload<"RUN_DRY_RUN_TRIAGE">>(),
      CONNECT_WS: types<EmittedPayload<"CONNECT_WS">>(),
      START_FALLBACK_POLL: types<void>(),
      STOP_FALLBACK_POLL: types<void>(),
      SEND_SYNC_READY: types<void>(),
      SEND_STATUS: types<EmittedPayload<"SEND_STATUS">>(),
      DISPATCH_DRY_RUN_TICKET: types<EmittedPayload<"DISPATCH_DRY_RUN_TICKET">>(),
      CLAIM_AND_LAUNCH: types<EmittedPayload<"CLAIM_AND_LAUNCH">>(),
      LAUNCH_JOB: types<EmittedPayload<"LAUNCH_JOB">>(),
      REQUEST_DRAIN: types<void>(),
      START_GRACE_TIMER: types<EmittedPayload<"START_GRACE_TIMER">>(),
      START_KILL_TIMER: types<EmittedPayload<"START_KILL_TIMER">>(),
      CLEAR_STOP_TIMER: types<void>(),
      TERMINATE_ACTIVE_JOBS: types<EmittedPayload<"TERMINATE_ACTIVE_JOBS">>(),
      LOG_KILL_TIMEOUT: types<EmittedPayload<"LOG_KILL_TIMEOUT">>(),
      FINALIZE_STOP: types<EmittedPayload<"FINALIZE_STOP">>(),
      FINISH_RUN: types<void>(),
    },
  },
  context: ({ input }) => ({
    role: input.role,
    lane: input.lane ?? null,
    reviewFocus: input.reviewFocus ?? null,
    once: input.once,
    dryRun: input.dryRun,
    maxConcurrency: input.maxConcurrency,
    claimMode: input.claimMode,
    cooldownMs: input.cooldownMs,
    pollFallbackMs: input.pollFallbackMs,
    supportsListBacklogTasks: input.supportsListBacklogTasks,
    stopGraceMs: input.stopGraceMs,
    stopKillGraceMs: input.stopKillGraceMs,
    project: null,
    stopRequested: false,
    stopReason: null,
    onceDispatched: false,
    drainActive: false,
    drainQueued: false,
    checkOnceAfterDrain: false,
    queue: [],
    inFlightClaims: [],
    activeJobs: {},
    cooldownUntil: {},
    completedCount: 0,
    failedCount: 0,
  }),
  states: {
    idle: {
      on: {
        START: (_args, enq) => {
          enq.emit({ type: "RESOLVE_PROJECT" });
          return { target: "resolving_project" };
        },
        STOP: ({ event }, enq) => {
          enq.emit({ type: "STOP_FALLBACK_POLL" });
          enq.emit({ type: "FINALIZE_STOP", reason: event.reason });
          return {
            target: "#workerRunner.draining.finalizing",
            context: {
              stopRequested: true,
              stopReason: event.reason,
              queue: [],
            },
          };
        },
      },
    },
    resolving_project: {
      on: {
        PROJECT_RESOLVED: ({ context, event }, enq) => {
          if (context.stopRequested) {
            enq.emit({ type: "FINALIZE_STOP", reason: context.stopReason ?? "shutdown" });
            return {
              target: "#workerRunner.draining.finalizing",
              context: { project: event.project },
            };
          }
          if (context.dryRun && context.role === "triage" && context.supportsListBacklogTasks) {
            enq.emit({ type: "RUN_DRY_RUN_TRIAGE", project: event.project });
            return {
              target: "dry_run_triage",
              context: { project: event.project },
            };
          }
          enq.emit({ type: "CONNECT_WS", project: event.project });
          if (context.pollFallbackMs > 0) {
            enq.emit({ type: "START_FALLBACK_POLL" });
          }
          return {
            target: "#workerRunner.active.idle",
            context: { project: event.project },
          };
        },
        PROJECT_RESOLVE_FAILED: ({ context }, enq) => {
          const reason = context.stopReason ?? "resolve_failed";
          enq.emit({ type: "FINALIZE_STOP", reason });
          return {
            target: "#workerRunner.draining.finalizing",
            context: {
              stopRequested: true,
              stopReason: reason,
              queue: [],
            },
          };
        },
        STOP: ({ event }, enq) => {
          enq.emit({ type: "STOP_FALLBACK_POLL" });
          return {
            context: {
              stopRequested: true,
              stopReason: event.reason,
              queue: [],
            },
          };
        },
      },
    },
    dry_run_triage: {
      on: {
        DRY_RUN_TRIAGE_TICKETS: ({ context, event }, enq) => {
          const sorted = [...event.tickets]
            .filter((ticket) => context.lane === null || ticket.lane === context.lane)
            .sort((a, b) => a.priority - b.priority);
          let completedCount = context.completedCount;
          let onceDispatched = context.onceDispatched;
          for (const ticket of sorted) {
            if (context.once && onceDispatched) {
              break;
            }
            enq.emit({
              type: "DISPATCH_DRY_RUN_TICKET",
              entry: toQueueEntry(ticket, "triage"),
            });
            completedCount += 1;
            onceDispatched = true;
          }
          enq.emit({ type: "FINALIZE_STOP", reason: "dry_run_completed" });
          return {
            target: "#workerRunner.draining.finalizing",
            context: {
              completedCount,
              onceDispatched,
              stopRequested: true,
              stopReason: "dry_run_completed",
            },
          };
        },
        DRY_RUN_TRIAGE_FAILED: ({ context }, enq) => {
          const reason = context.stopReason ?? "dry_run_failed";
          enq.emit({ type: "FINALIZE_STOP", reason });
          return {
            target: "#workerRunner.draining.finalizing",
            context: {
              stopRequested: true,
              stopReason: reason,
              queue: [],
            },
          };
        },
        STOP: ({ event }, enq) => {
          enq.emit({ type: "FINALIZE_STOP", reason: event.reason });
          return {
            target: "#workerRunner.draining.finalizing",
            context: {
              stopRequested: true,
              stopReason: event.reason,
              queue: [],
            },
          };
        },
      },
    },
    active: {
      initial: "idle",
      on: {
        SERVER_REGISTERED: ({ context, event }, enq) => {
          const cooldownUntil = pruneExpiredCooldowns(context.cooldownUntil, event.nowMs);
          const entries =
            context.role === "reviewer"
              ? event.reviewTickets.map((ticket) => toQueueEntry(ticket, "reviewer"))
              : context.role === "triage"
                ? event.backlogTickets.map((ticket) => toQueueEntry(ticket, "triage"))
                : event.readyTickets.map((ticket) => toQueueEntry(ticket, "builder"));
          const queue = buildSortedQueue(context, entries, cooldownUntil, event.nowMs);
          enq.emit({ type: "REQUEST_DRAIN" });
          return {
            context: {
              cooldownUntil,
              queue,
              checkOnceAfterDrain: true,
            },
          };
        },
        READY_SNAPSHOT: ({ context, event }, enq) => {
          if (context.role !== "builder") {
            return undefined;
          }
          const cooldownUntil = pruneExpiredCooldowns(context.cooldownUntil, event.nowMs);
          const entries = event.tickets.map((ticket) => toQueueEntry(ticket, "builder"));
          const queue = buildSortedQueue(context, entries, cooldownUntil, event.nowMs);
          enq.emit({ type: "REQUEST_DRAIN" });
          return {
            context: {
              cooldownUntil,
              queue,
              checkOnceAfterDrain: true,
            },
          };
        },
        TICKET_READY: ({ context, event }, enq) => {
          if (context.role !== "builder") {
            return undefined;
          }
          const cooldownUntil = pruneExpiredCooldowns(context.cooldownUntil, event.nowMs);
          const queue = enqueueEntry(
            context,
            toQueueEntry(event.ticket, "builder"),
            cooldownUntil,
            event.nowMs
          );
          enq.emit({ type: "REQUEST_DRAIN" });
          return {
            context: {
              cooldownUntil,
              queue,
            },
          };
        },
        REVIEW_SNAPSHOT: ({ context, event }, enq) => {
          if (context.role !== "reviewer") {
            return undefined;
          }
          const cooldownUntil = pruneExpiredCooldowns(context.cooldownUntil, event.nowMs);
          const entries = event.tickets.map((ticket) => toQueueEntry(ticket, "reviewer"));
          const queue = buildSortedQueue(context, entries, cooldownUntil, event.nowMs);
          enq.emit({ type: "REQUEST_DRAIN" });
          return {
            context: {
              cooldownUntil,
              queue,
              checkOnceAfterDrain: true,
            },
          };
        },
        REVIEW_READY: ({ context, event }, enq) => {
          if (context.role !== "reviewer") {
            return undefined;
          }
          const cooldownUntil = pruneExpiredCooldowns(context.cooldownUntil, event.nowMs);
          const queue = enqueueEntry(
            context,
            toQueueEntry(event.ticket, "reviewer"),
            cooldownUntil,
            event.nowMs
          );
          enq.emit({ type: "REQUEST_DRAIN" });
          return {
            context: {
              cooldownUntil,
              queue,
            },
          };
        },
        BACKLOG_SNAPSHOT: ({ context, event }, enq) => {
          if (context.role !== "triage") {
            return undefined;
          }
          const cooldownUntil = pruneExpiredCooldowns(context.cooldownUntil, event.nowMs);
          const entries = event.tickets.map((ticket) => toQueueEntry(ticket, "triage"));
          const queue = buildSortedQueue(context, entries, cooldownUntil, event.nowMs);
          enq.emit({ type: "REQUEST_DRAIN" });
          return {
            context: {
              cooldownUntil,
              queue,
              checkOnceAfterDrain: true,
            },
          };
        },
        BACKLOG_READY: ({ context, event }, enq) => {
          if (context.role !== "triage") {
            return undefined;
          }
          const cooldownUntil = pruneExpiredCooldowns(context.cooldownUntil, event.nowMs);
          const queue = enqueueEntry(
            context,
            toQueueEntry(event.ticket, "triage"),
            cooldownUntil,
            event.nowMs
          );
          enq.emit({ type: "REQUEST_DRAIN" });
          return {
            context: {
              cooldownUntil,
              queue,
            },
          };
        },
        FALLBACK_POLL_TICK: ({ context }, enq) => {
          if (Object.keys(context.activeJobs).length < getEffectiveConcurrency(context)) {
            enq.emit({ type: "SEND_SYNC_READY" });
          }
          return undefined;
        },
        DRAIN_STEP: ({ context, event }, enq) => {
          if (context.drainActive) {
            return {
              context: { drainQueued: true },
            };
          }

          const cooldownUntil = pruneExpiredCooldowns(context.cooldownUntil, event.nowMs);
          const queue = [...context.queue];
          const inFlightClaims = [...context.inFlightClaims];
          const activeCount = Object.keys(context.activeJobs).length;
          const limit = getEffectiveConcurrency(context);

          let completedCount = context.completedCount;
          let onceDispatched = context.onceDispatched;
          let drainActive = false;

          while (activeCount + inFlightClaims.length < limit && queue.length > 0) {
            if (context.once && onceDispatched) {
              break;
            }
            const entry = queue.shift();
            if (!entry) {
              break;
            }
            if (!isEntryEligible(context, entry, cooldownUntil, event.nowMs)) {
              continue;
            }
            if (context.dryRun) {
              enq.emit({ type: "DISPATCH_DRY_RUN_TICKET", entry });
              completedCount += 1;
              onceDispatched = true;
              continue;
            }
            if (context.claimMode === "client") {
              inFlightClaims.push(entry.key);
              drainActive = true;
              enq.emit({ type: "CLAIM_AND_LAUNCH", entry });
              break;
            }
            drainActive = true;
            enq.emit({
              type: "LAUNCH_JOB",
              entry,
              claimResult: null,
              reviewLeaseId: null,
              preClaimed: false,
            });
            break;
          }

          if (!drainActive) {
            if (context.drainQueued) {
              enq.emit({ type: "REQUEST_DRAIN" });
              return {
                context: {
                  cooldownUntil,
                  queue,
                  inFlightClaims,
                  completedCount,
                  onceDispatched,
                  drainActive: false,
                  drainQueued: false,
                },
              };
            }
            if (
              context.checkOnceAfterDrain &&
              context.once &&
              activeCount === 0 &&
              (onceDispatched || queue.length === 0)
            ) {
              enq.emit({ type: "STOP_FALLBACK_POLL" });
              enq.emit({ type: "FINALIZE_STOP", reason: "once_completed" });
              return {
                target: "#workerRunner.draining.finalizing",
                context: {
                  cooldownUntil,
                  queue: [],
                  inFlightClaims,
                  completedCount,
                  onceDispatched,
                  drainActive: false,
                  drainQueued: false,
                  checkOnceAfterDrain: false,
                  stopRequested: true,
                  stopReason: "once_completed",
                },
              };
            }
            return {
              context: {
                cooldownUntil,
                queue,
                inFlightClaims,
                completedCount,
                onceDispatched,
                drainActive: false,
                checkOnceAfterDrain: false,
              },
            };
          }

          return {
            context: {
              cooldownUntil,
              queue,
              inFlightClaims,
              completedCount,
              onceDispatched,
              drainActive: true,
            },
          };
        },
        CLAIM_SUCCEEDED: ({ context, event }, enq) => {
          const inFlightClaims = removeClaimKey(context.inFlightClaims, event.key);
          enq.emit({
            type: "LAUNCH_JOB",
            entry: event.entry,
            claimResult: event.claimResult,
            reviewLeaseId: event.reviewLeaseId,
            preClaimed: event.preClaimed,
          });
          return {
            context: {
              inFlightClaims,
              drainActive: true,
            },
          };
        },
        CLAIM_ERROR: ({ context, event }, enq) =>
          handleClaimSettled(context, event.key, true, event.nowMs, enq),
        CLAIM_FAILED: ({ context, event }, enq) =>
          handleClaimSettled(context, event.key, true, event.nowMs, enq),
        CLAIM_ACTOR_SEPARATION: ({ context, event }, enq) =>
          handleClaimSettled(context, event.key, true, event.nowMs, enq),
        CLAIM_CONFLICT: ({ context, event }, enq) =>
          // Only triage conflicts enter cooldown; builder/reviewer let the next ready item proceed immediately.
          handleClaimSettled(context, event.key, context.role === "triage", event.nowMs, enq),
        JOB_STARTED: ({ context, event }, enq) => {
          const activeJobs: Record<string, WorkerActiveJob> = {
            ...context.activeJobs,
            [event.key]: event.job,
          };
          const onceDispatched = context.once ? true : context.onceDispatched;
          enq.emit({ type: "SEND_STATUS", status: "busy" });
          const hasCapacity = Object.keys(activeJobs).length < getEffectiveConcurrency(context);
          if (!context.once && (context.drainQueued || (hasCapacity && context.queue.length > 0))) {
            enq.emit({ type: "REQUEST_DRAIN" });
          }
          return {
            target: "#workerRunner.active.busy",
            context: {
              activeJobs,
              onceDispatched,
              drainActive: false,
              drainQueued: false,
            },
          };
        },
        JOB_PID_UPDATED: ({ context, event }, enq) => handleJobPidUpdated(context, event, enq),
        JOB_FINISHED: ({ context, event }, enq) => {
          const activeJobs = withoutKey(context.activeJobs, event.key);
          const remainingCount = Object.keys(activeJobs).length;
          const completedCount = context.completedCount + (event.outcome === "succeeded" ? 1 : 0);
          const failedCount = context.failedCount + (event.outcome === "failed" ? 1 : 0);
          const cooldownUntil =
            event.outcome === "failed"
              ? withCooldown(context.cooldownUntil, event.key, event.nowMs, context.cooldownMs)
              : context.cooldownUntil;
          enq.emit({
            type: "SEND_STATUS",
            status: deriveHeartbeatStatus({ draining: false, activeJobCount: remainingCount }),
          });
          if (remainingCount === 0) {
            if (context.once) {
              enq.emit({ type: "STOP_FALLBACK_POLL" });
              enq.emit({ type: "FINALIZE_STOP", reason: "once_completed" });
              return {
                target: "#workerRunner.draining.finalizing",
                context: {
                  activeJobs,
                  completedCount,
                  failedCount,
                  cooldownUntil,
                  stopRequested: true,
                  stopReason: "once_completed",
                  queue: [],
                  drainQueued: false,
                  checkOnceAfterDrain: false,
                },
              };
            }
            enq.emit({ type: "REQUEST_DRAIN" });
            return {
              target: "#workerRunner.active.idle",
              context: {
                activeJobs,
                completedCount,
                failedCount,
                cooldownUntil,
              },
            };
          }
          if (!context.once) {
            enq.emit({ type: "REQUEST_DRAIN" });
          }
          return {
            target: "#workerRunner.active.busy",
            context: {
              activeJobs,
              completedCount,
              failedCount,
              cooldownUntil,
            },
          };
        },
        STOP: ({ context, event }, enq) => {
          enq.emit({ type: "STOP_FALLBACK_POLL" });
          const baseContext: Partial<WorkerRunnerMachineContext> = {
            stopRequested: true,
            stopReason: event.reason,
            queue: [],
            drainQueued: false,
            checkOnceAfterDrain: false,
          };
          if (context.inFlightClaims.length > 0) {
            return {
              target: "#workerRunner.draining.waiting_claims",
              context: baseContext,
            };
          }
          if (Object.keys(context.activeJobs).length > 0) {
            enq.emit({ type: "SEND_STATUS", status: "draining" });
            enq.emit({ type: "START_GRACE_TIMER", delayMs: context.stopGraceMs });
            return {
              target: "#workerRunner.draining.grace_wait",
              context: baseContext,
            };
          }
          enq.emit({ type: "FINALIZE_STOP", reason: event.reason });
          return {
            target: "#workerRunner.draining.finalizing",
            context: baseContext,
          };
        },
      },
      states: {
        idle: {},
        busy: {},
      },
    },
    draining: {
      initial: "finalizing",
      on: {
        JOB_PID_UPDATED: ({ context, event }, enq) => handleJobPidUpdated(context, event, enq),
      },
      states: {
        waiting_claims: {
          on: {
            CLAIM_DRAINED: ({ context, event }, enq) => {
              const inFlightClaims = removeClaimKey(context.inFlightClaims, event.key);
              if (inFlightClaims.length > 0) {
                return { context: { inFlightClaims } };
              }
              if (Object.keys(context.activeJobs).length > 0) {
                enq.emit({ type: "SEND_STATUS", status: "draining" });
                enq.emit({ type: "START_GRACE_TIMER", delayMs: context.stopGraceMs });
                return {
                  target: "grace_wait",
                  context: { inFlightClaims, drainActive: false },
                };
              }
              enq.emit({ type: "FINALIZE_STOP", reason: context.stopReason ?? "shutdown" });
              return {
                target: "finalizing",
                context: { inFlightClaims, drainActive: false },
              };
            },
            JOB_FINISHED: ({ context, event }, enq) =>
              handleJobFinishedWhileDraining(context, event, false, enq),
          },
        },
        grace_wait: {
          on: {
            STOP_GRACE_TIMEOUT: ({ context }, enq) => {
              enq.emit({
                type: "TERMINATE_ACTIVE_JOBS",
                signal: "SIGTERM",
                activeCount: Object.keys(context.activeJobs).length,
                killGraceMs: context.stopKillGraceMs,
              });
              enq.emit({ type: "START_KILL_TIMER", delayMs: context.stopKillGraceMs });
              return { target: "sigterm_wait" };
            },
            JOB_FINISHED: ({ context, event }, enq) =>
              handleJobFinishedWhileDraining(context, event, true, enq),
          },
        },
        sigterm_wait: {
          on: {
            STOP_KILL_TIMEOUT: ({ context }, enq) => {
              enq.emit({
                type: "TERMINATE_ACTIVE_JOBS",
                signal: "SIGKILL",
                activeCount: Object.keys(context.activeJobs).length,
                killGraceMs: context.stopKillGraceMs,
              });
              enq.emit({ type: "START_KILL_TIMER", delayMs: context.stopKillGraceMs });
              return { target: "sigkill_wait" };
            },
            JOB_FINISHED: ({ context, event }, enq) =>
              handleJobFinishedWhileDraining(context, event, true, enq),
          },
        },
        sigkill_wait: {
          on: {
            STOP_KILL_TIMEOUT: ({ context }, enq) => {
              enq.emit({
                type: "LOG_KILL_TIMEOUT",
                activeCount: Object.keys(context.activeJobs).length,
                waitMs: context.stopKillGraceMs,
              });
              enq.emit({ type: "FINALIZE_STOP", reason: context.stopReason ?? "shutdown" });
              return { target: "finalizing" };
            },
            JOB_FINISHED: ({ context, event }, enq) =>
              handleJobFinishedWhileDraining(context, event, true, enq),
          },
        },
        finalizing: {
          on: {
            FINALIZE_DONE: (_args, enq) => {
              enq.emit({ type: "FINISH_RUN" });
              return { target: "#workerRunner.stopped" };
            },
            JOB_FINISHED: ({ context, event }, enq) =>
              handleJobFinishedWhileDraining(context, event, false, enq),
          },
        },
      },
    },
    stopped: {
      on: {
        STOP: (_args, enq) => {
          enq.emit({ type: "FINISH_RUN" });
          return undefined;
        },
      },
    },
  },
});

export type WorkerRunnerSnapshot = SnapshotFrom<typeof workerRunnerMachine>;
