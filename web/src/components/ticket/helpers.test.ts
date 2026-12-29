import { describe, expect, it } from "vitest";
import { ALL_WORK_ITEM_STATUSES } from "../../../../src/domain/state-machine";
import type { ReviewFinding, ReviewVerdictRecord, WorkItemDetail } from "../../api";
import { groupReviewFindings, isWorkItemStatus } from "./helpers";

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
