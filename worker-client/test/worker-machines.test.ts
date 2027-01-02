import { describe, expect, it } from "vitest";
import { type ExecutableEffect, initialTransition, isUnhandled, transition } from "xstate";
import type {
  WorkerActiveJob,
  WorkerBacklogTicket,
  WorkerClientRole,
  WorkerReadyTicket,
  WorkerReviewTicket,
} from "../../src/domain/worker-protocol";
import {
  classifyLeaseError,
  computeLeaseRenewIntervalMs,
  LEASE_RENEW_RETRY_DELAYS_MS,
  PERMANENT_LEASE_ERROR_STATUSES,
  type WorkerJobEmittedEvent,
  type WorkerJobMachineInput,
  workerJobMachine,
} from "../src/machines/workerJobMachine";
import {
  buildWorkerJobKey,
  deriveHeartbeatStatus,
  getEffectiveConcurrency,
  type WorkerRunnerEmittedEvent,
  type WorkerRunnerMachineInput,
  workerRunnerMachine,
} from "../src/machines/workerRunnerMachine";

const PROJECT = { id: "proj-1", key: "PROJZ", name: "ProjectZ" };

function emittedEvents<T extends { type: string }>(effects: readonly ExecutableEffect[]): T[] {
  return effects
    .filter(
      (effect): effect is Extract<ExecutableEffect, { kind: "emit" }> => effect.kind === "emit"
    )
    .map((effect) => effect.event as T);
}

function makeReadyTicket(overrides: Partial<WorkerReadyTicket> = {}): WorkerReadyTicket {
  return {
    workItemId: overrides.workItemId ?? "item-1",
    itemKey: overrides.itemKey ?? "PROJZ-1",
    title: overrides.title ?? "Test task",
    type: overrides.type ?? "feature",
    status: overrides.status ?? "ready",
    priority: overrides.priority ?? 2,
    lane: overrides.lane ?? null,
    targetRepoId: overrides.targetRepoId ?? null,
    labels: overrides.labels ?? [],
  };
}

function makeReviewTicket(overrides: Partial<WorkerReviewTicket> = {}): WorkerReviewTicket {
  return {
    workItemId: overrides.workItemId ?? "rev-1",
    itemKey: overrides.itemKey ?? "PROJZ-10",
    title: overrides.title ?? "Review task",
    type: overrides.type ?? "feature",
    status: "in_review",
    priority: overrides.priority ?? 2,
    lane: overrides.lane ?? null,
    targetRepoId: overrides.targetRepoId ?? null,
    labels: overrides.labels ?? [],
    focus: overrides.focus ?? "code",
    headSha: overrides.headSha ?? "abcdef1234567",
    branchName: overrides.branchName ?? "feat/projz-10",
    prNumber: overrides.prNumber ?? 10,
    prUrl: overrides.prUrl ?? "https://example.com/pr/10",
    lastReviewedSha: overrides.lastReviewedSha ?? null,
  };
}

function makeBacklogTicket(overrides: Partial<WorkerBacklogTicket> = {}): WorkerBacklogTicket {
  return {
    workItemId: overrides.workItemId ?? "pm-1",
    itemKey: overrides.itemKey ?? "PROJZ-20",
    title: overrides.title ?? "Backlog task",
    type: overrides.type ?? "feature",
    status: "backlog",
    priority: overrides.priority ?? 2,
    lane: overrides.lane ?? null,
    targetRepoId: overrides.targetRepoId ?? null,
    labels: overrides.labels ?? [],
  };
}

function makeActiveJob(workItemId: string, overrides: Partial<WorkerActiveJob> = {}): WorkerActiveJob {
  return {
    runId: overrides.runId ?? `run-${workItemId}`,
    workItemId,
    itemKey: overrides.itemKey ?? "PROJZ-1",
    startedAt: overrides.startedAt ?? "2026-12-30T00:00:00.000Z",
    fencingToken: overrides.fencingToken ?? null,
    pid: overrides.pid ?? null,
    branch: overrides.branch ?? null,
    ...overrides,
  };
}

function makeJobInput(overrides: Partial<WorkerJobMachineInput> = {}): WorkerJobMachineInput {
  return {
    role: overrides.role ?? "builder",
    runId: overrides.runId ?? "run-1",
    jobKey: overrides.jobKey ?? "item-1",
    workItemId: overrides.workItemId ?? "item-1",
    itemKey: overrides.itemKey ?? "PROJZ-1",
    claimMode: overrides.claimMode ?? "client",
    leaseTtlSeconds: overrides.leaseTtlSeconds ?? 90,
    hasLeaseRenewer: overrides.hasLeaseRenewer ?? true,
    preClaimed: overrides.preClaimed ?? false,
    fencingToken: overrides.fencingToken ?? 7,
    reviewLeaseId: overrides.reviewLeaseId ?? null,
    branch: overrides.branch ?? "feat/projz-1",
    stopKillGraceMs: overrides.stopKillGraceMs,
  };
}

function makeRunnerInput(
  overrides: Partial<WorkerRunnerMachineInput> = {}
): WorkerRunnerMachineInput {
  return {
    role: overrides.role ?? "builder",
    lane: overrides.lane ?? null,
    reviewFocus: overrides.reviewFocus ?? null,
    once: overrides.once ?? false,
    dryRun: overrides.dryRun ?? false,
    maxConcurrency: overrides.maxConcurrency ?? 1,
    claimMode: overrides.claimMode ?? "client",
    cooldownMs: overrides.cooldownMs ?? 15_000,
    pollFallbackMs: overrides.pollFallbackMs ?? 60_000,
    supportsListBacklogTasks: overrides.supportsListBacklogTasks ?? true,
    stopGraceMs: overrides.stopGraceMs ?? 15_000,
    stopKillGraceMs: overrides.stopKillGraceMs ?? 5_000,
  };
}

function startActiveRunner(overrides: Partial<WorkerRunnerMachineInput> = {}) {
  const [s0] = initialTransition(workerRunnerMachine, makeRunnerInput(overrides));
  const [s1] = transition(workerRunnerMachine, s0, { type: "START" });
  const [s2, effects] = transition(workerRunnerMachine, s1, {
    type: "PROJECT_RESOLVED",
    project: PROJECT,
  });
  return { snapshot: s2, effects };
}

describe("workerJobMachine helpers", () => {
  it("computes lease renew interval with a 10s floor", () => {
    expect(computeLeaseRenewIntervalMs(15)).toBe(10_000);
    expect(computeLeaseRenewIntervalMs(30)).toBe(10_000);
    expect(computeLeaseRenewIntervalMs(90)).toBe(30_000);
    expect(computeLeaseRenewIntervalMs(900)).toBe(300_000);
  });

  it("exports retry delays and permanent error status set", () => {
    expect(LEASE_RENEW_RETRY_DELAYS_MS).toEqual([1_000, 2_000, 4_000]);
    expect([...PERMANENT_LEASE_ERROR_STATUSES].sort()).toEqual([401, 403, 404, 409]);
  });

  it("classifies lease renewal errors", () => {
    expect(classifyLeaseError(401)).toBe("permanent");
    expect(classifyLeaseError(403)).toBe("permanent");
    expect(classifyLeaseError(404)).toBe("permanent");
    expect(classifyLeaseError(409)).toBe("permanent");
    expect(classifyLeaseError(429)).toBe("transient");
    expect(classifyLeaseError(500)).toBe("transient");
    expect(classifyLeaseError(503)).toBe("transient");
    expect(classifyLeaseError(null)).toBe("transient");
    expect(classifyLeaseError(undefined)).toBe("transient");
    expect(classifyLeaseError(400)).toBe("non_transient");
    expect(classifyLeaseError(422)).toBe("non_transient");
  });
});

describe("workerJobMachine", () => {
  it("starts in claiming with immutable context patches", () => {
    const [s0] = initialTransition(workerJobMachine, makeJobInput());
    expect(s0.value).toBe("claiming");
    expect(s0.context.leaseStatus).toBe("none");
    expect(s0.context.leaseRenewIntervalMs).toBe(30_000);

    const [s1, e1] = transition(workerJobMachine, s0, { type: "CLAIM_SUCCEEDED" });
    expect(s0.value).toBe("claiming");
    expect(s0.context.leaseStatus).toBe("none");
    expect(s1.value).toBe("preparing");
    expect(s1.context.leaseStatus).toBe("active");
    expect(s1.context.leaseRenewTimerActive).toBe(true);
    expect(emittedEvents<WorkerJobEmittedEvent>(e1)).toEqual([
      { type: "SCHEDULE_LEASE_RENEW", delayMs: 30_000 },
      { type: "PREPARE_WORKTREE" },
    ]);
  });

  it("supports SKIP_CLAIM and CLAIM_FAILED", () => {
    const [s0] = initialTransition(workerJobMachine, makeJobInput({ claimMode: "agent" }));
    const [prep, prepEffects] = transition(workerJobMachine, s0, { type: "SKIP_CLAIM" });
    expect(prep.value).toBe("preparing");
    expect(prep.context.leaseStatus).toBe("none");
    expect(prep.context.leaseRenewTimerActive).toBe(false);
    expect(emittedEvents<WorkerJobEmittedEvent>(prepEffects)).toEqual([
      { type: "PREPARE_WORKTREE" },
    ]);

    const [failed, failEffects] = transition(workerJobMachine, s0, {
      type: "CLAIM_FAILED",
      error: "boom",
    });
    expect(failed.value).toBe("failed");
    expect(failed.context.outcome).toBe("failed");
    expect(failed.context.errorMessage).toBe("boom");
    expect(emittedEvents<WorkerJobEmittedEvent>(failEffects)).toEqual([
      { type: "JOB_FINISHED", outcome: "failed" },
    ]);
  });

  it("runs transient backoff [1000, 2000, 4000] then logs retriesExhausted and resets", () => {
    const [s0] = initialTransition(workerJobMachine, makeJobInput({ leaseTtlSeconds: 90 }));
    const [prep] = transition(workerJobMachine, s0, { type: "CLAIM_SUCCEEDED" });
    const [running] = transition(workerJobMachine, prep, { type: "WORKTREE_PREPARED" });

    const [r1, e1] = transition(workerJobMachine, running, {
      type: "LEASE_RENEW_FAILED",
      status: 500,
      code: "INTERNAL",
    });
    expect(r1.context.leaseRetryAttempt).toBe(1);
    expect(emittedEvents<WorkerJobEmittedEvent>(e1)).toEqual([
      {
        type: "LOG_LEASE_RENEW_FAILED",
        transient: true,
        attempt: 1,
        maxRetries: 3,
        retryDelayMs: 1_000,
        error: undefined,
      },
      { type: "SCHEDULE_LEASE_RENEW", delayMs: 1_000 },
    ]);

    const [r2, e2] = transition(workerJobMachine, r1, {
      type: "LEASE_RENEW_FAILED",
      status: 429,
      code: "RATE_LIMIT",
    });
    expect(r2.context.leaseRetryAttempt).toBe(2);
    expect(emittedEvents<WorkerJobEmittedEvent>(e2)[1]).toEqual({
      type: "SCHEDULE_LEASE_RENEW",
      delayMs: 2_000,
    });

    const [r3, e3] = transition(workerJobMachine, r2, {
      type: "LEASE_RENEW_FAILED",
      status: null,
      code: null,
    });
    expect(r3.context.leaseRetryAttempt).toBe(3);
    expect(emittedEvents<WorkerJobEmittedEvent>(e3)[1]).toEqual({
      type: "SCHEDULE_LEASE_RENEW",
      delayMs: 4_000,
    });

    const [r4, e4] = transition(workerJobMachine, r3, {
      type: "LEASE_RENEW_FAILED",
      status: 503,
      code: "UNAVAILABLE",
    });
    expect(r4.context.leaseRetryAttempt).toBe(0);
    expect(emittedEvents<WorkerJobEmittedEvent>(e4)).toEqual([
      {
        type: "LOG_LEASE_RENEW_FAILED",
        transient: true,
        attempt: 3,
        maxRetries: 3,
        retriesExhausted: true,
        retryDelayMs: 30_000,
        error: undefined,
      },
      { type: "SCHEDULE_LEASE_RENEW", delayMs: 30_000 },
    ]);
  });

  it("resets retry attempt on renewal success and on non-transient errors", () => {
    const [s0] = initialTransition(workerJobMachine, makeJobInput({ leaseTtlSeconds: 90 }));
    const [prep] = transition(workerJobMachine, s0, { type: "CLAIM_SUCCEEDED" });
    const [running] = transition(workerJobMachine, prep, { type: "WORKTREE_PREPARED" });
    const [retrying] = transition(workerJobMachine, running, {
      type: "LEASE_RENEW_FAILED",
      status: 500,
      code: "ERR",
    });
    expect(retrying.context.leaseRetryAttempt).toBe(1);

    const [ok, okEffects] = transition(workerJobMachine, retrying, {
      type: "LEASE_RENEW_SUCCEEDED",
    });
    expect(ok.context.leaseRetryAttempt).toBe(0);
    expect(emittedEvents<WorkerJobEmittedEvent>(okEffects)).toEqual([
      { type: "SCHEDULE_LEASE_RENEW", delayMs: 30_000 },
    ]);

    const [nonTransient, ntEffects] = transition(workerJobMachine, retrying, {
      type: "LEASE_RENEW_FAILED",
      status: 422,
      code: "BAD_INPUT",
    });
    expect(nonTransient.context.leaseRetryAttempt).toBe(0);
    expect(emittedEvents<WorkerJobEmittedEvent>(ntEffects)).toEqual([
      { type: "LOG_LEASE_RENEW_FAILED", transient: false, error: undefined },
      { type: "SCHEDULE_LEASE_RENEW", delayMs: 30_000 },
    ]);
  });

  it("handles permanent lease loss for builder/reviewer/pm non-409 and terminates only when spawned", () => {
    for (const status of [401, 403, 404, 409] as const) {
      const [s0] = initialTransition(workerJobMachine, makeJobInput({ role: "builder" }));
      const [prep] = transition(workerJobMachine, s0, { type: "CLAIM_SUCCEEDED" });
      const [running] = transition(workerJobMachine, prep, { type: "WORKTREE_PREPARED" });
      const [spawned] = transition(workerJobMachine, running, {
        type: "AGENT_SPAWNED",
        pid: 1234,
      });

      const [lost, effects] = transition(workerJobMachine, spawned, {
        type: "LEASE_RENEW_FAILED",
        status,
        code: "LEASE_GONE",
      });
      expect(lost.context.leaseStatus).toBe("lost");
      expect(lost.context.leaseRenewTimerActive).toBe(false);
      expect(lost.context.leaseLossStatus).toBe(status);
      expect(lost.context.leaseLossCode).toBe("LEASE_GONE");
      expect(emittedEvents<WorkerJobEmittedEvent>(effects)).toEqual([
        { type: "CLEAR_LEASE_RENEW_TIMER" },
        {
          type: "LOG_LEASE_RENEW_FAILED",
          status,
          code: "LEASE_GONE",
          permanent: true,
          error: undefined,
        },
        {
          type: "LOG_LEASE_LOST",
          status,
          code: "LEASE_GONE",
          terminatingAgent: true,
          error: undefined,
        },
        { type: "TERMINATE_AGENT", signal: "SIGTERM" },
      ]);
    }

    const [pm0] = initialTransition(
      workerJobMachine,
      makeJobInput({ role: "triage", preClaimed: true, fencingToken: null })
    );
    const [pmPrep] = transition(workerJobMachine, pm0, { type: "CLAIM_SUCCEEDED" });
    const [pmRun] = transition(workerJobMachine, pmPrep, { type: "WORKTREE_PREPARED" });
    const [pmSpawned] = transition(workerJobMachine, pmRun, { type: "AGENT_SPAWNED", pid: 42 });
    const [pmLost, pmEffects] = transition(workerJobMachine, pmSpawned, {
      type: "LEASE_RENEW_FAILED",
      status: 403,
      code: "FORBIDDEN",
    });
    expect(pmLost.context.leaseStatus).toBe("lost");
    expect(emittedEvents<WorkerJobEmittedEvent>(pmEffects).map((e) => e.type)).toEqual([
      "CLEAR_LEASE_RENEW_TIMER",
      "LOG_LEASE_RENEW_FAILED",
      "LOG_LEASE_LOST",
      "TERMINATE_AGENT",
    ]);
  });

  it("marks PM 409 renewal error as released_externally without logging lease lost or terminating", () => {
    const [s0] = initialTransition(
      workerJobMachine,
      makeJobInput({ role: "triage", preClaimed: true, fencingToken: null })
    );
    const [prep] = transition(workerJobMachine, s0, { type: "CLAIM_SUCCEEDED" });
    const [running] = transition(workerJobMachine, prep, { type: "WORKTREE_PREPARED" });
    const [spawned] = transition(workerJobMachine, running, { type: "AGENT_SPAWNED", pid: 99 });

    const [next, effects] = transition(workerJobMachine, spawned, {
      type: "LEASE_RENEW_FAILED",
      status: 409,
      code: "CONFLICT",
    });
    expect(next.context.leaseStatus).toBe("released_externally");
    expect(next.context.leaseRenewTimerActive).toBe(false);
    expect(emittedEvents<WorkerJobEmittedEvent>(effects)).toEqual([
      { type: "CLEAR_LEASE_RENEW_TIMER" },
      {
        type: "LOG_LEASE_RENEW_FAILED",
        status: 409,
        code: "CONFLICT",
        permanent: true,
        error: undefined,
      },
    ]);

    const [exited] = transition(workerJobMachine, next, {
      type: "AGENT_EXITED",
      exitCode: 0,
      signal: null,
      error: null,
    });
    expect(exited.context.outcome).toBe("succeeded");
  });

  it("aborts pre-spawn on lease loss while preserving reviewer worktree cleanup", () => {
    const [s0] = initialTransition(
      workerJobMachine,
      makeJobInput({
        role: "reviewer",
        fencingToken: null,
        reviewLeaseId: "lease-1",
      })
    );
    const [prep] = transition(workerJobMachine, s0, { type: "CLAIM_SUCCEEDED" });
    const [lost, lostEffects] = transition(workerJobMachine, prep, {
      type: "LEASE_RENEW_FAILED",
      status: 404,
      code: "NOT_FOUND",
    });
    expect(lost.context.leaseStatus).toBe("lost");
    expect(emittedEvents<WorkerJobEmittedEvent>(lostEffects)).toContainEqual({
      type: "LOG_LEASE_LOST",
      status: 404,
      code: "NOT_FOUND",
      terminatingAgent: false,
      error: undefined,
    });
    expect(
      emittedEvents<WorkerJobEmittedEvent>(lostEffects).some((e) => e.type === "TERMINATE_AGENT")
    ).toBe(false);

    const [fin, finEffects] = transition(workerJobMachine, lost, {
      type: "WORKTREE_PREPARED",
      hasReviewWorktree: true,
    });
    expect(fin.value).toBe("finalizing");
    expect(fin.context.outcome).toBe("failed");
    expect(fin.context.hasReviewWorktree).toBe(true);
    expect(emittedEvents<WorkerJobEmittedEvent>(finEffects)).toEqual([
      { type: "CLEANUP_REVIEW_WORKTREE" },
    ]);
  });

  it("applies exact role exit success checks and emits REPORT_USAGE before LOG_AGENT_EXIT", () => {
    const runExit = (
      role: WorkerClientRole,
      exit: { exitCode: number | null; signal: string | null; error: Error | null; hasUsage?: boolean }
    ) => {
      const [s0] = initialTransition(
        workerJobMachine,
        makeJobInput({
          role,
          preClaimed: role === "triage",
          fencingToken: role === "builder" ? 1 : null,
          reviewLeaseId: role === "reviewer" ? "rl-1" : null,
        })
      );
      const [prep] = transition(workerJobMachine, s0, { type: "CLAIM_SUCCEEDED" });
      const [running] = transition(workerJobMachine, prep, {
        type: "WORKTREE_PREPARED",
        hasReviewWorktree: role === "reviewer",
      });
      return transition(workerJobMachine, running, { type: "AGENT_EXITED", ...exit });
    };

    const [pmSignal] = runExit("triage", { exitCode: 0, signal: "SIGTERM", error: null });
    expect(pmSignal.context.outcome).toBe("failed");

    const [pmErr] = runExit("triage", { exitCode: 0, signal: null, error: new Error("err") });
    expect(pmErr.context.outcome).toBe("failed");

    const [pmOk] = runExit("triage", { exitCode: 0, signal: null, error: null });
    expect(pmOk.context.outcome).toBe("succeeded");

    const [builderSig, builderEffects] = runExit("builder", {
      exitCode: 0,
      signal: "SIGTERM",
      error: null,
      hasUsage: true,
    });
    expect(builderSig.context.outcome).toBe("succeeded");
    expect(emittedEvents<WorkerJobEmittedEvent>(builderEffects).map((e) => e.type)).toEqual([
      "REPORT_USAGE",
      "LOG_AGENT_EXIT",
      "CLEAR_LEASE_RENEW_TIMER",
    ]);

    const [revSig] = runExit("reviewer", { exitCode: 0, signal: "SIGTERM", error: null });
    expect(revSig.context.outcome).toBe("succeeded");
    const [revErr] = runExit("reviewer", { exitCode: 0, signal: null, error: new Error("err") });
    expect(revErr.context.outcome).toBe("failed");
  });

  it("handles PM exited_without_transition and release failures in finalizing", () => {
    const enterPmFinalizing = (exitCode: number) => {
      const [s0] = initialTransition(
        workerJobMachine,
        makeJobInput({ role: "triage", preClaimed: true, fencingToken: null })
      );
      const [prep] = transition(workerJobMachine, s0, { type: "CLAIM_SUCCEEDED" });
      const [running] = transition(workerJobMachine, prep, { type: "WORKTREE_PREPARED" });
      return transition(workerJobMachine, running, {
        type: "AGENT_EXITED",
        exitCode,
        signal: null,
        error: null,
      });
    };

    const [finOk, finOkEffects] = enterPmFinalizing(0);
    expect(finOk.value).toBe("finalizing");
    expect(finOk.context.backlogReleasePending).toBe(true);
    expect(emittedEvents<WorkerJobEmittedEvent>(finOkEffects)).toContainEqual({
      type: "RELEASE_BACKLOG_TASK",
    });

    // FINALIZE_COMPLETE is ignored while backlogReleasePending is true.
    const skipResult = transition(workerJobMachine, finOk, { type: "FINALIZE_COMPLETE" });
    expect(isUnhandled(finOk, skipResult)).toBe(true);

    // Succeeded + released=true flips outcome to failed.
    const [flipped, flippedEffects] = transition(workerJobMachine, finOk, {
      type: "BACKLOG_RELEASE_RESULT",
      released: true,
    });
    expect(flipped.value).toBe("failed");
    expect(flipped.context.outcome).toBe("failed");
    expect(emittedEvents<WorkerJobEmittedEvent>(flippedEffects)).toEqual([
      { type: "LOG_TRIAGE_EXITED_WITHOUT_TRANSITION" },
      { type: "JOB_FINISHED", outcome: "failed" },
    ]);

    // Succeeded + released=false stays completed.
    const [completed, completedEffects] = transition(workerJobMachine, finOk, {
      type: "BACKLOG_RELEASE_RESULT",
      released: false,
    });
    expect(completed.value).toBe("completed");
    expect(completed.context.outcome).toBe("succeeded");
    expect(emittedEvents<WorkerJobEmittedEvent>(completedEffects)).toEqual([
      { type: "JOB_FINISHED", outcome: "succeeded" },
    ]);

    // Failed + released=false emits LOG_TRIAGE_RELEASE_FAILED.
    const [finFail] = enterPmFinalizing(1);
    const [failNotReleased, failNotReleasedEffects] = transition(workerJobMachine, finFail, {
      type: "BACKLOG_RELEASE_RESULT",
      released: false,
    });
    expect(failNotReleased.value).toBe("failed");
    expect(emittedEvents<WorkerJobEmittedEvent>(failNotReleasedEffects)).toEqual([
      { type: "LOG_TRIAGE_RELEASE_FAILED" },
      { type: "JOB_FINISHED", outcome: "failed" },
    ]);
  });

  it("handles reviewer cleanup and release rules", () => {
    const [s0] = initialTransition(
      workerJobMachine,
      makeJobInput({ role: "reviewer", fencingToken: null, reviewLeaseId: "rl-1" })
    );
    const [prep] = transition(workerJobMachine, s0, { type: "CLAIM_SUCCEEDED" });
    const [running] = transition(workerJobMachine, prep, {
      type: "WORKTREE_PREPARED",
      hasReviewWorktree: true,
    });

    const [okFin, okEffects] = transition(workerJobMachine, running, {
      type: "AGENT_EXITED",
      exitCode: 0,
      signal: null,
      error: null,
    });
    expect(emittedEvents<WorkerJobEmittedEvent>(okEffects)).toContainEqual({
      type: "CLEANUP_REVIEW_WORKTREE",
    });
    expect(
      emittedEvents<WorkerJobEmittedEvent>(okEffects).some((e) => e.type === "RELEASE_REVIEW_LEASE")
    ).toBe(false);
    const [done] = transition(workerJobMachine, okFin, { type: "FINALIZE_COMPLETE" });
    expect(done.value).toBe("completed");

    const [, failEffects] = transition(workerJobMachine, running, {
      type: "AGENT_EXITED",
      exitCode: 1,
      signal: null,
      error: null,
    });
    expect(emittedEvents<WorkerJobEmittedEvent>(failEffects)).toContainEqual({
      type: "CLEANUP_REVIEW_WORKTREE",
    });
    expect(emittedEvents<WorkerJobEmittedEvent>(failEffects)).toContainEqual({
      type: "RELEASE_REVIEW_LEASE",
      reason: "agent_failed",
    });

    // No reviewLeaseId -> cleanup only, no release.
    const [agentMode0] = initialTransition(
      workerJobMachine,
      makeJobInput({
        role: "reviewer",
        claimMode: "agent",
        fencingToken: null,
        reviewLeaseId: null,
        hasLeaseRenewer: false,
      })
    );
    const [amPrep] = transition(workerJobMachine, agentMode0, { type: "SKIP_CLAIM" });
    const [amWtFail, amWtFailEffects] = transition(workerJobMachine, amPrep, {
      type: "WORKTREE_FAILED",
      hasReviewWorktree: true,
      error: "git failed",
    });
    expect(amWtFail.value).toBe("finalizing");
    expect(emittedEvents<WorkerJobEmittedEvent>(amWtFailEffects)).toEqual([
      { type: "CLEANUP_REVIEW_WORKTREE" },
    ]);

    const [amRun] = transition(workerJobMachine, amPrep, {
      type: "WORKTREE_PREPARED",
      hasReviewWorktree: true,
    });
    const [, amExitEffects] = transition(workerJobMachine, amRun, {
      type: "AGENT_EXITED",
      exitCode: 1,
      signal: null,
      error: null,
    });
    expect(emittedEvents<WorkerJobEmittedEvent>(amExitEffects)).toContainEqual({
      type: "CLEANUP_REVIEW_WORKTREE",
    });
    expect(
      emittedEvents<WorkerJobEmittedEvent>(amExitEffects).some(
        (e) => e.type === "RELEASE_REVIEW_LEASE"
      )
    ).toBe(false);
  });

  it("ignores stale lease renewal events in finalizing, completed, failed, or non-active lease", () => {
    const [s0] = initialTransition(workerJobMachine, makeJobInput());
    const [prep] = transition(workerJobMachine, s0, { type: "CLAIM_SUCCEEDED" });
    const [running] = transition(workerJobMachine, prep, { type: "WORKTREE_PREPARED" });
    const [lost] = transition(workerJobMachine, running, {
      type: "LEASE_RENEW_FAILED",
      status: 404,
      code: "GONE",
    });
    expect(isUnhandled(lost, transition(workerJobMachine, lost, { type: "LEASE_RENEW_SUCCEEDED" }))).toBe(
      true
    );
    expect(
      isUnhandled(
        lost,
        transition(workerJobMachine, lost, {
          type: "LEASE_RENEW_FAILED",
          status: 500,
          code: "ERR",
        })
      )
    ).toBe(true);

    const [fin] = transition(workerJobMachine, running, {
      type: "AGENT_EXITED",
      exitCode: 0,
      signal: null,
      error: null,
    });
    expect(isUnhandled(fin, transition(workerJobMachine, fin, { type: "LEASE_RENEW_SUCCEEDED" }))).toBe(
      true
    );
    const [completed] = transition(workerJobMachine, fin, { type: "FINALIZE_COMPLETE" });
    expect(
      isUnhandled(completed, transition(workerJobMachine, completed, { type: "LEASE_RENEW_SUCCEEDED" }))
    ).toBe(true);
    const [failed] = transition(workerJobMachine, s0, { type: "CLAIM_FAILED" });
    expect(
      isUnhandled(failed, transition(workerJobMachine, failed, { type: "LEASE_RENEW_FAILED", status: 500, code: null }))
    ).toBe(true);
  });

  it("handles FORCE_STOP from running, SIGKILL escalation, idempotency, and stopped exit", () => {
    const [s0] = initialTransition(
      workerJobMachine,
      makeJobInput({ stopKillGraceMs: 2_500 })
    );
    const [prep] = transition(workerJobMachine, s0, { type: "CLAIM_SUCCEEDED" });
    const [running] = transition(workerJobMachine, prep, { type: "WORKTREE_PREPARED" });
    const [spawned] = transition(workerJobMachine, running, { type: "AGENT_SPAWNED", pid: 4321 });

    const [stopping, stopEffects] = transition(workerJobMachine, spawned, {
      type: "FORCE_STOP",
      reason: "operator_abort",
    });
    expect(stopping.value).toBe("running");
    expect(stopping.context.leaseStatus).toBe("released_externally");
    expect(stopping.context.leaseRenewTimerActive).toBe(false);
    expect(stopping.context.forceStopped).toBe(true);
    expect(stopping.context.stopReason).toBe("operator_abort");
    expect(stopping.context.outcome).toBe("stopped");
    expect(stopping.context.forceStopKillTimerActive).toBe(true);
    expect(emittedEvents<WorkerJobEmittedEvent>(stopEffects)).toEqual([
      { type: "CLEAR_LEASE_RENEW_TIMER" },
      { type: "TERMINATE_AGENT", signal: "SIGTERM" },
      { type: "SCHEDULE_FORCE_STOP_KILL", delayMs: 2_500 },
    ]);

    // Duplicate FORCE_STOP is an idempotent no-op.
    const duplicate = transition(workerJobMachine, stopping, {
      type: "FORCE_STOP",
      reason: "second_request",
    });
    expect(isUnhandled(stopping, duplicate)).toBe(true);

    // Timeout escalates to SIGKILL and clears forceStopKillTimerActive.
    const [killed, killEffects] = transition(workerJobMachine, stopping, {
      type: "FORCE_STOP_KILL_TIMEOUT",
    });
    expect(killed.context.forceStopKillTimerActive).toBe(false);
    expect(emittedEvents<WorkerJobEmittedEvent>(killEffects)).toEqual([
      { type: "TERMINATE_AGENT", signal: "SIGKILL" },
    ]);

    // Duplicate timeout is ignored once kill timer is inactive.
    expect(
      isUnhandled(killed, transition(workerJobMachine, killed, { type: "FORCE_STOP_KILL_TIMEOUT" }))
    ).toBe(true);

    // AGENT_EXITED after FORCE_STOP (even with exitCode 0) finishes as stopped and clears active kill timer.
    const [fin, finEffects] = transition(workerJobMachine, stopping, {
      type: "AGENT_EXITED",
      exitCode: 0,
      signal: "SIGTERM",
      error: null,
    });
    expect(fin.value).toBe("finalizing");
    expect(fin.context.outcome).toBe("stopped");
    expect(fin.context.forceStopKillTimerActive).toBe(false);
    expect(fin.context.backlogReleasePending).toBe(false);
    expect(emittedEvents<WorkerJobEmittedEvent>(finEffects)).toEqual([
      {
        type: "LOG_AGENT_EXIT",
        succeeded: false,
        exitCode: 0,
        signal: "SIGTERM",
        error: null,
      },
      { type: "CLEAR_FORCE_STOP_KILL_TIMER" },
    ]);

    const [stopped, doneEffects] = transition(workerJobMachine, fin, { type: "FINALIZE_COMPLETE" });
    expect(stopped.value).toBe("stopped");
    expect(stopped.context.outcome).toBe("stopped");
    expect(emittedEvents<WorkerJobEmittedEvent>(doneEffects)).toEqual([
      { type: "JOB_FINISHED", outcome: "stopped" },
    ]);

    // FORCE_STOP in final state is ignored.
    expect(
      isUnhandled(stopped, transition(workerJobMachine, stopped, { type: "FORCE_STOP" }))
    ).toBe(true);

    // JOB_ERROR after FORCE_STOP preserves outcome: "stopped".
    const [errFin] = transition(workerJobMachine, stopping, {
      type: "JOB_ERROR",
      error: "process crashed",
    });
    expect(errFin.value).toBe("finalizing");
    expect(errFin.context.outcome).toBe("stopped");
  });

  it("handles FORCE_STOP for reviewer (operator_force_stop) and PM (skips RELEASE_BACKLOG_TASK)", () => {
    const [rev0] = initialTransition(
      workerJobMachine,
      makeJobInput({ role: "reviewer", fencingToken: null, reviewLeaseId: "rl-9" })
    );
    const [revPrep] = transition(workerJobMachine, rev0, { type: "CLAIM_SUCCEEDED" });
    const [revRun] = transition(workerJobMachine, revPrep, {
      type: "WORKTREE_PREPARED",
      hasReviewWorktree: true,
    });
    const [revSpawn] = transition(workerJobMachine, revRun, { type: "AGENT_SPAWNED", pid: 77 });
    const [revStop] = transition(workerJobMachine, revSpawn, {
      type: "FORCE_STOP",
      reason: "bad review",
    });
    const [revFin, revFinEffects] = transition(workerJobMachine, revStop, {
      type: "AGENT_EXITED",
      exitCode: null,
      signal: "SIGTERM",
      error: null,
    });
    expect(revFin.value).toBe("finalizing");
    expect(revFin.context.outcome).toBe("stopped");
    expect(emittedEvents<WorkerJobEmittedEvent>(revFinEffects)).toContainEqual({
      type: "CLEANUP_REVIEW_WORKTREE",
    });
    expect(emittedEvents<WorkerJobEmittedEvent>(revFinEffects)).toContainEqual({
      type: "RELEASE_REVIEW_LEASE",
      reason: "operator_force_stop",
    });

    const [pm0] = initialTransition(
      workerJobMachine,
      makeJobInput({ role: "triage", preClaimed: true, fencingToken: null })
    );
    const [pmPrep] = transition(workerJobMachine, pm0, { type: "CLAIM_SUCCEEDED" });
    const [pmRun] = transition(workerJobMachine, pmPrep, { type: "WORKTREE_PREPARED" });
    const [pmSpawn] = transition(workerJobMachine, pmRun, { type: "AGENT_SPAWNED", pid: 88 });
    const [pmStop] = transition(workerJobMachine, pmSpawn, {
      type: "FORCE_STOP",
      reason: "operator stop pm",
    });
    const [pmFin, pmFinEffects] = transition(workerJobMachine, pmStop, {
      type: "AGENT_EXITED",
      exitCode: null,
      signal: "SIGTERM",
      error: null,
    });
    expect(pmFin.value).toBe("finalizing");
    expect(pmFin.context.backlogReleasePending).toBe(false);
    expect(
      emittedEvents<WorkerJobEmittedEvent>(pmFinEffects).some(
        (e) => e.type === "RELEASE_BACKLOG_TASK"
      )
    ).toBe(false);
    const [pmDone, pmDoneEffects] = transition(workerJobMachine, pmFin, {
      type: "FINALIZE_COMPLETE",
    });
    expect(pmDone.value).toBe("stopped");
    expect(emittedEvents<WorkerJobEmittedEvent>(pmDoneEffects)).toEqual([
      { type: "JOB_FINISHED", outcome: "stopped" },
    ]);
  });

  it("handles FORCE_STOP during claiming and preparing", () => {
    const [revClaiming] = initialTransition(
      workerJobMachine,
      makeJobInput({ role: "reviewer", fencingToken: null, reviewLeaseId: "rl-claim" })
    );
    const [fromClaim, fromClaimEffects] = transition(workerJobMachine, revClaiming, {
      type: "FORCE_STOP",
      reason: "cancel during claim",
    });
    expect(fromClaim.value).toBe("finalizing");
    expect(fromClaim.context.leaseStatus).toBe("released_externally");
    expect(fromClaim.context.forceStopped).toBe(true);
    expect(fromClaim.context.stopReason).toBe("cancel during claim");
    expect(fromClaim.context.outcome).toBe("stopped");
    expect(emittedEvents<WorkerJobEmittedEvent>(fromClaimEffects)).toEqual([
      { type: "RELEASE_REVIEW_LEASE", reason: "operator_force_stop" },
    ]);

    const [pm0] = initialTransition(
      workerJobMachine,
      makeJobInput({ role: "triage", preClaimed: true, fencingToken: null })
    );
    const [pmPrep] = transition(workerJobMachine, pm0, { type: "CLAIM_SUCCEEDED" });
    const [fromPrep, fromPrepEffects] = transition(workerJobMachine, pmPrep, {
      type: "FORCE_STOP",
      reason: "cancel during prep",
    });
    expect(fromPrep.value).toBe("finalizing");
    expect(fromPrep.context.leaseStatus).toBe("released_externally");
    expect(fromPrep.context.leaseRenewTimerActive).toBe(false);
    expect(fromPrep.context.forceStopped).toBe(true);
    expect(fromPrep.context.outcome).toBe("stopped");
    expect(fromPrep.context.backlogReleasePending).toBe(false);
    expect(emittedEvents<WorkerJobEmittedEvent>(fromPrepEffects)).toEqual([
      { type: "CLEAR_LEASE_RENEW_TIMER" },
    ]);
  });

  it("clears hasProcessHandle on AGENT_EXITED and JOB_ERROR and ignores stop/lease events in finalizing", () => {
    const [s0] = initialTransition(workerJobMachine, makeJobInput({ stopKillGraceMs: 2_500 }));
    const [prep] = transition(workerJobMachine, s0, { type: "CLAIM_SUCCEEDED" });
    const [running] = transition(workerJobMachine, prep, { type: "WORKTREE_PREPARED" });
    const [spawned] = transition(workerJobMachine, running, { type: "AGENT_SPAWNED", pid: 4321 });
    expect(spawned.context.hasProcessHandle).toBe(true);

    const [exited] = transition(workerJobMachine, spawned, {
      type: "AGENT_EXITED",
      exitCode: 0,
      signal: null,
      error: null,
      hasUsage: true,
    });
    expect(exited.value).toBe("finalizing");
    expect(exited.context.hasProcessHandle).toBe(false);
    expect(exited.context.leaseRenewTimerActive).toBe(false);
    expect(exited.context.forceStopKillTimerActive).toBe(false);

    const [errored] = transition(workerJobMachine, spawned, {
      type: "JOB_ERROR",
      error: "boom",
    });
    expect(errored.value).toBe("finalizing");
    expect(errored.context.hasProcessHandle).toBe(false);
    expect(errored.context.leaseRenewTimerActive).toBe(false);
    expect(errored.context.forceStopKillTimerActive).toBe(false);

    expect(
      isUnhandled(
        exited,
        transition(workerJobMachine, exited, { type: "FORCE_STOP", reason: "late_stop" })
      )
    ).toBe(true);
    expect(
      isUnhandled(exited, transition(workerJobMachine, exited, { type: "FORCE_STOP_KILL_TIMEOUT" }))
    ).toBe(true);
    expect(
      isUnhandled(
        exited,
        transition(workerJobMachine, exited, {
          type: "LEASE_RENEW_FAILED",
          status: 500,
          code: "ERR",
        })
      )
    ).toBe(true);
  });
});

describe("workerRunnerMachine helpers", () => {
  it("derives heartbeat status across draining and activeJobCount", () => {
    expect(deriveHeartbeatStatus({ draining: false, activeJobCount: 0 })).toBe("idle");
    expect(deriveHeartbeatStatus({ draining: false, activeJobCount: 2 })).toBe("busy");
    expect(deriveHeartbeatStatus({ draining: true, activeJobCount: 1 })).toBe("draining");
    expect(deriveHeartbeatStatus({ draining: true, activeJobCount: 0 })).toBe("idle");
  });

  it("computes effective concurrency and job keys", () => {
    expect(getEffectiveConcurrency({ once: true, maxConcurrency: 4 })).toBe(1);
    expect(getEffectiveConcurrency({ once: false, maxConcurrency: 4 })).toBe(4);
    expect(buildWorkerJobKey("builder", makeReadyTicket({ workItemId: "w-1" }))).toBe("w-1");
    expect(buildWorkerJobKey("triage", makeBacklogTicket({ workItemId: "p-1" }))).toBe("p-1");
    expect(
      buildWorkerJobKey(
        "reviewer",
        makeReviewTicket({ workItemId: "r-1", focus: "security", headSha: "deadbeef" })
      )
    ).toBe("r-1:security:deadbeef");
  });
});

describe("workerRunnerMachine", () => {
  it("supports lifecycle start, resolving_project stop race, and idle stop", () => {
    const [s0] = initialTransition(workerRunnerMachine, makeRunnerInput());
    expect(s0.value).toBe("idle");

    const [stoppedEarly, earlyEffects] = transition(workerRunnerMachine, s0, {
      type: "STOP",
      reason: "sigint",
    });
    expect(stoppedEarly.value).toEqual({ draining: "finalizing" });
    expect(emittedEvents<WorkerRunnerEmittedEvent>(earlyEffects)).toEqual([
      { type: "STOP_FALLBACK_POLL" },
      { type: "FINALIZE_STOP", reason: "sigint" },
    ]);
    const [finalStopped, finishEffects] = transition(workerRunnerMachine, stoppedEarly, {
      type: "FINALIZE_DONE",
    });
    expect(finalStopped.value).toBe("stopped");
    expect(emittedEvents<WorkerRunnerEmittedEvent>(finishEffects)).toEqual([
      { type: "FINISH_RUN" },
    ]);

    const [resolving, startEffects] = transition(workerRunnerMachine, s0, { type: "START" });
    expect(resolving.value).toBe("resolving_project");
    expect(emittedEvents<WorkerRunnerEmittedEvent>(startEffects)).toEqual([
      { type: "RESOLVE_PROJECT" },
    ]);
    const [stopPending] = transition(workerRunnerMachine, resolving, {
      type: "STOP",
      reason: "cancelled",
    });
    expect(stopPending.value).toBe("resolving_project");
    const [afterResolve, afterResolveEffects] = transition(workerRunnerMachine, stopPending, {
      type: "PROJECT_RESOLVED",
      project: PROJECT,
    });
    expect(afterResolve.value).toEqual({ draining: "finalizing" });
    expect(emittedEvents<WorkerRunnerEmittedEvent>(afterResolveEffects)).toEqual([
      { type: "FINALIZE_STOP", reason: "cancelled" },
    ]);
  });

  it("uses dry_run_triage shortcut before WS connect and respects lane, priority, and once", () => {
    const [s0] = initialTransition(
      workerRunnerMachine,
      makeRunnerInput({
        role: "triage",
        dryRun: true,
        once: true,
        lane: "core",
        supportsListBacklogTasks: true,
      })
    );
    const [resolving] = transition(workerRunnerMachine, s0, { type: "START" });
    const [dryPm, dryEffects] = transition(workerRunnerMachine, resolving, {
      type: "PROJECT_RESOLVED",
      project: PROJECT,
    });
    expect(dryPm.value).toBe("dry_run_triage");
    expect(emittedEvents<WorkerRunnerEmittedEvent>(dryEffects)).toEqual([
      { type: "RUN_DRY_RUN_TRIAGE", project: PROJECT },
    ]);

    const [fin, finEffects] = transition(workerRunnerMachine, dryPm, {
      type: "DRY_RUN_TRIAGE_TICKETS",
      tickets: [
        makeBacklogTicket({ workItemId: "other-lane", lane: "infra", priority: 0 }),
        makeBacklogTicket({ workItemId: "low", lane: "core", priority: 5 }),
        makeBacklogTicket({ workItemId: "high", lane: "core", priority: 1 }),
      ],
    });
    expect(fin.value).toEqual({ draining: "finalizing" });
    expect(fin.context.completedCount).toBe(1);
    expect(fin.context.onceDispatched).toBe(true);
    const emitted = emittedEvents<WorkerRunnerEmittedEvent>(finEffects);
    expect(emitted[0]).toMatchObject({
      type: "DISPATCH_DRY_RUN_TICKET",
      entry: { key: "high" },
    });
    expect(emitted[1]).toEqual({ type: "FINALIZE_STOP", reason: "dry_run_completed" });
  });

  it("handles DRY_RUN_TRIAGE_FAILED with default and preserved stopReason", () => {
    const [s0] = initialTransition(
      workerRunnerMachine,
      makeRunnerInput({
        role: "triage",
        dryRun: true,
        supportsListBacklogTasks: true,
      })
    );
    const [resolving] = transition(workerRunnerMachine, s0, { type: "START" });
    const [dryPm] = transition(workerRunnerMachine, resolving, {
      type: "PROJECT_RESOLVED",
      project: PROJECT,
    });
    expect(dryPm.value).toBe("dry_run_triage");

    const queued = {
      ...dryPm,
      context: {
        ...dryPm.context,
        queue: [
          {
            role: "triage" as const,
            key: "stale",
            priority: 1,
            ticket: makeBacklogTicket({ workItemId: "stale" }),
          },
        ],
        failedCount: 0,
      },
    };
    const [failedDefault, defaultEffects] = transition(workerRunnerMachine, queued, {
      type: "DRY_RUN_TRIAGE_FAILED",
    });
    expect(failedDefault.value).toEqual({ draining: "finalizing" });
    expect(failedDefault.context.stopRequested).toBe(true);
    expect(failedDefault.context.stopReason).toBe("dry_run_failed");
    expect(failedDefault.context.queue).toEqual([]);
    expect(failedDefault.context.failedCount).toBe(0);
    expect(emittedEvents<WorkerRunnerEmittedEvent>(defaultEffects)).toEqual([
      { type: "FINALIZE_STOP", reason: "dry_run_failed" },
    ]);

    const [stopped, finishEffects] = transition(workerRunnerMachine, failedDefault, {
      type: "FINALIZE_DONE",
    });
    expect(stopped.value).toBe("stopped");
    expect(emittedEvents<WorkerRunnerEmittedEvent>(finishEffects)).toEqual([
      { type: "FINISH_RUN" },
    ]);

    const preserved = {
      ...dryPm,
      context: {
        ...dryPm.context,
        stopReason: "operator_abort",
      },
    };
    const [failedPreserved, preservedEffects] = transition(workerRunnerMachine, preserved, {
      type: "DRY_RUN_TRIAGE_FAILED",
    });
    expect(failedPreserved.value).toEqual({ draining: "finalizing" });
    expect(failedPreserved.context.stopRequested).toBe(true);
    expect(failedPreserved.context.stopReason).toBe("operator_abort");
    expect(failedPreserved.context.queue).toEqual([]);
    expect(failedPreserved.context.failedCount).toBe(0);
    expect(emittedEvents<WorkerRunnerEmittedEvent>(preservedEffects)).toEqual([
      { type: "FINALIZE_STOP", reason: "operator_abort" },
    ]);
  });

  it("filters, deduplicates, sorts by priority, and prunes expired cooldowns", () => {
    const { snapshot: b0 } = startActiveRunner({ role: "builder", lane: "app" });
    const [b1] = transition(workerRunnerMachine, b0, {
      type: "READY_SNAPSHOT",
      nowMs: 1_000,
      tickets: [
        makeReadyTicket({ workItemId: "wrong-lane", lane: "ops", priority: 0 }),
        makeReadyTicket({ workItemId: "p3", lane: "app", priority: 3 }),
        makeReadyTicket({ workItemId: "p1", lane: "app", priority: 1 }),
        makeReadyTicket({ workItemId: "p1", lane: "app", priority: 0 }),
      ],
    });
    expect(b0.context.queue).toEqual([]);
    expect(b1.context.queue.map((e) => e.key)).toEqual(["p1", "p3"]);
    expect(b1.context.checkOnceAfterDrain).toBe(true);

    const { snapshot: r0 } = startActiveRunner({
      role: "reviewer",
      lane: "app",
      reviewFocus: "security",
    });
    const [r1] = transition(workerRunnerMachine, r0, {
      type: "REVIEW_SNAPSHOT",
      nowMs: 1_000,
      tickets: [
        makeReviewTicket({ workItemId: "r-wrong-focus", lane: "app", focus: "code", priority: 0 }),
        makeReviewTicket({ workItemId: "r-2", lane: "app", focus: "security", headSha: "b", priority: 2 }),
        makeReviewTicket({ workItemId: "r-1", lane: "app", focus: "security", headSha: "a", priority: 1 }),
      ],
    });
    expect(r1.context.queue.map((e) => e.key)).toEqual(["r-1:security:a", "r-2:security:b"]);

    // Role mismatch ignored.
    expect(
      isUnhandled(
        r1,
        transition(workerRunnerMachine, r1, {
          type: "TICKET_READY",
          ticket: makeReadyTicket(),
          nowMs: 1_000,
        })
      )
    ).toBe(true);
  });

  it("enforces cooldown matrix: CLAIM_CONFLICT cools down PM only, never builder/reviewer", () => {
    const checkClaimOutcome = (
      role: WorkerClientRole,
      outcome: "CLAIM_ERROR" | "CLAIM_FAILED" | "CLAIM_CONFLICT" | "CLAIM_ACTOR_SEPARATION",
      expectCooldown: boolean
    ) => {
      const { snapshot } = startActiveRunner({
        role,
        reviewFocus: role === "reviewer" ? "code" : null,
        cooldownMs: 10_000,
      });
      const registered = transition(workerRunnerMachine, snapshot, {
        type: "SERVER_REGISTERED",
        readyTickets: role === "builder" ? [makeReadyTicket({ workItemId: "k1" })] : [],
        reviewTickets:
          role === "reviewer"
            ? [makeReviewTicket({ workItemId: "k1", focus: "code", headSha: "sha1" })]
            : [],
        backlogTickets: role === "triage" ? [makeBacklogTicket({ workItemId: "k1" })] : [],
        nowMs: 1_000,
      })[0];
      const [claiming] = transition(workerRunnerMachine, registered, {
        type: "DRAIN_STEP",
        nowMs: 1_000,
      });
      const key = role === "reviewer" ? "k1:code:sha1" : "k1";
      expect(claiming.context.inFlightClaims).toEqual([key]);

      const [settled] = transition(workerRunnerMachine, claiming, {
        type: outcome,
        key,
        nowMs: 2_000,
      });
      expect(settled.context.inFlightClaims).toEqual([]);
      expect(settled.context.cooldownUntil[key]).toBe(expectCooldown ? 12_000 : undefined);
    };

    checkClaimOutcome("builder", "CLAIM_ERROR", true);
    checkClaimOutcome("builder", "CLAIM_FAILED", true);
    checkClaimOutcome("builder", "CLAIM_CONFLICT", false);

    checkClaimOutcome("reviewer", "CLAIM_ERROR", true);
    checkClaimOutcome("reviewer", "CLAIM_FAILED", true);
    checkClaimOutcome("reviewer", "CLAIM_ACTOR_SEPARATION", true);
    checkClaimOutcome("reviewer", "CLAIM_CONFLICT", false);

    checkClaimOutcome("triage", "CLAIM_ERROR", true);
    checkClaimOutcome("triage", "CLAIM_FAILED", true);
    checkClaimOutcome("triage", "CLAIM_CONFLICT", true);
  });

  it("queues reentrant DRAIN_STEP while a claim is in flight and respects maxConcurrency", () => {
    const { snapshot: s0 } = startActiveRunner({ maxConcurrency: 2 });
    const [s1] = transition(workerRunnerMachine, s0, {
      type: "READY_SNAPSHOT",
      nowMs: 1_000,
      tickets: [
        makeReadyTicket({ workItemId: "a", priority: 1 }),
        makeReadyTicket({ workItemId: "b", priority: 2 }),
        makeReadyTicket({ workItemId: "c", priority: 3 }),
      ],
    });
    const [s2, e2] = transition(workerRunnerMachine, s1, { type: "DRAIN_STEP", nowMs: 1_000 });
    expect(s2.context.drainActive).toBe(true);
    expect(emittedEvents<WorkerRunnerEmittedEvent>(e2)).toMatchObject([
      { type: "CLAIM_AND_LAUNCH", entry: { key: "a" } },
    ]);

    const [reentrant, reEffects] = transition(workerRunnerMachine, s2, {
      type: "DRAIN_STEP",
      nowMs: 1_000,
    });
    expect(reentrant.context.drainQueued).toBe(true);
    expect(emittedEvents<WorkerRunnerEmittedEvent>(reEffects)).toEqual([]);

    const [claimed, claimEffects] = transition(workerRunnerMachine, reentrant, {
      type: "CLAIM_SUCCEEDED",
      key: "a",
      entry: reentrant.context.queue[0] ?? {
        role: "builder",
        key: "a",
        priority: 1,
        ticket: makeReadyTicket({ workItemId: "a" }),
      },
      claimResult: null,
      reviewLeaseId: null,
      preClaimed: false,
      nowMs: 1_000,
    });
    expect(emittedEvents<WorkerRunnerEmittedEvent>(claimEffects)[0]?.type).toBe("LAUNCH_JOB");

    const [busy1, busy1Effects] = transition(workerRunnerMachine, claimed, {
      type: "JOB_STARTED",
      key: "a",
      job: makeActiveJob("a"),
    });
    expect(busy1.value).toEqual({ active: "busy" });
    expect(busy1.context.drainQueued).toBe(false);
    expect(emittedEvents<WorkerRunnerEmittedEvent>(busy1Effects)).toEqual([
      { type: "SEND_STATUS", status: "busy" },
      { type: "REQUEST_DRAIN" },
    ]);

    // Second job starts -> at maxConcurrency (2), so no REQUEST_DRAIN for "c".
    const [claimingB] = transition(workerRunnerMachine, busy1, {
      type: "DRAIN_STEP",
      nowMs: 1_000,
    });
    const [claimedB] = transition(workerRunnerMachine, claimingB, {
      type: "CLAIM_SUCCEEDED",
      key: "b",
      entry: claimingB.context.queue[0] ?? {
        role: "builder",
        key: "b",
        priority: 2,
        ticket: makeReadyTicket({ workItemId: "b" }),
      },
      claimResult: null,
      reviewLeaseId: null,
      preClaimed: false,
      nowMs: 1_000,
    });
    const [busy2, busy2Effects] = transition(workerRunnerMachine, claimedB, {
      type: "JOB_STARTED",
      key: "b",
      job: makeActiveJob("b"),
    });
    expect(Object.keys(busy2.context.activeJobs)).toEqual(["a", "b"]);
    expect(emittedEvents<WorkerRunnerEmittedEvent>(busy2Effects)).toEqual([
      { type: "SEND_STATUS", status: "busy" },
    ]);
  });

  it("distinguishes *_snapshot checkOnceAfterDrain from *_ready in --once --dry-run", () => {
    const { snapshot: s0 } = startActiveRunner({ once: true, dryRun: true });
    const [fromReady] = transition(workerRunnerMachine, s0, {
      type: "TICKET_READY",
      ticket: makeReadyTicket({ workItemId: "t1" }),
      nowMs: 1_000,
    });
    expect(fromReady.context.checkOnceAfterDrain).toBe(false);
    const [afterReadyDrain, readyEffects] = transition(workerRunnerMachine, fromReady, {
      type: "DRAIN_STEP",
      nowMs: 1_000,
    });
    expect(afterReadyDrain.value).toEqual({ active: "idle" });
    expect(afterReadyDrain.context.completedCount).toBe(1);
    expect(afterReadyDrain.context.onceDispatched).toBe(true);
    expect(emittedEvents<WorkerRunnerEmittedEvent>(readyEffects)).toMatchObject([
      { type: "DISPATCH_DRY_RUN_TICKET", entry: { key: "t1" } },
    ]);

    const { snapshot: s1 } = startActiveRunner({ once: true, dryRun: true });
    const [fromSnap] = transition(workerRunnerMachine, s1, {
      type: "READY_SNAPSHOT",
      tickets: [
        makeReadyTicket({ workItemId: "t1", priority: 1 }),
        makeReadyTicket({ workItemId: "t2", priority: 2 }),
      ],
      nowMs: 1_000,
    });
    expect(fromSnap.context.checkOnceAfterDrain).toBe(true);
    const [afterSnapDrain, snapEffects] = transition(workerRunnerMachine, fromSnap, {
      type: "DRAIN_STEP",
      nowMs: 1_000,
    });
    expect(afterSnapDrain.value).toEqual({ draining: "finalizing" });
    expect(afterSnapDrain.context.completedCount).toBe(1);
    expect(emittedEvents<WorkerRunnerEmittedEvent>(snapEffects).map((e) => e.type)).toEqual([
      "DISPATCH_DRY_RUN_TICKET",
      "STOP_FALLBACK_POLL",
      "FINALIZE_STOP",
    ]);
  });

  it("escalates shutdown through waiting_claims -> grace_wait -> sigterm_wait -> sigkill_wait -> finalizing -> stopped", () => {
    const { snapshot: s0 } = startActiveRunner({
      stopGraceMs: 100,
      stopKillGraceMs: 50,
    });
    const [withJob] = transition(workerRunnerMachine, s0, {
      type: "JOB_STARTED",
      key: "a",
      job: makeActiveJob("a"),
    });
    const [withReg] = transition(workerRunnerMachine, withJob, {
      type: "READY_SNAPSHOT",
      tickets: [makeReadyTicket({ workItemId: "b" })],
      nowMs: 1_000,
    });
    const [withClaim] = transition(workerRunnerMachine, { ...withReg, context: { ...withReg.context, maxConcurrency: 2 } }, {
      type: "DRAIN_STEP",
      nowMs: 1_000,
    });
    expect(withClaim.context.inFlightClaims).toEqual(["b"]);

    const [waiting, waitEffects] = transition(workerRunnerMachine, withClaim, {
      type: "STOP",
      reason: "sigterm",
    });
    expect(waiting.value).toEqual({ draining: "waiting_claims" });
    expect(emittedEvents<WorkerRunnerEmittedEvent>(waitEffects)).toEqual([
      { type: "STOP_FALLBACK_POLL" },
    ]);

    const [grace, graceEffects] = transition(workerRunnerMachine, waiting, {
      type: "CLAIM_DRAINED",
      key: "b",
    });
    expect(grace.value).toEqual({ draining: "grace_wait" });
    expect(emittedEvents<WorkerRunnerEmittedEvent>(graceEffects)).toEqual([
      { type: "SEND_STATUS", status: "draining" },
      { type: "START_GRACE_TIMER", delayMs: 100 },
    ]);

    const [sigterm, termEffects] = transition(workerRunnerMachine, grace, {
      type: "STOP_GRACE_TIMEOUT",
    });
    expect(sigterm.value).toEqual({ draining: "sigterm_wait" });
    expect(emittedEvents<WorkerRunnerEmittedEvent>(termEffects)).toEqual([
      { type: "TERMINATE_ACTIVE_JOBS", signal: "SIGTERM", activeCount: 1, killGraceMs: 50 },
      { type: "START_KILL_TIMER", delayMs: 50 },
    ]);

    const [sigkill, killEffects] = transition(workerRunnerMachine, sigterm, {
      type: "STOP_KILL_TIMEOUT",
    });
    expect(sigkill.value).toEqual({ draining: "sigkill_wait" });
    expect(emittedEvents<WorkerRunnerEmittedEvent>(killEffects)).toEqual([
      { type: "TERMINATE_ACTIVE_JOBS", signal: "SIGKILL", activeCount: 1, killGraceMs: 50 },
      { type: "START_KILL_TIMER", delayMs: 50 },
    ]);

    const [fin, finEffects] = transition(workerRunnerMachine, sigkill, {
      type: "STOP_KILL_TIMEOUT",
    });
    expect(fin.value).toEqual({ draining: "finalizing" });
    expect(emittedEvents<WorkerRunnerEmittedEvent>(finEffects)).toEqual([
      { type: "LOG_KILL_TIMEOUT", activeCount: 1, waitMs: 50 },
      { type: "FINALIZE_STOP", reason: "sigterm" },
    ]);

    const [stopped, stopEffects] = transition(workerRunnerMachine, fin, {
      type: "FINALIZE_DONE",
    });
    expect(stopped.value).toBe("stopped");
    expect(emittedEvents<WorkerRunnerEmittedEvent>(stopEffects)).toEqual([
      { type: "FINISH_RUN" },
    ]);

    const [stoppedAgain, stoppedAgainEffects] = transition(workerRunnerMachine, stopped, {
      type: "STOP",
      reason: "late_sigterm",
    });
    expect(stoppedAgain.value).toBe("stopped");
    expect(emittedEvents<WorkerRunnerEmittedEvent>(stoppedAgainEffects)).toEqual([
      { type: "FINISH_RUN" },
    ]);
  });

  it("handles PROJECT_RESOLVE_FAILED with default and preserved stopReason", () => {
    const [s0] = initialTransition(workerRunnerMachine, makeRunnerInput());
    const [resolving] = transition(workerRunnerMachine, s0, { type: "START" });

    const [failedDefault, defaultEffects] = transition(workerRunnerMachine, resolving, {
      type: "PROJECT_RESOLVE_FAILED",
    });
    expect(failedDefault.value).toEqual({ draining: "finalizing" });
    expect(failedDefault.context.stopRequested).toBe(true);
    expect(failedDefault.context.stopReason).toBe("resolve_failed");
    expect(emittedEvents<WorkerRunnerEmittedEvent>(defaultEffects)).toEqual([
      { type: "FINALIZE_STOP", reason: "resolve_failed" },
    ]);

    const [stopPending] = transition(workerRunnerMachine, resolving, {
      type: "STOP",
      reason: "sigint",
    });
    const [failedAfterStop, afterStopEffects] = transition(workerRunnerMachine, stopPending, {
      type: "PROJECT_RESOLVE_FAILED",
    });
    expect(failedAfterStop.value).toEqual({ draining: "finalizing" });
    expect(failedAfterStop.context.stopRequested).toBe(true);
    expect(failedAfterStop.context.stopReason).toBe("sigint");
    expect(emittedEvents<WorkerRunnerEmittedEvent>(afterStopEffects)).toEqual([
      { type: "FINALIZE_STOP", reason: "sigint" },
    ]);
  });

  it("clears stop timer and finalizes early when the last active job exits during draining", () => {
    const { snapshot: s0 } = startActiveRunner({ stopGraceMs: 100, stopKillGraceMs: 50 });
    const [busy] = transition(workerRunnerMachine, s0, {
      type: "JOB_STARTED",
      key: "a",
      job: makeActiveJob("a"),
    });
    const [grace] = transition(workerRunnerMachine, busy, { type: "STOP", reason: "shutdown" });
    expect(grace.value).toEqual({ draining: "grace_wait" });

    const [finFromGrace, graceEffects] = transition(workerRunnerMachine, grace, {
      type: "JOB_FINISHED",
      key: "a",
      outcome: "failed",
      nowMs: 5_000,
    });
    expect(finFromGrace.value).toEqual({ draining: "finalizing" });
    expect(finFromGrace.context.failedCount).toBe(1);
    expect(finFromGrace.context.cooldownUntil.a).toBe(20_000);
    expect(emittedEvents<WorkerRunnerEmittedEvent>(graceEffects)).toEqual([
      { type: "SEND_STATUS", status: "idle" },
      { type: "CLEAR_STOP_TIMER" },
      { type: "FINALIZE_STOP", reason: "shutdown" },
    ]);

    const [sigterm] = transition(workerRunnerMachine, grace, { type: "STOP_GRACE_TIMEOUT" });
    const [finFromTerm, termEffects] = transition(workerRunnerMachine, sigterm, {
      type: "JOB_FINISHED",
      key: "a",
      outcome: "succeeded",
      nowMs: 5_000,
    });
    expect(finFromTerm.value).toEqual({ draining: "finalizing" });
    expect(finFromTerm.context.completedCount).toBe(1);
    expect(emittedEvents<WorkerRunnerEmittedEvent>(termEffects)).toEqual([
      { type: "SEND_STATUS", status: "idle" },
      { type: "CLEAR_STOP_TIMER" },
      { type: "FINALIZE_STOP", reason: "shutdown" },
    ]);
  });

  it("handles JOB_FINISHED with outcome stopped without incrementing counts or applying cooldown", () => {
    const { snapshot: s0 } = startActiveRunner({ cooldownMs: 15_000 });
    const [busy] = transition(workerRunnerMachine, s0, {
      type: "JOB_STARTED",
      key: "a",
      job: makeActiveJob("a"),
    });
    const [idle, effects] = transition(workerRunnerMachine, busy, {
      type: "JOB_FINISHED",
      key: "a",
      outcome: "stopped",
      nowMs: 5_000,
    });
    expect(idle.value).toEqual({ active: "idle" });
    expect(idle.context.activeJobs).toEqual({});
    expect(idle.context.completedCount).toBe(0);
    expect(idle.context.failedCount).toBe(0);
    expect(idle.context.cooldownUntil).toEqual({});
    expect(emittedEvents<WorkerRunnerEmittedEvent>(effects)).toEqual([
      { type: "SEND_STATUS", status: "idle" },
      { type: "REQUEST_DRAIN" },
    ]);
  });
});
