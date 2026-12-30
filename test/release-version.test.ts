import { describe, expect, it } from "vitest";
import {
  compareReleaseVersions,
  formatReleaseVersion,
  normalizeReleaseVersion,
} from "../src/domain/release-version";

describe("release version comparison", () => {
  it("normalizes a package version with a single v prefix", () => {
    expect(normalizeReleaseVersion("0.9.0")).toBe("v0.9.0");
    expect(normalizeReleaseVersion("  v0.9.0  ")).toBe("v0.9.0");
    expect(normalizeReleaseVersion("V0.9.0")).toBe("V0.9.0");
  });

  it("formats a display version with exactly one v prefix", () => {
    expect(formatReleaseVersion("v0.9.0")).toBe("v0.9.0");
    expect(formatReleaseVersion("1.0.0")).toBe("v1.0.0");
    expect(formatReleaseVersion("v1.0.0")).toBe("v1.0.0");
    expect(formatReleaseVersion("V1.0.0")).toBe("v1.0.0");
  });

  it.each([
    ["v0.9.0", "0.9.0", "same"],
    ["v0.9.0+sha", "v0.9.0", "same"],
    ["v0.8.0", "v0.9.0", "behind"],
    ["v0.9.1", "v0.9.0", "ahead"],
    ["v1.0.0-rc.1", "v1.0.0", "behind"],
    ["v1.0.0-alpha", "v1.0.0-alpha.1", "behind"],
    ["v1.0.0-alpha.1", "v1.0.0-alpha.beta", "behind"],
    ["v1.0.0-rc.1", "v1.0.0-beta.11", "ahead"],
    [null, "v0.9.0", "incomparable"],
    ["", "v0.9.0", "incomparable"],
    ["unknown", "v0.9.0", "incomparable"],
    ["v1", "v0.9.0", "incomparable"],
    ["v1.2", "v0.9.0", "incomparable"],
    ["01.2.3", "v0.9.0", "incomparable"],
    ["garbage", "v1.0.0", "incomparable"],
    ["v0.9.0", null, "incomparable"],
    ["v0.9.0", "unknown", "incomparable"],
  ] as const)("compares %s against %s as %s", (client, controlPlane, expected) => {
    expect(compareReleaseVersions(client, controlPlane)).toBe(expected);
  });
});
