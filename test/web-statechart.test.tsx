import { render } from "@solidjs/web";
import { flush } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildWorkItemStatechartGraph } from "../src/domain/statechart-graph";
import { ALL_WORK_ITEM_STATUSES } from "../src/domain/state-machine";
import type { ProjectRecord, WorkItemDetail, WorkItemRecord } from "../web/src/api";
import { AppSidebarFooter } from "../web/src/components/app/AppSidebarFooter";
import { formatWorkerSummary } from "../web/src/components/app/workerSummary";
import {
  bundleStatechartEdges,
  computeStatechartLayout,
  type StatechartRect,
} from "../web/src/components/statechart/layout";
import { StatechartInspector } from "../web/src/components/StatechartInspector";
import { buildStatechartPath, parseLocation } from "../web/src/router";
import { StatechartView } from "../web/src/views/StatechartView";

const disposers: Array<() => void> = [];

function mountSolid(factory: () => unknown): HTMLElement {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const dispose = render(factory as Parameters<typeof render>[0], host);
  disposers.push(() => {
    dispose();
    host.remove();
  });
  return host;
}

function makeProject(): ProjectRecord {
  return {
    id: "proj-1",
    key: "CORE",
    name: "Core Platform",
    description: "Main project",
    trustBoundaryGlobs: [],
    defaultBudget: {
      maxAttempts: 3,
      maxFixRounds: 2,
      maxAgentTurns: 10,
      maxCostUsd: 2.5,
    },
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

function makeWorkItemDetail(status: WorkItemRecord["status"]): WorkItemDetail {
  const workItem: WorkItemRecord = {
    id: "wi-1",
    projectId: "proj-1",
    itemKey: "CORE-1",
    parentId: null,
    type: "feature",
    title: "Statechart inspector link test",
    specMarkdown: "Verify full statechart link",
    acceptanceCriteria: ["Link points to current status"],
    specFeedback: null,
    status,
    priority: 1,
    targetRepoId: null,
    labels: [],
    lane: null,
    isBrief: false,
    externalWait: null,
    budget: {
      maxAttempts: 3,
      maxFixRounds: 2,
      maxAgentTurns: 10,
      maxCostUsd: 2.5,
    },
    attemptsUsed: 0,
    fixRoundsUsed: 0,
    turnsUsed: 0,
    costUsdUsed: 0,
    activeLeaseActorId: null,
    activeFencingToken: 0,
    leaseExpiresAt: null,
    reviewLeases: [],
    createdBy: "human-1",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };

  return {
    workItem,
    project: makeProject(),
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
    permalink: "http://localhost/tickets/CORE-1",
  };
}

function containsStrictly(outer: StatechartRect, inner: StatechartRect): boolean {
  return (
    inner.x > outer.x &&
    inner.y > outer.y &&
    inner.x + inner.width < outer.x + outer.width &&
    inner.y + inner.height < outer.y + outer.height
  );
}

function rectsOverlap(a: StatechartRect, b: StatechartRect): boolean {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

afterEach(() => {
  while (disposers.length > 0) {
    disposers.pop()?.();
  }
  document.body.innerHTML = "";
});

describe("statechart routing", () => {
  it("parses /statechart paths and builds status deep links", () => {
    expect(parseLocation("/statechart", "")).toEqual({ kind: "statechart", status: null });
    expect(parseLocation("/statechart/", "")).toEqual({ kind: "statechart", status: null });
    expect(parseLocation("/statechart", "?status=in_review")).toEqual({
      kind: "statechart",
      status: "in_review",
    });
    expect(parseLocation("/statechart", "?status=invalid_status")).toEqual({
      kind: "statechart",
      status: null,
    });
    expect(buildStatechartPath()).toBe("/statechart");
    expect(buildStatechartPath("in_progress")).toBe("/statechart?status=in_progress");
  });
});

describe("statechart navigation links", () => {
  it("renders Statechart link in AppSidebarFooter for non-admin users and fires callback", () => {
    const onNavigateStatechart = vi.fn();
    const host = mountSolid(() => (
      <AppSidebarFooter
        hasSelectedProject={false}
        workerSummary={formatWorkerSummary(null)}
        onOpenTelemetry={vi.fn()}
        onOpenNotifications={vi.fn()}
        canReadActors={false}
        isAdminRoute={false}
        onNavigateAdmin={vi.fn()}
        isStatechartRoute={true}
        onNavigateStatechart={onNavigateStatechart}
        onManualClick={vi.fn()}
        devMode={false}
        seeding={false}
        onSeedDemo={vi.fn()}
        theme="system"
        onThemeChange={vi.fn()}
        actor={null}
      />
    ));

    const link = host.querySelector('a[href="/statechart"]');
    expect(link).not.toBeNull();
    expect(link?.textContent?.trim()).toBe("Statechart");
    expect(link?.getAttribute("aria-current")).toBe("page");
    expect(host.querySelector('a[href="/admin"]')).toBeNull();

    link?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    expect(onNavigateStatechart).toHaveBeenCalledTimes(1);
  });

  it("renders Full statechart link in StatechartInspector targeting current status", () => {
    const onNavigateStatechart = vi.fn();
    const host = mountSolid(() => (
      <StatechartInspector
        detail={makeWorkItemDetail("in_review")}
        onNavigateStatechart={onNavigateStatechart}
      />
    ));

    const link = host.querySelector('a[href="/statechart?status=in_review"]');
    expect(link).not.toBeNull();
    expect(link?.textContent).toContain("Full statechart");

    link?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    expect(onNavigateStatechart).toHaveBeenCalledWith("in_review");
  });
});

describe("statechart layout invariants", () => {
  it("keeps all children strictly inside parents, separates orthogonal regions, and places terminals outside running", () => {
    const graph = buildWorkItemStatechartGraph();
    const layout = computeStatechartLayout(graph);

    expect(layout.width).toBeGreaterThan(0);
    expect(layout.height).toBeGreaterThan(0);

    for (const node of graph.nodes) {
      const rect = layout.nodeRects[node.id];
      expect(rect, `missing rect for ${node.id}`).toBeDefined();
      if (!rect) continue;
      expect(rect.width).toBeGreaterThan(0);
      expect(rect.height).toBeGreaterThan(0);
      expect(rect.x).toBeGreaterThanOrEqual(0);
      expect(rect.y).toBeGreaterThanOrEqual(0);
      expect(rect.x + rect.width).toBeLessThanOrEqual(layout.width);
      expect(rect.y + rect.height).toBeLessThanOrEqual(layout.height);

      if (node.parentId) {
        const parentRect = layout.nodeRects[node.parentId];
        expect(parentRect, `missing parent rect for ${node.parentId}`).toBeDefined();
        if (parentRect) {
          expect(
            containsStrictly(parentRect, rect),
            `${node.id} must lie strictly inside ${node.parentId}`
          ).toBe(true);
        }
      }
    }

    const lifecycle = layout.nodeRects["workItem.running.lifecycle"];
    const budgetHealth = layout.nodeRects["workItem.running.budgetHealth"];
    const running = layout.nodeRects["workItem.running"];
    const done = layout.nodeRects["workItem.done"];
    const canceled = layout.nodeRects["workItem.canceled"];

    expect(lifecycle && budgetHealth && !rectsOverlap(lifecycle, budgetHealth)).toBe(true);
    expect(running && done && !rectsOverlap(running, done)).toBe(true);
    expect(running && canceled && !rectsOverlap(running, canceled)).toBe(true);
  });

  it("bundles parallel edges without dropping any edge", () => {
    const graph = buildWorkItemStatechartGraph();
    const bundles = bundleStatechartEdges(graph.edges);
    const totalEdges = bundles.reduce((sum, bundle) => sum + bundle.edges.length, 0);
    expect(totalEdges).toBe(graph.edges.length);
    expect(bundles.length).toBeLessThan(graph.edges.length);
  });
});

describe("StatechartView", () => {
  it("renders heading, SVG metadata, all 14 statuses, boot, and budgetHealth nodes with zero project props", () => {
    const host = mountSolid(() => <StatechartView />);

    expect(host.querySelector("h1")?.textContent?.trim()).toBe("Full Statechart");
    expect(host.querySelector("svg title")?.textContent).toContain("Work item statechart diagram");
    expect(host.querySelector("svg desc")?.textContent).toContain("28 nodes");

    for (const status of ALL_WORK_ITEM_STATUSES) {
      const node = host.querySelector(`[data-node-id$=".${status}"]`);
      expect(node, `expected SVG node for status ${status}`).not.toBeNull();
    }
    expect(host.querySelector('[data-node-id="workItem.running.lifecycle.boot"]')).not.toBeNull();
    expect(host.querySelector('[data-node-id="workItem.running.budgetHealth"]')).not.toBeNull();
    expect(
      host.querySelector('[data-node-id="workItem.running.budgetHealth.within_budget"]')
    ).not.toBeNull();
    expect(host.querySelector('[data-node-id="workItem.running.budgetHealth.warning"]')).not.toBeNull();
    expect(
      host.querySelector('[data-node-id="workItem.running.budgetHealth.breached"]')
    ).not.toBeNull();
  });

  it("applies default event family filters and toggles admin_status to update visible edge count", () => {
    const host = mountSolid(() => <StatechartView />);

    const primaryBtn = host.querySelector('button[data-family="primary"]');
    const substateBtn = host.querySelector('button[data-family="substate"]');
    const budgetBtn = host.querySelector('button[data-family="budget_self"]');
    const adminBtn = host.querySelector('button[data-family="admin_status"]');
    const webhookBtn = host.querySelector('button[data-family="webhook"]');

    expect(primaryBtn?.getAttribute("aria-pressed")).toBe("true");
    expect(substateBtn?.getAttribute("aria-pressed")).toBe("true");
    expect(budgetBtn?.getAttribute("aria-pressed")).toBe("true");
    expect(adminBtn?.getAttribute("aria-pressed")).toBe("false");
    expect(webhookBtn?.getAttribute("aria-pressed")).toBe("false");

    const beforeSummary = host.querySelector('[data-statechart-summary="true"]')?.textContent ?? "";
    expect(beforeSummary).toContain("58/180");

    adminBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    flush();

    expect(adminBtn?.getAttribute("aria-pressed")).toBe("true");
    const afterSummary = host.querySelector('[data-statechart-summary="true"]')?.textContent ?? "";
    expect(afterSummary).toContain("121/180");
  });

  it("highlights initialStatus node and opens its detail panel on load, and handles null safely", () => {
    const host = mountSolid(() => <StatechartView initialStatus="in_review" />);

    const activeNode = host.querySelector(
      '[data-node-id="workItem.running.lifecycle.review.in_review"]'
    );
    expect(activeNode?.getAttribute("data-selected")).toBe("true");
    expect(activeNode?.getAttribute("aria-pressed")).toBe("true");

    const panel = host.querySelector('[data-panel-kind="node"]');
    expect(panel?.getAttribute("data-node-id")).toBe(
      "workItem.running.lifecycle.review.in_review"
    );
    expect(panel?.textContent).toContain("workItem.running.lifecycle.review.in_review");

    const nullHost = mountSolid(() => <StatechartView initialStatus={null} />);
    expect(nullHost.querySelector("h1")?.textContent?.trim()).toBe("Full Statechart");
    expect(nullHost.querySelector('[data-panel-kind="node"]')).toBeNull();
  });

  it("supports keyboard-navigable state and transition directory selection and zoom toggle", () => {
    const host = mountSolid(() => <StatechartView />);

    const svg = host.querySelector('svg[role="group"]');
    expect(svg?.getAttribute("class")).toContain("w-full");

    const actualRadio = Array.from(host.querySelectorAll('[role="radio"]')).find(
      (el) => el.textContent?.trim() === "100%"
    );
    expect(actualRadio).toBeDefined();
    actualRadio?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    flush();
    expect(svg?.getAttribute("class")).toContain("max-w-none");

    const quarantinedRowBtn = Array.from(host.querySelectorAll("table button")).find((btn) =>
      btn.textContent?.includes("Quarantined")
    );
    expect(quarantinedRowBtn).toBeDefined();
    quarantinedRowBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    flush();

    const nodePanel = host.querySelector('[data-panel-kind="node"]');
    expect(nodePanel?.getAttribute("data-node-id")).toBe("workItem.running.lifecycle.quarantined");
    expect(nodePanel?.textContent).toContain("needsHumanAttention");
    expect(nodePanel?.textContent).toContain("Incoming transitions");

    const transitionsRadio = Array.from(host.querySelectorAll('[role="radio"]')).find(
      (el) => el.textContent?.trim() === "Transitions"
    );
    transitionsRadio?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    flush();

    const firstTransitionBtn = host.querySelector("table tbody button");
    expect(firstTransitionBtn).not.toBeNull();
    firstTransitionBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    flush();

    const edgePanel = host.querySelector('[data-panel-kind="edge"]');
    expect(edgePanel).not.toBeNull();
    expect(edgePanel?.querySelector("[data-resolution]")).not.toBeNull();
  });
});
