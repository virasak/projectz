import { describe, expect, it } from "vitest";
import {
  collectDistinctModelEffortLabels,
  formatModelEffortLabel,
  formatTimestamp,
  formatTokenBreakdownTitle,
  formatTokenCount,
  formatUsd,
} from "./format";

describe("formatTimestamp", () => {
  it("formats valid ISO timestamps with Intl.DateTimeFormat", () => {
    const iso = "2026-12-26T08:55:10.950Z";
    const expected = new Intl.DateTimeFormat(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(Date.parse(iso));
    expect(formatTimestamp(iso)).toBe(expected);
  });

  it("returns raw input when Date.parse yields NaN", () => {
    expect(formatTimestamp("not-a-timestamp")).toBe("not-a-timestamp");
    expect(formatTimestamp("")).toBe("");
  });
});

describe("formatTokenCount", () => {
  it("formats zero, small, thousands, and millions cleanly", () => {
    expect(formatTokenCount(0)).toBe("0");
    expect(formatTokenCount(42)).toBe("42");
    expect(formatTokenCount(999)).toBe("999");
    expect(formatTokenCount(1000)).toBe("1k");
    expect(formatTokenCount(1500)).toBe("1.5k");
    expect(formatTokenCount(12_345)).toBe("12.3k");
    expect(formatTokenCount(1_000_000)).toBe("1M");
    expect(formatTokenCount(1_250_000)).toBe("1.25M");
    expect(formatTokenCount(2_100_000)).toBe("2.1M");
  });
});

describe("formatUsd", () => {
  it("formats zero, sub-cent, and standard dollar amounts", () => {
    expect(formatUsd(0)).toBe("$0.00");
    expect(formatUsd(0.0012)).toBe("$0.0012");
    expect(formatUsd(0.0099)).toBe("$0.0099");
    expect(formatUsd(0.01)).toBe("$0.01");
    expect(formatUsd(1.5)).toBe("$1.50");
    expect(formatUsd(12.345)).toBe("$12.35");
  });
});

describe("formatTokenBreakdownTitle", () => {
  it("formats full comma-separated input, output, and cached counts", () => {
    expect(formatTokenBreakdownTitle(12500, 3400, 8100)).toBe(
      `${(12500).toLocaleString()} in · ${(3400).toLocaleString()} out · ${(8100).toLocaleString()} cached`
    );
  });
});

describe("formatModelEffortLabel", () => {
  it("formats runtime, model, and effort combinations", () => {
    expect(formatModelEffortLabel("agy", "gemini-2.5-pro", "high")).toBe(
      "agy · gemini-2.5-pro (high)"
    );
    expect(formatModelEffortLabel("claude", "claude-sonnet-4", null)).toBe(
      "claude · claude-sonnet-4"
    );
    expect(formatModelEffortLabel("agy", null, "medium")).toBe("agy (medium)");
    expect(formatModelEffortLabel("codex", null, null)).toBe("codex");
    expect(formatModelEffortLabel(" grok ", "  ", " low ")).toBe("grok (low)");
  });
});

describe("collectDistinctModelEffortLabels", () => {
  it("deduplicates formatted labels while preserving first-seen order", () => {
    expect(
      collectDistinctModelEffortLabels([
        { runtime: "agy", model: "gemini-2.5-pro", effort: "high" },
        { runtime: "claude", model: "claude-sonnet-4", effort: null },
        { runtime: "agy", model: "gemini-2.5-pro", effort: "high" },
        { runtime: "codex", model: null, effort: null },
      ])
    ).toEqual(["agy · gemini-2.5-pro (high)", "claude · claude-sonnet-4", "codex"]);
  });
});
