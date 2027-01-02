import { describe, expect, it } from "vitest";
import type { ProjectInbox, WorkItemDetail, WorkItemRecord } from "../api";
import {
  buildInboxRows,
  DEFAULT_INBOX_ORDER,
  INBOX_ORDER_OPTIONS,
  parseInboxOrderMode,
  sortInboxRows,
} from "./inboxItems";

function makeWorkItem(overrides: Partial<WorkItemRecord> = {}): WorkItemRecord {
  const base: WorkItemRecord = {
    id: "wi-1",
    projectId: "proj-1",
    itemKey: "CORE-1",
    type: "feature",
    parentId: null,
    targetRepoId: null,
    title: "Item",
    specMarkdown: "Spec body",
    specFeedback: null,
    acceptanceCriteria: ["done"],
    status: "awaiting_spec_approval",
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
    updatedAt: "2026-01-02T00:00:00.000Z",
  };
  return { ...base, ...overrides };
}

function makeGate(
  overrides: Partial<ProjectInbox["pendingGates"][number]> = {}
): ProjectInbox["pendingGates"][number] {
  return {
    id: overrides.id ?? "gate-1",
    workItemId: overrides.workItemId ?? "wi-gate",
    itemKey: overrides.itemKey ?? "CORE-1",
    workItemTitle: overrides.workItemTitle ?? "Gate item",
    gateType: overrides.gateType ?? "trust_boundary",
    status: "pending",
    reason: overrides.reason ?? "Needs approval",
    requestedBy: "builder-1",
    decidedBy: null,
    decisionNote: null,
    createdAt: overrides.createdAt ?? "2026-01-01T10:00:00.000Z",
    decidedAt: null,
    ...overrides,
  };
}

function makeDetail(workItem: WorkItemRecord): WorkItemDetail {
  return {
    workItem,
    project: {
      id: "proj-1",
      key: "CORE",
      name: "Core",
      description: "",
      defaultBudget: {
        maxAttempts: 3,
        maxFixRounds: 3,
        maxAgentTurns: 100,
        maxCostUsd: 5,
      },
      trustBoundaryGlobs: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    parent: null,
    children: [],
    targetRepo: null,
    blockers: [],
    blockedItems: [],
    checkpoints: [],
    pullRequests: [],
    reviewVerdicts: [],
    reviewFindings: [],
    approvalGates: [],
    allowedActions: [],
    media: [],
    artifactUris: [],
    events: [],
    roleMessages: [],
    usageEvents: [],
    lastReviewedSha: null,
    openBlockers: [],
    permalink: `http://localhost/tickets/${workItem.itemKey}`,
  };
}

describe("inboxItems", () => {
  it("exposes expected order options and parses valid modes", () => {
    expect(DEFAULT_INBOX_ORDER).toBe("default");
    expect(INBOX_ORDER_OPTIONS).toEqual([
      { value: "default", label: "Default order" },
      { value: "priority-asc", label: "Priority (P0 → P4)" },
      { value: "priority-desc", label: "Priority (P4 → P0)" },
      { value: "updatedAt-desc", label: "Updated (Newest)" },
      { value: "updatedAt-asc", label: "Updated (Oldest)" },
    ]);
    expect(parseInboxOrderMode("default")).toBe("default");
    expect(parseInboxOrderMode("priority-asc")).toBe("priority-asc");
    expect(parseInboxOrderMode("updatedAt-desc")).toBe("updatedAt-desc");
    expect(parseInboxOrderMode("bad")).toBeNull();
    expect(parseInboxOrderMode(null)).toBeNull();
  });

  it("preserves default insertion order and uses authoritative fields over gate fallbacks", () => {
    const sharedSpec = makeWorkItem({
      id: "wi-shared",
      itemKey: "CORE-10",
      title: "Authoritative title",
      priority: 0,
      updatedAt: "2026-01-05T00:00:00.000Z",
      status: "awaiting_spec_approval",
    });
    const gateWithOptionalFields = makeGate({
      id: "g-opt",
      workItemId: "wi-opt",
      itemKey: "CORE-2",
      workItemTitle: "Joined gate",
      workItemPriority: 0,
      workItemUpdatedAt: "2026-01-04T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const gateOlderCreated = makeGate({
      id: "g-fb-1",
      workItemId: "wi-fallback",
      itemKey: "CORE-3",
      workItemTitle: "Fallback gate",
      gateType: "trust_boundary",
      reason: "First reason",
      createdAt: "2026-01-01T12:00:00.000Z",
    });
    const gateNewerCreated = makeGate({
      id: "g-fb-2",
      workItemId: "wi-fallback",
      itemKey: "CORE-3",
      workItemTitle: "Fallback gate",
      gateType: "budget_override",
      reason: "Second reason",
      createdAt: "2026-01-03T12:00:00.000Z",
    });
    const gateInvalidCreated = makeGate({
      id: "g-inv",
      workItemId: "wi-invalid",
      itemKey: "CORE-4",
      workItemTitle: "Invalid timestamp gate",
      createdAt: "not-a-date",
    });
    const specOnly = makeWorkItem({
      id: "wi-spec",
      itemKey: "CORE-5",
      title: "Spec only",
      specMarkdown: "\n  Ship this feature  \nMore",
      priority: 3,
      updatedAt: "2026-01-02T00:00:00.000Z",
    });
    const quarantineOnly = makeWorkItem({
      id: "wi-quar",
      itemKey: "CORE-6",
      title: "Quarantined only",
      status: "quarantined",
      priority: 1,
      updatedAt: "2026-01-06T00:00:00.000Z",
    });

    const inbox: ProjectInbox = {
      projectId: "proj-1",
      pendingGates: [
        makeGate({
          id: "g-shared",
          workItemId: "wi-shared",
          itemKey: "CORE-999",
          workItemTitle: "Stale gate title",
          workItemPriority: 4,
          workItemUpdatedAt: "2026-01-01T00:00:00.000Z",
          reason: "Gate reason",
        }),
        gateWithOptionalFields,
        gateOlderCreated,
        gateNewerCreated,
        gateInvalidCreated,
      ],
      awaitingSpecApprovalItems: [sharedSpec, specOnly],
      quarantinedItems: [quarantineOnly],
      verdictsByWorkItemId: {},
    };

    const rows = buildInboxRows(inbox);
    expect(rows.map((row) => row.id)).toEqual([
      "wi-shared",
      "wi-opt",
      "wi-fallback",
      "wi-invalid",
      "wi-spec",
      "wi-quar",
    ]);

    // Authoritative WorkItemRecord wins over gate-level fields; P0=0 preserved
    expect(rows[0]).toEqual({
      id: "wi-shared",
      itemKey: "CORE-10",
      title: "Authoritative title",
      gateTypes: ["trust_boundary"],
      awaitingSpec: true,
      quarantined: false,
      snippet: "Gate reason",
      priority: 0,
      updatedAt: "2026-01-05T00:00:00.000Z",
    });

    // Gate optional fields preserved including P0=0
    expect(rows[1]?.priority).toBe(0);
    expect(rows[1]?.updatedAt).toBe("2026-01-04T00:00:00.000Z");

    // Fallback to latest valid gate.createdAt and deduplicated gateTypes
    expect(rows[2]?.priority).toBeNull();
    expect(rows[2]?.updatedAt).toBe("2026-01-03T12:00:00.000Z");
    expect(rows[2]?.gateTypes).toEqual(["trust_boundary", "budget_override"]);
    expect(rows[2]?.snippet).toBe("First reason");

    // Invalid timestamp stored as null
    expect(rows[3]?.priority).toBeNull();
    expect(rows[3]?.updatedAt).toBeNull();

    // Spec & quarantine items preserve snippets and metadata
    expect(rows[4]?.snippet).toBe("Ship this feature");
    expect(rows[4]?.priority).toBe(3);
    expect(rows[5]?.snippet).toBe("Quarantined");
    expect(rows[5]?.priority).toBe(1);
  });

  it("falls back to detailsById when gate lacks optional metadata", () => {
    const inbox: ProjectInbox = {
      projectId: "proj-1",
      pendingGates: [
        makeGate({
          id: "g-1",
          workItemId: "wi-det",
          itemKey: "CORE-7",
          workItemTitle: "Old title",
          createdAt: "2026-01-01T00:00:00.000Z",
        }),
      ],
      awaitingSpecApprovalItems: [],
      quarantinedItems: [],
      verdictsByWorkItemId: {},
    };

    const detailItem = makeWorkItem({
      id: "wi-det",
      itemKey: "CORE-7",
      title: "Detail title",
      priority: 0,
      updatedAt: "2026-01-08T00:00:00.000Z",
    });

    const rows = buildInboxRows(inbox, { "wi-det": makeDetail(detailItem) });
    expect(rows[0]?.title).toBe("Detail title");
    expect(rows[0]?.priority).toBe(0);
    expect(rows[0]?.updatedAt).toBe("2026-01-08T00:00:00.000Z");
  });

  it("sorts inbox rows across all 5 modes with missing values last", () => {
    const inbox: ProjectInbox = {
      projectId: "proj-1",
      pendingGates: [
        makeGate({
          id: "g-1",
          workItemId: "wi-missing",
          itemKey: "CORE-9",
          workItemTitle: "Missing",
          createdAt: "invalid",
        }),
        makeGate({
          id: "g-2",
          workItemId: "wi-p4",
          itemKey: "CORE-2",
          workItemTitle: "Low",
          workItemPriority: 4,
          workItemUpdatedAt: "2026-01-05T00:00:00.000Z",
        }),
        makeGate({
          id: "g-3",
          workItemId: "wi-p0-b",
          itemKey: "CORE-10",
          workItemTitle: "Critical B",
          workItemPriority: 0,
          workItemUpdatedAt: "2026-01-03T00:00:00.000Z",
        }),
      ],
      awaitingSpecApprovalItems: [
        makeWorkItem({
          id: "wi-p0-a",
          itemKey: "CORE-3",
          title: "Critical A",
          priority: 0,
          updatedAt: "2026-01-03T00:00:00.000Z",
        }),
      ],
      quarantinedItems: [
        makeWorkItem({
          id: "wi-p1",
          itemKey: "CORE-4",
          title: "High",
          status: "quarantined",
          priority: 1,
          updatedAt: "2026-01-01T00:00:00.000Z",
        }),
      ],
      verdictsByWorkItemId: {},
    };

    const rows = buildInboxRows(inbox);

    expect(sortInboxRows(rows, "default").map((r) => r.itemKey)).toEqual([
      "CORE-9",
      "CORE-2",
      "CORE-10",
      "CORE-3",
      "CORE-4",
    ]);

    expect(sortInboxRows(rows, "priority-asc").map((r) => r.itemKey)).toEqual([
      "CORE-3",
      "CORE-10",
      "CORE-4",
      "CORE-2",
      "CORE-9",
    ]);

    expect(sortInboxRows(rows, "priority-desc").map((r) => r.itemKey)).toEqual([
      "CORE-2",
      "CORE-4",
      "CORE-3",
      "CORE-10",
      "CORE-9",
    ]);

    expect(sortInboxRows(rows, "updatedAt-desc").map((r) => r.itemKey)).toEqual([
      "CORE-2",
      "CORE-3",
      "CORE-10",
      "CORE-4",
      "CORE-9",
    ]);

    expect(sortInboxRows(rows, "updatedAt-asc").map((r) => r.itemKey)).toEqual([
      "CORE-4",
      "CORE-3",
      "CORE-10",
      "CORE-2",
      "CORE-9",
    ]);
  });
});
