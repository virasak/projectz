import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyThemePreference,
  BOARD_ORDER_STORAGE_KEY,
  BOARD_VIEW_STORAGE_KEY,
  INBOX_ORDER_STORAGE_KEY,
  readStoredBoardOrder,
  readStoredBoardView,
  readStoredInboxOrder,
  readStoredTheme,
  THEME_STORAGE_KEY,
  writeStoredBoardOrder,
  writeStoredBoardView,
  writeStoredInboxOrder,
} from "./shellStorage";
import { formatBoundaryError } from "./ViewShellHelpers";
import { formatWorkerSummary, type WorkerClientsSnapshot } from "./workerSummary";

function makeSnapshot(overrides: Partial<WorkerClientsSnapshot> = {}): WorkerClientsSnapshot {
  return {
    dispatchPaused: false,
    connectedCount: 0,
    busyCount: 0,
    workers: [],
    ...overrides,
  };
}

describe("shellStorage", () => {
  let colorSchemeMeta: HTMLMetaElement;

  beforeEach(() => {
    window.localStorage.clear();
    delete document.documentElement.dataset.theme;
    colorSchemeMeta = document.createElement("meta");
    colorSchemeMeta.setAttribute("name", "color-scheme");
    colorSchemeMeta.setAttribute("content", "light dark");
    document.head.appendChild(colorSchemeMeta);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    colorSchemeMeta.remove();
    delete document.documentElement.dataset.theme;
    window.localStorage.clear();
  });

  describe("readStoredBoardView / writeStoredBoardView", () => {
    it("defaults to board when unset or invalid", () => {
      expect(readStoredBoardView()).toBe("board");
      window.localStorage.setItem(BOARD_VIEW_STORAGE_KEY, "kanban");
      expect(readStoredBoardView()).toBe("board");
    });

    it("reads and writes valid board views", () => {
      writeStoredBoardView("list");
      expect(window.localStorage.getItem(BOARD_VIEW_STORAGE_KEY)).toBe("list");
      expect(readStoredBoardView()).toBe("list");

      writeStoredBoardView("board");
      expect(readStoredBoardView()).toBe("board");
    });

    it("tolerates localStorage errors when reading and writing", () => {
      vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
        throw new Error("blocked");
      });
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new Error("quota");
      });

      expect(readStoredBoardView()).toBe("board");
      expect(() => writeStoredBoardView("list")).not.toThrow();
    });
  });

  describe("readStoredBoardOrder / writeStoredBoardOrder", () => {
    it("defaults to priority-asc when unset or invalid", () => {
      expect(readStoredBoardOrder()).toBe("priority-asc");
      window.localStorage.setItem(BOARD_ORDER_STORAGE_KEY, "invalid");
      expect(readStoredBoardOrder()).toBe("priority-asc");
    });

    it("reads and writes valid board orders", () => {
      writeStoredBoardOrder("updatedAt-desc");
      expect(window.localStorage.getItem(BOARD_ORDER_STORAGE_KEY)).toBe("updatedAt-desc");
      expect(readStoredBoardOrder()).toBe("updatedAt-desc");

      writeStoredBoardOrder("priority-desc");
      expect(readStoredBoardOrder()).toBe("priority-desc");
    });

    it("tolerates localStorage errors when reading and writing", () => {
      vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
        throw new Error("blocked");
      });
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new Error("quota");
      });

      expect(readStoredBoardOrder()).toBe("priority-asc");
      expect(() => writeStoredBoardOrder("updatedAt-asc")).not.toThrow();
    });
  });

  describe("readStoredInboxOrder / writeStoredInboxOrder", () => {
    it("defaults to default when unset or invalid", () => {
      expect(readStoredInboxOrder()).toBe("default");
      window.localStorage.setItem(INBOX_ORDER_STORAGE_KEY, "invalid");
      expect(readStoredInboxOrder()).toBe("default");
    });

    it("reads and writes valid inbox orders", () => {
      writeStoredInboxOrder("updatedAt-asc");
      expect(window.localStorage.getItem(INBOX_ORDER_STORAGE_KEY)).toBe("updatedAt-asc");
      expect(readStoredInboxOrder()).toBe("updatedAt-asc");

      writeStoredInboxOrder("priority-asc");
      expect(readStoredInboxOrder()).toBe("priority-asc");
    });

    it("tolerates localStorage errors when reading and writing", () => {
      vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
        throw new Error("blocked");
      });
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new Error("quota");
      });

      expect(readStoredInboxOrder()).toBe("default");
      expect(() => writeStoredInboxOrder("updatedAt-desc")).not.toThrow();
    });
  });

  describe("readStoredTheme", () => {
    it("defaults to system when unset or invalid", () => {
      expect(readStoredTheme()).toBe("system");
      window.localStorage.setItem(THEME_STORAGE_KEY, "sepia");
      expect(readStoredTheme()).toBe("system");
    });

    it("reads light and dark preferences", () => {
      window.localStorage.setItem(THEME_STORAGE_KEY, "light");
      expect(readStoredTheme()).toBe("light");

      window.localStorage.setItem(THEME_STORAGE_KEY, "dark");
      expect(readStoredTheme()).toBe("dark");
    });

    it("tolerates localStorage read errors", () => {
      vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
        throw new Error("blocked");
      });
      expect(readStoredTheme()).toBe("system");
    });
  });

  describe("applyThemePreference", () => {
    it("applies light theme and persists to storage", () => {
      applyThemePreference("light");
      expect(colorSchemeMeta.getAttribute("content")).toBe("light");
      expect(document.documentElement.dataset.theme).toBe("light");
      expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
    });

    it("applies dark theme and persists to storage", () => {
      applyThemePreference("dark");
      expect(colorSchemeMeta.getAttribute("content")).toBe("dark");
      expect(document.documentElement.dataset.theme).toBe("dark");
      expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
    });

    it("resets to system theme and removes stored preference", () => {
      applyThemePreference("dark");
      applyThemePreference("system");
      expect(colorSchemeMeta.getAttribute("content")).toBe("light dark");
      expect(document.documentElement.dataset.theme).toBeUndefined();
      expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBeNull();
    });

    it("handles missing color-scheme meta tag and storage write errors", () => {
      colorSchemeMeta.remove();
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new Error("blocked");
      });
      vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
        throw new Error("blocked");
      });

      expect(() => applyThemePreference("dark")).not.toThrow();
      expect(document.documentElement.dataset.theme).toBe("dark");

      expect(() => applyThemePreference("system")).not.toThrow();
      expect(document.documentElement.dataset.theme).toBeUndefined();
    });
  });
});

describe("formatWorkerSummary", () => {
  it("handles null and undefined snapshots", () => {
    expect(formatWorkerSummary(null)).toEqual({
      connectedWorkers: 0,
      dispatchPaused: false,
      workersLabel: "0 Workers",
      workersAriaLabel: "0 Workers — view in Telemetry",
    });
    expect(formatWorkerSummary(undefined)).toEqual({
      connectedWorkers: 0,
      dispatchPaused: false,
      workersLabel: "0 Workers",
      workersAriaLabel: "0 Workers — view in Telemetry",
    });
  });

  it("formats 0 workers", () => {
    expect(formatWorkerSummary(makeSnapshot())).toEqual({
      connectedWorkers: 0,
      dispatchPaused: false,
      workersLabel: "0 Workers",
      workersAriaLabel: "0 Workers — view in Telemetry",
    });
  });

  it("formats 1 worker (singular)", () => {
    expect(
      formatWorkerSummary(
        makeSnapshot({
          connectedCount: 1,
          workers: [{ connected: true, role: "builder" }],
        })
      )
    ).toEqual({
      connectedWorkers: 1,
      dispatchPaused: false,
      workersLabel: "1 Worker",
      workersAriaLabel: "1 Worker — view in Telemetry",
    });
  });

  it("formats 2 workers with busy count", () => {
    expect(
      formatWorkerSummary(
        makeSnapshot({
          connectedCount: 2,
          busyCount: 1,
          workers: [
            { connected: true, role: "builder" },
            { connected: true, role: "builder" },
          ],
        })
      )
    ).toEqual({
      connectedWorkers: 2,
      dispatchPaused: false,
      workersLabel: "2 Workers (1 busy)",
      workersAriaLabel: "2 Workers (1 busy) — view in Telemetry",
    });
  });

  it("formats builder and reviewer counts (with and without busy)", () => {
    expect(
      formatWorkerSummary(
        makeSnapshot({
          connectedCount: 3,
          workers: [
            { connected: true, role: "builder" },
            { connected: true, role: "builder" },
            { connected: true, role: "reviewer" },
            { connected: false, role: "reviewer" },
          ],
        })
      )
    ).toEqual({
      connectedWorkers: 3,
      dispatchPaused: false,
      workersLabel: "3 Workers (2B/1R)",
      workersAriaLabel: "3 Workers (2 builder, 1 reviewer) — view in Telemetry",
    });

    expect(
      formatWorkerSummary(
        makeSnapshot({
          connectedCount: 2,
          busyCount: 2,
          workers: [
            { connected: true, role: "builder" },
            { connected: true, role: "reviewer" },
          ],
        })
      )
    ).toEqual({
      connectedWorkers: 2,
      dispatchPaused: false,
      workersLabel: "2 Workers (1B/1R · 2 busy)",
      workersAriaLabel: "2 Workers (1 builder, 1 reviewer) — view in Telemetry",
    });
  });

  it("formats builder, reviewer, and triage counts (with and without busy)", () => {
    expect(
      formatWorkerSummary(
        makeSnapshot({
          connectedCount: 4,
          workers: [
            { connected: true, role: "builder" },
            { connected: true, role: "builder" },
            { connected: true, role: "reviewer" },
            { connected: true, role: "triage" },
          ],
        })
      )
    ).toEqual({
      connectedWorkers: 4,
      dispatchPaused: false,
      workersLabel: "4 Workers (2B/1R/1T)",
      workersAriaLabel: "4 Workers (2 builder, 1 reviewer, 1 triage) — view in Telemetry",
    });

    expect(
      formatWorkerSummary(
        makeSnapshot({
          connectedCount: 3,
          busyCount: 1,
          workers: [
            { connected: true, role: "builder" },
            { connected: true, role: "reviewer" },
            { connected: true, role: "triage" },
          ],
        })
      )
    ).toEqual({
      connectedWorkers: 3,
      dispatchPaused: false,
      workersLabel: "3 Workers (1B/1R/1T · 1 busy)",
      workersAriaLabel: "3 Workers (1 builder, 1 reviewer, 1 triage) — view in Telemetry",
    });
  });

  it("prefixes labels when dispatch is paused", () => {
    expect(
      formatWorkerSummary(
        makeSnapshot({
          dispatchPaused: true,
          connectedCount: 2,
          busyCount: 1,
          workers: [
            { connected: true, role: "builder" },
            { connected: true, role: "reviewer" },
          ],
        })
      )
    ).toEqual({
      connectedWorkers: 2,
      dispatchPaused: true,
      workersLabel: "Paused · 2 Workers (1B/1R · 1 busy)",
      workersAriaLabel: "Dispatch paused — 2 Workers (1 builder, 1 reviewer) — view in Telemetry",
    });
  });
});

describe("formatBoundaryError", () => {
  it("returns Error message when present", () => {
    expect(formatBoundaryError(new Error("boom"))).toBe("boom");
  });

  it("returns non-empty string errors", () => {
    expect(formatBoundaryError("something went wrong")).toBe("something went wrong");
  });

  it("falls back for empty Error, empty string, and unknown values", () => {
    expect(formatBoundaryError(new Error(""))).toBe("An unexpected rendering error occurred.");
    expect(formatBoundaryError("")).toBe("An unexpected rendering error occurred.");
    expect(formatBoundaryError(null)).toBe("An unexpected rendering error occurred.");
    expect(formatBoundaryError({ code: 500 })).toBe("An unexpected rendering error occurred.");
  });
});
