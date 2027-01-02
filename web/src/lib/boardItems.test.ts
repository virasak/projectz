import { describe, expect, it } from "vitest";
import type { WorkItemRecord } from "../api";
import {
  BOARD_ORDER_OPTIONS,
  compareItemKeys,
  comparePriorities,
  compareTimestamps,
  DEFAULT_BOARD_ORDER,
  parseTimestampMs,
  parseWorkItemOrderMode,
  sortBoardListItems,
  sortColumnItems,
  toggleBoardListSort,
} from "./boardItems";

function makeItem(overrides: Partial<WorkItemRecord> = {}): WorkItemRecord {
  const base: WorkItemRecord = {
    id: "wi-1",
    projectId: "proj-1",
    itemKey: "CORE-1",
    type: "feature",
    parentId: null,
    targetRepoId: null,
    title: "Work item",
    specMarkdown: "spec",
    specFeedback: null,
    acceptanceCriteria: ["done"],
    status: "ready",
    priority: 2,
    lane: null,
    isBrief: false,
    labels: [],
    budget: {
      maxAttempts: 3,
      maxFixRounds: 3,
      maxAgentTurns: 100,
      maxCostUsd: 5,
    },
    attemptsUsed: 0,
    fixRoundsUsed: 0,
    turnsUsed: 0,
    costUsdUsed: 0,
    activeLeaseActorId: null,
    activeFencingToken: 0,
    leaseExpiresAt: null,
    externalWait: null,
    reviewLeases: [],
    createdBy: "human-1",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  return { ...base, ...overrides };
}

describe("boardItems ordering helpers", () => {
  it("exposes expected order options and parses valid modes", () => {
    expect(DEFAULT_BOARD_ORDER).toBe("priority-asc");
    expect(BOARD_ORDER_OPTIONS).toEqual([
      { value: "priority-asc", label: "Priority (P0 → P4)" },
      { value: "priority-desc", label: "Priority (P4 → P0)" },
      { value: "updatedAt-desc", label: "Updated (Newest)" },
      { value: "updatedAt-asc", label: "Updated (Oldest)" },
    ]);
    expect(parseWorkItemOrderMode("priority-asc")).toBe("priority-asc");
    expect(parseWorkItemOrderMode("priority-desc")).toBe("priority-desc");
    expect(parseWorkItemOrderMode("updatedAt-desc")).toBe("updatedAt-desc");
    expect(parseWorkItemOrderMode("updatedAt-asc")).toBe("updatedAt-asc");
    expect(parseWorkItemOrderMode("default")).toBeNull();
    expect(parseWorkItemOrderMode("invalid")).toBeNull();
    expect(parseWorkItemOrderMode(null)).toBeNull();
    expect(parseWorkItemOrderMode(undefined)).toBeNull();
  });

  it("parses and compares timestamps with invalid/missing always last", () => {
    expect(parseTimestampMs("2026-01-02T00:00:00.000Z")).toBe(
      Date.parse("2026-01-02T00:00:00.000Z")
    );
    expect(parseTimestampMs("")).toBeNull();
    expect(parseTimestampMs("not-a-date")).toBeNull();
    expect(parseTimestampMs(null)).toBeNull();
    expect(parseTimestampMs(undefined)).toBeNull();

    const older = "2026-01-01T00:00:00.000Z";
    const newer = "2026-01-03T00:00:00.000Z";
    expect(compareTimestamps(older, newer, "asc")).toBeLessThan(0);
    expect(compareTimestamps(older, newer, "desc")).toBeGreaterThan(0);
    expect(compareTimestamps("bad", older, "asc")).toBe(1);
    expect(compareTimestamps("bad", older, "desc")).toBe(1);
    expect(compareTimestamps(older, null, "asc")).toBe(-1);
    expect(compareTimestamps(older, null, "desc")).toBe(-1);
    expect(compareTimestamps("bad", undefined, "asc")).toBe(0);
    expect(compareTimestamps("bad", undefined, "desc")).toBe(0);
  });

  it("compares priorities with missing/non-finite always last and keeps P0=0 valid", () => {
    expect(comparePriorities(0, 4, "asc")).toBeLessThan(0);
    expect(comparePriorities(0, 4, "desc")).toBeGreaterThan(0);
    expect(comparePriorities(null, 0, "asc")).toBe(1);
    expect(comparePriorities(Number.NaN, 2, "desc")).toBe(1);
    expect(comparePriorities(3, undefined, "asc")).toBe(-1);
    expect(comparePriorities(3, Number.POSITIVE_INFINITY, "desc")).toBe(-1);
    expect(comparePriorities(null, undefined, "asc")).toBe(0);
  });

  it("compares item keys numerically and case-insensitively", () => {
    expect(compareItemKeys("CORE-2", "CORE-10")).toBeLessThan(0);
    expect(compareItemKeys("core-1", "CORE-1")).toBe(0);
  });

  it("toggles list sort with updatedAt defaulting to desc and others to asc", () => {
    expect(toggleBoardListSort({ column: "status", direction: "asc" }, "updatedAt")).toEqual({
      column: "updatedAt",
      direction: "desc",
    });
    expect(toggleBoardListSort({ column: "updatedAt", direction: "desc" }, "updatedAt")).toEqual({
      column: "updatedAt",
      direction: "asc",
    });
    expect(toggleBoardListSort({ column: "updatedAt", direction: "asc" }, "updatedAt")).toEqual({
      column: "updatedAt",
      direction: "desc",
    });
    expect(toggleBoardListSort({ column: "updatedAt", direction: "desc" }, "priority")).toEqual({
      column: "priority",
      direction: "asc",
    });
  });

  it("sorts list items by updatedAt asc/desc with invalid timestamps always last and tie-breakers", () => {
    const items = [
      makeItem({ id: "a", itemKey: "CORE-10", priority: 2, updatedAt: "2026-01-02T00:00:00.000Z" }),
      makeItem({ id: "b", itemKey: "CORE-2", priority: 2, updatedAt: "2026-01-02T00:00:00.000Z" }),
      makeItem({ id: "c", itemKey: "CORE-3", priority: 0, updatedAt: "2026-01-02T00:00:00.000Z" }),
      makeItem({ id: "d", itemKey: "CORE-4", priority: 1, updatedAt: "2026-01-05T00:00:00.000Z" }),
      makeItem({ id: "e", itemKey: "CORE-5", priority: 1, updatedAt: "2026-01-01T00:00:00.000Z" }),
      makeItem({ id: "f", itemKey: "CORE-6", priority: 0, updatedAt: "invalid-date" }),
      makeItem({ id: "g", itemKey: "CORE-1", priority: 0, updatedAt: "" }),
    ];

    expect(sortBoardListItems(items, { column: "updatedAt", direction: "desc" }).map((i) => i.itemKey)).toEqual([
      "CORE-4",
      "CORE-3",
      "CORE-2",
      "CORE-10",
      "CORE-5",
      "CORE-1",
      "CORE-6",
    ]);

    expect(sortBoardListItems(items, { column: "updatedAt", direction: "asc" }).map((i) => i.itemKey)).toEqual([
      "CORE-5",
      "CORE-3",
      "CORE-2",
      "CORE-10",
      "CORE-4",
      "CORE-1",
      "CORE-6",
    ]);
  });

  it("sorts column items across all 4 modes and restricts terminal tone rank to priority-asc", () => {
    const terminalItems = [
      makeItem({
        id: "done-p0",
        itemKey: "CORE-1",
        status: "done",
        priority: 0,
        updatedAt: "2026-01-04T00:00:00.000Z",
      }),
      makeItem({
        id: "quar-p3",
        itemKey: "CORE-2",
        status: "quarantined",
        priority: 3,
        updatedAt: "2026-01-02T00:00:00.000Z",
      }),
      makeItem({
        id: "cancel-p2",
        itemKey: "CORE-10",
        status: "canceled",
        priority: 2,
        updatedAt: "2026-01-05T00:00:00.000Z",
      }),
      makeItem({
        id: "done-p2",
        itemKey: "CORE-3",
        status: "done",
        priority: 2,
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
    ];

    // Default priority-asc keeps danger (quarantined) before done before canceled
    expect(sortColumnItems("terminal", terminalItems).map((i) => i.itemKey)).toEqual([
      "CORE-2",
      "CORE-1",
      "CORE-3",
      "CORE-10",
    ]);

    expect(sortColumnItems("terminal", terminalItems, "priority-desc").map((i) => i.itemKey)).toEqual([
      "CORE-2",
      "CORE-3",
      "CORE-10",
      "CORE-1",
    ]);

    expect(sortColumnItems("terminal", terminalItems, "updatedAt-desc").map((i) => i.itemKey)).toEqual([
      "CORE-10",
      "CORE-1",
      "CORE-2",
      "CORE-3",
    ]);

    expect(sortColumnItems("terminal", terminalItems, "updatedAt-asc").map((i) => i.itemKey)).toEqual([
      "CORE-3",
      "CORE-2",
      "CORE-1",
      "CORE-10",
    ]);
  });
});
