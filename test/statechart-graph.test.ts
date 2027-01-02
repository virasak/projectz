import { describe, expect, it } from "vitest";
import { toDirectedGraph, type DirectedGraphNode } from "xstate/graph";
import {
  ALL_WORK_ITEM_STATUSES,
  getWorkItemEventLabel,
  workItemMachine,
  type WorkItemTransitionMeta,
} from "../src/domain/state-machine";
import {
  ALL_STATECHART_EVENT_FAMILIES,
  KNOWN_UNANNOTATED_DYNAMIC_TRANSITIONS,
  STATECHART_EVENT_FAMILY_META,
  buildWorkItemStatechartGraph,
  getWorkItemStatusNodeId,
  resolveInitialStatechartStatus,
} from "../src/domain/statechart-graph";

function hasMetaTargets(meta: unknown): meta is Required<Pick<WorkItemTransitionMeta, "targetStatuses">> {
  return (
    typeof meta === "object" &&
    meta !== null &&
    "targetStatuses" in meta &&
    Array.isArray(meta.targetStatuses) &&
    meta.targetStatuses.length > 0
  );
}

describe("statechart graph extractor", () => {
  const graph = buildWorkItemStatechartGraph();

  it("maps all 14 domain statuses cleanly via getWorkItemStatusNodeId", () => {
    expect(graph.machineId).toBe("workItem");
    expect(graph.rootId).toBe("workItem");
    expect(graph.summary.domainStatusCount).toBe(14);
    expect(ALL_WORK_ITEM_STATUSES).toHaveLength(14);

    const mappedIds = new Set<string>();
    for (const status of ALL_WORK_ITEM_STATUSES) {
      const nodeId = getWorkItemStatusNodeId(graph, status);
      expect(nodeId).not.toBeNull();
      const node = nodeId ? graph.nodesById[nodeId] : undefined;
      expect(node?.domainStatus).toBe(status);
      if (nodeId) {
        mappedIds.add(nodeId);
      }
    }
    expect(mappedIds.size).toBe(14);

    expect(graph.nodesById["workItem.running.lifecycle.specifying.unclaimed"]?.domainStatus).toBeNull();
    expect(graph.nodesById["workItem.running.lifecycle.specifying.claimed"]?.domainStatus).toBeNull();
    expect(
      graph.nodesById["workItem.running.lifecycle.review.in_review.unclaimed"]?.domainStatus
    ).toBeNull();
    expect(
      graph.nodesById["workItem.running.lifecycle.review.in_review.claimed"]?.domainStatus
    ).toBeNull();
  });

  it("preserves compound and parallel hierarchy and regions", () => {
    expect(graph.nodesById.workItem?.type).toBe("compound");
    expect(graph.nodesById.workItem?.region).toBe("root");
    expect(graph.nodesById["workItem.running"]?.type).toBe("parallel");
    expect(graph.nodesById["workItem.running"]?.parentId).toBe("workItem");
    expect(graph.nodesById["workItem.running"]?.childIds).toEqual([
      "workItem.running.lifecycle",
      "workItem.running.budgetHealth",
    ]);

    expect(graph.nodesById["workItem.running.lifecycle"]?.type).toBe("compound");
    expect(graph.nodesById["workItem.running.lifecycle"]?.region).toBe("lifecycle");
    expect(graph.nodesById["workItem.running.budgetHealth"]?.type).toBe("compound");
    expect(graph.nodesById["workItem.running.budgetHealth"]?.region).toBe("budgetHealth");

    expect(graph.nodesById["workItem.running.lifecycle.specifying"]?.childIds).toEqual([
      "workItem.running.lifecycle.specifying.unclaimed",
      "workItem.running.lifecycle.specifying.claimed",
    ]);
    expect(graph.nodesById["workItem.running.lifecycle.active"]?.childIds).toEqual([
      "workItem.running.lifecycle.active.leased",
      "workItem.running.lifecycle.active.in_progress",
    ]);
    expect(graph.nodesById["workItem.running.lifecycle.review"]?.childIds).toEqual([
      "workItem.running.lifecycle.review.in_review",
      "workItem.running.lifecycle.review.awaiting_human_approval",
    ]);
    expect(graph.nodesById["workItem.running.lifecycle.review.in_review"]?.childIds).toEqual([
      "workItem.running.lifecycle.review.in_review.unclaimed",
      "workItem.running.lifecycle.review.in_review.claimed",
    ]);
  });

  it("matches XState v6 initialChildKey and isInitial flags", () => {
    const expectedInitials: Record<string, string> = {
      workItem: "running",
      "workItem.running.lifecycle": "boot",
      "workItem.running.lifecycle.specifying": "unclaimed",
      "workItem.running.lifecycle.active": "leased",
      "workItem.running.lifecycle.review": "in_review",
      "workItem.running.lifecycle.review.in_review": "unclaimed",
      "workItem.running.budgetHealth": "within_budget",
    };

    for (const [parentId, initialKey] of Object.entries(expectedInitials)) {
      const parent = graph.nodesById[parentId];
      expect(parent?.initialChildKey).toBe(initialKey);
      const child = graph.nodesById[`${parentId}.${initialKey}`];
      expect(child?.isInitial).toBe(true);
      for (const siblingId of parent?.childIds ?? []) {
        if (siblingId !== `${parentId}.${initialKey}`) {
          expect(graph.nodesById[siblingId]?.isInitial).toBe(false);
        }
      }
    }

    expect(graph.nodesById["workItem.running"]?.initialChildKey).toBeNull();
  });

  it("marks boot pseudo-state, final states, and propagated tags", () => {
    expect(graph.nodesById["workItem.running.lifecycle.boot"]?.isPseudo).toBe(true);
    expect(graph.nodesById["workItem.running.lifecycle.ready"]?.isPseudo).toBe(false);

    expect(graph.nodesById["workItem.done"]?.type).toBe("final");
    expect(graph.nodesById["workItem.done"]?.tags).toContain("terminal");
    expect(graph.nodesById["workItem.canceled"]?.type).toBe("final");
    expect(graph.nodesById["workItem.canceled"]?.tags).toContain("terminal");

    expect(graph.nodesById["workItem.running.lifecycle.backlog"]?.tags).toContain("backlog");
    expect(graph.nodesById["workItem.running.lifecycle.specifying"]?.tags).toContain("specifying");
    expect(graph.nodesById["workItem.running.lifecycle.specifying.claimed"]?.tags).toContain(
      "hasActiveLease"
    );
    expect(graph.nodesById["workItem.running.lifecycle.ready"]?.tags).toContain("claimable");
    expect(graph.nodesById["workItem.running.lifecycle.changes_requested"]?.tags).toContain(
      "claimable"
    );
    expect(graph.nodesById["workItem.running.lifecycle.active"]?.tags).toContain("hasActiveLease");
    expect(graph.nodesById["workItem.running.lifecycle.review"]?.tags).toContain("inReview");
    expect(graph.nodesById["workItem.running.lifecycle.review.in_review.claimed"]?.tags).toContain(
      "hasActiveLease"
    );
    expect(graph.nodesById["workItem.running.lifecycle.awaiting_external"]?.tags).toEqual(
      expect.arrayContaining(["needsHumanAttention", "awaitingExternal"])
    );
    expect(graph.nodesById["workItem.running.lifecycle.awaiting_spec_approval"]?.tags).toContain(
      "needsHumanAttention"
    );
    expect(
      graph.nodesById["workItem.running.lifecycle.review.awaiting_human_approval"]?.tags
    ).toContain("needsHumanAttention");
    expect(graph.nodesById["workItem.running.lifecycle.blocked"]?.tags).toContain(
      "needsHumanAttention"
    );
    expect(graph.nodesById["workItem.running.lifecycle.quarantined"]?.tags).toContain(
      "needsHumanAttention"
    );
    expect(graph.nodesById["workItem.running.budgetHealth.warning"]?.tags).toContain(
      "budgetWarning"
    );
    expect(graph.nodesById["workItem.running.budgetHealth.breached"]?.tags).toContain(
      "budgetBreached"
    );
  });

  it("resolves all directed graph diagnostics with zero unresolved entries", () => {
    expect(graph.summary.unresolvedDiagnostics).toEqual([]);
    expect(graph.summary.totalDiagnostics).toBeGreaterThan(0);

    const root = toDirectedGraph(workItemMachine);
    const byId = new Map<string, DirectedGraphNode>();
    const collect = (node: DirectedGraphNode): void => {
      byId.set(node.id, node);
      for (const child of node.children) {
        collect(child);
      }
    };
    collect(root);

    const unannotated = new Set<string>();
    for (const diag of root.analysis.diagnostics) {
      const stateNode = byId.get(diag.stateId)?.stateNode;
      const transitions = stateNode
        ? [...(stateNode.always ?? []), ...Array.from(stateNode.transitions.values()).flat()]
        : [];
      const matched =
        transitions.find(
          (t) => t.eventType === diag.eventType && "id" in t && t.id === diag.transitionId
        ) ?? transitions.find((t) => t.eventType === diag.eventType);
      if (!hasMetaTargets(matched?.meta)) {
        unannotated.add(`${diag.stateId}|${diag.eventType}`);
      }
    }

    expect(Array.from(unannotated).sort()).toEqual(
      [...KNOWN_UNANNOTATED_DYNAMIC_TRANSITIONS].sort()
    );
    expect(KNOWN_UNANNOTATED_DYNAMIC_TRANSITIONS).toHaveLength(9);
  });

  it("classifies static, meta, and dynamic_annotation edges accurately", () => {
    const findEdge = (sourceId: string, eventType: string, targetId: string) =>
      graph.edges.find(
        (edge) =>
          edge.sourceId === sourceId &&
          edge.eventType === eventType &&
          edge.targetId === targetId
      );

    expect(findEdge("workItem.running", "MARK_MERGED", "workItem.done")?.resolution).toBe("static");

    expect(
      findEdge(
        "workItem.running.lifecycle.ready",
        "CLAIM_TASK",
        "workItem.running.lifecycle.active.leased"
      )?.resolution
    ).toBe("meta");
    expect(
      findEdge(
        "workItem.running.lifecycle.active",
        "SAVE_CHECKPOINT",
        "workItem.running.lifecycle.active.in_progress"
      )?.resolution
    ).toBe("meta");
    expect(findEdge("workItem.running", "CANCEL", "workItem.canceled")?.resolution).toBe("meta");
    expect(
      findEdge(
        "workItem.running.lifecycle.ready",
        "UPDATE_STATUS",
        "workItem.running.lifecycle.blocked"
      )?.resolution
    ).toBe("meta");
    expect(
      findEdge(
        "workItem.running.lifecycle.ready",
        "WEBHOOK_TRANSITION",
        "workItem.running.lifecycle.blocked"
      )?.resolution
    ).toBe("meta");

    const bootEdge = findEdge(
      "workItem.running.lifecycle.boot",
      "",
      "workItem.running.lifecycle.ready"
    );
    expect(bootEdge?.resolution).toBe("dynamic_annotation");
    expect(bootEdge?.isEventless).toBe(true);

    expect(
      findEdge(
        "workItem.running.lifecycle.active",
        "",
        "workItem.running.lifecycle.quarantined"
      )?.resolution
    ).toBe("dynamic_annotation");
    const renewEdge = findEdge(
      "workItem.running.lifecycle.active",
      "RENEW_LEASE",
      "workItem.running.lifecycle.active"
    );
    expect(renewEdge?.resolution).toBe("dynamic_annotation");
    expect(renewEdge?.isSelfLoop).toBe(true);
    expect(renewEdge?.family).toBe("substate");

    const releaseLeaseEdge = findEdge(
      "workItem.running.lifecycle.active.leased",
      "RELEASE_LEASE",
      "workItem.running.lifecycle.ready"
    );
    expect(releaseLeaseEdge?.resolution).toBe("meta");
    expect(releaseLeaseEdge?.family).toBe("substate");

    expect(
      findEdge(
        "workItem.running",
        "RECORD_USAGE",
        "workItem.running.lifecycle.quarantined"
      )?.resolution
    ).toBe("dynamic_annotation");
    expect(
      findEdge("workItem.running", "RECORD_REVIEW_FINDING", "workItem.running")?.resolution
    ).toBe("dynamic_annotation");
    expect(
      findEdge("workItem.running", "SUBMIT_REVIEW_VERDICT", "workItem.running")?.resolution
    ).toBe("dynamic_annotation");
    expect(
      findEdge(
        "workItem.running.budgetHealth.within_budget",
        "",
        "workItem.running.budgetHealth.warning"
      )?.resolution
    ).toBe("dynamic_annotation");
    expect(
      findEdge(
        "workItem.running.budgetHealth.warning",
        "",
        "workItem.running.budgetHealth.breached"
      )?.resolution
    ).toBe("dynamic_annotation");
    expect(
      findEdge(
        "workItem.running.budgetHealth.breached",
        "",
        "workItem.running.budgetHealth.within_budget"
      )?.resolution
    ).toBe("dynamic_annotation");

    expect(graph.summary.staticEdgeCount).toBe(
      graph.edges.filter((e) => e.resolution === "static").length
    );
    expect(graph.summary.metaEdgeCount).toBe(
      graph.edges.filter((e) => e.resolution === "meta").length
    );
    expect(graph.summary.annotatedEdgeCount).toBe(
      graph.edges.filter((e) => e.resolution === "dynamic_annotation").length
    );
    expect(graph.summary.edgeCount).toBe(
      graph.summary.staticEdgeCount +
        graph.summary.metaEdgeCount +
        graph.summary.annotatedEdgeCount
    );
  });

  it("validates initial statechart status values", () => {
    for (const status of ALL_WORK_ITEM_STATUSES) {
      expect(resolveInitialStatechartStatus(status)).toBe(status);
      expect(resolveInitialStatechartStatus(`  ${status} \n`)).toBe(status);
    }
    expect(resolveInitialStatechartStatus(null)).toBeNull();
    expect(resolveInitialStatechartStatus(undefined)).toBeNull();
    expect(resolveInitialStatechartStatus("")).toBeNull();
    expect(resolveInitialStatechartStatus("   ")).toBeNull();
    expect(resolveInitialStatechartStatus("bogus")).toBeNull();
    expect(resolveInitialStatechartStatus("__proto__")).toBeNull();
  });

  it("defines event family visibility defaults", () => {
    expect(ALL_STATECHART_EVENT_FAMILIES).toHaveLength(5);
    expect(STATECHART_EVENT_FAMILY_META.primary.defaultVisible).toBe(true);
    expect(STATECHART_EVENT_FAMILY_META.substate.defaultVisible).toBe(true);
    expect(STATECHART_EVENT_FAMILY_META.budget_self.defaultVisible).toBe(true);
    expect(STATECHART_EVENT_FAMILY_META.admin_status.defaultVisible).toBe(false);
    expect(STATECHART_EVENT_FAMILY_META.webhook.defaultVisible).toBe(false);
  });

  it("resolves work item event labels including eventless and unknown strings", () => {
    expect(getWorkItemEventLabel("")).toBe("Always (eventless)");
    expect(getWorkItemEventLabel("CLAIM_TASK")).toBe("Claim Task");
    expect(getWorkItemEventLabel("MARK_MERGED")).toBe("Mark Merged");
    expect(getWorkItemEventLabel("CUSTOM_UNKNOWN_EVENT")).toBe("CUSTOM_UNKNOWN_EVENT");
  });
});
