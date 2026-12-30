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
      "awaiting_human_approval",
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
    ]);
    expect(inReview?.details[0]?.meta).toEqual(["abcdef123", "anthropic/claude-sonnet"]);
    expect(inReview?.details[1]?.meta).toEqual(["src/domain/trajectory.ts:42", "no-any"]);

    const awaitingHumanApproval = result.visits[8];
    expect(awaitingHumanApproval?.details.map((d) => `${d.kind}:${d.id}`)).toEqual([
      "approval_gate:gate-1:requested",
    ]);

    const done = result.visits[9];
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

  it("renders fallback details when linked records are missing", () => {
    const result = buildWorkItemTrajectory({
      workItem: makeWorkItem({
        status: "in_review",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T01:00:00.000Z",
      }),
      events: [
        makeEvent(1, "work_item_created", "2026-01-01T00:00:00.000Z", { status: "in_review" }),
        makeEvent(2, "checkpoint_saved", "2026-01-01T00:02:00.000Z", {
          checkpointId: "missing-cp",
          fencingToken: 7,
          actorId: "builder-1",
        }),
        makeEvent(3, "review_verdict_recorded", "2026-01-01T00:04:00.000Z", {
          verdictId: "missing-rv-1",
          verdict: "block",
          focus: "security",
          isAdvisory: true,
          reviewedSha: "1122334455667788",
        }),
        makeEvent(4, "review_verdict_recorded", "2026-01-01T00:05:00.000Z", {
          verdictId: "missing-rv-2",
          verdict: "error",
          isAdvisory: false,
        }),
        makeEvent(5, "review_verdict_recorded", "2026-01-01T00:06:00.000Z", {}),
        makeEvent(6, "review_finding_recorded", "2026-01-01T00:08:00.000Z", {
          findingId: "missing-rf-1",
          severity: "warning",
          verdict: "changes_requested",
        }),
        makeEvent(7, "review_finding_recorded", "2026-01-01T00:09:00.000Z", {
          findingId: "missing-rf-2",
          severity: "info",
        }),
        makeEvent(8, "review_finding_recorded", "2026-01-01T00:10:00.000Z", {
          verdict: "approved",
        }),
        makeEvent(9, "review_finding_recorded", "2026-01-01T00:11:00.000Z", {}),
        makeEvent(10, "approval_requested", "2026-01-01T00:12:00.000Z", {
          gateId: "missing-gate-1",
          gateType: "pr_merge",
        }),
        makeEvent(11, "approval_requested", "2026-01-01T00:13:00.000Z", {}),
        makeEvent(12, "approval_decided", "2026-01-01T00:14:00.000Z", {
          gateId: "missing-gate-1",
          decision: "rejected",
        }),
        makeEvent(13, "approval_decided", "2026-01-01T00:15:00.000Z", {}),
        makeEvent(14, "approval_decided", "2026-01-01T00:16:00.000Z", {
          gateId: "missing-gate-2",
          decision: "pending",
        }),
        makeEvent(15, "approval_decided", "2026-01-01T00:17:00.000Z", {
          gateId: "missing-gate-3",
          decision: "approved",
        }),
        makeEvent(16, "review_submitted", "2026-01-01T00:18:00.000Z", {
          gateId: "missing-gate-4",
        }),
        makeEvent(17, "pr_event", "2026-01-01T00:20:00.000Z", {
          action: "merged",
        }),
        makeEvent(18, "pr_event", "2026-01-01T00:21:00.000Z", {
          prNumber: 12,
          action: "checks_failed",
          detail: "lint failed",
        }),
        makeEvent(19, "pr_event", "2026-01-01T00:22:00.000Z", {
          reviewState: "CHANGES_REQUESTED",
        }),
        makeEvent(20, "pr_event", "2026-01-01T00:23:00.000Z", {}),
        makeEvent(21, "external_wait_paused", "2026-01-01T00:24:00.000Z", {}),
        makeEvent(22, "external_wait_resumed", "2026-01-01T00:25:00.000Z", {}),
        makeEvent(23, "lease_expired", "2026-01-01T00:26:00.000Z", {}),
        makeEvent(24, "quarantine_reset", "2026-01-01T00:27:00.000Z", {}),
      ],
      nowMs: Date.parse("2026-01-01T01:00:00.000Z"),
    });

    const details = result.visits.flatMap((v) => v.details);
    const byId = new Map(details.map((d) => [d.id, d]));

    expect(byId.get("missing-cp")?.badge).toBe("token #7");
    expect(byId.get("missing-rv-1")?.title).toBe("Verdict: BLOCK (security)");
    expect(byId.get("missing-rv-1")?.badge).toBe("advisory");
    expect(byId.get("missing-rv-1")?.tone).toBe("approval");
    expect(byId.get("missing-rv-1")?.meta).toEqual(["112233445"]);
    expect(byId.get("missing-rv-2")?.title).toBe("Verdict: ERROR");
    expect(byId.get("missing-rv-2")?.badge).toBe("required");
    expect(byId.get("missing-rv-2")?.tone).toBe("danger");
    expect(byId.get("seq-5")?.title).toBe("Review verdict recorded");
    expect(byId.get("seq-5")?.badge).toBeNull();
    expect(byId.get("seq-5")?.tone).toBe("review");

    expect(byId.get("missing-rf-1")?.title).toBe("WARNING finding (changes requested)");
    expect(byId.get("missing-rf-1")?.tone).toBe("approval");
    expect(byId.get("missing-rf-2")?.title).toBe("INFO finding");
    expect(byId.get("missing-rf-2")?.tone).toBe("review");
    expect(byId.get("seq-8")?.title).toBe("Review finding (approved)");
    expect(byId.get("seq-9")?.title).toBe("Review finding recorded");

    expect(byId.get("missing-gate-1:requested")?.title).toBe("pr_merge gate (requested)");
    expect(byId.get("seq-11:requested")?.title).toBe("approval gate (requested)");
    expect(byId.get("missing-gate-1:decided")?.badge).toBe("rejected");
    expect(byId.get("missing-gate-1:decided")?.tone).toBe("danger");
    expect(byId.get("seq-13:decided")?.badge).toBe("decided");
    expect(byId.get("seq-13:decided")?.tone).toBe("approval");
    expect(byId.get("missing-gate-2:decided")?.tone).toBe("approval");
    expect(byId.get("missing-gate-3:decided")?.tone).toBe("done");

    expect(byId.get("17")?.title).toBe("PR merged");
    expect(byId.get("17")?.tone).toBe("done");
    expect(byId.get("18")?.title).toBe("PR #12 checks_failed");
    expect(byId.get("18")?.tone).toBe("danger");
    expect(byId.get("19")?.title).toBe("PR CHANGES_REQUESTED");
    expect(byId.get("19")?.tone).toBe("approval");
    expect(byId.get("20")?.title).toBe("PR updated");
    expect(byId.get("20")?.tone).toBe("neutral");

    expect(byId.get("21:paused")?.title).toBe("Paused for external wait");
    expect(byId.get("21:paused")?.subtitle).toBeNull();
    expect(byId.get("22:resumed")?.title).toBe("Resumed from external wait");
    expect(byId.get("22:resumed")?.subtitle).toBeNull();
    expect(byId.get("23")?.title).toBe("Lease expired");
    expect(byId.get("23")?.subtitle).toBeNull();
    expect(byId.get("23")?.tone).toBe("approval");
    expect(byId.get("24")?.title).toBe("Quarantine reset");
  });

  it("handles non-object event payloads gracefully", () => {
    const result = buildWorkItemTrajectory({
      workItem: makeWorkItem({
        status: "ready",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:10:00.000Z",
      }),
      events: [
        makeEvent(1, "work_item_created", "2026-01-01T00:00:00.000Z", JSON.parse("null")),
        makeEvent(2, "checkpoint_saved", "2026-01-01T00:02:00.000Z", JSON.parse('["bad"]')),
        makeEvent(3, "pr_event", "2026-01-01T00:04:00.000Z", JSON.parse('"oops"')),
      ],
      nowMs: Date.parse("2026-01-01T00:10:00.000Z"),
    });

    expect(result.stepCount).toBe(1);
    expect(result.visits[0]?.eventCount).toBe(3);
    expect(result.visits[0]?.details.map((d) => `${d.kind}:${d.title}`)).toEqual([
      "checkpoint:Checkpoint saved",
      "pr_event:PR updated",
    ]);
  });

  it("formats helper edge cases for truncation, costs, singular files, metadata, and invalid timestamps", () => {
    const longText = `${"a".repeat(220)} end`;
    const result = buildWorkItemTrajectory({
      workItem: makeWorkItem({
        status: "in_review",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T01:00:00.000Z",
      }),
      events: [
        makeEvent(1, "work_item_created", "2026-01-01T00:00:00.000Z", { status: "in_review" }),
        makeEvent(2, "review_submitted", "2026-01-01T00:05:00.000Z", {
          gateId: "gate-matched",
        }),
      ],
      checkpoints: [
        makeCheckpoint({
          id: "cp-single",
          summary: "   ",
          gitBranch: "",
          gitHeadSha: "   ",
          nextStep: longText,
          turnsUsedDelta: 0,
          costUsdDelta: 0.0045,
          filesTouched: ["src/only.ts"],
          createdAt: "not-a-timestamp",
        }),
        makeCheckpoint({
          id: "cp-empty",
          summary: "",
          gitBranch: null,
          gitHeadSha: null,
          nextStep: "",
          turnsUsedDelta: 0,
          costUsdDelta: 0,
          filesTouched: [],
          createdAt: "2026-01-01T00:10:00.000Z",
        }),
      ],
      reviewVerdicts: [
        makeVerdict({
          id: "rv-provider",
          reviewedSha: "   ",
          provider: "openai",
          model: "  ",
          summary: "",
          errorMessage: "Timed out",
          isAdvisory: true,
          verdict: "error",
        }),
        makeVerdict({
          id: "rv-model",
          reviewedSha: "abcdef1234567890",
          provider: null,
          model: "o3",
          summary: longText,
          verdict: "block",
        }),
      ],
      reviewFindings: [
        makeFinding({
          id: "rf-minimal",
          filePath: "src/x.ts",
          lineNumber: null,
          ruleName: "  ",
          body: "   ",
          severity: "critical",
        }),
        makeFinding({
          id: "rf-no-file",
          filePath: null,
          lineNumber: 10,
          ruleName: null,
          body: "Info note",
          severity: "warning",
        }),
      ],
      approvalGates: [
        makeGate({
          id: "gate-matched",
          reason: "  ",
          decisionNote: "Fallback note",
          decidedBy: null,
          requestedBy: "builder-2",
          status: "pending",
          decidedAt: null,
        }),
      ],
      nowMs: Date.parse("2026-01-01T01:00:00.000Z"),
    });

    const details = result.visits[0]?.details ?? [];
    const byId = new Map(details.map((d) => [d.id, d]));

    const cpSingle = byId.get("cp-single");
    expect(cpSingle?.title).toBe("Checkpoint saved");
    expect(cpSingle?.subtitle).toMatch(/^Next: a+…$/);
    expect(cpSingle?.subtitle?.length).toBeLessThanOrEqual("Next: ".length + 200);
    expect(cpSingle?.meta).toEqual(["+$0.0045", "1 file"]);

    expect(byId.get("cp-empty")?.meta).toEqual([]);
    expect(byId.get("cp-empty")?.subtitle).toBeNull();

    expect(byId.get("rv-provider")?.meta).toEqual(["openai"]);
    expect(byId.get("rv-provider")?.subtitle).toBe("Timed out");
    expect(byId.get("rv-provider")?.badge).toBe("advisory");
    expect(byId.get("rv-model")?.meta).toEqual(["abcdef123", "o3"]);
    expect(byId.get("rv-model")?.subtitle?.length).toBe(200);

    expect(byId.get("rf-minimal")?.meta).toEqual(["src/x.ts"]);
    expect(byId.get("rf-minimal")?.subtitle).toBeNull();
    expect(byId.get("rf-minimal")?.tone).toBe("danger");
    expect(byId.get("rf-no-file")?.meta).toEqual([]);

    const gateMatched = byId.get("gate-matched:requested");
    expect(gateMatched?.subtitle).toBe("Fallback note");
    expect(gateMatched?.actorId).toBe("builder-2");
    expect(gateMatched?.badge).toBe("pending");
  });

  it("handles findFirstKnownStatus fallbacks, externalWait dedup, activeLeaseActorId guards, and same-seq tie-breaking", () => {
    const fromStatusSeed = buildWorkItemTrajectory({
      workItem: makeWorkItem({
        status: "done",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:30:00.000Z",
        activeLeaseActorId: "should-not-attach",
      }),
      events: [
        makeEvent(1, "worker_event", "2026-01-01T00:00:00.000Z", {}),
        makeEvent(2, "pr_event", "2026-01-01T00:01:00.000Z", { prNumber: 5, action: "opened" }),
        makeEvent(3, "work_item_transitioned", "2026-01-01T00:05:00.000Z", {
          fromStatus: "specifying",
          toStatus: "done",
        }),
      ],
    });
    expect(fromStatusSeed.isPartialHistory).toBe(true);
    expect(fromStatusSeed.visits.map((v) => v.status)).toEqual(["specifying", "done"]);
    expect(fromStatusSeed.visits[1]?.actors).toEqual([]);

    const targetStatusSeed = buildWorkItemTrajectory({
      workItem: makeWorkItem({
        status: "in_review",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:30:00.000Z",
        activeLeaseActorId: "should-not-attach",
      }),
      events: [
        makeEvent(1, "checkpoint_saved", "2026-01-01T00:02:00.000Z", { checkpointId: "cp-late" }),
        makeEvent(1, "checkpoint_saved", "2026-01-01T00:01:00.000Z", { checkpointId: "cp-early" }),
        makeEvent(2, "work_item_updated", "2026-01-01T00:05:00.000Z", { status: "in_review" }),
      ],
      nowMs: Date.parse("2026-01-01T01:00:00.000Z"),
    });
    expect(targetStatusSeed.visits.map((v) => v.status)).toEqual(["in_review"]);
    expect(targetStatusSeed.visits[0]?.details.map((d) => d.id)).toEqual(["cp-early", "cp-late"]);
    expect(targetStatusSeed.visits[0]?.actors).toEqual([]);

    const workItemFallbackSeed = buildWorkItemTrajectory({
      workItem: makeWorkItem({
        status: "awaiting_external",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:30:00.000Z",
        externalWait: {
          externalRef: "deploy-1",
          checkCommand: "   ",
          remainingWork: "wait",
          gitHeadSha: null,
          pausedAt: "2026-01-01T00:10:00.000Z",
          actorId: "builder-1",
        },
      }),
      events: [makeEvent(1, "pr_event", "2026-01-01T00:01:00.000Z", { action: "opened" })],
      nowMs: Date.parse("2026-01-01T01:00:00.000Z"),
    });
    expect(workItemFallbackSeed.visits[0]?.status).toBe("awaiting_external");
    const extDetail = workItemFallbackSeed.visits[0]?.details.find(
      (d) => d.kind === "external_wait"
    );
    expect(extDetail?.subtitle).toBeNull();

    const dedupedExternalWait = buildWorkItemTrajectory({
      workItem: makeWorkItem({
        status: "awaiting_external",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:30:00.000Z",
        externalWait: {
          externalRef: "deploy-1",
          checkCommand: "curl /health",
          remainingWork: "wait",
          gitHeadSha: null,
          pausedAt: "2026-01-01T00:10:00.000Z",
          actorId: "builder-1",
        },
      }),
      events: [
        makeEvent(1, "external_wait_paused", "2026-01-01T00:05:00.000Z", {
          actorId: "builder-1",
          externalRef: "deploy-1",
        }),
      ],
      nowMs: Date.parse("2026-01-01T01:00:00.000Z"),
    });
    expect(
      dedupedExternalWait.visits[0]?.details.filter((d) => d.kind === "external_wait")
    ).toHaveLength(1);

    const existingActorNotOverwritten = buildWorkItemTrajectory({
      workItem: makeWorkItem({
        status: "in_progress",
        createdAt: "2026-01-01T00:00:00.000Z",
        activeLeaseActorId: "other-builder",
      }),
      events: [
        makeEvent(1, "work_item_updated", "2026-01-01T00:01:00.000Z", {
          status: "in_progress",
          actorId: "original-builder",
        }),
      ],
      nowMs: Date.parse("2026-01-01T01:00:00.000Z"),
    });
    expect(existingActorNotOverwritten.visits[0]?.actors).toEqual(["original-builder"]);
  });

  it("records a single clean transition when work_item_transitioned precedes work_item_updated", () => {
    const result = buildWorkItemTrajectory({
      workItem: makeWorkItem({
        status: "backlog",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:05:00.000Z",
      }),
      events: [
        makeEvent(1, "work_item_created", "2026-01-01T00:00:00.000Z", { status: "ready" }),
        makeEvent(2, "work_item_transitioned", "2026-01-01T00:05:00.000Z", {
          fromStatus: "ready",
          toStatus: "backlog",
          reason: "work_item_updated",
        }),
        makeEvent(3, "work_item_updated", "2026-01-01T00:05:00.000Z", { status: "backlog" }),
      ],
      nowMs: Date.parse("2026-01-01T00:10:00.000Z"),
    });

    expect(result.isPartialHistory).toBe(false);
    expect(result.visits.map((v) => v.status)).toEqual(["ready", "backlog"]);
    expect(result.visits[1]?.triggerLabel).toBe("Transitioned");
    expect(result.visits[1]?.reason).toBe("work_item_updated");
    expect(result.visits[1]?.eventCount).toBe(2);
  });

  it("groups approval_requested with a preceding awaiting_human_approval review_submitted", () => {
    const result = buildWorkItemTrajectory({
      workItem: makeWorkItem({
        status: "awaiting_human_approval",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:10:00.000Z",
      }),
      events: [
        makeEvent(1, "work_item_created", "2026-01-01T00:00:00.000Z", { status: "in_progress" }),
        makeEvent(2, "review_submitted", "2026-01-01T00:05:00.000Z", {
          status: "awaiting_human_approval",
          actorId: "builder-1",
        }),
        makeEvent(3, "approval_requested", "2026-01-01T00:05:00.000Z", {
          gateId: "gate-1",
          gateType: "trust_boundary",
          actorId: "builder-1",
        }),
      ],
      nowMs: Date.parse("2026-01-01T00:10:00.000Z"),
    });

    expect(result.visits.map((v) => v.status)).toEqual(["in_progress", "awaiting_human_approval"]);
    expect(result.visits[1]?.eventCount).toBe(2);
    expect(result.visits[1]?.details.map((d) => d.id)).toEqual(["gate-1:requested"]);
  });
});
