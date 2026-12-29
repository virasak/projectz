import { describe, expect, it } from "vitest";
import { formatTimestamp } from "./format";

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
