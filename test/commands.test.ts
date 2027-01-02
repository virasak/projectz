import { SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  authorizeWorkItemCommand,
  COMMAND_AUTH_POLICIES,
  extractCommandType,
  InternalWorkItemCommandSchema,
  isInternalCommandType,
  PublicItemCommandSchema,
  PublicProjectCommandSchema,
  PublicWorkItemCommandSchema,
  ProjectCommandResponseSchema,
  type WorkItemCommand,
  type WorkItemCommandType,
  WorkItemCommandResponseSchema,
} from "../src/domain/commands";
import {
  expandCommandToMachineEvent,
  splitUpdateWorkItemPatch,
  type ResolvedCommandFacts,
} from "../src/do/commands";
import type { RequiredScope } from "../src/domain/roles";
import type { ActorRole } from "../src/domain/types";
import { DomainError } from "../src/lib/errors";
import { applyTestMigrations, parseJsonResponse, seedActor, seedProject } from "./helpers";

const doSourceFiles = import.meta.glob<string>("../src/do/*.ts", {
  query: "?raw",
  import: "default",
  eager: true,
});

const ErrorResponseSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
  }),
});

const NOW_MS = 1_700_000_000_000;
const EXPIRES_MS = NOW_MS + 60_000;
const NOW_ISO = new Date(NOW_MS).toISOString();

const FULL_FACTS: ResolvedCommandFacts = {
  nowMs: NOW_MS,
  expiresMs: EXPIRES_MS,
  unfinishedBlockersCount: 2,
  remainingPendingGates: 1,
  blockerStatus: "in_progress",
  blockerId: "blocker-fact",
  trustBoundaryGlobs: ["src/auth/**"],
  specComplete: true,
  leaseId: "lease-1",
  consumedReviewLeaseId: "review-lease-1",
  hasValidReviewLease: true,
  filesChanged: ["src/auth/login.ts"],
  isAdvisory: true,
  focus: "security",
  reviewedSha: "abcdef1234567",
  externalWait: {
    externalRef: "ci-123",
    checkCommand: "gh pr checks",
    remainingWork: "Wait for CI",
    gitHeadSha: "abcdef1234567",
    pausedAt: NOW_ISO,
    actorId: "actor-1",
  },
  turnsUsedDelta: 3,
  costUsdDelta: 0.42,
};

const ALL_PUBLIC_PROJECT_COMMANDS: Array<Record<string, unknown>> = [
  {
    type: "create_work_item",
    itemType: "feature",
    title: "Add commands endpoint",
    specMarkdown: "Unified command API",
    acceptanceCriteria: ["Tests pass"],
  },
];

const ALL_PUBLIC_ITEM_COMMANDS: Array<Record<string, unknown>> = [
  { type: "update_work_item_metadata", title: "Updated title", priority: 1 },
  { type: "change_status", toStatus: "ready", reason: "Spec ready" },
  { type: "approve_spec", expectedStatus: "awaiting_spec_approval" },
  { type: "request_spec_changes", reason: "Clarify edge cases" },
  { type: "claim_specifying", ttlSeconds: 300 },
  { type: "renew_specifying_lease", ttlSeconds: 300 },
  { type: "claim_task", ttlSeconds: 300 },
  { type: "renew_lease", fencingToken: 1, ttlSeconds: 300 },
  { type: "release_lease", fencingToken: 1, reason: "worker_draining" },
  {
    type: "save_checkpoint",
    fencingToken: 1,
    summary: "Checkpoint summary",
    nextStep: "Next step",
    turnsUsedDelta: 2,
    costUsdDelta: 0.1,
  },
  {
    type: "record_usage",
    runId: "run-1",
    runtime: "claude-code",
    turnsDelta: 4,
    costUsdDelta: 0.25,
    costSource: "reported",
  },
  {
    type: "pause_for_external",
    fencingToken: 1,
    externalRef: "ci-123",
    checkCommand: "gh pr checks",
    remainingWork: "Merge after CI passes",
  },
  { type: "resume_from_external", reason: "CI finished" },
  {
    type: "submit_for_review",
    fencingToken: 1,
    summary: "Ready for review",
    filesChanged: ["src/index.ts"],
  },
  { type: "claim_review", focus: "correctness", reviewedSha: "abcdef1234567", ttlSeconds: 300 },
  { type: "renew_review", leaseId: "rev-1", ttlSeconds: 300 },
  { type: "release_review", leaseId: "rev-1", reason: "Done" },
  {
    type: "record_review_finding",
    verdict: "comment",
    severity: "info",
    body: "Looks reasonable",
  },
  {
    type: "submit_review_verdict",
    focus: "security",
    isAdvisory: false,
    verdict: "pass",
    reviewedSha: "abcdef1234567",
    summary: "No issues found",
  },
  {
    type: "request_human_approval",
    fencingToken: 1,
    gateType: "production_action",
    reason: "Deploy verification",
  },
  {
    type: "decide_approval_gate",
    gateId: "gate-1",
    decision: "approved",
    decisionNote: "LGTM",
  },
  { type: "declare_blocker", fencingToken: 1, reason: "Waiting on API key" },
  { type: "reset_quarantine", budgetOverride: { maxAgentTurns: 50 } },
  { type: "add_dependency", blockerId: "wi-blocker" },
  { type: "remove_dependency", blockerId: "wi-blocker" },
];

const ALL_INTERNAL_COMMANDS: Array<Record<string, unknown>> = [
  { type: "mark_merged", prNumber: 42, mergedAt: NOW_ISO },
  {
    type: "webhook_transition",
    toStatus: "changes_requested",
    reason: "CI failed",
    incrementFixRound: true,
  },
  { type: "force_stop_lease", reason: "Operator stop" },
  { type: "expire_lease", nowMs: NOW_MS },
  { type: "expire_review_lease", nowMs: NOW_MS },
  { type: "ci_passed", headSha: "sha-ci-1" },
];

function commandByType(type: WorkItemCommandType): WorkItemCommand {
  const allRaw = [
    ...ALL_PUBLIC_PROJECT_COMMANDS,
    ...ALL_PUBLIC_ITEM_COMMANDS,
    ...ALL_INTERNAL_COMMANDS,
  ];
  const raw = allRaw.find((entry) => entry.type === type);
  if (!raw) {
    throw new Error(`Missing fixture for command '${type}'`);
  }
  const pub = PublicWorkItemCommandSchema.safeParse(raw);
  if (pub.success) {
    return pub.data;
  }
  return InternalWorkItemCommandSchema.parse(raw);
}

function expectDomainError(fn: () => void, code: DomainError["code"]): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(DomainError);
  if (caught instanceof DomainError) {
    expect(caught.code).toBe(code);
  }
}

async function postJson(
  path: string,
  body: unknown,
  actorId: string
): Promise<Response> {
  return SELF.fetch(`https://example.com${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Dev-Actor-Id": actorId,
    },
    body: JSON.stringify(body),
  });
}

describe("work item command schemas and guards", () => {
  it("parses all 26 public commands and 6 internal commands with strict boundary discrimination", () => {
    expect(ALL_PUBLIC_PROJECT_COMMANDS).toHaveLength(1);
    expect(ALL_PUBLIC_ITEM_COMMANDS).toHaveLength(25);
    expect(ALL_INTERNAL_COMMANDS).toHaveLength(6);

    for (const cmd of ALL_PUBLIC_PROJECT_COMMANDS) {
      expect(PublicProjectCommandSchema.safeParse(cmd).success).toBe(true);
      expect(PublicWorkItemCommandSchema.safeParse(cmd).success).toBe(true);
      expect(PublicItemCommandSchema.safeParse(cmd).success).toBe(false);
    }

    for (const cmd of ALL_PUBLIC_ITEM_COMMANDS) {
      expect(PublicItemCommandSchema.safeParse(cmd).success).toBe(true);
      expect(PublicWorkItemCommandSchema.safeParse(cmd).success).toBe(true);
      expect(PublicProjectCommandSchema.safeParse(cmd).success).toBe(false);
    }

    for (const cmd of ALL_INTERNAL_COMMANDS) {
      expect(InternalWorkItemCommandSchema.safeParse(cmd).success).toBe(true);
      expect(PublicWorkItemCommandSchema.safeParse(cmd).success).toBe(false);
      expect(PublicItemCommandSchema.safeParse(cmd).success).toBe(false);
      expect(PublicProjectCommandSchema.safeParse(cmd).success).toBe(false);
    }

    expect(PublicWorkItemCommandSchema.safeParse({ type: "nonexistent_cmd" }).success).toBe(false);
    expect(PublicItemCommandSchema.safeParse({ type: "nonexistent_cmd" }).success).toBe(false);
    expect(PublicProjectCommandSchema.safeParse({ type: "nonexistent_cmd" }).success).toBe(false);

    const invalidUnpriced = {
      type: "record_usage",
      runId: "run-unpriced",
      runtime: "claude-code",
      costSource: "unpriced",
      costUsdDelta: 0.05,
    };
    expect(PublicItemCommandSchema.safeParse(invalidUnpriced).success).toBe(false);
    expect(PublicWorkItemCommandSchema.safeParse(invalidUnpriced).success).toBe(false);

    const validUnpriced = {
      ...invalidUnpriced,
      costUsdDelta: 0,
    };
    expect(PublicItemCommandSchema.safeParse(validUnpriced).success).toBe(true);
  });

  it("extracts command types safely and classifies internal command types", () => {
    expect(extractCommandType({ type: "claim_task" })).toBe("claim_task");
    expect(extractCommandType({ type: 42 })).toBeNull();
    expect(extractCommandType({})).toBeNull();
    expect(extractCommandType(null)).toBeNull();
    expect(extractCommandType(undefined)).toBeNull();
    expect(extractCommandType(["claim_task"])).toBeNull();
    expect(extractCommandType("claim_task")).toBeNull();
    expect(extractCommandType(123)).toBeNull();

    for (const cmd of ALL_INTERNAL_COMMANDS) {
      expect(isInternalCommandType(cmd.type)).toBe(true);
    }
    for (const cmd of [...ALL_PUBLIC_PROJECT_COMMANDS, ...ALL_PUBLIC_ITEM_COMMANDS]) {
      expect(isInternalCommandType(cmd.type)).toBe(false);
    }
    expect(isInternalCommandType(null)).toBe(false);
    expect(isInternalCommandType(undefined)).toBe(false);
    expect(isInternalCommandType(42)).toBe(false);
    expect(isInternalCommandType("unknown")).toBe(false);
  });

  it("enforces per-command scopes, human-only roles, record_usage roles, and internal-only access", () => {
    const allTypes = Object.keys(COMMAND_AUTH_POLICIES) as WorkItemCommandType[];
    expect(allTypes).toHaveLength(32);

    for (const type of allTypes) {
      const policy = COMMAND_AUTH_POLICIES[type];
      const command = commandByType(type);

      if (policy.allowSystemOnly) {
        expectDomainError(
          () => authorizeWorkItemCommand({ role: "human", scopes: ["*"] }, command),
          "FORBIDDEN"
        );
        if (policy.requiredScope !== null) {
          expectDomainError(
            () =>
              authorizeWorkItemCommand(
                { role: "human", scopes: [] },
                command,
                { allowInternal: true }
              ),
            "FORBIDDEN"
          );
          expect(() =>
            authorizeWorkItemCommand(
              { role: "human", scopes: [policy.requiredScope as RequiredScope] },
              command,
              { allowInternal: true }
            )
          ).not.toThrow();
        } else {
          expect(() =>
            authorizeWorkItemCommand(
              { role: "system", scopes: [] },
              command,
              { allowInternal: true }
            )
          ).not.toThrow();
        }
        continue;
      }

      if (policy.requiredScope !== null) {
        const actorRole: ActorRole = policy.humanOnly ? "human" : "builder_agent";
        expectDomainError(
          () => authorizeWorkItemCommand({ role: actorRole, scopes: [] }, command),
          "FORBIDDEN"
        );
        expect(() =>
          authorizeWorkItemCommand(
            { role: actorRole, scopes: [policy.requiredScope as RequiredScope] },
            command
          )
        ).not.toThrow();
      }
    }

    const humanOnlyCommands: WorkItemCommandType[] = [
      "approve_spec",
      "request_spec_changes",
      "decide_approval_gate",
      "reset_quarantine",
    ];
    const nonHumanRoles: ActorRole[] = ["builder_agent", "reviewer_agent", "triage_agent", "system"];
    for (const type of humanOnlyCommands) {
      const command = commandByType(type);
      for (const role of nonHumanRoles) {
        expectDomainError(
          () => authorizeWorkItemCommand({ role, scopes: ["*"] }, command),
          "FORBIDDEN"
        );
      }
    }

    const usageCmd = commandByType("record_usage");
    expect(() =>
      authorizeWorkItemCommand({ role: "reviewer_agent", scopes: ["reviews:write"] }, usageCmd)
    ).not.toThrow();
    expectDomainError(
      () => authorizeWorkItemCommand({ role: "reviewer_agent", scopes: ["tasks:write"] }, usageCmd),
      "FORBIDDEN"
    );
    expect(() =>
      authorizeWorkItemCommand({ role: "builder_agent", scopes: ["tasks:write"] }, usageCmd)
    ).not.toThrow();
    expectDomainError(
      () => authorizeWorkItemCommand({ role: "builder_agent", scopes: ["reviews:write"] }, usageCmd),
      "FORBIDDEN"
    );
    expect(() =>
      authorizeWorkItemCommand({ role: "triage_agent", scopes: ["tasks:write"] }, usageCmd)
    ).not.toThrow();
    expectDomainError(
      () => authorizeWorkItemCommand({ role: "triage_agent", scopes: ["reviews:write"] }, usageCmd),
      "FORBIDDEN"
    );
    expect(() =>
      authorizeWorkItemCommand({ role: "human", scopes: ["tasks:write"] }, usageCmd)
    ).not.toThrow();
    expect(() =>
      authorizeWorkItemCommand({ role: "human", scopes: ["reviews:write"] }, usageCmd)
    ).not.toThrow();
    expectDomainError(
      () => authorizeWorkItemCommand({ role: "human", scopes: ["tasks:read"] }, usageCmd),
      "FORBIDDEN"
    );
    expectDomainError(
      () => authorizeWorkItemCommand({ role: "system", scopes: ["*"] }, usageCmd),
      "FORBIDDEN"
    );
  });

  it("expands all 30 command variants to exact machine events and guards missing runtime facts", () => {
    const caller = { actorId: "actor-1", actorRole: "human" as const };

    expect(expandCommandToMachineEvent(commandByType("create_work_item"), caller, FULL_FACTS)).toBeNull();
    expect(
      expandCommandToMachineEvent(commandByType("update_work_item_metadata"), caller, FULL_FACTS)
    ).toBeNull();

    const expected: Array<[WorkItemCommandType, unknown]> = [
      [
        "change_status",
        {
          type: "UPDATE_STATUS",
          toStatus: "ready",
          nowMs: NOW_MS,
          reason: "Spec ready",
          specComplete: true,
          unfinishedBlockersCount: 2,
          actorRole: "human",
          actorId: "actor-1",
          expiresMs: EXPIRES_MS,
        },
      ],
      [
        "approve_spec",
        {
          type: "UPDATE_STATUS",
          toStatus: "ready",
          nowMs: NOW_MS,
          specComplete: true,
          unfinishedBlockersCount: 2,
          actorRole: "human",
          actorId: "actor-1",
        },
      ],
      [
        "request_spec_changes",
        {
          type: "REQUEST_SPEC_CHANGES",
          actorRole: "human",
          reason: "Clarify edge cases",
        },
      ],
      [
        "claim_specifying",
        { type: "CLAIM_SPECIFYING", actorId: "actor-1", expiresMs: EXPIRES_MS, nowMs: NOW_MS },
      ],
      [
        "renew_specifying_lease",
        {
          type: "RENEW_SPECIFYING_LEASE",
          actorId: "actor-1",
          expiresMs: EXPIRES_MS,
          nowMs: NOW_MS,
        },
      ],
      [
        "claim_task",
        {
          type: "CLAIM_TASK",
          actorId: "actor-1",
          expiresMs: EXPIRES_MS,
          nowMs: NOW_MS,
          unfinishedBlockersCount: 2,
        },
      ],
      [
        "renew_lease",
        {
          type: "RENEW_LEASE",
          actorId: "actor-1",
          fencingToken: 1,
          expiresMs: EXPIRES_MS,
          nowMs: NOW_MS,
        },
      ],
      [
        "release_lease",
        {
          type: "RELEASE_LEASE",
          actorId: "actor-1",
          fencingToken: 1,
          nowMs: NOW_MS,
          reason: "worker_draining",
        },
      ],
      [
        "save_checkpoint",
        {
          type: "SAVE_CHECKPOINT",
          actorId: "actor-1",
          fencingToken: 1,
          turnsUsedDelta: 3,
          costUsdDelta: 0.42,
          nowMs: NOW_MS,
        },
      ],
      [
        "record_usage",
        {
          type: "RECORD_USAGE",
          actorId: "actor-1",
          actorRole: "human",
          turnsDelta: 4,
          costUsdDelta: 0.25,
        },
      ],
      [
        "pause_for_external",
        {
          type: "PAUSE_FOR_EXTERNAL",
          actorId: "actor-1",
          fencingToken: 1,
          externalWait: FULL_FACTS.externalWait,
          nowMs: NOW_MS,
        },
      ],
      ["resume_from_external", { type: "RESUME_FROM_EXTERNAL", reason: "CI finished" }],
      [
        "submit_for_review",
        {
          type: "SUBMIT_FOR_REVIEW",
          actorId: "actor-1",
          fencingToken: 1,
          filesChanged: ["src/auth/login.ts"],
          trustBoundaryGlobs: ["src/auth/**"],
          nowMs: NOW_MS,
        },
      ],
      [
        "claim_review",
        {
          type: "CLAIM_REVIEW",
          leaseId: "lease-1",
          focus: "security",
          reviewedSha: "abcdef1234567",
          actorId: "actor-1",
          actorRole: "human",
          expiresMs: EXPIRES_MS,
          nowMs: NOW_MS,
        },
      ],
      [
        "renew_review",
        {
          type: "RENEW_REVIEW",
          leaseId: "rev-1",
          actorId: "actor-1",
          expiresMs: EXPIRES_MS,
          nowMs: NOW_MS,
        },
      ],
      [
        "release_review",
        {
          type: "RELEASE_REVIEW",
          leaseId: "rev-1",
          actorId: "actor-1",
          actorRole: "human",
          nowMs: NOW_MS,
        },
      ],
      [
        "record_review_finding",
        {
          type: "RECORD_REVIEW_FINDING",
          actorId: "actor-1",
          actorRole: "human",
          verdict: "comment",
        },
      ],
      [
        "submit_review_verdict",
        {
          type: "SUBMIT_REVIEW_VERDICT",
          actorId: "actor-1",
          actorRole: "human",
          verdict: "pass",
          isAdvisory: true,
          reviewedSha: "abcdef1234567",
          consumedReviewLeaseId: "review-lease-1",
          focus: "security",
          nowMs: NOW_MS,
        },
      ],
      [
        "request_human_approval",
        {
          type: "REQUEST_HUMAN_APPROVAL",
          actorId: "actor-1",
          actorRole: "human",
          fencingToken: 1,
          hasValidReviewLease: true,
          nowMs: NOW_MS,
        },
      ],
      [
        "decide_approval_gate",
        {
          type: "DECIDE_APPROVAL_GATE",
          actorRole: "human",
          decision: "approved",
          remainingPendingGates: 1,
        },
      ],
      [
        "declare_blocker",
        {
          type: "DECLARE_BLOCKER",
          actorId: "actor-1",
          fencingToken: 1,
          nowMs: NOW_MS,
          reason: "Waiting on API key",
        },
      ],
      [
        "reset_quarantine",
        {
          type: "RESET_QUARANTINE",
          actorRole: "human",
          budgetOverride: { maxAgentTurns: 50 },
        },
      ],
      [
        "add_dependency",
        {
          type: "DEPENDENCY_ADDED",
          blockerStatus: "in_progress",
          blockerId: "blocker-fact",
        },
      ],
      ["remove_dependency", { type: "DEPENDENCY_REMOVED", unfinishedBlockersCount: 2 }],
      ["mark_merged", { type: "MARK_MERGED" }],
      [
        "webhook_transition",
        {
          type: "WEBHOOK_TRANSITION",
          toStatus: "changes_requested",
          incrementFixRound: true,
          reason: "CI failed",
        },
      ],
      [
        "force_stop_lease",
        {
          type: "FORCE_STOP_LEASE",
          actorId: "actor-1",
          actorRole: "human",
          nowMs: NOW_MS,
          reason: "Operator stop",
        },
      ],
      ["expire_lease", { type: "LEASE_EXPIRED", nowMs: NOW_MS }],
      ["expire_review_lease", { type: "REVIEW_LEASE_EXPIRED", nowMs: NOW_MS }],
    ];

    expect(expected).toHaveLength(29);
    for (const [type, expectedEvent] of expected) {
      expect(expandCommandToMachineEvent(commandByType(type), caller, FULL_FACTS)).toEqual(
        expectedEvent
      );
    }

    const changeStatusNoExpires = expandCommandToMachineEvent(
      commandByType("change_status"),
      caller,
      { nowMs: NOW_MS, specComplete: true, unfinishedBlockersCount: 0 }
    );
    expect(changeStatusNoExpires).not.toHaveProperty("expiresMs");

    const missingFactsCases: Array<[WorkItemCommandType, ResolvedCommandFacts, string]> = [
      ["claim_specifying", { nowMs: NOW_MS }, "expiresMs"],
      ["renew_specifying_lease", { nowMs: NOW_MS }, "expiresMs"],
      ["claim_task", { nowMs: NOW_MS, unfinishedBlockersCount: 0 }, "expiresMs"],
      ["claim_task", { nowMs: NOW_MS, expiresMs: EXPIRES_MS }, "unfinishedBlockersCount"],
      ["renew_lease", { nowMs: NOW_MS }, "expiresMs"],
      ["pause_for_external", { nowMs: NOW_MS }, "externalWait"],
      ["submit_for_review", { nowMs: NOW_MS }, "filesChanged"],
      [
        "claim_review",
        { nowMs: NOW_MS, focus: "sec", reviewedSha: "abcdef1", expiresMs: EXPIRES_MS },
        "leaseId",
      ],
      [
        "claim_review",
        { nowMs: NOW_MS, leaseId: "l", reviewedSha: "abcdef1", expiresMs: EXPIRES_MS },
        "focus",
      ],
      [
        "claim_review",
        { nowMs: NOW_MS, leaseId: "l", focus: "sec", expiresMs: EXPIRES_MS },
        "reviewedSha",
      ],
      [
        "claim_review",
        { nowMs: NOW_MS, leaseId: "l", focus: "sec", reviewedSha: "abcdef1" },
        "expiresMs",
      ],
      ["renew_review", { nowMs: NOW_MS }, "expiresMs"],
      ["decide_approval_gate", { nowMs: NOW_MS }, "remainingPendingGates"],
      ["add_dependency", { nowMs: NOW_MS }, "blockerStatus"],
      ["remove_dependency", { nowMs: NOW_MS }, "unfinishedBlockersCount"],
    ];

    for (const [type, facts, factName] of missingFactsCases) {
      expect(() => expandCommandToMachineEvent(commandByType(type), caller, facts)).toThrow(
        `[INTERNAL_ERROR] Missing required runtime fact '${factName}' for command '${type}'`
      );
    }
  });

  it("splits legacy updateWorkItem patches into canonical commands", () => {
    const base = { workItemId: "wi-1", actorId: "human-1", actorRole: "human" as const };

    expect(
      splitUpdateWorkItemPatch(
        { ...base, specChangeReason: "  Needs tests  ", expectedStatus: "awaiting_spec_approval" },
        "awaiting_spec_approval"
      ).command
    ).toEqual({
      type: "request_spec_changes",
      reason: "Needs tests",
      expectedStatus: "awaiting_spec_approval",
    });

    expectDomainError(
      () =>
        splitUpdateWorkItemPatch(
          { ...base, specChangeReason: "Needs tests", status: "backlog" },
          "awaiting_spec_approval"
        ),
      "BAD_REQUEST"
    );

    expectDomainError(
      () => splitUpdateWorkItemPatch({ ...base, specChangeReason: "   " }, "awaiting_spec_approval"),
      "BAD_REQUEST"
    );

    expect(
      splitUpdateWorkItemPatch(
        { ...base, status: "specifying", leaseTtlSeconds: 600 },
        "specifying"
      ).command
    ).toEqual({
      type: "renew_specifying_lease",
      ttlSeconds: 600,
    });

    expect(
      splitUpdateWorkItemPatch(
        { ...base, status: "ready", expectedStatus: "awaiting_spec_approval" },
        "awaiting_spec_approval"
      ).command
    ).toEqual({
      type: "approve_spec",
      expectedStatus: "awaiting_spec_approval",
    });

    expect(
      splitUpdateWorkItemPatch(
        { ...base, status: "canceled", expectedStatus: "ready", reason: "Operator canceled" },
        "ready"
      ).command
    ).toEqual({
      type: "change_status",
      toStatus: "canceled",
      expectedStatus: "ready",
      reason: "Operator canceled",
    });

    expect(
      splitUpdateWorkItemPatch({ ...base, title: "New title", priority: 0 }, "ready").command
    ).toEqual({
      type: "update_work_item_metadata",
      title: "New title",
      priority: 0,
    });
  });

  it("keeps raw machine event construction isolated to src/do/commands.ts", () => {
    const entries = Object.entries(doSourceFiles);
    expect(entries.length).toBeGreaterThan(0);

    for (const [filePath, source] of entries) {
      if (filePath.endsWith("/commands.ts")) {
        continue;
      }
      expect(source, `${filePath} must not call sendEventOrThrow`).not.toMatch(
        /\bsendEventOrThrow\b/
      );
      expect(source, `${filePath} must not reference WorkItemMachineEvent`).not.toMatch(
        /\bWorkItemMachineEvent\b/
      );
      expect(source, `${filePath} must not send raw machine events`).not.toMatch(
        /\.send\(\s*\{\s*type\s*:/
      );
    }
  });
});

describe("HTTP command endpoints", () => {
  beforeEach(async () => {
    await applyTestMigrations();
  });

  it("rejects internal commands with 403 and invalid payloads with 400 on both command endpoints", async () => {
    const project = await seedProject({ key: "CMD" });
    const { actor: human } = await seedActor({
      displayName: "Command Human",
      role: "human",
      scopes: ["*"],
    });

    const createRes = await postJson(
      `/api/v1/projects/${project.id}/commands`,
      {
        type: "create_work_item",
        itemType: "feature",
        title: "Validation target",
        specMarkdown: "Spec body",
        acceptanceCriteria: ["Passes"],
      },
      human.id
    );
    expect(createRes.status).toBe(201);
    const created = await parseJsonResponse(createRes, ProjectCommandResponseSchema);
    const itemId = created.workItem.id;

    for (const internalCmd of ALL_INTERNAL_COMMANDS) {
      const projRes = await postJson(`/api/v1/projects/${project.id}/commands`, internalCmd, human.id);
      expect(projRes.status).toBe(403);
      expect((await parseJsonResponse(projRes, ErrorResponseSchema)).error.code).toBe("FORBIDDEN");

      const itemRes = await postJson(`/api/v1/work-items/${itemId}/commands`, internalCmd, human.id);
      expect(itemRes.status).toBe(403);
      expect((await parseJsonResponse(itemRes, ErrorResponseSchema)).error.code).toBe("FORBIDDEN");
    }

    const malformedProjRes = await SELF.fetch(
      `https://example.com/api/v1/projects/${project.id}/commands`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Dev-Actor-Id": human.id,
        },
        body: "{not-json",
      }
    );
    expect(malformedProjRes.status).toBe(400);
    expect((await parseJsonResponse(malformedProjRes, ErrorResponseSchema)).error.code).toBe(
      "BAD_REQUEST"
    );

    const malformedItemRes = await SELF.fetch(
      `https://example.com/api/v1/work-items/${itemId}/commands`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Dev-Actor-Id": human.id,
        },
        body: "{not-json",
      }
    );
    expect(malformedItemRes.status).toBe(400);
    expect((await parseJsonResponse(malformedItemRes, ErrorResponseSchema)).error.code).toBe(
      "BAD_REQUEST"
    );

    const unknownProjRes = await postJson(
      `/api/v1/projects/${project.id}/commands`,
      { type: "totally_unknown" },
      human.id
    );
    expect(unknownProjRes.status).toBe(400);
    expect((await parseJsonResponse(unknownProjRes, ErrorResponseSchema)).error.code).toBe(
      "BAD_REQUEST"
    );

    const unknownItemRes = await postJson(
      `/api/v1/work-items/${itemId}/commands`,
      { type: "totally_unknown" },
      human.id
    );
    expect(unknownItemRes.status).toBe(400);
    expect((await parseJsonResponse(unknownItemRes, ErrorResponseSchema)).error.code).toBe(
      "BAD_REQUEST"
    );

    const createOnItemRes = await postJson(
      `/api/v1/work-items/${itemId}/commands`,
      ALL_PUBLIC_PROJECT_COMMANDS[0],
      human.id
    );
    expect(createOnItemRes.status).toBe(400);
    expect((await parseJsonResponse(createOnItemRes, ErrorResponseSchema)).error.code).toBe(
      "BAD_REQUEST"
    );

    const itemCmdOnProjectRes = await postJson(
      `/api/v1/projects/${project.id}/commands`,
      { type: "claim_task" },
      human.id
    );
    expect(itemCmdOnProjectRes.status).toBe(400);
    expect((await parseJsonResponse(itemCmdOnProjectRes, ErrorResponseSchema)).error.code).toBe(
      "BAD_REQUEST"
    );
  });

  it("enforces human-only roles, cross-item approval gate isolation, and status conflicts via HTTP", async () => {
    const project = await seedProject({ key: "ISO" });
    const { actor: human } = await seedActor({
      displayName: "Gate Human",
      role: "human",
      scopes: ["*"],
    });
    const { actor: builder } = await seedActor({
      displayName: "Builder",
      role: "builder_agent",
      scopes: ["*"],
    });
    const { actor: reviewer } = await seedActor({
      displayName: "Reviewer",
      role: "reviewer_agent",
      scopes: ["*"],
    });
    const { actor: triage } = await seedActor({
      displayName: "Triage",
      role: "triage_agent",
      scopes: ["*"],
    });

    const itemARes = await postJson(
      `/api/v1/projects/${project.id}/commands`,
      {
        type: "create_work_item",
        itemType: "feature",
        title: "Item A",
        specMarkdown: "Spec A",
        acceptanceCriteria: ["A passes"],
        status: "ready",
      },
      human.id
    );
    expect(itemARes.status).toBe(201);
    const itemA = (await parseJsonResponse(itemARes, ProjectCommandResponseSchema)).workItem;

    const itemBRes = await postJson(
      `/api/v1/projects/${project.id}/commands`,
      {
        type: "create_work_item",
        itemType: "feature",
        title: "Item B",
        specMarkdown: "Spec B",
        acceptanceCriteria: ["B passes"],
        status: "ready",
      },
      human.id
    );
    expect(itemBRes.status).toBe(201);
    const itemB = (await parseJsonResponse(itemBRes, ProjectCommandResponseSchema)).workItem;

    const humanOnlyPayloads = [
      { type: "approve_spec" },
      { type: "request_spec_changes", reason: "Not allowed" },
      { type: "decide_approval_gate", gateId: "gate-x", decision: "approved" },
      { type: "reset_quarantine" },
    ];
    for (const actor of [builder, reviewer, triage]) {
      for (const payload of humanOnlyPayloads) {
        const res = await postJson(`/api/v1/work-items/${itemA.id}/commands`, payload, actor.id);
        expect(res.status).toBe(403);
        expect((await parseJsonResponse(res, ErrorResponseSchema)).error.code).toBe("FORBIDDEN");
      }
    }

    const approveConflictRes = await postJson(
      `/api/v1/work-items/${itemA.id}/commands`,
      { type: "approve_spec" },
      human.id
    );
    expect(approveConflictRes.status).toBe(409);
    expect((await parseJsonResponse(approveConflictRes, ErrorResponseSchema)).error.code).toBe(
      "CONFLICT"
    );

    const renewSpecConflictRes = await postJson(
      `/api/v1/work-items/${itemA.id}/commands`,
      { type: "renew_specifying_lease", ttlSeconds: 300 },
      human.id
    );
    expect(renewSpecConflictRes.status).toBe(409);
    expect((await parseJsonResponse(renewSpecConflictRes, ErrorResponseSchema)).error.code).toBe(
      "CONFLICT"
    );

    const claimRes = await postJson(
      `/api/v1/work-items/${itemA.id}/commands`,
      { type: "claim_task", ttlSeconds: 300 },
      builder.id
    );
    const claimed = await parseJsonResponse(claimRes, WorkItemCommandResponseSchema);
    expect(claimed.command).toBe("claim_task");
    if (claimed.command !== "claim_task") {
      throw new Error("Expected claim_task response");
    }

    const gateRes = await postJson(
      `/api/v1/work-items/${itemA.id}/commands`,
      {
        type: "request_human_approval",
        fencingToken: claimed.fencingToken,
        gateType: "production_action",
        reason: "Approve item A",
      },
      builder.id
    );
    expect(gateRes.status).toBe(200);
    const gateBody = await parseJsonResponse(gateRes, WorkItemCommandResponseSchema);
    if (gateBody.command !== "request_human_approval") {
      throw new Error("Expected request_human_approval response");
    }

    const crossItemRes = await postJson(
      `/api/v1/work-items/${itemB.id}/commands`,
      {
        type: "decide_approval_gate",
        gateId: gateBody.gate.id,
        decision: "approved",
      },
      human.id
    );
    expect(crossItemRes.status).toBe(404);
    expect((await parseJsonResponse(crossItemRes, ErrorResponseSchema)).error.code).toBe(
      "NOT_FOUND"
    );
  });

  it("drives all 25 public commands end-to-end and preserves legacy REST routes", async () => {
    const project = await seedProject({ key: "LIFE" });
    const { actor: human } = await seedActor({
      displayName: "Lifecycle Human",
      role: "human",
      scopes: ["*"],
    });
    const { actor: triage } = await seedActor({
      displayName: "Lifecycle Triage",
      role: "triage_agent",
      scopes: ["tasks:read", "tasks:write"],
    });
    const { actor: builder } = await seedActor({
      displayName: "Lifecycle Builder",
      role: "builder_agent",
      scopes: ["tasks:read", "tasks:claim", "tasks:write", "approvals:request"],
    });
    const { actor: reviewer } = await seedActor({
      displayName: "Lifecycle Reviewer",
      role: "reviewer_agent",
      scopes: ["tasks:read", "reviews:write", "approvals:request"],
    });

    const createMainRes = await postJson(
      `/api/v1/projects/${project.id}/commands`,
      {
        type: "create_work_item",
        itemType: "feature",
        title: "Lifecycle item",
        specMarkdown: "Full lifecycle specification",
        acceptanceCriteria: ["Passes all command transitions"],
        status: "backlog",
      },
      human.id
    );
    expect(createMainRes.status).toBe(201);
    const mainItem = (await parseJsonResponse(createMainRes, ProjectCommandResponseSchema))
      .workItem;

    const createBlockerRes = await postJson(
      `/api/v1/projects/${project.id}/commands`,
      {
        type: "create_work_item",
        itemType: "feature",
        title: "Blocker item",
        specMarkdown: "Blocks lifecycle item",
        acceptanceCriteria: ["Blocker passes"],
        status: "ready",
      },
      human.id
    );
    expect(createBlockerRes.status).toBe(201);
    const blockerItem = (await parseJsonResponse(createBlockerRes, ProjectCommandResponseSchema))
      .workItem;

    const sendItemCmd = async <C extends WorkItemCommandResponseSchemaType["command"]>(
      itemId: string,
      payload: Record<string, unknown>,
      actorId: string,
      expectedCommand: C
    ): Promise<Extract<WorkItemCommandResponseSchemaType, { command: C }>> => {
      const res = await postJson(`/api/v1/work-items/${itemId}/commands`, payload, actorId);
      expect(res.status, `command ${expectedCommand} status`).toBe(200);
      const parsed = await parseJsonResponse(res, WorkItemCommandResponseSchema);
      expect(parsed.command).toBe(expectedCommand);
      return parsed as Extract<WorkItemCommandResponseSchemaType, { command: C }>;
    };

    const metaRes = await sendItemCmd(
      mainItem.id,
      { type: "update_work_item_metadata", title: "Lifecycle item v2", priority: 1 },
      human.id,
      "update_work_item_metadata"
    );
    expect(metaRes.workItem.title).toBe("Lifecycle item v2");

    const claimSpecRes = await sendItemCmd(
      mainItem.id,
      { type: "claim_specifying", ttlSeconds: 300 },
      triage.id,
      "claim_specifying"
    );
    expect(claimSpecRes.status).toBe("specifying");

    const renewSpecRes = await sendItemCmd(
      mainItem.id,
      { type: "renew_specifying_lease", ttlSeconds: 450 },
      triage.id,
      "renew_specifying_lease"
    );
    expect(renewSpecRes.status).toBe("specifying");

    const toAwaitRes = await sendItemCmd(
      mainItem.id,
      {
        type: "change_status",
        toStatus: "awaiting_spec_approval",
        reason: "Spec drafted",
      },
      triage.id,
      "change_status"
    );
    expect(toAwaitRes.status).toBe("awaiting_spec_approval");

    const transitionDetailRes = await SELF.fetch(
      `https://example.com/api/v1/work-items/${mainItem.id}`,
      { headers: { "X-Dev-Actor-Id": human.id } }
    );
    expect(transitionDetailRes.status).toBe(200);
    const transitionDetail = await parseJsonResponse(
      transitionDetailRes,
      z.object({
        events: z.array(
          z.object({
            eventType: z.string(),
            payload: z.record(z.string(), z.unknown()),
          })
        ),
      })
    );
    expect(transitionDetail.events).toContainEqual(
      expect.objectContaining({
        eventType: "work_item_transitioned",
        payload: expect.objectContaining({
          fromStatus: "specifying",
          toStatus: "awaiting_spec_approval",
          reason: "Spec drafted",
        }),
      })
    );

    const reqChangesRes = await sendItemCmd(
      mainItem.id,
      { type: "request_spec_changes", reason: "Clarify acceptance criteria" },
      human.id,
      "request_spec_changes"
    );
    expect(reqChangesRes.status).toBe("backlog");

    await sendItemCmd(
      mainItem.id,
      { type: "claim_specifying", ttlSeconds: 300 },
      triage.id,
      "claim_specifying"
    );

    await sendItemCmd(
      mainItem.id,
      { type: "change_status", toStatus: "awaiting_spec_approval" },
      triage.id,
      "change_status"
    );

    const approveSpecRes = await sendItemCmd(
      mainItem.id,
      { type: "approve_spec" },
      human.id,
      "approve_spec"
    );
    expect(approveSpecRes.status).toBe("ready");

    const addDepRes = await sendItemCmd(
      mainItem.id,
      { type: "add_dependency", blockerId: blockerItem.id },
      human.id,
      "add_dependency"
    );
    expect(addDepRes.added).toBe(true);
    expect(addDepRes.blockedStatus).toBe("blocked");

    const remDepRes = await sendItemCmd(
      mainItem.id,
      { type: "remove_dependency", blockerId: blockerItem.id },
      human.id,
      "remove_dependency"
    );
    expect(remDepRes.removed).toBe(true);
    expect(remDepRes.unlocked).toBe(true);
    expect(remDepRes.status).toBe("ready");

    const claim1 = await sendItemCmd(
      mainItem.id,
      { type: "claim_task", ttlSeconds: 300 },
      builder.id,
      "claim_task"
    );

    const renew1 = await sendItemCmd(
      mainItem.id,
      { type: "renew_lease", fencingToken: claim1.fencingToken, ttlSeconds: 300 },
      builder.id,
      "renew_lease"
    );
    expect(renew1.fencingToken).toBe(claim1.fencingToken);

    const release1 = await sendItemCmd(
      mainItem.id,
      { type: "release_lease", fencingToken: claim1.fencingToken, reason: "worker_draining" },
      builder.id,
      "release_lease"
    );
    expect(release1.status).toBe("ready");

    const claimAfterRelease = await sendItemCmd(
      mainItem.id,
      { type: "claim_task", ttlSeconds: 300 },
      builder.id,
      "claim_task"
    );
    expect(claimAfterRelease.fencingToken).toBeGreaterThan(claim1.fencingToken);

    const cp1 = await sendItemCmd(
      mainItem.id,
      {
        type: "save_checkpoint",
        fencingToken: claimAfterRelease.fencingToken,
        summary: "Implemented slice",
        nextStep: "Verify tests",
        turnsUsedDelta: 1,
        costUsdDelta: 0.05,
      },
      builder.id,
      "save_checkpoint"
    );
    expect(cp1.status).toBe("in_progress");

    const usage1 = await sendItemCmd(
      mainItem.id,
      {
        type: "record_usage",
        runId: "cmd-run-1",
        runtime: "claude-code",
        turnsDelta: 2,
        costUsdDelta: 0.1,
        costSource: "reported",
      },
      builder.id,
      "record_usage"
    );
    expect(usage1.deduplicated).toBe(false);

    const pause1 = await sendItemCmd(
      mainItem.id,
      {
        type: "pause_for_external",
        fencingToken: claimAfterRelease.fencingToken,
        externalRef: "ext-1",
        checkCommand: "echo ok",
        remainingWork: "Resume after external signal",
      },
      builder.id,
      "pause_for_external"
    );
    expect(pause1.status).toBe("awaiting_external");

    const resume1 = await sendItemCmd(
      mainItem.id,
      { type: "resume_from_external", reason: "Signal received" },
      builder.id,
      "resume_from_external"
    );
    expect(resume1.status).toBe("ready");

    const claim2 = await sendItemCmd(
      mainItem.id,
      { type: "claim_task", ttlSeconds: 300 },
      builder.id,
      "claim_task"
    );

    const block1 = await sendItemCmd(
      mainItem.id,
      { type: "declare_blocker", fencingToken: claim2.fencingToken, reason: "Missing fixture" },
      builder.id,
      "declare_blocker"
    );
    expect(block1.status).toBe("blocked");

    await sendItemCmd(
      mainItem.id,
      { type: "change_status", toStatus: "ready" },
      human.id,
      "change_status"
    );

    const claim3 = await sendItemCmd(
      mainItem.id,
      { type: "claim_task", ttlSeconds: 300 },
      builder.id,
      "claim_task"
    );

    const submit1 = await sendItemCmd(
      mainItem.id,
      {
        type: "submit_for_review",
        fencingToken: claim3.fencingToken,
        summary: "Ready for review",
        filesChanged: ["src/index.ts"],
      },
      builder.id,
      "submit_for_review"
    );
    expect(submit1.status).toBe("in_review");

    const revClaim1 = await sendItemCmd(
      mainItem.id,
      { type: "claim_review", focus: "security", reviewedSha: "abcdef1234567", ttlSeconds: 300 },
      reviewer.id,
      "claim_review"
    );
    const revRenew = await sendItemCmd(
      mainItem.id,
      { type: "renew_review", leaseId: revClaim1.leaseId, ttlSeconds: 300 },
      reviewer.id,
      "renew_review"
    );
    expect(revRenew.leaseId).toBe(revClaim1.leaseId);

    const revRelease = await sendItemCmd(
      mainItem.id,
      { type: "release_review", leaseId: revClaim1.leaseId, reason: "Reassign" },
      reviewer.id,
      "release_review"
    );
    expect(revRelease.released).toBe(true);

    const revClaim2 = await sendItemCmd(
      mainItem.id,
      { type: "claim_review", focus: "security", reviewedSha: "abcdef1234567", ttlSeconds: 300 },
      reviewer.id,
      "claim_review"
    );

    const finding1 = await sendItemCmd(
      mainItem.id,
      {
        type: "record_review_finding",
        verdict: "comment",
        severity: "info",
        body: "Minor note",
        reviewLeaseId: revClaim2.leaseId,
      },
      reviewer.id,
      "record_review_finding"
    );
    expect(finding1.status).toBe("in_review");

    const verdict1 = await sendItemCmd(
      mainItem.id,
      {
        type: "submit_review_verdict",
        focus: "security",
        verdict: "pass",
        reviewedSha: "abcdef1234567",
        summary: "Looks solid",
        reviewLeaseId: revClaim2.leaseId,
      },
      reviewer.id,
      "submit_review_verdict"
    );
    expect(verdict1.status).toBe("in_review");

    const reqGate = await sendItemCmd(
      mainItem.id,
      {
        type: "request_human_approval",
        gateType: "production_action",
        reason: "Approve release",
      },
      human.id,
      "request_human_approval"
    );
    expect(reqGate.status).toBe("awaiting_human_approval");

    const decideGate = await sendItemCmd(
      mainItem.id,
      {
        type: "decide_approval_gate",
        gateId: reqGate.gate.id,
        decision: "approved",
        decisionNote: "Approved",
      },
      human.id,
      "decide_approval_gate"
    );
    expect(decideGate.status).toBe("in_review");

    const quarantineItemRes = await postJson(
      `/api/v1/projects/${project.id}/commands`,
      {
        type: "create_work_item",
        itemType: "chore",
        title: "Budget quarantine item",
        specMarkdown: "Exceeds turns budget",
        acceptanceCriteria: ["Hits budget"],
        status: "ready",
        budget: { maxAgentTurns: 1, maxCostUsd: 10 },
      },
      human.id
    );
    expect(quarantineItemRes.status).toBe(201);
    const quarantineItem = (
      await parseJsonResponse(quarantineItemRes, ProjectCommandResponseSchema)
    ).workItem;

    const qClaim = await sendItemCmd(
      quarantineItem.id,
      { type: "claim_task", ttlSeconds: 300 },
      builder.id,
      "claim_task"
    );
    const qCp = await sendItemCmd(
      quarantineItem.id,
      {
        type: "save_checkpoint",
        fencingToken: qClaim.fencingToken,
        summary: "Hit turn cap",
        nextStep: "Wait for reset",
        turnsUsedDelta: 5,
        costUsdDelta: 0.1,
      },
      builder.id,
      "save_checkpoint"
    );
    expect(qCp.budgetExceeded).toBe(true);
    expect(qCp.status).toBe("quarantined");

    const resetRes = await sendItemCmd(
      quarantineItem.id,
      { type: "reset_quarantine", budgetOverride: { maxAgentTurns: 20 } },
      human.id,
      "reset_quarantine"
    );
    expect(resetRes.status).toBe("ready");
    expect(resetRes.budget.maxAgentTurns).toBe(20);

    const legacyCreateRes = await SELF.fetch(
      `https://example.com/api/v1/projects/${project.id}/work-items`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Dev-Actor-Id": human.id },
        body: JSON.stringify({
          type: "chore",
          title: "Legacy route item",
          specMarkdown: "Legacy route spec",
          acceptanceCriteria: ["Works"],
          status: "backlog",
        }),
      }
    );
    expect(legacyCreateRes.status).toBe(201);
    const legacyCreated = await parseJsonResponse(
      legacyCreateRes,
      z.object({ workItem: z.object({ id: z.string(), status: z.string() }) })
    );

    const legacyPatchRes = await SELF.fetch(
      `https://example.com/api/v1/work-items/${legacyCreated.workItem.id}`,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json", "X-Dev-Actor-Id": human.id },
        body: JSON.stringify({ title: "Legacy route updated", status: "ready" }),
      }
    );
    expect(legacyPatchRes.status).toBe(200);
    const legacyPatched = await parseJsonResponse(
      legacyPatchRes,
      z.object({ workItem: z.object({ title: z.string(), status: z.string() }) })
    );
    expect(legacyPatched.workItem.title).toBe("Legacy route updated");
    expect(legacyPatched.workItem.status).toBe("ready");

    const legacyClaimRes = await SELF.fetch(
      `https://example.com/api/v1/work-items/${legacyCreated.workItem.id}/claim`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Dev-Actor-Id": builder.id },
        body: JSON.stringify({ ttlSeconds: 300 }),
      }
    );
    expect(legacyClaimRes.status).toBe(200);
    const legacyClaim = await parseJsonResponse(
      legacyClaimRes,
      z.object({ fencingToken: z.number().int() })
    );

    const legacyRenewRes = await SELF.fetch(
      `https://example.com/api/v1/work-items/${legacyCreated.workItem.id}/renew`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Dev-Actor-Id": builder.id },
        body: JSON.stringify({ fencingToken: legacyClaim.fencingToken, ttlSeconds: 300 }),
      }
    );
    expect(legacyRenewRes.status).toBe(200);
    const renewedLegacy = await parseJsonResponse(
      legacyRenewRes,
      z.object({ fencingToken: z.number().int() })
    );
    expect(renewedLegacy.fencingToken).toBe(legacyClaim.fencingToken);
  });
});

type WorkItemCommandResponseSchemaType = z.infer<typeof WorkItemCommandResponseSchema>;
