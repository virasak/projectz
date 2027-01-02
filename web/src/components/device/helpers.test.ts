import { describe, expect, it } from "vitest";
import {
  ApiError,
  type DeviceEnrollmentSummary,
  type ProjectRecord,
  ROLE_DEFAULT_SCOPES,
} from "../../api";
import { ROLE_PILL_CLASSES } from "../StatusBadge";
import {
  buildInitialForm,
  formatCodeDraft,
  formatShortFingerprint,
  getRequestedRolePillClass,
  isNotFoundError,
  resolveDefaultRole,
  resolveMatchedProjectId,
} from "./helpers";

function makeEnrollment(overrides: Partial<DeviceEnrollmentSummary> = {}): DeviceEnrollmentSummary {
  return {
    id: "enr-1",
    userCode: "ABCD1234",
    status: "pending",
    publicKeyFingerprint: "SHA256:abcdef0123456789xyz",
    deviceName: "worker-box-01",
    hostname: "box-01.local",
    requestedRole: "builder",
    requestedProject: null,
    lane: null,
    runtime: "agy",
    reviewFocus: null,
    isAdvisory: false,
    clientVersion: "1.0.0",
    expiresAt: "2026-12-26T10:00:00.000Z",
    approvedBy: null,
    approvedAt: null,
    approvedActorId: null,
    approvedProjectId: null,
    deniedBy: null,
    deniedAt: null,
    decisionNote: null,
    consumedAt: null,
    createdAt: "2026-12-26T09:00:00.000Z",
    updatedAt: "2026-12-26T09:00:00.000Z",
    ...overrides,
  };
}

function makeProject(overrides: Partial<ProjectRecord> = {}): ProjectRecord {
  return {
    id: "proj-1",
    key: "PRJZ",
    name: "ProjectZ",
    description: "",
    defaultBudget: {
      maxAttempts: 3,
      maxFixRounds: 3,
      maxAgentTurns: 100,
      maxCostUsd: 5,
    },
    trustBoundaryGlobs: [],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("device approval helpers", () => {
  describe("formatShortFingerprint", () => {
    it("truncates long SHA256 fingerprints with an ellipsis", () => {
      expect(formatShortFingerprint("SHA256:12345678901")).toBe("SHA256:12345678…");
    });

    it("keeps short SHA256 fingerprints intact", () => {
      expect(formatShortFingerprint("SHA256:1234567890")).toBe("SHA256:1234567890");
    });

    it("truncates long non-SHA256 fingerprints over 18 characters", () => {
      expect(formatShortFingerprint("1234567890123456789")).toBe("123456789012345…");
    });

    it("keeps short non-SHA256 fingerprints intact", () => {
      expect(formatShortFingerprint("123456789012345678")).toBe("123456789012345678");
    });
  });

  describe("formatCodeDraft", () => {
    it("strips non-alphanumeric characters, uppercases, and inserts a dash after 4 chars", () => {
      expect(formatCodeDraft("ab-cd ef12")).toBe("ABCD-EF12");
    });

    it("truncates to 8 alphanumeric characters", () => {
      expect(formatCodeDraft("abcd1234extra")).toBe("ABCD-1234");
    });

    it("omits dash when 4 or fewer characters remain", () => {
      expect(formatCodeDraft("ab12")).toBe("AB12");
      expect(formatCodeDraft("a")).toBe("A");
      expect(formatCodeDraft("---")).toBe("");
    });
  });

  describe("resolveDefaultRole", () => {
    it("maps requested worker roles to actor roles", () => {
      expect(resolveDefaultRole(makeEnrollment({ requestedRole: "reviewer" }))).toBe(
        "reviewer_agent"
      );
      expect(resolveDefaultRole(makeEnrollment({ requestedRole: "triage" }))).toBe("triage_agent");
      expect(resolveDefaultRole(makeEnrollment({ requestedRole: "builder" }))).toBe(
        "builder_agent"
      );
    });
  });

  describe("getRequestedRolePillClass", () => {
    it("returns the matching role pill class", () => {
      expect(getRequestedRolePillClass("reviewer")).toBe(ROLE_PILL_CLASSES.reviewer_agent);
      expect(getRequestedRolePillClass("triage")).toBe(ROLE_PILL_CLASSES.triage_agent);
      expect(getRequestedRolePillClass("builder")).toBe(ROLE_PILL_CLASSES.builder_agent);
    });
  });

  describe("resolveMatchedProjectId", () => {
    const projects = [
      makeProject({ id: "proj-alpha", key: "ALP" }),
      makeProject({ id: "proj-beta", key: "BET" }),
    ];

    it("returns empty string when requestedProject is null", () => {
      expect(resolveMatchedProjectId(null, projects)).toBe("");
    });

    it("matches project id or key case-insensitively with trimming", () => {
      expect(resolveMatchedProjectId("  alp ", projects)).toBe("proj-alpha");
      expect(resolveMatchedProjectId("PROJ-BETA", projects)).toBe("proj-beta");
    });

    it("returns empty string when no project matches", () => {
      expect(resolveMatchedProjectId("unknown", projects)).toBe("");
    });
  });

  describe("buildInitialForm", () => {
    it("populates displayName, role, matched projectId, and a copy of default scopes", () => {
      const projects = [makeProject({ id: "proj-rev", key: "REV" })];
      const enrollment = makeEnrollment({
        deviceName: "reviewer-mac",
        requestedRole: "reviewer",
        requestedProject: "rev",
      });

      const form = buildInitialForm(enrollment, projects);
      expect(form).toEqual({
        displayName: "reviewer-mac",
        actorId: "",
        role: "reviewer_agent",
        projectId: "proj-rev",
        scopes: [...ROLE_DEFAULT_SCOPES.reviewer_agent],
        scopesCustomized: false,
        decisionNote: "",
      });
      expect(form.scopes).not.toBe(ROLE_DEFAULT_SCOPES.reviewer_agent);
    });
  });

  describe("isNotFoundError", () => {
    it("returns true only for ApiError with status 404", () => {
      expect(isNotFoundError(new ApiError(404, "NOT_FOUND", "missing"))).toBe(true);
      expect(isNotFoundError(new ApiError(500, "INTERNAL", "boom"))).toBe(false);
      expect(isNotFoundError(new Error("not found"))).toBe(false);
      expect(isNotFoundError(null)).toBe(false);
    });
  });
});
