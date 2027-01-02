import type { JSX } from "@solidjs/web";
import { render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  DagNode,
  ProjectBoard,
  ProjectDag,
  ProjectInbox,
  ProjectRecord,
  ProjectTelemetry,
  WorkItemDetail,
  WorkItemRecord,
  WorkItemStatus,
} from "../web/src/api";
import {
  BOARD_ORDER_STORAGE_KEY,
  INBOX_ORDER_STORAGE_KEY,
} from "../web/src/components/app/shellStorage";
import { PaginationBar } from "../web/src/components/ui/PaginationBar";
import { BoardView } from "../web/src/views/BoardView";
import { DagView } from "../web/src/views/DagView";
import { InboxView } from "../web/src/views/InboxView";
import { TelemetryView } from "../web/src/views/TelemetryView";

const disposers: Array<() => void> = [];

function mountSolid(factory: () => JSX.Element): HTMLElement {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const dispose = render(factory, host);
  disposers.push(() => {
    dispose();
    host.remove();
  });
  return host;
}

function cleanupAll() {
  while (disposers.length > 0) {
    disposers.pop()?.();
  }
}

afterEach(() => {
  cleanupAll();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.localStorage.removeItem(BOARD_ORDER_STORAGE_KEY);
  window.localStorage.removeItem(INBOX_ORDER_STORAGE_KEY);
});

function makeCountsByStatus(
  overrides?: Partial<Record<WorkItemStatus, number>>
): Record<WorkItemStatus, number> {
  return {
    backlog: 0,
    specifying: 0,
    awaiting_spec_approval: 0,
    ready: 0,
    leased: 0,
    in_progress: 0,
    awaiting_external: 0,
    in_review: 0,
    changes_requested: 0,
    awaiting_human_approval: 0,
    blocked: 0,
    done: 0,
    quarantined: 0,
    canceled: 0,
    ...overrides,
  };
}

function makeProject(overrides?: Partial<ProjectRecord>): ProjectRecord {
  return {
    id: "proj-1",
    key: "CORE",
    name: "Core Platform",
    description: "Control plane project",
    defaultBudget: {
      maxAttempts: 3,
      maxFixRounds: 2,
      maxAgentTurns: 10,
      maxCostUsd: 2.5,
    },
    trustBoundaryGlobs: ["src/auth/**"],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeWorkItem(index: number, overrides?: Partial<WorkItemRecord>): WorkItemRecord {
  const num = index + 1;
  const isoDay = String(((index % 28) + 1)).padStart(2, "0");
  return {
    id: `wi-${num}`,
    projectId: "proj-1",
    itemKey: `CORE-${num}`,
    parentId: null,
    type: "feature",
    title: `Work item ${num}`,
    specMarkdown: "Spec details",
    acceptanceCriteria: ["Passes tests"],
    specFeedback: null,
    status: "ready",
    priority: index % 5,
    targetRepoId: "repo-1",
    labels: [],
    lane: index % 2 === 0 ? "ui" : "api",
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
    turnsUsed: 1,
    costUsdUsed: 0.25,
    activeLeaseActorId: null,
    activeFencingToken: 0,
    leaseExpiresAt: null,
    reviewLeases: [],
    createdBy: "human-1",
    createdAt: `2026-01-${isoDay}T00:00:00.000Z`,
    updatedAt: `2026-01-${isoDay}T00:00:00.000Z`,
    ...overrides,
  };
}

function makeBoard(items: WorkItemRecord[], project = makeProject()): ProjectBoard {
  const counts = makeCountsByStatus();
  for (const item of items) {
    counts[item.status] += 1;
  }
  return {
    project,
    countsByStatus: counts,
    items,
    verdictsByWorkItemId: {},
    usageByWorkItemId: {},
  };
}

function makeDag(nodes: DagNode[], projectId = "proj-1"): ProjectDag {
  const layers: Record<string, number> = {};
  const unlockImpact: Record<string, number> = {};
  for (const node of nodes) {
    layers[node.id] = 0;
    unlockImpact[node.id] = 0;
  }
  return {
    projectId,
    nodes,
    edges: [],
    metrics: {
      layers,
      unlockImpact,
      criticalPathIds: nodes[0] ? [nodes[0].id] : [],
    },
  };
}

function makeTelemetry(items: WorkItemRecord[], projectId = "proj-1"): ProjectTelemetry {
  const counts = makeCountsByStatus();
  for (const item of items) {
    counts[item.status] += 1;
  }
  return {
    projectId,
    totalWorkItems: items.length,
    countsByStatus: counts,
    totals: {
      attemptsUsed: 0,
      fixRoundsUsed: 0,
      turnsUsed: items.length,
      costUsdUsed: items.length * 0.25,
      runCount: items.length,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      unpricedRunCount: 0,
      costSources: { reported: items.length, estimated: 0, unpriced: 0 },
    },
    activeLeases: 0,
    pendingApprovals: 0,
    openPullRequests: 0,
    actorRoleBreakdown: [],
    modelUsageBreakdown: [],
    modelsByWorkItemId: {},
    usageByWorkItemId: {},
    items,
  };
}

async function selectDropdownOption(
  root: ParentNode,
  triggerLabel: string,
  optionLabel: string
): Promise<void> {
  const trigger = root.querySelector<HTMLElement>(`[aria-label="${triggerLabel}"]`);
  expect(trigger).not.toBeNull();
  trigger?.click();
  flush();
  const option = await vi.waitFor(() => {
    const found = Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (el) => (el.textContent ?? "").trim() === optionLabel || (el.textContent ?? "").includes(optionLabel)
    );
    expect(found).toBeDefined();
    return found as HTMLElement;
  });
  option.click();
  flush();
}

describe("PaginationBar", () => {
  it("hides when items fit on the default single page and shows when exceeding it", () => {
    const hiddenHost = mountSolid(() => (
      <PaginationBar
        ariaLabel="Items pagination"
        page={1}
        pageSize={25}
        totalItems={25}
        defaultPageSize={25}
        onPageChange={vi.fn()}
      />
    ));
    expect(hiddenHost.querySelector("[data-pagination]")).toBeNull();

    cleanupAll();
    const visibleHost = mountSolid(() => (
      <PaginationBar
        ariaLabel="Items pagination"
        page={1}
        pageSize={25}
        totalItems={26}
        defaultPageSize={25}
        showPageSizeSelect={true}
        onPageChange={vi.fn()}
        onPageSizeChange={vi.fn()}
      />
    ));
    const nav = visibleHost.querySelector('nav[aria-label="Items pagination"]');
    expect(nav).not.toBeNull();
    const range = nav?.querySelector("[data-pagination-range]");
    expect(range?.textContent).toBe("1–25 of 26");
    expect(range?.className).toContain("tabular-nums");
    expect(nav?.textContent).toContain("Page 1 of 2");
    expect(nav?.querySelector<HTMLButtonElement>('button[aria-label="Previous page"]')?.disabled).toBe(
      true
    );
    expect(nav?.querySelector<HTMLButtonElement>('button[aria-label="Next page"]')?.disabled).toBe(
      false
    );
    expect(
      nav?.querySelector('[aria-label="Items pagination rows per page"]')
    ).not.toBeNull();
  });

  it("stays visible with disabled Prev/Next when pageSize differs from defaultPageSize on 1 page", async () => {
    const onPageSizeChange = vi.fn();
    const host = mountSolid(() => (
      <PaginationBar
        ariaLabel="Budget pagination"
        page={1}
        pageSize={50}
        totalItems={30}
        defaultPageSize={25}
        showPageSizeSelect={true}
        onPageChange={vi.fn()}
        onPageSizeChange={onPageSizeChange}
      />
    ));

    const nav = host.querySelector('nav[aria-label="Budget pagination"]');
    expect(nav).not.toBeNull();
    expect(nav?.querySelector("[data-pagination-range]")?.textContent).toBe("1–30 of 30");
    expect(nav?.querySelector<HTMLButtonElement>('button[aria-label="Previous page"]')?.disabled).toBe(
      true
    );
    expect(nav?.querySelector<HTMLButtonElement>('button[aria-label="Next page"]')?.disabled).toBe(
      true
    );

    await selectDropdownOption(host, "Budget pagination rows per page", "10");
    expect(onPageSizeChange).toHaveBeenCalledWith(10);
  });

  it("renders compact mode with icon-only buttons and no page-size selector", () => {
    const onPageChange = vi.fn();
    const host = mountSolid(() => (
      <PaginationBar
        ariaLabel="Ready pagination"
        page={2}
        pageSize={10}
        totalItems={25}
        defaultPageSize={10}
        compact={true}
        showPageSizeSelect={true}
        onPageChange={onPageChange}
        onPageSizeChange={vi.fn()}
      />
    ));

    const nav = host.querySelector('nav[aria-label="Ready pagination"]');
    expect(nav).not.toBeNull();
    expect(nav?.getAttribute("data-pagination-compact")).toBe("true");
    expect(nav?.querySelector("[data-pagination-range]")?.textContent).toBe("11–20 of 25");
    expect(nav?.querySelector('[aria-label="Ready pagination rows per page"]')).toBeNull();
    expect(nav?.textContent).not.toContain("Page 2 of 3");

    nav?.querySelector<HTMLButtonElement>('button[aria-label="Previous page"]')?.click();
    expect(onPageChange).toHaveBeenCalledWith(1);
    nav?.querySelector<HTMLButtonElement>('button[aria-label="Next page"]')?.click();
    expect(onPageChange).toHaveBeenCalledWith(3);
  });

  it("disables Next on the last page", () => {
    const host = mountSolid(() => (
      <PaginationBar
        ariaLabel="List pagination"
        page={3}
        pageSize={10}
        totalItems={25}
        defaultPageSize={10}
        onPageChange={vi.fn()}
      />
    ));
    const nav = host.querySelector('nav[aria-label="List pagination"]');
    expect(nav?.querySelector<HTMLButtonElement>('button[aria-label="Previous page"]')?.disabled).toBe(
      false
    );
    expect(nav?.querySelector<HTMLButtonElement>('button[aria-label="Next page"]')?.disabled).toBe(
      true
    );
  });
});

describe("BoardView pagination", () => {
  it("paginates Kanban columns independently, preserves full counts, resets on filter/order/project change, and clamps on shrink", async () => {
    const readyItems = Array.from({ length: 14 }, (_, i) =>
      makeWorkItem(i, { id: `r-${i + 1}`, itemKey: `CORE-${i + 1}`, status: "ready", priority: 1 })
    );
    const doneItems = Array.from({ length: 12 }, (_, i) =>
      makeWorkItem(i + 20, {
        id: `d-${i + 1}`,
        itemKey: `CORE-${i + 21}`,
        status: "done",
        priority: 1,
      })
    );
    const [board, setBoard] = createSignal<ProjectBoard>(makeBoard([...readyItems, ...doneItems]));

    const host = mountSolid(() => (
      <BoardView
        board={board()}
        viewMode="board"
        onViewModeChange={vi.fn()}
        canWriteTasks={false}
        onSelectWorkItem={vi.fn()}
        onOpenNewItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    const readyCol = () => host.querySelector('section[data-column-id="ready"]') as HTMLElement;
    const doneCol = () => host.querySelector('section[data-column-id="terminal"]') as HTMLElement;

    expect(readyCol().querySelectorAll("ul > li")).toHaveLength(10);
    expect(readyCol().querySelector("header")?.textContent).toContain("14");
    expect(doneCol().querySelectorAll("ul > li")).toHaveLength(10);
    expect(doneCol().querySelector("header")?.textContent).toContain("12");

    readyCol().querySelector<HTMLButtonElement>('button[aria-label="Next page"]')?.click();
    flush();
    expect(readyCol().querySelectorAll("ul > li")).toHaveLength(4);
    expect(readyCol().querySelector("[data-pagination-range]")?.textContent).toBe("11–14 of 14");
    expect(doneCol().querySelector("[data-pagination-range]")?.textContent).toBe("1–10 of 12");

    setBoard(makeBoard([...readyItems.slice(0, 5), ...doneItems]));
    flush();
    expect(readyCol().querySelectorAll("ul > li")).toHaveLength(5);
    expect(readyCol().querySelector("[data-pagination]")).toBeNull();

    setBoard(makeBoard([...readyItems, ...doneItems]));
    flush();
    expect(readyCol().querySelector("[data-pagination-range]")?.textContent).toBe("1–10 of 14");

    readyCol().querySelector<HTMLButtonElement>('button[aria-label="Next page"]')?.click();
    flush();
    expect(readyCol().querySelector("[data-pagination-range]")?.textContent).toBe("11–14 of 14");
    const searchInput = host.querySelector<HTMLInputElement>('input[type="search"]');
    expect(searchInput).not.toBeNull();
    if (searchInput) {
      searchInput.value = "Work item";
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      flush();
    }
    expect(readyCol().querySelector("[data-pagination-range]")?.textContent).toBe("1–10 of 14");

    readyCol().querySelector<HTMLButtonElement>('button[aria-label="Next page"]')?.click();
    flush();
    expect(readyCol().querySelector("[data-pagination-range]")?.textContent).toBe("11–14 of 14");
    await selectDropdownOption(host, "Order by", "Updated (Newest)");
    expect(readyCol().querySelector("[data-pagination-range]")?.textContent).toBe("1–10 of 14");

    readyCol().querySelector<HTMLButtonElement>('button[aria-label="Next page"]')?.click();
    flush();
    expect(readyCol().querySelector("[data-pagination-range]")?.textContent).toBe("11–14 of 14");
    setBoard(
      makeBoard([...readyItems, ...doneItems], makeProject({ id: "proj-2", key: "NEW" }))
    );
    flush();
    expect(readyCol().querySelector("[data-pagination-range]")?.textContent).toBe("1–10 of 14");

    doneCol().querySelector<HTMLButtonElement>('button[aria-label="Next page"]')?.click();
    flush();
    expect(doneCol().querySelector("[data-pagination-range]")?.textContent).toBe("11–12 of 12");
    await selectDropdownOption(host, "Filter by status", "Done");
    expect(doneCol().querySelector("[data-pagination-range]")?.textContent).toBe("1–10 of 12");

    await selectDropdownOption(host, "Filter by status", "All statuses");
    readyCol().querySelector<HTMLButtonElement>('button[aria-label="Next page"]')?.click();
    flush();
    expect(readyCol().querySelector("[data-pagination-range]")?.textContent).toBe("11–14 of 14");
    await selectDropdownOption(host, "Filter by lane", "ui");
    expect(readyCol().querySelectorAll("ul > li")).toHaveLength(7);
  });

  it("paginates List view at 25 rows, supports page-size Select, resets on sort/filter/project change, and clamps on shrink", async () => {
    const items = Array.from({ length: 32 }, (_, i) => makeWorkItem(i, { status: "ready" }));
    const [board, setBoard] = createSignal<ProjectBoard>(makeBoard(items));

    const host = mountSolid(() => (
      <BoardView
        board={board()}
        viewMode="list"
        onViewModeChange={vi.fn()}
        canWriteTasks={false}
        onSelectWorkItem={vi.fn()}
        onOpenNewItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    const caption = () => host.querySelector("table caption")?.textContent?.trim() ?? "";
    const rowCount = () => host.querySelectorAll("tbody tr").length;
    const pagination = () => host.querySelector('nav[aria-label="Work items list pagination"]');

    expect(rowCount()).toBe(25);
    expect(caption()).toBe("Work items list (1–25 of 32)");
    expect(pagination()?.closest(".responsive-table-wrap")).toBeNull();

    pagination()?.querySelector<HTMLButtonElement>('button[aria-label="Next page"]')?.click();
    flush();
    expect(rowCount()).toBe(7);
    expect(caption()).toBe("Work items list (26–32 of 32)");

    await selectDropdownOption(host, "Work items list pagination rows per page", "10");
    expect(rowCount()).toBe(10);
    expect(caption()).toBe("Work items list (1–10 of 32)");

    pagination()?.querySelector<HTMLButtonElement>('button[aria-label="Next page"]')?.click();
    flush();
    expect(caption()).toBe("Work items list (11–20 of 32)");
    await selectDropdownOption(host, "Work items list pagination rows per page", "50");
    expect(rowCount()).toBe(32);
    expect(caption()).toBe("Work items list (1–32 of 32)");
    expect(pagination()).not.toBeNull();

    await selectDropdownOption(host, "Work items list pagination rows per page", "10");
    pagination()?.querySelector<HTMLButtonElement>('button[aria-label="Next page"]')?.click();
    flush();
    expect(caption()).toBe("Work items list (11–20 of 32)");
    const keyHeaderBtn = Array.from(host.querySelectorAll("thead button")).find((b) =>
      (b.textContent ?? "").includes("Key")
    );
    keyHeaderBtn?.click();
    flush();
    expect(caption()).toBe("Work items list (1–10 of 32)");

    pagination()?.querySelector<HTMLButtonElement>('button[aria-label="Next page"]')?.click();
    flush();
    pagination()?.querySelector<HTMLButtonElement>('button[aria-label="Next page"]')?.click();
    flush();
    expect(caption()).toBe("Work items list (21–30 of 32)");
    setBoard(makeBoard(items.slice(0, 15)));
    flush();
    expect(rowCount()).toBe(5);
    expect(caption()).toBe("Work items list (11–15 of 15)");

    setBoard(makeBoard(items, makeProject({ id: "proj-2", key: "OTH" })));
    flush();
    expect(caption()).toBe("Work items list (1–10 of 32)");
  });
});

describe("DagView pagination", () => {
  it("paginates table at 25 rows while keeping full SVG graph, header count, and Add Dependency selector", async () => {
    const nodes: DagNode[] = Array.from({ length: 30 }, (_, i) => ({
      id: `n-${i + 1}`,
      itemKey: `CORE-${String(i + 1).padStart(2, "0")}`,
      title: `Node ${i + 1}`,
      status: "ready",
      priority: 1,
      type: "feature",
    }));
    const [dag, setDag] = createSignal<ProjectDag>(makeDag(nodes, "proj-1"));

    const host = mountSolid(() => (
      <DagView dag={dag()} canWriteTasks={true} onSelectWorkItem={vi.fn()} onMutated={vi.fn()} />
    ));

    const caption = () => host.querySelector("table caption")?.textContent?.trim() ?? "";
    const rowCount = () => host.querySelectorAll("tbody tr").length;
    const pagination = () => host.querySelector('nav[aria-label="Dependency table pagination"]');

    expect(rowCount()).toBe(25);
    expect(caption()).toBe("Topological dependency table (1–25 of 30 items)");
    expect(host.querySelectorAll("svg .dag-node")).toHaveLength(30);
    expect(host.querySelector("p")?.textContent).toContain("30 items");
    expect(pagination()?.closest(".responsive-table-wrap")).toBeNull();

    const blockerTrigger = Array.from(host.querySelectorAll<HTMLElement>("form button")).find(
      (btn) => (btn.textContent ?? "").includes("Select blocker")
    );
    blockerTrigger?.click();
    flush();
    await vi.waitFor(() => {
      const hasLast = Array.from(document.body.querySelectorAll('[role="option"]')).some((el) =>
        (el.textContent ?? "").includes("CORE-30")
      );
      expect(hasLast).toBe(true);
    });
    blockerTrigger?.click();
    flush();

    pagination()?.querySelector<HTMLButtonElement>('button[aria-label="Next page"]')?.click();
    flush();
    expect(rowCount()).toBe(5);
    expect(caption()).toBe("Topological dependency table (26–30 of 30 items)");

    setDag(makeDag(nodes.slice(0, 20), "proj-1"));
    flush();
    expect(rowCount()).toBe(20);
    expect(caption()).toBe("Topological dependency table (1–20 of 20 items)");

    setDag(makeDag(nodes, "proj-1"));
    flush();
    pagination()?.querySelector<HTMLButtonElement>('button[aria-label="Next page"]')?.click();
    flush();
    expect(caption()).toBe("Topological dependency table (26–30 of 30 items)");
    setDag(makeDag(nodes, "proj-2"));
    flush();
    expect(caption()).toBe("Topological dependency table (1–25 of 30 items)");
  });
});

describe("TelemetryView pagination", () => {
  it("paginates Per-Item Budget Utilization table while keeping KPIs project-wide", () => {
    const items = Array.from({ length: 28 }, (_, i) => makeWorkItem(i));
    const [telemetry, setTelemetry] = createSignal<ProjectTelemetry>(makeTelemetry(items, "proj-1"));
    const [projectId, setProjectId] = createSignal("proj-1");

    const host = mountSolid(() => (
      <TelemetryView
        telemetry={telemetry()}
        fallbackItems={telemetry().items}
        projectId={projectId()}
        projectKey="CORE"
        onSelectWorkItem={vi.fn()}
      />
    ));

    const budgetTable = () => {
      const cap = Array.from(host.querySelectorAll("caption")).find((c) =>
        (c.textContent ?? "").includes("Per-Item Budget Utilization")
      );
      return cap?.closest("table") ?? null;
    };
    const pagination = () => host.querySelector('nav[aria-label="Per-item budget pagination"]');

    expect(budgetTable()?.querySelector("caption")?.textContent?.trim()).toBe(
      "Per-Item Budget Utilization (1–25 of 28)"
    );
    expect(budgetTable()?.querySelectorAll("tbody tr")).toHaveLength(25);
    expect(host.textContent).toContain("28 total work items");
    expect(pagination()?.closest(".responsive-table-wrap")).toBeNull();

    pagination()?.querySelector<HTMLButtonElement>('button[aria-label="Next page"]')?.click();
    flush();
    expect(budgetTable()?.querySelector("caption")?.textContent?.trim()).toBe(
      "Per-Item Budget Utilization (26–28 of 28)"
    );
    expect(budgetTable()?.querySelectorAll("tbody tr")).toHaveLength(3);

    setProjectId("proj-2");
    setTelemetry(makeTelemetry(items, "proj-2"));
    flush();
    expect(budgetTable()?.querySelector("caption")?.textContent?.trim()).toBe(
      "Per-Item Budget Utilization (1–25 of 28)"
    );

    pagination()?.querySelector<HTMLButtonElement>('button[aria-label="Next page"]')?.click();
    flush();
    setTelemetry(makeTelemetry(items.slice(0, 12), "proj-2"));
    flush();
    expect(budgetTable()?.querySelector("caption")?.textContent?.trim()).toBe(
      "Per-Item Budget Utilization (1–12 of 12)"
    );
    expect(budgetTable()?.querySelectorAll("tbody tr")).toHaveLength(12);
  });
});

describe("InboxView pagination", () => {
  it("paginates listbox at 25 rows with compact pager, preserves header counts, resets on order/project change, and clamps safely", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({}), { status: 404 }))
    );

    const makeInbox = (count: number, projectId = "proj-1"): ProjectInbox => ({
      projectId,
      pendingGates: Array.from({ length: count }, (_, i) => ({
        id: `gate-${i + 1}`,
        projectId,
        workItemId: `wi-${i + 1}`,
        itemKey: `CORE-${i + 1}`,
        workItemTitle: `Approval item ${i + 1}`,
        workItemPriority: i % 5,
        workItemUpdatedAt: `2026-01-${String((i % 28) + 1).padStart(2, "0")}T00:00:00.000Z`,
        gateType: "trust_boundary",
        reason: "Touches auth",
        requestedBy: "builder-1",
        status: "pending",
        decidedBy: null,
        decisionNote: null,
        createdAt: `2026-01-${String((i % 28) + 1).padStart(2, "0")}T00:00:00.000Z`,
        decidedAt: null,
      })),
      quarantinedItems: [],
      awaitingSpecApprovalItems: [],
      trustBoundaryGlobs: [],
      verdictsByWorkItemId: {},
    });

    const [inbox, setInbox] = createSignal<ProjectInbox>(makeInbox(30, "proj-1"));

    const host = mountSolid(() => (
      <InboxView
        inbox={inbox()}
        refreshNonce={0}
        onSelectWorkItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));

    const listPane = () => host.querySelector('[data-inbox-pane="list"]') as HTMLElement;
    const options = () => listPane().querySelectorAll('[role="option"]');
    const pagination = () => host.querySelector('nav[aria-label="Approval inbox pagination"]');

    expect(options()).toHaveLength(25);
    expect(host.textContent).toContain("30 pending approval gate(s)");
    expect(pagination()?.getAttribute("data-pagination-compact")).toBe("true");
    expect(pagination()?.closest('[role="listbox"]')).toBeNull();
    expect(pagination()?.querySelector("[data-pagination-range]")?.textContent).toBe("1–25 of 30");

    pagination()?.querySelector<HTMLButtonElement>('button[aria-label="Next page"]')?.click();
    flush();
    expect(options()).toHaveLength(5);
    expect(pagination()?.querySelector("[data-pagination-range]")?.textContent).toBe("26–30 of 30");

    await selectDropdownOption(host, "Order by", "Priority (P0 → P4)");
    expect(options()).toHaveLength(25);
    expect(pagination()?.querySelector("[data-pagination-range]")?.textContent).toBe("1–25 of 30");

    pagination()?.querySelector<HTMLButtonElement>('button[aria-label="Next page"]')?.click();
    flush();
    setInbox(makeInbox(20, "proj-1"));
    flush();
    expect(options()).toHaveLength(20);
    expect(host.querySelector('[data-inbox-pane="reading"] h2')?.textContent).toBeTruthy();

    setInbox(makeInbox(30, "proj-1"));
    flush();
    pagination()?.querySelector<HTMLButtonElement>('button[aria-label="Next page"]')?.click();
    flush();
    expect(pagination()?.querySelector("[data-pagination-range]")?.textContent).toBe("26–30 of 30");
    setInbox(makeInbox(30, "proj-2"));
    flush();
    expect(pagination()?.querySelector("[data-pagination-range]")?.textContent).toBe("1–25 of 30");
  });

  function stubInboxFetchNotFound() {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({}), { status: 404 }))
    );
  }

  function makePendingGate(
    index: number,
    options?: {
      id?: string;
      projectId?: string;
      workItemId?: string;
      itemKey?: string;
      title?: string;
      priority?: number;
      updatedAt?: string;
    }
  ): ProjectInbox["pendingGates"][number] {
    const num = index + 1;
    const projectId = options?.projectId ?? "proj-1";
    const keyPrefix = projectId === "proj-1" ? "CORE" : "ALT";
    const ts =
      options?.updatedAt ?? `2026-01-${String((index % 28) + 1).padStart(2, "0")}T00:00:00.000Z`;
    return {
      id: options?.id ?? `gate-${projectId}-${num}`,
      projectId,
      workItemId: options?.workItemId ?? `wi-${num}`,
      itemKey: options?.itemKey ?? `${keyPrefix}-${num}`,
      workItemTitle: options?.title ?? `${keyPrefix} approval item ${num}`,
      workItemPriority: options?.priority ?? index % 5,
      workItemUpdatedAt: ts,
      gateType: "trust_boundary",
      reason: "Touches auth",
      requestedBy: "builder-1",
      status: "pending",
      decidedBy: null,
      decisionNote: null,
      createdAt: ts,
      decidedAt: null,
    };
  }

  function makeGateInbox(
    gates: ProjectInbox["pendingGates"],
    projectId = "proj-1"
  ): ProjectInbox {
    return {
      projectId,
      pendingGates: gates,
      quarantinedItems: [],
      awaitingSpecApprovalItems: [],
      trustBoundaryGlobs: [],
      verdictsByWorkItemId: {},
    };
  }

  function makeWorkItemDetail(item: WorkItemRecord): WorkItemDetail {
    return {
      workItem: item,
      project: makeProject({ id: item.projectId, key: item.itemKey.split("-")[0] ?? "CORE" }),
      parent: null,
      children: [],
      targetRepo: null,
      checkpoints: [],
      blockers: [],
      blockedItems: [],
      pullRequests: [],
      reviewFindings: [],
      reviewVerdicts: [],
      lastReviewedSha: null,
      openBlockers: [],
      media: [],
      approvalGates: [],
      allowedActions: [],
      events: [],
      roleMessages: [],
      usageEvents: [],
      artifactUris: [],
    };
  }

  function mountInbox(initialInbox: ProjectInbox) {
    const [inbox, setInbox] = createSignal<ProjectInbox>(initialInbox);
    const host = mountSolid(() => (
      <InboxView
        inbox={inbox()}
        refreshNonce={0}
        onSelectWorkItem={vi.fn()}
        onMutated={vi.fn()}
      />
    ));
    const listPane = () => host.querySelector('[data-inbox-pane="list"]') as HTMLElement | null;
    const readingPane = () =>
      host.querySelector('[data-inbox-pane="reading"]') as HTMLElement | null;
    const pagination = () => host.querySelector('nav[aria-label="Approval inbox pagination"]');
    const rangeText = () =>
      pagination()?.querySelector("[data-pagination-range]")?.textContent ?? null;
    const selectedOption = () =>
      listPane()?.querySelector<HTMLElement>('[role="option"][aria-selected="true"]') ?? null;
    const readingKey = () => readingPane()?.querySelector(".font-mono")?.textContent?.trim() ?? null;
    const readingTitle = () => readingPane()?.querySelector("h2")?.textContent?.trim() ?? null;
    const optionByKey = (itemKey: string) =>
      Array.from(listPane()?.querySelectorAll<HTMLElement>('[role="option"]') ?? []).find((el) =>
        (el.textContent ?? "").includes(itemKey)
      ) ?? null;
    const clickNext = () => {
      pagination()?.querySelector<HTMLButtonElement>('button[aria-label="Next page"]')?.click();
      flush();
    };
    const clickPrev = () => {
      pagination()?.querySelector<HTMLButtonElement>('button[aria-label="Previous page"]')?.click();
      flush();
    };
    const expectSelected = (itemKey: string, title?: string) => {
      const option = selectedOption();
      expect(option).not.toBeNull();
      expect(option?.textContent).toContain(itemKey);
      expect(readingKey()).toBe(itemKey);
      if (title !== undefined) {
        expect(readingTitle()).toBe(title);
      }
    };
    return {
      host,
      setInbox,
      listPane,
      readingPane,
      pagination,
      rangeText,
      selectedOption,
      readingKey,
      readingTitle,
      optionByKey,
      clickNext,
      clickPrev,
      expectSelected,
    };
  }

  it("highlights and displays the first row of the new page after clicking Next and Previous page", () => {
    stubInboxFetchNotFound();
    const gates = Array.from({ length: 30 }, (_, i) => makePendingGate(i));
    const view = mountInbox(makeGateInbox(gates));

    expect(view.rangeText()).toBe("1–25 of 30");
    view.expectSelected("CORE-1", "CORE approval item 1");

    view.clickNext();
    expect(view.rangeText()).toBe("26–30 of 30");
    view.expectSelected("CORE-26", "CORE approval item 26");

    view.clickPrev();
    expect(view.rangeText()).toBe("1–25 of 30");
    view.expectSelected("CORE-1", "CORE approval item 1");
  });

  it("keeps page 2 open and selects the first remaining row when removing the selected item on page 2", () => {
    stubInboxFetchNotFound();
    const gates = Array.from({ length: 30 }, (_, i) => makePendingGate(i));
    const view = mountInbox(makeGateInbox(gates));

    view.clickNext();
    expect(view.rangeText()).toBe("26–30 of 30");

    const item27 = view.optionByKey("CORE-27");
    expect(item27).not.toBeNull();
    item27?.click();
    flush();
    view.expectSelected("CORE-27", "CORE approval item 27");

    view.setInbox(makeGateInbox(gates.filter((gate) => gate.workItemId !== "wi-27")));
    flush();

    expect(view.rangeText()).toBe("26–29 of 29");
    view.expectSelected("CORE-26", "CORE approval item 26");
  });

  it("clamps to the new last page and selects its first row when removing the sole item on the last page", () => {
    stubInboxFetchNotFound();
    const gates26 = Array.from({ length: 26 }, (_, i) => makePendingGate(i));
    const view = mountInbox(makeGateInbox(gates26));

    view.clickNext();
    expect(view.rangeText()).toBe("26–26 of 26");
    view.expectSelected("CORE-26", "CORE approval item 26");

    view.setInbox(makeGateInbox(gates26.filter((gate) => gate.workItemId !== "wi-26")));
    flush();

    expect(view.pagination()).toBeNull();
    expect(view.listPane()?.querySelectorAll('[role="option"]')).toHaveLength(25);
    view.expectSelected("CORE-1", "CORE approval item 1");

    cleanupAll();

    const gates51 = Array.from({ length: 51 }, (_, i) => makePendingGate(i));
    const multiView = mountInbox(makeGateInbox(gates51));
    multiView.clickNext();
    multiView.clickNext();
    expect(multiView.rangeText()).toBe("51–51 of 51");
    multiView.expectSelected("CORE-51", "CORE approval item 51");

    multiView.setInbox(makeGateInbox(gates51.filter((gate) => gate.workItemId !== "wi-51")));
    flush();

    expect(multiView.rangeText()).toBe("26–50 of 50");
    multiView.expectSelected("CORE-26", "CORE approval item 26");
  });

  it("follows the implicitly selected first item across pages when changing Order by", async () => {
    stubInboxFetchNotFound();
    const gates = Array.from({ length: 30 }, (_, i) =>
      makePendingGate(i, { priority: i === 0 ? 4 : 2 })
    );
    const view = mountInbox(makeGateInbox(gates));

    expect(view.rangeText()).toBe("1–25 of 30");
    view.expectSelected("CORE-1", "CORE approval item 1");

    await selectDropdownOption(view.host, "Order by", "Priority (P0 → P4)");

    expect(view.rangeText()).toBe("26–30 of 30");
    view.expectSelected("CORE-1", "CORE approval item 1");
  });

  it("follows an explicitly selected item from page 2 to its new page when re-sorting", async () => {
    stubInboxFetchNotFound();
    const gates = Array.from({ length: 30 }, (_, i) =>
      makePendingGate(i, { priority: i === 26 ? 0 : 2 })
    );
    const view = mountInbox(makeGateInbox(gates));

    view.clickNext();
    const item27 = view.optionByKey("CORE-27");
    expect(item27).not.toBeNull();
    item27?.click();
    flush();
    view.expectSelected("CORE-27", "CORE approval item 27");

    await selectDropdownOption(view.host, "Order by", "Priority (P0 → P4)");

    expect(view.rangeText()).toBe("1–25 of 30");
    view.expectSelected("CORE-27", "CORE approval item 27");

    await selectDropdownOption(view.host, "Order by", "Default order");

    expect(view.rangeText()).toBe("26–30 of 30");
    view.expectSelected("CORE-27", "CORE approval item 27");
  });

  it("preserves the initially selected item when a live refresh prepends an earlier item", () => {
    stubInboxFetchNotFound();
    const gates = Array.from({ length: 10 }, (_, i) => makePendingGate(i));
    const view = mountInbox(makeGateInbox(gates));

    view.expectSelected("CORE-1", "CORE approval item 1");

    const prepended = makePendingGate(99, {
      id: "gate-urgent",
      workItemId: "wi-urgent",
      itemKey: "CORE-100",
      title: "Urgent approval item",
      priority: 0,
    });
    view.setInbox(makeGateInbox([prepended, ...gates]));
    flush();

    view.expectSelected("CORE-1", "CORE approval item 1");
  });

  it("follows a selected item onto page 2 when a live refresh inserts enough items ahead of it", () => {
    stubInboxFetchNotFound();
    const gates = Array.from({ length: 25 }, (_, i) => makePendingGate(i));
    const view = mountInbox(makeGateInbox(gates));

    const item25 = view.optionByKey("CORE-25");
    expect(item25).not.toBeNull();
    item25?.click();
    flush();
    view.expectSelected("CORE-25", "CORE approval item 25");

    const inserted = Array.from({ length: 5 }, (_, i) =>
      makePendingGate(100 + i, {
        id: `gate-new-${i + 1}`,
        workItemId: `wi-new-${i + 1}`,
        itemKey: `CORE-${101 + i}`,
        title: `New approval item ${i + 1}`,
      })
    );
    view.setInbox(makeGateInbox([...inserted, ...gates]));
    flush();

    expect(view.rangeText()).toBe("26–30 of 30");
    view.expectSelected("CORE-25", "CORE approval item 25");
  });

  it("follows the selected item across pages when async work item detail shifts its priority", async () => {
    window.localStorage.setItem(INBOX_ORDER_STORAGE_KEY, "priority-asc");
    let resolveDetail!: (response: Response) => void;
    const detailPromise = new Promise<Response>((resolve) => {
      resolveDetail = resolve;
    });

    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/api/v1/work-items/wi-1")) {
          return detailPromise;
        }
        return Promise.resolve(new Response(JSON.stringify({}), { status: 404 }));
      })
    );

    const gates = Array.from({ length: 30 }, (_, i) =>
      makePendingGate(i, { priority: i === 0 ? 0 : 2 })
    );
    const view = mountInbox(makeGateInbox(gates));

    expect(view.rangeText()).toBe("1–25 of 30");
    view.expectSelected("CORE-1", "CORE approval item 1");

    const shifted = makeWorkItem(0, {
      id: "wi-1",
      itemKey: "CORE-1",
      title: "CORE approval item 1",
      priority: 4,
    });
    resolveDetail(
      new Response(JSON.stringify(makeWorkItemDetail(shifted)), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );

    await vi.waitFor(() => {
      expect(view.rangeText()).toBe("26–30 of 30");
      view.expectSelected("CORE-1", "CORE approval item 1");
    });
  });

  it("resets page and clears stale selection when switching projects with overlapping IDs", () => {
    stubInboxFetchNotFound();
    const proj1Gates = Array.from({ length: 30 }, (_, i) =>
      makePendingGate(i, {
        projectId: "proj-1",
        workItemId: `wi-${i + 1}`,
        itemKey: `CORE-${i + 1}`,
        title: `CORE approval item ${i + 1}`,
      })
    );
    const proj2Gates = Array.from({ length: 30 }, (_, i) =>
      makePendingGate(i, {
        projectId: "proj-2",
        workItemId: `wi-${i + 1}`,
        itemKey: `ALT-${i + 1}`,
        title: `ALT approval item ${i + 1}`,
      })
    );
    const view = mountInbox(makeGateInbox(proj1Gates, "proj-1"));

    view.clickNext();
    const item27 = view.optionByKey("CORE-27");
    expect(item27).not.toBeNull();
    item27?.click();
    flush();
    view.expectSelected("CORE-27", "CORE approval item 27");

    view.setInbox(makeGateInbox(proj2Gates, "proj-2"));
    flush();

    expect(view.rangeText()).toBe("1–25 of 30");
    view.expectSelected("ALT-1", "ALT approval item 1");
  });

  it("resets to page 1 row 1 when switching to an empty project and back", () => {
    stubInboxFetchNotFound();
    const proj1Gates = Array.from({ length: 30 }, (_, i) =>
      makePendingGate(i, {
        projectId: "proj-1",
        workItemId: `wi-${i + 1}`,
        itemKey: `CORE-${i + 1}`,
        title: `CORE approval item ${i + 1}`,
      })
    );
    const view = mountInbox(makeGateInbox(proj1Gates, "proj-1"));

    view.clickNext();
    const item27 = view.optionByKey("CORE-27");
    expect(item27).not.toBeNull();
    item27?.click();
    flush();
    view.expectSelected("CORE-27", "CORE approval item 27");

    view.setInbox(makeGateInbox([], "proj-2"));
    flush();
    expect(view.host.textContent).toContain("Inbox Clear");
    expect(view.listPane()).toBeNull();
    expect(view.readingPane()).toBeNull();

    view.setInbox(makeGateInbox(proj1Gates, "proj-1"));
    flush();
    expect(view.rangeText()).toBe("1–25 of 30");
    view.expectSelected("CORE-1", "CORE approval item 1");
  });

  it("shows Inbox Clear when emptied and resets cleanly when a previously selected ID reappears", () => {
    stubInboxFetchNotFound();
    const gates = Array.from({ length: 30 }, (_, i) => makePendingGate(i));
    const view = mountInbox(makeGateInbox(gates));

    const item5 = view.optionByKey("CORE-5");
    expect(item5).not.toBeNull();
    item5?.click();
    flush();
    view.expectSelected("CORE-5", "CORE approval item 5");

    view.setInbox(makeGateInbox([]));
    flush();
    expect(view.host.textContent).toContain("Inbox Clear");
    expect(view.listPane()).toBeNull();
    expect(view.readingPane()).toBeNull();

    view.setInbox(makeGateInbox(gates));
    flush();
    expect(view.rangeText()).toBe("1–25 of 30");
    view.expectSelected("CORE-1", "CORE approval item 1");
  });

  it("returns focus to the visible selected option on page 2 after clicking Back to inbox", async () => {
    stubInboxFetchNotFound();
    const gates = Array.from({ length: 30 }, (_, i) => makePendingGate(i));
    const view = mountInbox(makeGateInbox(gates));

    view.clickNext();
    expect(view.rangeText()).toBe("26–30 of 30");

    const backButton = view.host.querySelector<HTMLButtonElement>('[data-action="inbox-back"]');
    expect(backButton).not.toBeNull();
    backButton?.click();
    flush();

    await vi.waitFor(() => {
      const activeOption = view.selectedOption();
      expect(activeOption).not.toBeNull();
      expect(document.activeElement).toBe(activeOption);
      expect(activeOption?.textContent).toContain("CORE-26");
    });
  });
});
