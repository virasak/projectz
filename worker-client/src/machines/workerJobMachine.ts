import { createMachine, type SnapshotFrom, types } from "xstate";
import type { WorkerClientRole } from "../../../src/domain/worker-protocol";

export type WorkerJobLeaseStatus = "none" | "active" | "lost" | "released_externally";
export type WorkerJobOutcome = "pending" | "succeeded" | "failed";
export type LeaseErrorClass = "permanent" | "transient" | "non_transient";

export const LEASE_RENEW_RETRY_DELAYS_MS = [1_000, 2_000, 4_000] as const;
export const PERMANENT_LEASE_ERROR_STATUSES: ReadonlySet<number> = new Set([401, 403, 404, 409]);

export function computeLeaseRenewIntervalMs(ttlSeconds: number): number {
  return Math.max(10_000, Math.floor((ttlSeconds * 1_000) / 3));
}

export function classifyLeaseError(status: number | null | undefined): LeaseErrorClass {
  if (status !== null && status !== undefined) {
    if (PERMANENT_LEASE_ERROR_STATUSES.has(status)) {
      return "permanent";
    }
    if (status === 429 || status >= 500) {
      return "transient";
    }
    return "non_transient";
  }
  return "transient";
}

export interface WorkerJobMachineInput {
  role: WorkerClientRole;
  runId: string;
  jobKey: string;
  workItemId: string;
  itemKey: string;
  claimMode: "client" | "agent";
  leaseTtlSeconds: number;
  hasLeaseRenewer?: boolean;
  preClaimed?: boolean;
  fencingToken?: number | null;
  reviewLeaseId?: string | null;
  branch?: string | null;
}

export interface WorkerJobMachineContext {
  role: WorkerClientRole;
  runId: string;
  jobKey: string;
  workItemId: string;
  itemKey: string;
  claimMode: "client" | "agent";
  leaseTtlSeconds: number;
  leaseRenewIntervalMs: number;
  hasLeaseRenewer: boolean;
  preClaimed: boolean;
  fencingToken: number | null;
  reviewLeaseId: string | null;
  branch: string | null;
  leaseStatus: WorkerJobLeaseStatus;
  leaseRetryAttempt: number;
  leaseRenewTimerActive: boolean;
  leaseLossStatus: number | null;
  leaseLossCode: string | null;
  hasProcessHandle: boolean;
  hasReviewWorktree: boolean;
  pid: number | null;
  outcome: WorkerJobOutcome;
  errorMessage: string | null;
  exitCode: number | null;
  exitSignal: string | null;
  exitError: Error | null;
  backlogReleasePending: boolean;
}

export type WorkerJobMachineEvent =
  | {
      type: "CLAIM_SUCCEEDED";
      fencingToken?: number | null;
      reviewLeaseId?: string | null;
      preClaimed?: boolean;
      branch?: string | null;
      hasLeaseRenewer?: boolean;
    }
  | { type: "SKIP_CLAIM" }
  | { type: "CLAIM_FAILED"; error?: string }
  | { type: "WORKTREE_PREPARED"; hasReviewWorktree?: boolean; branch?: string | null }
  | { type: "WORKTREE_FAILED"; error?: string; hasReviewWorktree?: boolean }
  | { type: "AGENT_SPAWNED"; pid: number | null }
  | { type: "LEASE_RENEW_SUCCEEDED" }
  | { type: "LEASE_RENEW_FAILED"; status: number | null; code: string | null; error?: unknown }
  | {
      type: "AGENT_EXITED";
      exitCode: number | null;
      signal: string | null;
      error: Error | null;
      hasUsage?: boolean;
    }
  | { type: "JOB_ERROR"; error?: string }
  | { type: "BACKLOG_RELEASE_RESULT"; released: boolean }
  | { type: "FINALIZE_COMPLETE" };

export type WorkerJobEmittedEvent =
  | { type: "PREPARE_WORKTREE" }
  | { type: "SPAWN_AGENT" }
  | { type: "SCHEDULE_LEASE_RENEW"; delayMs: number }
  | { type: "CLEAR_LEASE_RENEW_TIMER" }
  | {
      type: "LOG_LEASE_RENEW_FAILED";
      permanent?: true;
      transient?: boolean;
      status?: number | null;
      code?: string | null;
      attempt?: number;
      maxRetries?: number;
      retryDelayMs?: number;
      retriesExhausted?: true;
      error?: unknown;
    }
  | {
      type: "LOG_LEASE_LOST";
      status: number | null;
      code: string | null;
      terminatingAgent: boolean;
      error?: unknown;
    }
  | { type: "TERMINATE_AGENT"; signal: "SIGTERM" }
  | { type: "REPORT_USAGE" }
  | {
      type: "LOG_AGENT_EXIT";
      succeeded: boolean;
      exitCode: number | null;
      signal: string | null;
      error: Error | null;
    }
  | { type: "CLEANUP_REVIEW_WORKTREE" }
  | { type: "RELEASE_REVIEW_LEASE"; reason: "agent_failed" }
  | { type: "RELEASE_BACKLOG_TASK" }
  | { type: "LOG_PM_EXITED_WITHOUT_TRANSITION" }
  | { type: "LOG_PM_RELEASE_FAILED" }
  | { type: "JOB_FINISHED"; outcome: "succeeded" | "failed" };

type EventPayload<T extends WorkerJobMachineEvent["type"]> = Omit<
  Extract<WorkerJobMachineEvent, { type: T }>,
  "type"
>;

type EmittedPayload<T extends WorkerJobEmittedEvent["type"]> = Omit<
  Extract<WorkerJobEmittedEvent, { type: T }>,
  "type"
>;

type EmitFn = { emit: (event: WorkerJobEmittedEvent) => void };

function isPmBacklogReleaseRequired(context: WorkerJobMachineContext): boolean {
  return context.role === "pm" && context.preClaimed && context.claimMode === "client";
}

function isExitSuccess(
  context: WorkerJobMachineContext,
  exitCode: number | null,
  signal: string | null,
  error: Error | null
): boolean {
  if (context.leaseStatus === "lost") {
    return false;
  }
  if (context.role === "pm") {
    return exitCode === 0 && !signal && !error;
  }
  return exitCode === 0 && !error;
}

function emitFinalizationEffects(
  context: WorkerJobMachineContext,
  outcome: "succeeded" | "failed",
  hasReviewWorktree: boolean,
  enq: EmitFn
): boolean {
  if (context.leaseRenewTimerActive) {
    enq.emit({ type: "CLEAR_LEASE_RENEW_TIMER" });
  }
  if (isPmBacklogReleaseRequired(context)) {
    enq.emit({ type: "RELEASE_BACKLOG_TASK" });
    return true;
  }
  if (context.role === "reviewer") {
    if (hasReviewWorktree) {
      enq.emit({ type: "CLEANUP_REVIEW_WORKTREE" });
    }
    if (outcome === "failed" && context.leaseStatus !== "lost" && context.reviewLeaseId !== null) {
      enq.emit({ type: "RELEASE_REVIEW_LEASE", reason: "agent_failed" });
    }
  }
  return false;
}

function handleLeaseRenewSucceeded(
  context: WorkerJobMachineContext,
  enq: EmitFn
): { context: Partial<WorkerJobMachineContext> } | undefined {
  if (context.leaseStatus !== "active") {
    return undefined;
  }
  enq.emit({ type: "SCHEDULE_LEASE_RENEW", delayMs: context.leaseRenewIntervalMs });
  return {
    context: {
      leaseRetryAttempt: 0,
      leaseRenewTimerActive: true,
    },
  };
}

function handleLeaseRenewFailed(
  context: WorkerJobMachineContext,
  event: Extract<WorkerJobMachineEvent, { type: "LEASE_RENEW_FAILED" }>,
  enq: EmitFn
): { context: Partial<WorkerJobMachineContext> } | undefined {
  if (context.leaseStatus !== "active") {
    return undefined;
  }

  const errorClass = classifyLeaseError(event.status);
  if (errorClass === "permanent") {
    enq.emit({ type: "CLEAR_LEASE_RENEW_TIMER" });
    enq.emit({
      type: "LOG_LEASE_RENEW_FAILED",
      status: event.status,
      code: event.code,
      permanent: true,
      error: event.error,
    });
    // A 409 on PM renewal can mean the agent just transitioned the item out of specifying.
    if (context.role === "pm" && event.status === 409) {
      return {
        context: {
          leaseStatus: "released_externally",
          leaseRenewTimerActive: false,
          leaseLossStatus: event.status,
          leaseLossCode: event.code,
        },
      };
    }
    enq.emit({
      type: "LOG_LEASE_LOST",
      status: event.status,
      code: event.code,
      terminatingAgent: context.hasProcessHandle,
      error: event.error,
    });
    if (context.hasProcessHandle) {
      enq.emit({ type: "TERMINATE_AGENT", signal: "SIGTERM" });
    }
    return {
      context: {
        leaseStatus: "lost",
        leaseRenewTimerActive: false,
        leaseLossStatus: event.status,
        leaseLossCode: event.code,
      },
    };
  }

  if (errorClass === "transient") {
    if (context.leaseRetryAttempt < LEASE_RENEW_RETRY_DELAYS_MS.length) {
      const retryDelayMs =
        LEASE_RENEW_RETRY_DELAYS_MS[context.leaseRetryAttempt] ?? LEASE_RENEW_RETRY_DELAYS_MS[0];
      const nextAttempt = context.leaseRetryAttempt + 1;
      enq.emit({
        type: "LOG_LEASE_RENEW_FAILED",
        transient: true,
        attempt: nextAttempt,
        maxRetries: LEASE_RENEW_RETRY_DELAYS_MS.length,
        retryDelayMs,
        error: event.error,
      });
      enq.emit({ type: "SCHEDULE_LEASE_RENEW", delayMs: retryDelayMs });
      return {
        context: {
          leaseRetryAttempt: nextAttempt,
          leaseRenewTimerActive: true,
        },
      };
    }
    enq.emit({
      type: "LOG_LEASE_RENEW_FAILED",
      transient: true,
      attempt: context.leaseRetryAttempt,
      maxRetries: LEASE_RENEW_RETRY_DELAYS_MS.length,
      retriesExhausted: true,
      retryDelayMs: context.leaseRenewIntervalMs,
      error: event.error,
    });
    enq.emit({ type: "SCHEDULE_LEASE_RENEW", delayMs: context.leaseRenewIntervalMs });
    return {
      context: {
        leaseRetryAttempt: 0,
        leaseRenewTimerActive: true,
      },
    };
  }

  enq.emit({
    type: "LOG_LEASE_RENEW_FAILED",
    transient: false,
    error: event.error,
  });
  enq.emit({ type: "SCHEDULE_LEASE_RENEW", delayMs: context.leaseRenewIntervalMs });
  return {
    context: {
      leaseRetryAttempt: 0,
      leaseRenewTimerActive: true,
    },
  };
}

export const workerJobMachine = createMachine({
  id: "workerJob",
  initial: "claiming",
  schemas: {
    context: types<WorkerJobMachineContext>(),
    input: types<WorkerJobMachineInput>(),
    events: {
      CLAIM_SUCCEEDED: types<EventPayload<"CLAIM_SUCCEEDED">>(),
      SKIP_CLAIM: types<void>(),
      CLAIM_FAILED: types<EventPayload<"CLAIM_FAILED">>(),
      WORKTREE_PREPARED: types<EventPayload<"WORKTREE_PREPARED">>(),
      WORKTREE_FAILED: types<EventPayload<"WORKTREE_FAILED">>(),
      AGENT_SPAWNED: types<EventPayload<"AGENT_SPAWNED">>(),
      LEASE_RENEW_SUCCEEDED: types<void>(),
      LEASE_RENEW_FAILED: types<EventPayload<"LEASE_RENEW_FAILED">>(),
      AGENT_EXITED: types<EventPayload<"AGENT_EXITED">>(),
      JOB_ERROR: types<EventPayload<"JOB_ERROR">>(),
      BACKLOG_RELEASE_RESULT: types<EventPayload<"BACKLOG_RELEASE_RESULT">>(),
      FINALIZE_COMPLETE: types<void>(),
    },
    emitted: {
      PREPARE_WORKTREE: types<void>(),
      SPAWN_AGENT: types<void>(),
      SCHEDULE_LEASE_RENEW: types<EmittedPayload<"SCHEDULE_LEASE_RENEW">>(),
      CLEAR_LEASE_RENEW_TIMER: types<void>(),
      LOG_LEASE_RENEW_FAILED: types<EmittedPayload<"LOG_LEASE_RENEW_FAILED">>(),
      LOG_LEASE_LOST: types<EmittedPayload<"LOG_LEASE_LOST">>(),
      TERMINATE_AGENT: types<EmittedPayload<"TERMINATE_AGENT">>(),
      REPORT_USAGE: types<void>(),
      LOG_AGENT_EXIT: types<EmittedPayload<"LOG_AGENT_EXIT">>(),
      CLEANUP_REVIEW_WORKTREE: types<void>(),
      RELEASE_REVIEW_LEASE: types<EmittedPayload<"RELEASE_REVIEW_LEASE">>(),
      RELEASE_BACKLOG_TASK: types<void>(),
      LOG_PM_EXITED_WITHOUT_TRANSITION: types<void>(),
      LOG_PM_RELEASE_FAILED: types<void>(),
      JOB_FINISHED: types<EmittedPayload<"JOB_FINISHED">>(),
    },
  },
  context: ({ input }) => ({
    role: input.role,
    runId: input.runId,
    jobKey: input.jobKey,
    workItemId: input.workItemId,
    itemKey: input.itemKey,
    claimMode: input.claimMode,
    leaseTtlSeconds: input.leaseTtlSeconds,
    leaseRenewIntervalMs: computeLeaseRenewIntervalMs(input.leaseTtlSeconds),
    hasLeaseRenewer: input.hasLeaseRenewer ?? false,
    preClaimed: input.preClaimed ?? false,
    fencingToken: input.fencingToken ?? null,
    reviewLeaseId: input.reviewLeaseId ?? null,
    branch: input.branch ?? null,
    leaseStatus: "none",
    leaseRetryAttempt: 0,
    leaseRenewTimerActive: false,
    leaseLossStatus: null,
    leaseLossCode: null,
    hasProcessHandle: false,
    hasReviewWorktree: false,
    pid: null,
    outcome: "pending",
    errorMessage: null,
    exitCode: null,
    exitSignal: null,
    exitError: null,
    backlogReleasePending: false,
  }),
  states: {
    claiming: {
      on: {
        CLAIM_SUCCEEDED: ({ context, event }, enq) => {
          const fencingToken =
            event.fencingToken !== undefined ? event.fencingToken : context.fencingToken;
          const reviewLeaseId =
            event.reviewLeaseId !== undefined ? event.reviewLeaseId : context.reviewLeaseId;
          const preClaimed = event.preClaimed !== undefined ? event.preClaimed : context.preClaimed;
          const branch = event.branch !== undefined ? event.branch : context.branch;
          const hasLeaseRenewer =
            event.hasLeaseRenewer !== undefined ? event.hasLeaseRenewer : context.hasLeaseRenewer;
          const hasLease =
            context.claimMode === "client" &&
            (preClaimed || reviewLeaseId !== null || fencingToken !== null);
          const shouldScheduleRenew = hasLease && hasLeaseRenewer;
          if (shouldScheduleRenew) {
            enq.emit({ type: "SCHEDULE_LEASE_RENEW", delayMs: context.leaseRenewIntervalMs });
          }
          enq.emit({ type: "PREPARE_WORKTREE" });
          const leaseStatus: WorkerJobLeaseStatus = hasLease ? "active" : "none";
          return {
            target: "preparing",
            context: {
              fencingToken,
              reviewLeaseId,
              preClaimed,
              branch,
              hasLeaseRenewer,
              leaseStatus,
              leaseRetryAttempt: 0,
              leaseRenewTimerActive: shouldScheduleRenew,
            },
          };
        },
        SKIP_CLAIM: (_args, enq) => {
          enq.emit({ type: "PREPARE_WORKTREE" });
          return {
            target: "preparing",
            context: {
              leaseStatus: "none" as const,
              leaseRenewTimerActive: false,
            },
          };
        },
        CLAIM_FAILED: ({ event }, enq) => {
          enq.emit({ type: "JOB_FINISHED", outcome: "failed" });
          return {
            target: "failed",
            context: {
              outcome: "failed" as const,
              errorMessage: event.error ?? null,
            },
          };
        },
      },
    },
    preparing: {
      on: {
        LEASE_RENEW_SUCCEEDED: ({ context }, enq) => handleLeaseRenewSucceeded(context, enq),
        LEASE_RENEW_FAILED: ({ context, event }, enq) =>
          handleLeaseRenewFailed(context, event, enq),
        WORKTREE_PREPARED: ({ context, event }, enq) => {
          const hasReviewWorktree = event.hasReviewWorktree ?? context.hasReviewWorktree;
          const branch = event.branch !== undefined ? event.branch : context.branch;
          if (context.leaseStatus === "lost") {
            const backlogReleasePending = emitFinalizationEffects(
              context,
              "failed",
              hasReviewWorktree,
              enq
            );
            return {
              target: "finalizing",
              context: {
                hasReviewWorktree,
                branch,
                outcome: "failed" as const,
                leaseRenewTimerActive: false,
                backlogReleasePending,
              },
            };
          }
          enq.emit({ type: "SPAWN_AGENT" });
          return {
            target: "running",
            context: {
              hasReviewWorktree,
              branch,
            },
          };
        },
        WORKTREE_FAILED: ({ context, event }, enq) => {
          const hasReviewWorktree = event.hasReviewWorktree ?? context.hasReviewWorktree;
          const backlogReleasePending = emitFinalizationEffects(
            context,
            "failed",
            hasReviewWorktree,
            enq
          );
          return {
            target: "finalizing",
            context: {
              hasReviewWorktree,
              outcome: "failed" as const,
              errorMessage: event.error ?? null,
              leaseRenewTimerActive: false,
              backlogReleasePending,
            },
          };
        },
        JOB_ERROR: ({ context, event }, enq) => {
          const backlogReleasePending = emitFinalizationEffects(
            context,
            "failed",
            context.hasReviewWorktree,
            enq
          );
          return {
            target: "finalizing",
            context: {
              outcome: "failed" as const,
              errorMessage: event.error ?? null,
              leaseRenewTimerActive: false,
              backlogReleasePending,
            },
          };
        },
      },
    },
    running: {
      on: {
        AGENT_SPAWNED: ({ event }) => ({
          context: {
            hasProcessHandle: true,
            pid: event.pid,
          },
        }),
        LEASE_RENEW_SUCCEEDED: ({ context }, enq) => handleLeaseRenewSucceeded(context, enq),
        LEASE_RENEW_FAILED: ({ context, event }, enq) =>
          handleLeaseRenewFailed(context, event, enq),
        AGENT_EXITED: ({ context, event }, enq) => {
          const succeeded = isExitSuccess(context, event.exitCode, event.signal, event.error);
          const outcome: "succeeded" | "failed" = succeeded ? "succeeded" : "failed";
          if (event.hasUsage) {
            enq.emit({ type: "REPORT_USAGE" });
          }
          enq.emit({
            type: "LOG_AGENT_EXIT",
            succeeded,
            exitCode: event.exitCode,
            signal: event.signal,
            error: event.error,
          });
          const backlogReleasePending = emitFinalizationEffects(
            context,
            outcome,
            context.hasReviewWorktree,
            enq
          );
          return {
            target: "finalizing",
            context: {
              outcome,
              exitCode: event.exitCode,
              exitSignal: event.signal,
              exitError: event.error,
              leaseRenewTimerActive: false,
              backlogReleasePending,
            },
          };
        },
        JOB_ERROR: ({ context, event }, enq) => {
          const backlogReleasePending = emitFinalizationEffects(
            context,
            "failed",
            context.hasReviewWorktree,
            enq
          );
          return {
            target: "finalizing",
            context: {
              outcome: "failed" as const,
              errorMessage: event.error ?? null,
              leaseRenewTimerActive: false,
              backlogReleasePending,
            },
          };
        },
      },
    },
    finalizing: {
      on: {
        BACKLOG_RELEASE_RESULT: ({ context, event }, enq) => {
          if (!context.backlogReleasePending) {
            return undefined;
          }
          let outcome: "succeeded" | "failed" =
            context.outcome === "succeeded" ? "succeeded" : "failed";
          if (outcome === "succeeded" && event.released) {
            enq.emit({ type: "LOG_PM_EXITED_WITHOUT_TRANSITION" });
            outcome = "failed";
          } else if (outcome === "failed" && !event.released) {
            enq.emit({ type: "LOG_PM_RELEASE_FAILED" });
          }
          enq.emit({ type: "JOB_FINISHED", outcome });
          return {
            target: outcome === "succeeded" ? "#workerJob.completed" : "#workerJob.failed",
            context: {
              outcome,
              backlogReleasePending: false,
            },
          };
        },
        FINALIZE_COMPLETE: ({ context }, enq) => {
          if (context.backlogReleasePending) {
            return undefined;
          }
          const outcome: "succeeded" | "failed" =
            context.outcome === "succeeded" ? "succeeded" : "failed";
          enq.emit({ type: "JOB_FINISHED", outcome });
          return {
            target: outcome === "succeeded" ? "#workerJob.completed" : "#workerJob.failed",
            context: { outcome },
          };
        },
      },
    },
    completed: {},
    failed: {},
  },
});

export type WorkerJobSnapshot = SnapshotFrom<typeof workerJobMachine>;
