import { describe, expect, it } from "vitest";
import {
  TRAJECTORY_EVENT_TYPES,
  buildWorkItemTrajectory,
  formatDurationMs,
} from "../src/domain/trajectory";
import type {
  AgentCheckpoint,
  ApprovalGateRecord,
  ProjectEventRecord,
  ReviewFinding,
  ReviewVerdictRecord,
  WorkItemStatus,
} from "../src/domain/types";

function makeWorkItem(overrides?: {
  status?: WorkItemStatus;
  createdAt?: string;
  updatedAt?: string;
  activeLeaseActorId?: string | null;
  externalWait?: {
    externalRef: string;
    checkCommand: string;
    remainingWork: string;
    gitHeadSha: string | null;
    pausedAt: string;
    actorId: string;
  } | null;
}) {
  return {
    id: "wi-1",
    status: overrides?.status ?? "ready",
    createdAt: overrides?.createdAt ?? "2026-01-01T00:00:00.000Z",
    updatedAt: overrides?.updatedAt ?? "2026-01-01T01:00:00.000Z",
    externalWait: overrides?.externalWait ?? null,
    activeLeaseActorId: overrides?.activeLeaseActorId ?? null,
  };
}

function makeEvent(
  seq: number,
  eventType: string,
  createdAt: string,
  payload: Record<string, unknown> = {}
): ProjectEventRecord {
  return {
    projectId: "proj-1",
    seq,
    lane: null,
    source: "worker",
    workItemId: "wi-1",
    eventType,
    eventLine: `${eventType} #${seq}`,
    payload,
    createdAt,
  };
}

function makeCheckpoint(overrides?: Partial<AgentCheckpoint>): AgentCheckpoint {
  return {
    id: "cp-1",
    workItemId: "wi-1",
    fencingToken: 1,
    actorId: "builder-1",
    summary: "Implemented parser",
    decisions: ["Use Zod"],
    filesTouched: ["src/a.ts", "src/b.ts"],
    gitBranch: "feat/projz-63",
    gitHeadSha: "abcdef1234567890",
    nextStep: "Write tests",
    turnsUsedDelta: 4,
    costUsdDelta: 0.12,
    artifactR2Key: null,
    createdAt: "2026-01-01T00:15:00.000Z",
    ...overrides,
  };
}

function makeVerdict(overrides?: Partial<ReviewVerdictRecord>): ReviewVerdictRecord {
  return {
    id: "rv-1",
    workItemId: "wi-1",
    actorId: "reviewer-1",
    focus: "correctness",
    isAdvisory: false,
    verdict: "pass",
    reviewedSha: "abcdef1234567890",
    baseSha: "0000000000000000",
    frozenDefaultSha: null,
    provider: "anthropic",
    model: "claude-sonnet",
    summary: "Looks solid",
    errorMessage: null,
    createdAt: "2026-01-01T00:35:00.000Z",
    ...overrides,
  };
}

function makeFinding(overrides?: Partial<ReviewFinding>): ReviewFinding {
  return {
    id: "rf-1",
    workItemId: "wi-1",
    actorId: "reviewer-1",
    verdict: "changes_requested",
    verdictId: null,
    ruleName: "no-any",
    filePath: "src/domain/trajectory.ts",
    lineNumber: 42,
    severity: "error",
    body: "Avoid unsafe casts here",
    isResolved: false,
    createdAt: "2026-01-01T00:40:00.000Z",
    ...overrides,
  };
}

function makeGate(overrides?: Partial<ApprovalGateRecord>): ApprovalGateRecord {
  return {
    id: "gate-1",
    workItemId: "wi-1",
    gateType: "trust_boundary",
    reason: "Touches auth code",
    requestedBy: "builder-1",
    status: "approved",
    decidedBy: "human-1",
    decisionNote: "LGTM",
    createdAt: "2026-01-01T00:45:00.000Z",
    decidedAt: "2026-01-01T00:50:00.000Z",
    ...overrides,
  };
}

describe("formatDurationMs", () => {
  it("formats edge cases and all time buckets", () => {
    expect(formatDurationMs(0)).toBe("0s");
    expect(formatDurationMs(-5000)).toBe("0s");
    expect(formatDurationMs(Number.NaN)).toBe("0s");
    expect(formatDurationMs(Number.POSITIVE_INFINITY)).toBe("0s");
    expect(formatDurationMs(1)).toBe("< 1s");
    expect(formatDurationMs(999)).toBe("< 1s");
    expect(formatDurationMs(1_000)).toBe("1s");
    expect(formatDurationMs(45_900)).toBe("45s");
    expect(formatDurationMs(60_000)).toBe("1m");
    expect(formatDurationMs(125_000)).toBe("2m 5s");
    expect(formatDurationMs(3_600_000)).toBe("1h");
    expect(formatDurationMs(5_400_000)).toBe("1h 30m");
    expect(formatDurationMs(86_400_000)).toBe("1d");
    expect(formatDurationMs(97_200_000)).toBe("1d 3h");
  });
});

describe("buildWorkItemTrajectory", () => {
  it("exports the 15 lifecycle event types", () => {
    expect(TRAJECTORY_EVENT_TYPES).toHaveLength(15);
    expect(TRAJECTORY_EVENT_TYPES).toEqual([
      "work_item_created",
      "work_item_transitioned",
      "work_item_updated",
      "lease_claimed",
      "lease_expired",
      "checkpoint_saved",
      "review_submitted",
      "review_verdict_recorded",
      "review_finding_recorded",
      "external_wait_paused",
      "external_wait_resumed",
      "approval_requested",
      "approval_decided",
      "quarantine_reset",
      "pr_event",
    ]);
  });

  it("reconciles an empty event list into a single partial start+current visit", () => {
    const nowMs = Date.parse("2026-01-01T02:00:00.000Z");
    const result = buildWorkItemTrajectory({
      workItem: makeWorkItem({
        status: "in_progress",
        createdAt: "2026-01-01T00:00:00.000Z",
        activeLeaseActorId: "builder-9",
      }),
      events: [],
      nowMs,
    });

    expect(result.isPartialHistory).toBe(true);
    expect(result.stepCount).toBe(1);
    expect(result.isTerminal).toBe(false);
    expect(result.endedAt).toBeNull();
    expect(result.totalDurationMs).toBe(2 * 3_600_000);
    expect(result.totalDurationLabel).toBe("2h");
    expect(result.hasReworkLoop).toBe(false);
    expect(result.reentryCount).toBe(0);

    const visit = result.visits[0];
    expect(visit).toBeDefined();
    expect(visit?.status).toBe("in_progress");
    expect(visit?.isStart).toBe(true);
    expect(visit?.isCurrent).toBe(true);
    expect(visit?.hasInferredEntry).toBe(true);
    expect(visit?.actors).toEqual(["builder-9"]);
    expect(visit?.durationMs).toBe(2 * 3_600_000);
    expect(visit?.durationLabel).toBe("2h");
  });

  it("reconciles missing work_item_created, fromStatus mismatch, and missing final transition", () => {
    const nowMs = Date.parse("2026-01-01T03:00:00.000Z");
    const result = buildWorkItemTrajectory({
      workItem: makeWorkItem({
        status: "done",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T02:00:00.000Z",
      }),
      events: [
        makeEvent(10, "work_item_transitioned", "2026-01-01T00:30:00.000Z", {
          fromStatus: "ready",
          toStatus: "in_progress",
          reason: "started",
        }),
        makeEvent(20, "work_item_transitioned", "2026-01-01T01:00:00.000Z", {
          fromStatus: "blocked",
          toStatus: "in_review",
          reason: "submitted",
        }),
      ],
      nowMs,
    });

    expect(result.isPartialHistory).toBe(true);
    expect(result.isTerminal).toBe(true);
    expect(result.endedAt).toBe("2026-01-01T02:00:00.000Z");
    expect(result.totalDurationMs).toBe(2 * 3_600_000);
    expect(result.visits.map((v) => v.status)).toEqual([
      "ready",
      "in_progress",
      "blocked",
      "in_review",
      "done",
    ]);
    expect(result.visits[0]?.hasInferredEntry).toBe(true);
    expect(result.visits[0]?.enteredAt).toBe("2026-01-01T00:00:00.000Z");
    expect(result.visits[1]?.hasInferredEntry).toBe(false);
    expect(result.visits[2]?.hasInferredEntry).toBe(true);
    expect(result.visits[3]?.hasInferredEntry).toBe(false);
    expect(result.visits[4]?.hasInferredEntry).toBe(true);
    expect(result.visits[4]?.durationMs).toBeNull();
    expect(result.visits[4]?.durationLabel).toBe("Terminal");
  });

  it("reconstructs a legacy event stream without work_item_transitioned and links rich details", () => {
    const checkpoint = makeCheckpoint();
    const verdict = makeVerdict();
    const gate = makeGate();
    const finding = makeFinding();

    const result = buildWorkItemTrajectory({
      workItem: makeWorkItem({
        status: "done",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T01:00:00.000Z",
      }),
      events: [
        makeEvent(1, "work_item_created", "2026-01-01T00:00:00.000Z", { status: "ready" }),
        makeEvent(2, "lease_claimed", "2026-01-01T00:05:00.000Z", {
          actorId: "builder-1",
          fencingToken: 1,
        }),
        makeEvent(3, "checkpoint_saved", "2026-01-01T00:15:00.000Z", {
          status: "in_progress",
          actorId: "builder-1",
          checkpointId: "cp-1",
          fencingToken: 1,
        }),
        makeEvent(4, "external_wait_paused", "2026-01-01T00:20:00.000Z", {
          actorId: "builder-1",
          externalRef: "ci-run-42",
          checkCommand: "gh run view 42",
        }),
        makeEvent(5, "external_wait_resumed", "2026-01-01T00:25:00.000Z", {
          actorId: "system",
          externalRef: "ci-run-42",
          outcome: "passed",
        }),
        makeEvent(6, "lease_expired", "2026-01-01T00:28:00.000Z", {
          toStatus: "quarantined",
          attemptsUsed: 3,
          fencingToken: 1,
        }),
        makeEvent(7, "quarantine_reset", "2026-01-01T00:30:00.000Z", {
          actorId: "human-1",
        }),
        makeEvent(8, "review_submitted", "2026-01-01T00:32:00.000Z", {
          status: "in_review",
        }),
        makeEvent(9, "review_verdict_recorded", "2026-01-01T00:35:00.000Z", {
          status: "in_review",
          actorId: "reviewer-1",
          verdictId: "rv-1",
        }),
        makeEvent(10, "review_finding_recorded", "2026-01-01T00:40:00.000Z", {
          status: "in_review",
          findingId: "rf-1",
        }),
        makeEvent(11, "pr_event", "2026-01-01T00:42:00.000Z", {
          prNumber: 77,
          action: "checks_success",
          headSha: "abcdef1234567890",
          authorLogin: "bot",
          detail: "All checks green",
        }),
        makeEvent(12, "approval_requested", "2026-01-01T00:45:00.000Z", {
          gateId: "gate-1",
          gateType: "trust_boundary",
        }),
        makeEvent(13, "approval_decided", "2026-01-01T00:50:00.000Z", {
          gateId: "gate-1",
          decision: "approved",
          status: "done",
        }),
      ],
      checkpoints: [checkpoint],
      reviewVerdicts: [verdict],
      reviewFindings: [finding],
      approvalGates: [gate],
      nowMs: Date.parse("2026-01-01T02:00:00.000Z"),
    });

    expect(result.isPartialHistory).toBe(false);
    expect(result.visits.map((v) => v.status)).toEqual([
      "ready",
      "leased",
      "in_progress",
      "awaiting_external",
      "ready",
      "quarantined",
      "ready",
      "in_review",
      "done",
    ]);

    const inProgress = result.visits[2];
    expect(inProgress?.details).toHaveLength(1);
    expect(inProgress?.details[0]?.title).toBe("Implemented parser");
    expect(inProgress?.details[0]?.subtitle).toBe("Next: Write tests");
    expect(inProgress?.details[0]?.badge).toBe("token #1");
    expect(inProgress?.details[0]?.meta).toEqual([
      "feat/projz-63",
      "abcdef123",
      "+4 turns",
      "+$0.12",
      "2 files",
    ]);

    const quarantined = result.visits[5];
    expect(quarantined?.details[0]?.kind).toBe("lease_expiry");
    expect(quarantined?.details[0]?.tone).toBe("danger");

    const resetReady = result.visits[6];
    expect(resetReady?.details[0]?.kind).toBe("quarantine_reset");
    expect(resetReady?.details[0]?.title).toBe("Quarantine reset by human-1");

    const inReview = result.visits[7];
    expect(inReview?.details.map((d) => `${d.kind}:${d.id}`)).toEqual([
      "review_verdict:rv-1",
      "review_finding:rf-1",
      "pr_event:11",
      "approval_gate:gate-1:requested",
    ]);
    expect(inReview?.details[0]?.meta).toEqual(["abcdef123", "anthropic/claude-sonnet"]);
    expect(inReview?.details[1]?.meta).toEqual(["src/domain/trajectory.ts:42", "no-any"]);

    const done = result.visits[8];
    expect(done?.details.map((d) => `${d.kind}:${d.id}`)).toEqual([
      "approval_gate:gate-1:decided",
    ]);
    expect(done?.details[0]?.badge).toBe("approved");
  });

  it("tracks rework loops with incremented visitNumber and reentryCount", () => {
    const result = buildWorkItemTrajectory({
      workItem: makeWorkItem({
        status: "done",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T01:00:00.000Z",
      }),
      events: [
        makeEvent(1, "work_item_created", "2026-01-01T00:00:00.000Z", { status: "in_review" }),
        makeEvent(2, "work_item_transitioned", "2026-01-01T00:10:00.000Z", {
          fromStatus: "in_review",
          toStatus: "changes_requested",
          reason: "needs tests",
        }),
        makeEvent(3, "lease_claimed", "2026-01-01T00:15:00.000Z", { actorId: "builder-2" }),
        makeEvent(4, "work_item_transitioned", "2026-01-01T00:20:00.000Z", {
          fromStatus: "leased",
          toStatus: "in_progress",
        }),
        makeEvent(5, "work_item_transitioned", "2026-01-01T00:35:00.000Z", {
          fromStatus: "in_progress",
          toStatus: "in_review",
        }),
        makeEvent(6, "work_item_transitioned", "2026-01-01T00:50:00.000Z", {
          fromStatus: "in_review",
          toStatus: "done",
        }),
      ],
    });

    expect(result.hasReworkLoop).toBe(true);
    expect(result.reentryCount).toBe(1);
    expect(result.visits.map((v) => `${v.status}#${v.visitNumber}`)).toEqual([
      "in_review#1",
      "changes_requested#1",
      "leased#1",
      "in_progress#1",
      "in_review#2",
      "done#1",
    ]);
  });

  it("groups consecutive same-state events and metadata-only updates without duplicating details", () => {
    const cp1 = makeCheckpoint({ id: "cp-1", createdAt: "2026-01-01T00:10:00.000Z" });
    const cp2 = makeCheckpoint({
      id: "cp-2",
      summary: "Refined edge cases",
      createdAt: "2026-01-01T00:20:00.000Z",
    });

    const result = buildWorkItemTrajectory({
      workItem: makeWorkItem({
        status: "in_progress",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:25:00.000Z",
      }),
      events: [
        makeEvent(1, "work_item_created", "2026-01-01T00:00:00.000Z", { status: "in_progress" }),
        makeEvent(2, "checkpoint_saved", "2026-01-01T00:10:00.000Z", {
          status: "in_progress",
          actorId: "builder-1",
          checkpointId: "cp-1",
        }),
        makeEvent(3, "checkpoint_saved", "2026-01-01T00:10:00.000Z", {
          status: "in_progress",
          actorId: "builder-1",
          checkpointId: "cp-1",
        }),
        makeEvent(4, "work_item_updated", "2026-01-01T00:15:00.000Z", {
          status: "in_progress",
          actorId: "triage-1",
        }),
        makeEvent(5, "checkpoint_saved", "2026-01-01T00:20:00.000Z", {
          status: "in_progress",
          actorId: "builder-1",
          checkpointId: "cp-2",
        }),
      ],
      checkpoints: [cp1, cp2],
      nowMs: Date.parse("2026-01-01T00:30:00.000Z"),
    });

    expect(result.stepCount).toBe(1);
    const visit = result.visits[0];
    expect(visit?.eventCount).toBe(5);
    expect(visit?.actors).toEqual(["builder-1", "triage-1"]);
    expect(visit?.details.map((d) => d.id)).toEqual(["cp-1", "cp-2"]);
  });

  it("ignores non-trajectory events and handles malformed payloads without throwing", () => {
    const result = buildWorkItemTrajectory({
      workItem: makeWorkItem({
        status: "ready",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:10:00.000Z",
      }),
      events: [
        makeEvent(1, "worker_event", "2026-01-01T00:01:00.000Z", { message: "noise" }),
        makeEvent(2, "lease_renewed", "2026-01-01T00:02:00.000Z", { actorId: "builder-1" }),
        makeEvent(3, "usage_recorded", "2026-01-01T00:03:00.000Z", { turnsUsed: 10 }),
        makeEvent(4, "work_item_created", "2026-01-01T00:00:00.000Z", { status: "bogus_status" }),
        makeEvent(5, "work_item_transitioned", "2026-01-01T00:05:00.000Z", {
          fromStatus: 123,
          toStatus: "invalid",
          reason: 999,
        }),
        makeEvent(6, "lease_expired", "2026-01-01T00:06:00.000Z", {
          toStatus: "ready",
          attemptsUsed: "bad",
          fencingToken: null,
        }),
        makeEvent(7, "checkpoint_saved", "2026-01-01T00:07:00.000Z", {
          checkpointId: 42,
          fencingToken: "bad",
        }),
      ],
      nowMs: Date.parse("2026-01-01T00:10:00.000Z"),
    });

    expect(result.stepCount).toBe(1);
    const visit = result.visits[0];
    expect(visit?.status).toBe("ready");
    expect(visit?.eventCount).toBe(4);
    expect(visit?.details).toHaveLength(2);
    expect(visit?.details[0]?.title).toBe("Lease expired");
    expect(visit?.details[1]?.title).toBe("Checkpoint saved");
  });

  it("attaches unmatched contextual records to their matching time-window visit and falls back to externalWait", () => {
    const result = buildWorkItemTrajectory({
      workItem: makeWorkItem({
        status: "awaiting_external",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:40:00.000Z",
        externalWait: {
          externalRef: "deploy-99",
          checkCommand: "curl /health",
          remainingWork: "verify prod",
          gitHeadSha: "1234567890abcdef",
          pausedAt: "2026-01-01T00:35:00.000Z",
          actorId: "builder-1",
        },
      }),
      events: [
        makeEvent(1, "work_item_created", "2026-01-01T00:00:00.000Z", { status: "in_progress" }),
        makeEvent(2, "work_item_transitioned", "2026-01-01T00:30:00.000Z", {
          fromStatus: "in_progress",
          toStatus: "awaiting_external",
        }),
      ],
      checkpoints: [makeCheckpoint({ id: "orphan-cp", createdAt: "2026-01-01T00:12:00.000Z" })],
      reviewVerdicts: [makeVerdict({ id: "orphan-rv", createdAt: "2026-01-01T00:18:00.000Z" })],
      reviewFindings: [makeFinding({ id: "orphan-rf", createdAt: "2026-01-01T00:31:00.000Z" })],
      approvalGates: [
        makeGate({
          id: "orphan-gate",
          createdAt: "2026-01-01T00:25:00.000Z",
          decidedAt: null,
          status: "pending",
        }),
      ],
      nowMs: Date.parse("2026-01-01T01:00:00.000Z"),
    });

    expect(result.visits[0]?.details.map((d) => `${d.kind}:${d.id}`)).toEqual([
      "checkpoint:orphan-cp",
      "review_verdict:orphan-rv",
      "approval_gate:orphan-gate",
    ]);
    expect(result.visits[1]?.details.map((d) => `${d.kind}:${d.id}`)).toEqual([
      "review_finding:orphan-rf",
      "external_wait:current:wi-1",
    ]);
  });

  it("computes total elapsed duration differently for active vs terminal items", () => {
    const active = buildWorkItemTrajectory({
      workItem: makeWorkItem({
        status: "in_progress",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
      events: [
        makeEvent(1, "work_item_created", "2026-01-01T00:00:00.000Z", { status: "in_progress" }),
      ],
      nowMs: Date.parse("2026-01-01T01:30:00.000Z"),
    });
    expect(active.isTerminal).toBe(false);
    expect(active.endedAt).toBeNull();
    expect(active.totalDurationMs).toBe(90 * 60_000);
    expect(active.totalDurationLabel).toBe("1h 30m");

    const terminal = buildWorkItemTrajectory({
      workItem: makeWorkItem({
        status: "canceled",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
      events: [
        makeEvent(1, "work_item_created", "2026-01-01T00:00:00.000Z", { status: "ready" }),
        makeEvent(2, "work_item_transitioned", "2026-01-01T00:45:00.000Z", {
          fromStatus: "ready",
          toStatus: "canceled",
        }),
      ],
      nowMs: Date.parse("2026-01-02T00:00:00.000Z"),
    });
    expect(terminal.isTerminal).toBe(true);
    expect(terminal.endedAt).toBe("2026-01-01T00:45:00.000Z");
    expect(terminal.totalDurationMs).toBe(45 * 60_000);
    expect(terminal.totalDurationLabel).toBe("45m");
  });
});
