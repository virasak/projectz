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
  WorkItemRecord,
  WorkItemStatus,
} from "../web/src/api";
import { BOARD_ORDER_STORAGE_KEY } from "../web/src/components/app/shellStorage";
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
});
