import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  onCleanup,
  Show,
} from "solid-js";
import {
  type ProjectBoard,
  updateWorkItem,
  type WorkItemRecord,
  type WorkItemStatus,
} from "../api";
import {
  BudgetMeter,
  formatStatusLabel,
  LeaseCountdown,
  PriorityBadge,
  StatusBadge,
} from "../components/StatusBadge";
import { Button } from "../components/ui/Button";
import { Dialog, DialogClose } from "../components/ui/Dialog";
import { Label, TextInput } from "../components/ui/Field";
import { SegmentedControl, type SegmentedOption } from "../components/ui/SegmentedControl";
import { Select, type SelectOption } from "../components/ui/Select";
import { toast } from "../components/ui/Toast";
import {
  getCardAllowedTargets,
  getColumnDropTargets,
  isTerminalWorkItemStatus,
  KANBAN_COLUMNS,
  resolveColumnDropMode,
} from "../lib/boardDnd";
import {
  ALL_LANES_VALUE,
  ALL_STATUSES_VALUE,
  type BoardListSort,
  type BoardListSortColumn,
  buildStatusFilterOptions,
  DEFAULT_BOARD_LIST_SORT,
  filterBoardItems,
  sortBoardListItems,
  toggleBoardListSort,
} from "../lib/boardItems";
import type { BoardViewMode } from "../router";

interface BoardViewProps {
  board: ProjectBoard;
  viewMode: BoardViewMode;
  onViewModeChange: (mode: BoardViewMode) => void;
  canWriteTasks: boolean;
  onSelectWorkItem: (id: string) => void;
  onOpenNewItem: () => void;
  onMutated: (message: string) => void;
}

const VIEW_MODE_OPTIONS: readonly SegmentedOption<BoardViewMode>[] = [
  { value: "board", label: "Board" },
  { value: "list", label: "List" },
];

const SORTABLE_COLUMNS: readonly {
  id: BoardListSortColumn;
  label: string;
}[] = [
  { id: "itemKey", label: "Key" },
  { id: "title", label: "Title" },
  { id: "status", label: "Status" },
  { id: "priority", label: "Priority" },
  { id: "lane", label: "Lane" },
  { id: "type", label: "Type" },
];

interface PendingPointerDrag {
  itemId: string;
  pointerId: number;
  startX: number;
  startY: number;
  active: boolean;
}

interface ActiveDragState {
  itemId: string;
  x: number;
  y: number;
}

interface DropTargetHit {
  columnId: string;
  status: WorkItemStatus;
}

const DRAG_THRESHOLD_PX = 6;

function sortColumnItems(colId: string, items: WorkItemRecord[]): WorkItemRecord[] {
  return [...items].sort((a, b) => {
    if (colId === "terminal") {
      const rank = (status: WorkItemStatus) =>
        status === "quarantined" ? 0 : status === "done" ? 1 : 2;
      const diff = rank(a.status) - rank(b.status);
      if (diff !== 0) {
        return diff;
      }
    }
    if (a.priority !== b.priority) {
      return a.priority - b.priority;
    }
    return a.itemKey.localeCompare(b.itemKey);
  });
}

function resolveHitDropTarget(
  clientX: number,
  clientY: number,
  allowedTargets: readonly WorkItemStatus[]
): DropTargetHit | null {
  if (typeof document === "undefined") {
    return null;
  }
  const hit = document.elementFromPoint(clientX, clientY);
  const zone = hit?.closest("[data-drop-target-status]");
  if (!zone) {
    return null;
  }
  const columnId = zone.getAttribute("data-drop-column-id");
  const rawStatus = zone.getAttribute("data-drop-target-status");
  if (!columnId || !rawStatus) {
    return null;
  }
  const matchedStatus = allowedTargets.find((status) => status === rawStatus);
  if (!matchedStatus) {
    return null;
  }
  return { columnId, status: matchedStatus };
}

function GripIcon() {
  return (
    <svg
      class="work-card-grip"
      width="12"
      height="16"
      viewBox="0 0 12 16"
      fill="currentColor"
      aria-hidden="true"
    >
      <circle cx="3.5" cy="3" r="1.25" />
      <circle cx="8.5" cy="3" r="1.25" />
      <circle cx="3.5" cy="8" r="1.25" />
      <circle cx="8.5" cy="8" r="1.25" />
      <circle cx="3.5" cy="13" r="1.25" />
      <circle cx="8.5" cy="13" r="1.25" />
    </svg>
  );
}

export function BoardView(props: BoardViewProps) {
  const searchInputId = createUniqueId();
  const laneFilterId = createUniqueId();
  const statusFilterId = createUniqueId();
  const [query, setQuery] = createSignal("");
  const [selectedLane, setSelectedLane] = createSignal(ALL_LANES_VALUE);
  const [selectedStatus, setSelectedStatus] = createSignal(ALL_STATUSES_VALUE);
  const [listSort, setListSort] = createSignal<BoardListSort>(DEFAULT_BOARD_LIST_SORT);
  const [nowMs, setNowMs] = createSignal(Date.now());
  const [dragState, setDragState] = createSignal<ActiveDragState | null>(null);
  const [activeDropTarget, setActiveDropTarget] = createSignal<DropTargetHit | null>(null);
  const [movingItemId, setMovingItemId] = createSignal<string | null>(null);
  const [pendingTerminalMove, setPendingTerminalMove] = createSignal<{
    item: WorkItemRecord;
    toStatus: "done" | "canceled";
  } | null>(null);

  let pendingDrag: PendingPointerDrag | null = null;
  let suppressClick = false;
  let cleanupListeners: (() => void) | null = null;

  const hasActiveLeases = createMemo(() =>
    props.board.items.some(
      (item) =>
        item.leaseExpiresAt !== null &&
        (item.activeLeaseActorId !== null ||
          item.status === "leased" ||
          item.status === "in_progress")
    )
  );

  createEffect(hasActiveLeases, (active) => {
    if (!active) {
      return;
    }
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  });

  onCleanup(() => {
    cleanupListeners?.();
    cleanupListeners = null;
  });

  const laneOptions = createMemo<SelectOption[]>(() => {
    const lanes = new Set<string>();
    for (const item of props.board.items) {
      const trimmedLane = item.lane?.trim();
      if (trimmedLane) {
        lanes.add(trimmedLane);
      }
    }
    return [
      { value: ALL_LANES_VALUE, label: "All lanes" },
      ...Array.from(lanes)
        .sort((a, b) => a.localeCompare(b))
        .map((lane) => ({ value: lane, label: lane })),
    ];
  });

  const effectiveLane = createMemo(() => {
    const lane = selectedLane();
    if (lane === ALL_LANES_VALUE) {
      return ALL_LANES_VALUE;
    }
    return laneOptions().some((opt) => opt.value === lane) ? lane : ALL_LANES_VALUE;
  });

  const statusOptions = createMemo<SelectOption[]>(() =>
    buildStatusFilterOptions(props.board.countsByStatus)
  );

  const filteredItems = createMemo(() =>
    filterBoardItems(props.board.items, {
      query: query(),
      lane: effectiveLane(),
      statusFilter: selectedStatus(),
    })
  );

  const sortedListItems = createMemo(() => sortBoardListItems(filteredItems(), listSort()));

  const draggedItem = createMemo(() => {
    const currentDrag = dragState();
    return currentDrag
      ? (props.board.items.find((item) => item.id === currentDrag.itemId) ?? null)
      : null;
  });

  const draggedAllowedTargets = createMemo(() => {
    const current = draggedItem();
    return current
      ? getCardAllowedTargets(current, props.board.project.trustBoundaryGlobs, nowMs())
      : [];
  });

  const executeStatusMove = async (item: WorkItemRecord, targetStatus: WorkItemStatus) => {
    setMovingItemId(item.id);
    try {
      const updated = await updateWorkItem(item.id, { status: targetStatus });
      setPendingTerminalMove(null);
      props.onMutated(`Moved ${updated.itemKey} to ${formatStatusLabel(updated.status)}`);
    } catch (error) {
      toast.error("Status move failed", {
        description: error instanceof Error ? error.message : "Failed to update work item status",
      });
    } finally {
      setMovingItemId(null);
    }
  };

  const handleDropOnStatus = (item: WorkItemRecord, targetStatus: WorkItemStatus) => {
    setDragState(null);
    setActiveDropTarget(null);

    if (!props.canWriteTasks || movingItemId() !== null) {
      return;
    }

    const latestAllowed = getCardAllowedTargets(
      item,
      props.board.project.trustBoundaryGlobs,
      Date.now()
    );
    if (!latestAllowed.includes(targetStatus)) {
      toast.error("Status move blocked", {
        description: `Cannot move ${item.itemKey} from ${formatStatusLabel(item.status)} to ${formatStatusLabel(targetStatus)}.`,
      });
      return;
    }

    if (isTerminalWorkItemStatus(targetStatus)) {
      setPendingTerminalMove({ item, toStatus: targetStatus });
      return;
    }

    void executeStatusMove(item, targetStatus);
  };

  const handleCardPointerDown = (event: PointerEvent, itemId: string, isDraggable: boolean) => {
    if (!isDraggable || event.button !== 0) {
      return;
    }

    cleanupListeners?.();
    pendingDrag = {
      itemId,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      active: false,
    };

    const detachListeners = () => {
      window.removeEventListener("pointermove", handleWindowPointerMove);
      window.removeEventListener("pointerup", handleWindowPointerUp);
      window.removeEventListener("pointercancel", handleWindowPointerCancel);
      window.removeEventListener("keydown", handleWindowKeyDown);
      cleanupListeners = null;
    };

    const cancelDrag = () => {
      detachListeners();
      pendingDrag = null;
      setDragState(null);
      setActiveDropTarget(null);
      window.setTimeout(() => {
        suppressClick = false;
      }, 0);
    };

    const handleWindowPointerMove = (moveEvent: PointerEvent) => {
      const pending = pendingDrag;
      if (!pending || moveEvent.pointerId !== pending.pointerId) {
        return;
      }

      if (!pending.active) {
        const distance = Math.hypot(
          moveEvent.clientX - pending.startX,
          moveEvent.clientY - pending.startY
        );
        if (distance < DRAG_THRESHOLD_PX) {
          return;
        }
        pending.active = true;
        suppressClick = true;
        window.getSelection()?.removeAllRanges();
      }

      setDragState({
        itemId: pending.itemId,
        x: moveEvent.clientX,
        y: moveEvent.clientY,
      });

      const currentItem = props.board.items.find((entry) => entry.id === pending.itemId);
      if (!currentItem) {
        cancelDrag();
        return;
      }

      const allowed = getCardAllowedTargets(
        currentItem,
        props.board.project.trustBoundaryGlobs,
        nowMs()
      );
      const hitTarget = resolveHitDropTarget(moveEvent.clientX, moveEvent.clientY, allowed);
      setActiveDropTarget((prev) => {
        if (prev?.columnId === hitTarget?.columnId && prev?.status === hitTarget?.status) {
          return prev;
        }
        return hitTarget;
      });
    };

    const handleWindowPointerUp = (upEvent: PointerEvent) => {
      const pending = pendingDrag;
      if (!pending || upEvent.pointerId !== pending.pointerId) {
        return;
      }
      detachListeners();
      pendingDrag = null;

      if (!pending.active) {
        return;
      }

      const currentItem = props.board.items.find((entry) => entry.id === pending.itemId);
      const fallbackTarget = activeDropTarget();
      let hitTarget: DropTargetHit | null = null;
      if (currentItem) {
        const allowed = getCardAllowedTargets(
          currentItem,
          props.board.project.trustBoundaryGlobs,
          Date.now()
        );
        hitTarget =
          resolveHitDropTarget(upEvent.clientX, upEvent.clientY, allowed) ??
          (fallbackTarget && allowed.includes(fallbackTarget.status) ? fallbackTarget : null);
      }

      setDragState(null);
      setActiveDropTarget(null);
      window.setTimeout(() => {
        suppressClick = false;
      }, 0);

      if (currentItem && hitTarget) {
        handleDropOnStatus(currentItem, hitTarget.status);
      }
    };

    const handleWindowPointerCancel = (cancelEvent: PointerEvent) => {
      const pending = pendingDrag;
      if (!pending || cancelEvent.pointerId !== pending.pointerId) {
        return;
      }
      cancelDrag();
    };

    const handleWindowKeyDown = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key === "Escape") {
        cancelDrag();
      }
    };

    window.addEventListener("pointermove", handleWindowPointerMove);
    window.addEventListener("pointerup", handleWindowPointerUp);
    window.addEventListener("pointercancel", handleWindowPointerCancel);
    window.addEventListener("keydown", handleWindowKeyDown);
    cleanupListeners = detachListeners;
  };

  return (
    <section aria-labelledby="board-heading" class={draggedItem() ? "board-dragging" : undefined}>
      <div class="page-header">
        <div>
          <h1 id="board-heading">Execution Board</h1>
          <p class="page-subtitle">
            {props.board.project.key} · {props.board.project.name} ({props.board.items.length} work
            items)
          </p>
        </div>
        <div class="page-header-actions">
          <SegmentedControl
            ariaLabel="Board display mode"
            value={props.viewMode}
            onValueChange={(mode) => props.onViewModeChange(mode)}
            options={VIEW_MODE_OPTIONS}
            class="board-view-toggle"
          />
          <Button variant="primary" onClick={() => props.onOpenNewItem()}>
            New Work Item
          </Button>
        </div>
      </div>

      <div class="board-toolbar">
        <div class="board-toolbar-filters">
          <search>
            <Label for={searchInputId} class="visually-hidden">
              Filter work items
            </Label>
            <TextInput
              id={searchInputId}
              type="search"
              value={query()}
              onValueChange={setQuery}
              placeholder="Filter by key, title, agent, lane, or label…"
              autocorrect="off"
              autocapitalize="none"
              spellcheck={false}
            />
          </search>
          <div class="field-inline">
            <Label for={laneFilterId} class="visually-hidden">
              Filter by lane
            </Label>
            <Select
              id={laneFilterId}
              ariaLabel="Filter by lane"
              class="lane-filter-select"
              value={effectiveLane()}
              onValueChange={setSelectedLane}
              options={laneOptions()}
            />
          </div>
          <div class="field-inline">
            <Label for={statusFilterId} class="visually-hidden">
              Filter by status
            </Label>
            <Select
              id={statusFilterId}
              ariaLabel="Filter by status"
              class="status-filter-select"
              value={selectedStatus()}
              onValueChange={setSelectedStatus}
              options={statusOptions()}
            />
          </div>
        </div>
        <div class="inbox-meta">
          <span class="pill pill-neutral tabular">Ready: {props.board.countsByStatus.ready}</span>
          <span class="pill pill-neutral tabular">
            Active: {props.board.countsByStatus.leased + props.board.countsByStatus.in_progress}
          </span>
          <Show when={props.board.countsByStatus.awaiting_external > 0}>
            <span class="pill pill-status tabular" data-status="awaiting_external">
              Awaiting External: {props.board.countsByStatus.awaiting_external}
            </span>
          </Show>
          <span class="pill pill-neutral tabular">
            Blocked: {props.board.countsByStatus.blocked}
          </span>
          <span class="pill pill-neutral tabular">Done: {props.board.countsByStatus.done}</span>
        </div>
      </div>

      <Show
        when={props.viewMode === "list"}
        fallback={
          <>
            <Show when={draggedItem()}>
              {(dragged) => (
                <div class="board-drag-hint" role="status" aria-live="polite">
                  <span>
                    Moving <strong class="mono">{dragged().itemKey}</strong> from{" "}
                    <strong>{formatStatusLabel(dragged().status)}</strong> — drop on a highlighted
                    status target.
                  </span>
                </div>
              )}
            </Show>

            <div class="kanban-grid">
              <For each={KANBAN_COLUMNS}>
                {(column) => {
                  const columnItems = createMemo(() =>
                    sortColumnItems(
                      column.id,
                      filteredItems().filter((item) => column.statuses.includes(item.status))
                    )
                  );
                  const columnTargets = createMemo(() =>
                    draggedItem() ? getColumnDropTargets(column, draggedAllowedTargets()) : []
                  );
                  const dropMode = createMemo(() =>
                    resolveColumnDropMode(draggedItem() !== null, columnTargets())
                  );
                  const singleTarget = () =>
                    dropMode() === "single" ? columnTargets()[0] : undefined;
                  const isSingleDropOver = () => {
                    const target = singleTarget();
                    const hit = activeDropTarget();
                    return (
                      target !== undefined && hit?.columnId === column.id && hit.status === target
                    );
                  };

                  return (
                    <section
                      class="kanban-column"
                      aria-labelledby={`col-${column.id}`}
                      data-column-id={column.id}
                      data-drop-state={dropMode()}
                      data-drop-over={singleTarget() ? String(isSingleDropOver()) : undefined}
                      data-drop-column-id={singleTarget() ? column.id : undefined}
                      data-drop-target-status={singleTarget()}
                    >
                      <header class="kanban-column-header">
                        <h2 id={`col-${column.id}`}>{column.title}</h2>
                        <span class="pill pill-neutral tabular">{columnItems().length}</span>
                      </header>

                      <Show when={singleTarget()}>
                        {(target) => (
                          <div class="kanban-drop-zones">
                            <div
                              class="kanban-drop-zone"
                              data-target-status={target()}
                              data-terminal={String(isTerminalWorkItemStatus(target()))}
                              data-drop-over={String(isSingleDropOver())}
                            >
                              <span class="kanban-drop-zone-label">Drop to move to</span>
                              <StatusBadge status={target()} />
                              <Show when={isTerminalWorkItemStatus(target())}>
                                <span class="kanban-drop-zone-note">Confirm</span>
                              </Show>
                            </div>
                          </div>
                        )}
                      </Show>

                      <Show when={dropMode() === "multi"}>
                        <fieldset
                          class="kanban-drop-zones"
                          aria-label={`Drop targets in ${column.title}`}
                        >
                          <For each={columnTargets()}>
                            {(targetStatus) => {
                              const isZoneOver = () => {
                                const hit = activeDropTarget();
                                return hit?.columnId === column.id && hit.status === targetStatus;
                              };
                              const isTerminal = isTerminalWorkItemStatus(targetStatus);
                              return (
                                <section
                                  class="kanban-drop-zone"
                                  aria-label={`Drop to move to ${formatStatusLabel(targetStatus)}`}
                                  data-target-status={targetStatus}
                                  data-drop-column-id={column.id}
                                  data-drop-target-status={targetStatus}
                                  data-terminal={String(isTerminal)}
                                  data-drop-over={String(isZoneOver())}
                                >
                                  <StatusBadge status={targetStatus} />
                                  <Show when={isTerminal}>
                                    <span class="kanban-drop-zone-note">Confirm</span>
                                  </Show>
                                </section>
                              );
                            }}
                          </For>
                        </fieldset>
                      </Show>

                      <ul class="kanban-list">
                        <For each={columnItems()}>
                          {(item) => {
                            const itemAllowedTargets = createMemo(() =>
                              getCardAllowedTargets(
                                item,
                                props.board.project.trustBoundaryGlobs,
                                nowMs()
                              )
                            );
                            const showGrip = () =>
                              props.canWriteTasks && itemAllowedTargets().length > 0;
                            const isDraggable = () => showGrip() && movingItemId() === null;
                            const isDragging = () => dragState()?.itemId === item.id;
                            const isMoving = () => movingItemId() === item.id;

                            return (
                              <li
                                class="work-card"
                                data-item-id={item.id}
                                data-item-key={item.itemKey}
                                data-status={item.status}
                                data-draggable={String(isDraggable())}
                                data-dragging={String(isDragging())}
                                data-moving={String(isMoving())}
                                aria-busy={isMoving() ? "true" : undefined}
                                onPointerDown={(event) =>
                                  handleCardPointerDown(event, item.id, isDraggable())
                                }
                              >
                                <div class="work-card-top">
                                  <div class="work-card-key-group">
                                    <Show when={showGrip()}>
                                      <GripIcon />
                                    </Show>
                                    <span class="pill pill-neutral mono">{item.itemKey}</span>
                                  </div>
                                  <div class="work-card-badges">
                                    <Show when={item.lane}>
                                      {(lane) => <span class="pill pill-lane">{lane()}</span>}
                                    </Show>
                                    <Show when={item.isBrief}>
                                      <span class="pill pill-brief">Brief</span>
                                    </Show>
                                    <PriorityBadge priority={item.priority} />
                                    <span class="pill pill-neutral">{item.type}</span>
                                  </div>
                                </div>

                                <button
                                  type="button"
                                  class="card-trigger"
                                  onClick={() => {
                                    if (suppressClick) {
                                      suppressClick = false;
                                      return;
                                    }
                                    props.onSelectWorkItem(item.id);
                                  }}
                                >
                                  {item.title}
                                </button>

                                <div>
                                  <StatusBadge status={item.status} />
                                </div>
                                <LeaseCountdown
                                  actorId={item.activeLeaseActorId}
                                  expiresAt={item.leaseExpiresAt}
                                  nowMs={nowMs()}
                                />

                                <div class="budget-meters">
                                  <BudgetMeter
                                    label="Turns"
                                    used={item.turnsUsed}
                                    max={item.budget.maxAgentTurns}
                                    formatValue={(v) => String(v)}
                                  />
                                  <BudgetMeter
                                    label="Spend"
                                    used={item.costUsdUsed}
                                    max={item.budget.maxCostUsd}
                                    formatValue={(v) => `$${v.toFixed(2)}`}
                                  />
                                </div>
                              </li>
                            );
                          }}
                        </For>
                      </ul>
                    </section>
                  );
                }}
              </For>
            </div>
          </>
        }
      >
        <div class="table-wrapper board-list-wrapper">
          <table class="board-list-table">
            <caption class="visually-hidden">
              Work items list ({sortedListItems().length} of {props.board.items.length})
            </caption>
            <thead>
              <tr>
                <For each={SORTABLE_COLUMNS}>
                  {(col) => {
                    const isSorted = () => listSort().column === col.id;
                    const ariaSort = () =>
                      isSorted()
                        ? listSort().direction === "asc"
                          ? "ascending"
                          : "descending"
                        : "none";
                    return (
                      <th scope="col" aria-sort={ariaSort()}>
                        <button
                          type="button"
                          class="table-sort-button"
                          data-sorted={String(isSorted())}
                          onClick={() =>
                            setListSort((current) => toggleBoardListSort(current, col.id))
                          }
                        >
                          <span>{col.label}</span>
                          <span class="table-sort-indicator" aria-hidden="true">
                            {isSorted() ? (listSort().direction === "asc" ? "↑" : "↓") : "↕"}
                          </span>
                        </button>
                      </th>
                    );
                  }}
                </For>
                <th scope="col">Lease / Agent</th>
                <th scope="col">Budget</th>
              </tr>
            </thead>
            <tbody>
              <Show
                when={sortedListItems().length > 0}
                fallback={
                  <tr class="board-list-empty-row">
                    <td colspan={8}>No work items match the current filters.</td>
                  </tr>
                }
              >
                <For each={sortedListItems()}>
                  {(item) => (
                    <tr class="board-list-row" data-status={item.status}>
                      <th scope="row" class="board-list-key-cell">
                        <button
                          type="button"
                          class="board-list-key-trigger"
                          onClick={() => props.onSelectWorkItem(item.id)}
                        >
                          <span class="pill pill-neutral mono">{item.itemKey}</span>
                        </button>
                      </th>
                      <td class="board-list-title-cell">
                        <div class="board-list-title-wrap">
                          <button
                            type="button"
                            class="card-trigger board-list-title-trigger"
                            onClick={() => props.onSelectWorkItem(item.id)}
                          >
                            {item.title}
                          </button>
                          <Show when={item.isBrief}>
                            <span class="pill pill-brief">Brief</span>
                          </Show>
                        </div>
                      </td>
                      <td>
                        <StatusBadge status={item.status} />
                      </td>
                      <td>
                        <PriorityBadge priority={item.priority} />
                      </td>
                      <td>
                        <Show when={item.lane} fallback={<span class="board-list-muted">—</span>}>
                          {(lane) => <span class="pill pill-lane">{lane()}</span>}
                        </Show>
                      </td>
                      <td>
                        <span class="pill pill-neutral">{item.type}</span>
                      </td>
                      <td class="board-list-lease-cell">
                        <Show
                          when={item.activeLeaseActorId && item.leaseExpiresAt}
                          fallback={<span class="board-list-muted">—</span>}
                        >
                          <LeaseCountdown
                            actorId={item.activeLeaseActorId}
                            expiresAt={item.leaseExpiresAt}
                            nowMs={nowMs()}
                          />
                        </Show>
                      </td>
                      <td class="board-list-budget-cell">
                        <div class="budget-meters board-list-budget-meters">
                          <BudgetMeter
                            label="Turns"
                            used={item.turnsUsed}
                            max={item.budget.maxAgentTurns}
                            formatValue={(v) => String(v)}
                          />
                          <BudgetMeter
                            label="Spend"
                            used={item.costUsdUsed}
                            max={item.budget.maxCostUsd}
                            formatValue={(v) => `$${v.toFixed(2)}`}
                          />
                        </div>
                      </td>
                    </tr>
                  )}
                </For>
              </Show>
            </tbody>
          </table>
        </div>
      </Show>

      <Show
        when={(() => {
          const item = draggedItem();
          const ds = dragState();
          return item && ds ? { item, ds } : null;
        })()}
      >
        {(preview) => (
          <div
            class="work-card-drag-preview"
            style={{
              left: `${preview().ds.x + 14}px`,
              top: `${preview().ds.y + 14}px`,
            }}
            aria-hidden="true"
          >
            <div class="work-card-top">
              <span class="pill pill-neutral mono">{preview().item.itemKey}</span>
              <StatusBadge status={preview().item.status} />
            </div>
            <div class="work-card-drag-preview-title">{preview().item.title}</div>
          </div>
        )}
      </Show>

      <Dialog
        open={pendingTerminalMove() !== null}
        onOpenChange={(open) => {
          if (!open && movingItemId() === null) {
            setPendingTerminalMove(null);
          }
        }}
        class="terminal-confirm-dialog"
        title={(() => {
          const pending = pendingTerminalMove();
          return pending
            ? `Move ${pending.item.itemKey} to ${formatStatusLabel(pending.toStatus)}?`
            : "";
        })()}
        description="Terminal states cannot be reverted from the board or detail view."
        footer={
          <Show when={pendingTerminalMove()}>
            {(pending) => (
              <>
                <DialogClose disabled={movingItemId() !== null}>Cancel</DialogClose>
                <Button
                  type="button"
                  variant={pending().toStatus === "canceled" ? "danger" : "approve"}
                  disabled={movingItemId() !== null}
                  onClick={() => void executeStatusMove(pending().item, pending().toStatus)}
                >
                  {movingItemId() !== null
                    ? "Updating…"
                    : pending().toStatus === "done"
                      ? "Mark as Done"
                      : "Cancel Work Item"}
                </Button>
              </>
            )}
          </Show>
        }
      >
        <Show when={pendingTerminalMove()}>
          {(pending) => (
            <div class="dialog-section">
              <p>
                <strong class="mono">{pending().item.itemKey}</strong> · {pending().item.title}
              </p>
              <div class="terminal-transition-preview">
                <StatusBadge status={pending().item.status} />
                <span aria-hidden="true">→</span>
                <StatusBadge status={pending().toStatus} />
              </div>
            </div>
          )}
        </Show>
      </Dialog>
    </section>
  );
}
