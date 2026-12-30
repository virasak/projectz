import { describe, expect, it } from "vitest";
import { ALL_WORK_ITEM_STATUSES } from "../../../../src/domain/state-machine";
import type {
  ApprovalGateRecord,
  ReviewFinding,
  ReviewVerdictRecord,
  WorkItemDetail,
} from "../../api";
import {
  buildDetailTabItems,
  formatCiStatusPill,
  getDetailTabBadgeCounts,
  groupReviewFindings,
  isWorkItemStatus,
} from "./helpers";

function makeVerdict(id: string): ReviewVerdictRecord {
  return {
    id,
    workItemId: "wi-1",
    actorId: "reviewer-1",
    focus: "correctness",
    isAdvisory: false,
    verdict: "pass",
    reviewedSha: "abcdef123456",
    baseSha: "000000123456",
    frozenDefaultSha: null,
    provider: "anthropic",
    model: "claude-sonnet",
    summary: "Looks good",
    errorMessage: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

function makeFinding(
  id: string,
  verdictId: string | null | undefined,
  body: string
): ReviewFinding {
  return {
    id,
    workItemId: "wi-1",
    actorId: "reviewer-1",
    verdict: "changes_requested",
    verdictId,
    ruleName: null,
    filePath: "src/index.ts",
    lineNumber: 12,
    severity: "warning",
    body,
    isResolved: false,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

function makeDetail(
  reviewVerdicts: ReviewVerdictRecord[],
  reviewFindings: ReviewFinding[]
): WorkItemDetail {
  return { reviewVerdicts, reviewFindings } as WorkItemDetail;
}

describe("isWorkItemStatus", () => {
  it("returns true for every valid work item status", () => {
    for (const status of ALL_WORK_ITEM_STATUSES) {
      expect(isWorkItemStatus(status)).toBe(true);
    }
  });

  it("returns false for invalid status strings", () => {
    expect(isWorkItemStatus("")).toBe(false);
    expect(isWorkItemStatus("unknown")).toBe(false);
    expect(isWorkItemStatus("DONE")).toBe(false);
    expect(isWorkItemStatus("ready ")).toBe(false);
    expect(isWorkItemStatus("archived")).toBe(false);
  });
});

describe("formatCiStatusPill", () => {
  it("labels pending as CI: Checking with the in-progress tone", () => {
    expect(formatCiStatusPill("pending")).toEqual({
      label: "CI: Checking",
      statusKey: "in_progress",
    });
  });

  it("keeps success and failure labels and tones", () => {
    expect(formatCiStatusPill("success")).toEqual({
      label: "CI: success",
      statusKey: "done",
    });
    expect(formatCiStatusPill("failure")).toEqual({
      label: "CI: failure",
      statusKey: "quarantined",
    });
  });
});

describe("groupReviewFindings", () => {
  it("returns empty map and array for empty inputs", () => {
    const result = groupReviewFindings(makeDetail([], []));
    expect(result.findingsByVerdictId.size).toBe(0);
    expect(result.ungroupedFindings).toEqual([]);
  });

  it("groups findings matched to known verdicts in order", () => {
    const v1 = makeVerdict("v-1");
    const v2 = makeVerdict("v-2");
    const f1 = makeFinding("f-1", "v-1", "First issue");
    const f2 = makeFinding("f-2", "v-2", "Second issue");
    const f3 = makeFinding("f-3", "v-1", "Third issue");

    const result = groupReviewFindings(makeDetail([v1, v2], [f1, f2, f3]));

    expect(result.findingsByVerdictId.get("v-1")).toEqual([f1, f3]);
    expect(result.findingsByVerdictId.get("v-2")).toEqual([f2]);
    expect(result.ungroupedFindings).toEqual([]);
  });

  it("places findings with null or undefined verdictId into ungroupedFindings", () => {
    const v1 = makeVerdict("v-1");
    const fGrouped = makeFinding("f-1", "v-1", "Matched");
    const fNull = makeFinding("f-2", null, "Null verdictId");
    const fUndefined = makeFinding("f-3", undefined, "Missing verdictId");

    const result = groupReviewFindings(makeDetail([v1], [fGrouped, fNull, fUndefined]));

    expect(result.findingsByVerdictId.get("v-1")).toEqual([fGrouped]);
    expect(result.ungroupedFindings).toEqual([fNull, fUndefined]);
  });

  it("places findings referencing an unknown verdictId into ungroupedFindings", () => {
    const v1 = makeVerdict("v-1");
    const fUnknown = makeFinding("f-1", "v-does-not-exist", "Orphan finding");
    const fNoVerdicts = makeFinding("f-2", "v-999", "No verdicts present");

    const resultWithVerdict = groupReviewFindings(makeDetail([v1], [fUnknown]));
    expect(resultWithVerdict.findingsByVerdictId.size).toBe(0);
    expect(resultWithVerdict.ungroupedFindings).toEqual([fUnknown]);

    const resultNoVerdicts = groupReviewFindings(makeDetail([], [fNoVerdicts]));
    expect(resultNoVerdicts.findingsByVerdictId.size).toBe(0);
    expect(resultNoVerdicts.ungroupedFindings).toEqual([fNoVerdicts]);
  });
});

function makeGate(id: string, status: ApprovalGateRecord["status"]): ApprovalGateRecord {
  return {
    id,
    workItemId: "wi-1",
    gateType: "trust_boundary",
    reason: "Needs human review",
    requestedBy: "builder-1",
    status,
    decidedBy: status === "pending" ? null : "human-1",
    decisionNote: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    decidedAt: status === "pending" ? null : "2026-01-01T01:00:00.000Z",
  };
}

function makeTabDetail(overrides: Partial<WorkItemDetail> = {}): WorkItemDetail {
  return {
    pullRequests: [],
    reviewVerdicts: [],
    reviewFindings: [],
    media: [],
    checkpoints: [],
    approvalGates: [],
    events: [],
    roleMessages: [],
    ...overrides,
  } as WorkItemDetail;
}

describe("getDetailTabBadgeCounts", () => {
  it("returns zero counts for an empty detail in both drawer and page modes", () => {
    const empty = makeTabDetail();
    expect(getDetailTabBadgeCounts(empty, { mode: "drawer" })).toEqual({
      reviews: 0,
      media: 0,
      activity: 0,
    });
    expect(getDetailTabBadgeCounts(empty, { mode: "page", hasVerificationSection: false })).toEqual(
      {
        reviews: 0,
        media: 0,
        activity: 0,
      }
    );
  });

  it("counts ungrouped findings only, excludes grouped findings, and respects page verification section", () => {
    const detail = makeTabDetail({
      pullRequests: [{ id: "pr-1" } as WorkItemDetail["pullRequests"][number]],
      reviewVerdicts: [makeVerdict("v-1")],
      reviewFindings: [
        makeFinding("f-grouped", "v-1", "Nested under verdict"),
        makeFinding("f-ungrouped-null", null, "Top-level"),
        makeFinding("f-ungrouped-orphan", "v-missing", "Orphan"),
      ],
      media: [
        { id: "m-1" } as WorkItemDetail["media"][number],
        { id: "m-2" } as WorkItemDetail["media"][number],
      ],
      checkpoints: [{ id: "cp-1" } as WorkItemDetail["checkpoints"][number]],
      approvalGates: [
        makeGate("g-pending", "pending"),
        makeGate("g-approved", "approved"),
        makeGate("g-rejected", "rejected"),
      ],
      events: [
        { seq: 1 } as WorkItemDetail["events"][number],
        { seq: 2 } as WorkItemDetail["events"][number],
      ],
      roleMessages: [{ id: "rm-1" } as WorkItemDetail["roleMessages"][number]],
    });

    expect(getDetailTabBadgeCounts(detail, { mode: "drawer", hasVerificationSection: true })).toEqual(
      {
        reviews: 4,
        media: 2,
        activity: 1,
      }
    );

    expect(
      getDetailTabBadgeCounts(detail, { mode: "page", hasVerificationSection: false })
    ).toEqual({
      reviews: 4,
      media: 2,
      activity: 6,
    });

    expect(getDetailTabBadgeCounts(detail, { mode: "page", hasVerificationSection: true })).toEqual(
      {
        reviews: 5,
        media: 2,
        activity: 6,
      }
    );
  });
});

describe("buildDetailTabItems", () => {
  it("builds the 5 detail tabs in order with neutral badges on reviews, media, and activity", () => {
    const items = buildDetailTabItems({ reviews: 3, media: 1, activity: 7 });
    expect(items).toEqual([
      { value: "overview", label: "Overview" },
      { value: "reviews", label: "Reviews", badgeCount: 3, badgeTone: "neutral" },
      { value: "media", label: "Media", badgeCount: 1, badgeTone: "neutral" },
      { value: "activity", label: "Activity", badgeCount: 7, badgeTone: "neutral" },
      { value: "state", label: "State" },
    ]);
  });
});
