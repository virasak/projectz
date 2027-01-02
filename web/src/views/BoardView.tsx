import {
  createEffect,
  createMemo,
  createSignal,
  createStore,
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
import { readStoredBoardOrder, writeStoredBoardOrder } from "../components/app/shellStorage";
import { NewWorkItemMenu } from "../components/NewWorkItemMenu";
import type { CreateWorkItemDialogMode } from "../components/QuickWorkItemDialog";
import {
  BudgetMeter,
  formatStatusLabel,
  LeaseCountdown,
  PILL_BASE,
  PILL_BRIEF,
  PILL_LANE,
  PILL_NEUTRAL,
  PriorityBadge,
  ReviewLeaseBadge,
  STATUS_PILL_CLASSES,
  StatusBadge,
} from "../components/StatusBadge";
import { statusMovePatch, StatusMoveDialog } from "../components/ticket/StatusMoveDialog";
import { Button } from "../components/ui/Button";
import { cx } from "../components/ui/classes";
import { Label, TextInput } from "../components/ui/Field";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  GripVertical,
  Search,
} from "../components/ui/icons";
import { SegmentedControl, type SegmentedOption } from "../components/ui/SegmentedControl";
import { Select, type SelectOption } from "../components/ui/Select";
import { PaginationBar } from "../components/ui/PaginationBar";
import { toast } from "../components/ui/Toast";
import { VerdictSummaryPills } from "../components/VerdictSummaryPills";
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
  BOARD_ORDER_OPTIONS,
  type BoardListSort,
  type BoardListSortColumn,
  buildStatusFilterOptions,
  DEFAULT_BOARD_LIST_SORT,
  filterBoardItems,
  parseWorkItemOrderMode,
  sortBoardListItems,
  sortColumnItems,
  toggleBoardListSort,
  type WorkItemOrderMode,
} from "../lib/boardItems";
import { createNowClock } from "../lib/clock";
import { formatTimestamp, formatTokenBreakdownTitle, formatTokenCount } from "../lib/format";
import {
  computeTotalPages,
  DEFAULT_KANBAN_PAGE_SIZE,
  DEFAULT_TABLE_PAGE_SIZE,
  formatPaginationRange,
  type PageSize,
  paginateItems,
} from "../lib/pagination";
import type { BoardViewMode } from "../router";

interface BoardViewProps {
  board: ProjectBoard;
  viewMode: BoardViewMode;
  onViewModeChange: (mode: BoardViewMode) => void;
  canWriteTasks: boolean;
  onSelectWorkItem: (id: string) => void;
  onOpenNewItem: (mode: Exclude<CreateWorkItemDialogMode, null>) => void;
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
  { id: "updatedAt", label: "Updated" },
];

const SORT_SELECT_OPTIONS: readonly SelectOption[] = SORTABLE_COLUMNS.map((col) => ({
  value: col.id,
  label: col.label,
}));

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

interface BoardFilterState {
  query: string;
  lane: string;
  status: string;
  sort: BoardListSort;
}

interface BoardDndState {
  drag: ActiveDragState | null;
  dropTarget: DropTargetHit | null;
  movingItemId: string | null;
  pendingStatusMove: {
    itemId: string;
    toStatus: WorkItemStatus;
  } | null;
}

const DRAG_THRESHOLD_PX = 6;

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
    <span class="inline-flex shrink-0 text-text-muted" aria-hidden="true">
      <GripVertical class="size-3.5" />
    </span>
  );
}

export function BoardView(props: BoardViewProps) {
  const searchInputId = createUniqueId();
  const laneFilterId = createUniqueId();
  const statusFilterId = createUniqueId();
  const boardOrderId = createUniqueId();
  const [boardOrder, setBoardOrder] = createSignal<WorkItemOrderMode>(readStoredBoardOrder());
  const isOrderedByUpdated = () =>
    boardOrder() === "updatedAt-desc" || boardOrder() === "updatedAt-asc";
  const [filters, setFilters] = createStore<BoardFilterState>({
    query: "",
    lane: ALL_LANES_VALUE,
    status: ALL_STATUSES_VALUE,
    sort: DEFAULT_BOARD_LIST_SORT,
  });
  const [dnd, setDnd] = createStore<BoardDndState>({
    drag: null,
    dropTarget: null,
    movingItemId: null,
    pendingStatusMove: null,
  });
  const [columnPages, setColumnPages] = createStore<Record<string, number>>({});
  const getColumnPage = (columnId: string) => columnPages[columnId] ?? 1;
  const setColumnPage = (columnId: string, page: number) =>
    setColumnPages((draft) => {
      draft[columnId] = Math.max(1, Math.floor(page));
    });
  const [listPage, setListPage] = createSignal(1);
  const [listPageSize, setListPageSize] = createSignal<PageSize>(DEFAULT_TABLE_PAGE_SIZE);

  let pendingDrag: PendingPointerDrag | null = null;
  let suppressClick = false;
  let suppressClickTimer: number | null = null;
  let cleanupListeners: (() => void) | null = null;

  const clearSuppressClickTimer = () => {
    if (suppressClickTimer !== null) {
      window.clearTimeout(suppressClickTimer);
      suppressClickTimer = null;
    }
  };

  const scheduleSuppressClickReset = () => {
    clearSuppressClickTimer();
    suppressClickTimer = window.setTimeout(() => {
      suppressClickTimer = null;
      suppressClick = false;
    }, 0);
  };
  const columnRefs = new Map<string, HTMLElement>();
  const [activeColumnId, setActiveColumnId] = createSignal<string>(KANBAN_COLUMNS[0]?.id ?? "");
  const [boardContainerEl, setBoardContainerEl] = createSignal<HTMLDivElement | null>(null);

  const hasActiveLeases = createMemo(() =>
    props.board.items.some(
      (item) => item.leaseExpiresAt !== null || (item.reviewLeases ?? []).length > 0
    )
  );

  const nowMs = createNowClock(hasActiveLeases);

  createEffect(
    () => (props.viewMode === "board" ? boardContainerEl() : null),
    (container) => {
      if (!container || typeof IntersectionObserver === "undefined") {
        return;
      }
      const visibleRatios = new Map<string, number>();
      const observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const id = entry.target.getAttribute("data-column-id");
            if (id) {
              visibleRatios.set(id, entry.isIntersecting ? entry.intersectionRatio : 0);
            }
          }
          let bestId = "";
          let bestRatio = 0;
          for (const column of KANBAN_COLUMNS) {
            const ratio = visibleRatios.get(column.id) ?? 0;
            if (ratio > bestRatio) {
              bestRatio = ratio;
              bestId = column.id;
            }
          }
          if (bestId) {
            setActiveColumnId(bestId);
          }
        },
        {
          root: container,
          threshold: [0.35, 0.6, 0.85],
        }
      );

      for (const column of KANBAN_COLUMNS) {
        const el = columnRefs.get(column.id);
        if (el) {
          observer.observe(el);
        }
      }

      onCleanup(() => {
        observer.disconnect();
      });
    }
  );

  const scrollToColumn = (columnId: string) => {
    setActiveColumnId(columnId);
    const el = columnRefs.get(columnId);
    el?.scrollIntoView?.({ behavior: "smooth", inline: "start", block: "nearest" });
  };

  onCleanup(() => {
    cleanupListeners?.();
    cleanupListeners = null;
    clearSuppressClickTimer();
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
    const lane = filters.lane;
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
      query: filters.query,
      lane: effectiveLane(),
      statusFilter: filters.status,
    })
  );

  const sortedListItems = createMemo(() => sortBoardListItems(filteredItems(), filters.sort));

  const itemsByColumn = createMemo(() => {
    const map = new Map<string, WorkItemRecord[]>();
    const items = filteredItems();
    const order = boardOrder();
    for (const column of KANBAN_COLUMNS) {
      map.set(
        column.id,
        sortColumnItems(
          column.id,
          items.filter((item) => column.statuses.includes(item.status)),
          order
        )
      );
    }
    return map;
  });

  const listSlice = createMemo(() => paginateItems(sortedListItems(), listPage(), listPageSize()));

  createEffect(
    () => {
      const clamps: Array<{ id: string; maxPage: number }> = [];
      const byCol = itemsByColumn();
      for (const column of KANBAN_COLUMNS) {
        const current = columnPages[column.id];
        if (current !== undefined && current > 1) {
          const total = byCol.get(column.id)?.length ?? 0;
          const maxPage = computeTotalPages(total, DEFAULT_KANBAN_PAGE_SIZE);
          if (current > maxPage) {
            clamps.push({ id: column.id, maxPage });
          }
        }
      }
      return clamps;
    },
    (clamps) => {
      if (clamps.length === 0) {
        return;
      }
      setColumnPages((draft) => {
        for (const entry of clamps) {
          draft[entry.id] = entry.maxPage;
        }
      });
    }
  );

  createEffect(
    () =>
      [
        props.board.project.id,
        filters.query,
        effectiveLane(),
        filters.status,
        boardOrder(),
      ] as const,
    () => {
      setColumnPages((draft) => {
        const keys = Object.keys(draft);
        if (keys.length === 0) {
          return;
        }
        for (const key of keys) {
          delete draft[key];
        }
      });
    }
  );

  createEffect(
    () => {
      const totalPages = listSlice().totalPages;
      return listPage() > totalPages ? totalPages : null;
    },
    (clampedPage) => {
      if (clampedPage !== null) {
        setListPage(clampedPage);
      }
    }
  );

  createEffect(
    () =>
      [
        props.board.project.id,
        filters.query,
        effectiveLane(),
        filters.status,
        filters.sort.column,
        filters.sort.direction,
      ] as const,
    () => {
      setListPage(1);
    }
  );

  const draggedItem = createMemo(() => {
    const currentDrag = dnd.drag;
    return currentDrag
      ? (props.board.items.find((item) => item.id === currentDrag.itemId) ?? null)
      : null;
  });

  const draggedAllowedTargets = createMemo(() => {
    const current = draggedItem();
    return current
      ? getCardAllowedTargets(
          current,
          props.board.project.trustBoundaryGlobs,
          current.leaseExpiresAt !== null || (current.reviewLeases ?? []).length > 0 ? nowMs() : 0
        )
      : [];
  });

  const dragPreview = createMemo(() => {
    const item = draggedItem();
    const ds = dnd.drag;
    return item && ds ? { item, ds } : null;
  });

  const pendingStatusMove = createMemo(() => {
    const pending = dnd.pendingStatusMove;
    if (!pending) {
      return null;
    }
    const item = props.board.items.find((entry) => entry.id === pending.itemId) ?? null;
    return item ? { item, toStatus: pending.toStatus } : null;
  });

  const executeStatusMove = async (reason: string | undefined) => {
    const pending = dnd.pendingStatusMove;
    const item = pending
      ? (props.board.items.find((entry) => entry.id === pending.itemId) ?? null)
      : null;
    if (!pending || !item || dnd.movingItemId !== null) {
      return;
    }
    setDnd((draft) => {
      draft.movingItemId = item.id;
    });
    try {
      const updated = await updateWorkItem(
        item.id,
        statusMovePatch(pending.toStatus, item.status, reason)
      );
      setDnd((draft) => {
        draft.pendingStatusMove = null;
      });
      props.onMutated(`Moved ${updated.itemKey} to ${formatStatusLabel(updated.status)}`);
    } catch (error) {
      toast.error("Status move failed", {
        description: error instanceof Error ? error.message : "Failed to update work item status",
      });
    } finally {
      setDnd((draft) => {
        draft.movingItemId = null;
      });
    }
  };

  const handleDropOnStatus = (item: WorkItemRecord, targetStatus: WorkItemStatus) => {
    setDnd((draft) => {
      draft.drag = null;
      draft.dropTarget = null;
    });

    if (!props.canWriteTasks || dnd.movingItemId !== null || dnd.pendingStatusMove !== null) {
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

    setDnd((draft) => {
      draft.pendingStatusMove = { itemId: item.id, toStatus: targetStatus };
    });
  };

  const handleCardPointerDown = (event: PointerEvent, itemId: string, isDraggable: boolean) => {
    if (!isDraggable || event.pointerType === "touch" || event.button !== 0) {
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
      setDnd((draft) => {
        draft.drag = null;
        draft.dropTarget = null;
      });
      scheduleSuppressClickReset();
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
        clearSuppressClickTimer();
        suppressClick = true;
        window.getSelection()?.removeAllRanges();
      }

      setDnd((draft) => {
        draft.drag = {
          itemId: pending.itemId,
          x: moveEvent.clientX,
          y: moveEvent.clientY,
        };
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
      setDnd((draft) => {
        if (
          draft.dropTarget?.columnId === hitTarget?.columnId &&
          draft.dropTarget?.status === hitTarget?.status
        ) {
          return;
        }
        draft.dropTarget = hitTarget;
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
      const fallbackTarget = dnd.dropTarget;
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

      setDnd((draft) => {
        draft.drag = null;
        draft.dropTarget = null;
      });
      scheduleSuppressClickReset();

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
    <section
      aria-labelledby="board-heading"
      class={cx("flex flex-col gap-2.5 sm:gap-4", draggedItem() && "select-none")}
    >
      <div class="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:gap-3">
        <div class="min-w-0">
          <h1
            id="board-heading"
            class="m-0 text-lg font-semibold tracking-tight text-text-primary sm:text-xl"
          >
            Execution Board
          </h1>
          <p class="mt-0.5 mb-0 text-xs text-text-secondary">
            <span class="font-mono">{props.board.project.key}</span> · {props.board.project.name} (
            <span class="tabular-nums">{props.board.items.length}</span> work items)
          </p>
        </div>
        <div class="flex w-full flex-wrap items-center justify-between gap-2 sm:w-auto sm:justify-start">
          <SegmentedControl
            ariaLabel="Board display mode"
            value={props.viewMode}
            onValueChange={(mode) => props.onViewModeChange(mode)}
            options={VIEW_MODE_OPTIONS}
          />
          <Show when={props.canWriteTasks}>
            <NewWorkItemMenu onSelectMode={(mode) => props.onOpenNewItem(mode)} />
          </Show>
        </div>
      </div>

      <div class="flex flex-col gap-2 rounded-lg border border-border-subtle bg-surface px-2.5 py-2 sm:gap-2.5 sm:px-3 sm:py-2.5 lg:flex-row lg:items-center lg:justify-between lg:gap-3">
        <div class="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
          <search class="relative flex w-full items-center sm:w-72">
            <Label for={searchInputId} class="sr-only">
              Filter work items
            </Label>
            <Search
              class="pointer-events-none absolute left-2.5 size-3.5 text-text-muted"
              aria-hidden="true"
            />
            <TextInput
              id={searchInputId}
              type="search"
              value={filters.query}
              onValueChange={(val) =>
                setFilters((draft) => {
                  draft.query = val;
                })
              }
              placeholder="Filter by key, title, agent, lane, or label…"
              autocorrect="off"
              autocapitalize="none"
              spellcheck={false}
              class="w-full pl-8"
            />
          </search>
          <div class="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto sm:items-center">
            <div class="flex min-w-0 items-center">
              <Label for={laneFilterId} class="sr-only">
                Filter by lane
              </Label>
              <Select
                id={laneFilterId}
                ariaLabel="Filter by lane"
                class="w-full sm:w-40"
                value={effectiveLane()}
                onValueChange={(val) =>
                  setFilters((draft) => {
                    draft.lane = val;
                  })
                }
                options={laneOptions()}
              />
            </div>
            <div class="flex min-w-0 items-center">
              <Label for={statusFilterId} class="sr-only">
                Filter by status
              </Label>
              <Select
                id={statusFilterId}
                ariaLabel="Filter by status"
                class="w-full sm:w-44"
                value={filters.status}
                onValueChange={(val) =>
                  setFilters((draft) => {
                    draft.status = val;
                  })
                }
                options={statusOptions()}
              />
            </div>
            <Show when={props.viewMode === "board"}>
              <div class="col-span-2 flex min-w-0 items-center sm:col-span-1">
                <Label for={boardOrderId} class="sr-only">
                  Order by
                </Label>
                <Select
                  id={boardOrderId}
                  ariaLabel="Order by"
                  class="w-full sm:w-48"
                  value={boardOrder()}
                  onValueChange={(val) => {
                    const parsed = parseWorkItemOrderMode(val);
                    if (!parsed) {
                      return;
                    }
                    setBoardOrder(parsed);
                    writeStoredBoardOrder(parsed);
                  }}
                  options={BOARD_ORDER_OPTIONS}
                />
              </div>
            </Show>
          </div>
        </div>
        <div class="flex items-center gap-1.5 overflow-x-auto scrollbar-none sm:flex-wrap">
          <span class={cx(PILL_NEUTRAL, "shrink-0 tabular-nums")}>
            Ready: {props.board.countsByStatus.ready}
          </span>
          <span class={cx(PILL_NEUTRAL, "shrink-0 tabular-nums")}>
            Active: {props.board.countsByStatus.leased + props.board.countsByStatus.in_progress}
          </span>
          <Show when={props.board.countsByStatus.awaiting_external > 0}>
            <span
              class={cx(PILL_BASE, STATUS_PILL_CLASSES.awaiting_external, "shrink-0 tabular-nums")}
              data-status="awaiting_external"
            >
              Awaiting External: {props.board.countsByStatus.awaiting_external}
            </span>
          </Show>
          <span class={cx(PILL_NEUTRAL, "shrink-0 tabular-nums")}>
            Blocked: {props.board.countsByStatus.blocked}
          </span>
          <span class={cx(PILL_NEUTRAL, "shrink-0 tabular-nums")}>
            Done: {props.board.countsByStatus.done}
          </span>
        </div>
      </div>

      <Show
        when={props.viewMode === "list"}
        fallback={
          <>
            <Show when={draggedItem()}>
              {(dragged) => (
                <div
                  class="flex items-center gap-2 rounded-lg border border-accent/35 bg-accent-soft px-3.5 py-2 text-xs text-text-primary"
                  role="status"
                  aria-live="polite"
                >
                  <span>
                    Moving <strong class="font-mono">{dragged().itemKey}</strong> from{" "}
                    <strong>{formatStatusLabel(dragged().status)}</strong> — drop on a highlighted
                    status target.
                  </span>
                </div>
              )}
            </Show>

            <nav
              aria-label="Board columns"
              data-mobile-column-strip="true"
              class="flex items-center gap-1.5 overflow-x-auto scrollbar-none pb-0.5 lg:hidden"
            >
              <For each={KANBAN_COLUMNS}>
                {(column) => {
                  const isActive = () => activeColumnId() === column.id;
                  const count = () => itemsByColumn().get(column.id)?.length ?? 0;
                  return (
                    <button
                      type="button"
                      aria-current={isActive() ? "true" : undefined}
                      class={cx(
                        "inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring",
                        isActive()
                          ? "border-accent/40 bg-accent-soft text-accent"
                          : "border-border-subtle bg-surface text-text-secondary hover:border-border-strong hover:text-text-primary"
                      )}
                      onClick={() => scrollToColumn(column.id)}
                    >
                      <span>{column.title}</span>
                      <span
                        class={cx(
                          "rounded-full px-1.5 py-0.25 text-[11px] font-semibold tabular-nums",
                          isActive()
                            ? "bg-accent/15 text-accent"
                            : "bg-surface-muted text-text-muted"
                        )}
                      >
                        {count()}
                      </span>
                    </button>
                  );
                }}
              </For>
            </nav>

            <div
              ref={(el) => {
                setBoardContainerEl(el);
              }}
              class="flex w-auto snap-x snap-mandatory gap-3 overflow-x-auto pb-2 -mx-3 px-3 sm:-mx-6 sm:px-6 lg:mx-0 lg:px-0 lg:pb-2 lg:grid lg:w-full lg:grid-flow-col lg:auto-cols-[minmax(12.5rem,1fr)] lg:snap-none"
            >
              <For each={KANBAN_COLUMNS}>
                {(column) => {
                  const columnItems = () => itemsByColumn().get(column.id) ?? [];
                  const columnSlice = createMemo(() =>
                    paginateItems(columnItems(), getColumnPage(column.id), DEFAULT_KANBAN_PAGE_SIZE)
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
                    const hit = dnd.dropTarget;
                    return (
                      target !== undefined && hit?.columnId === column.id && hit.status === target
                    );
                  };

                  return (
                    <section
                      ref={(el) => {
                        columnRefs.set(column.id, el);
                      }}
                      class={cx(
                        "flex min-h-40 w-[84vw] max-w-[340px] shrink-0 snap-start flex-col gap-1.5 rounded-xl border p-2 transition-colors sm:min-h-64 sm:gap-2.5 sm:p-2.5 lg:w-auto lg:max-w-none lg:min-w-0 lg:shrink",
                        dropMode() === "invalid"
                          ? "border-border-subtle/50 bg-surface-muted/35 opacity-60"
                          : isSingleDropOver()
                            ? "border-accent bg-accent-soft/45 ring-2 ring-accent/50"
                            : dropMode() === "single" || dropMode() === "multi"
                              ? "border-accent/45 bg-surface-muted/70"
                              : "border-border-subtle bg-surface-muted/55"
                      )}
                      aria-labelledby={`col-${column.id}`}
                      data-column-id={column.id}
                      data-drop-state={dropMode()}
                      data-drop-over={singleTarget() ? String(isSingleDropOver()) : undefined}
                      data-drop-column-id={singleTarget() ? column.id : undefined}
                      data-drop-target-status={singleTarget()}
                    >
                      <header class="flex items-center justify-between gap-2 px-1 pt-0.5">
                        <h2
                          id={`col-${column.id}`}
                          class="m-0 text-xs font-semibold uppercase tracking-wider text-text-secondary"
                        >
                          {column.title}
                        </h2>
                        <span class={cx(PILL_NEUTRAL, "tabular-nums")}>{columnItems().length}</span>
                      </header>

                      <Show when={singleTarget()}>
                        {(target) => (
                          <div class="flex flex-col gap-1.5">
                            <div
                              class={cx(
                                "flex flex-wrap items-center justify-between gap-1.5 rounded-lg border border-dashed px-2.5 py-2 text-xs transition-colors",
                                isSingleDropOver()
                                  ? "border-accent bg-accent-soft text-accent"
                                  : "border-border-strong bg-surface/80 text-text-secondary"
                              )}
                              data-target-status={target()}
                              data-terminal={String(isTerminalWorkItemStatus(target()))}
                              data-drop-over={String(isSingleDropOver())}
                            >
                              <span class="font-medium">Drop to move to</span>
                              <StatusBadge status={target()} />
                              <Show when={isTerminalWorkItemStatus(target())}>
                                <span class="text-[11px] font-medium text-text-muted">Confirm</span>
                              </Show>
                            </div>
                          </div>
                        )}
                      </Show>

                      <Show when={dropMode() === "multi"}>
                        <fieldset
                          class="m-0 flex flex-col gap-1.5 border-0 p-0"
                          aria-label={`Drop targets in ${column.title}`}
                        >
                          <For each={columnTargets()}>
                            {(targetStatus) => {
                              const isZoneOver = () => {
                                const hit = dnd.dropTarget;
                                return hit?.columnId === column.id && hit.status === targetStatus;
                              };
                              const isTerminal = isTerminalWorkItemStatus(targetStatus);
                              return (
                                <section
                                  class={cx(
                                    "flex flex-wrap items-center justify-between gap-1.5 rounded-lg border border-dashed px-2.5 py-2 text-xs transition-colors",
                                    isZoneOver()
                                      ? "border-accent bg-accent-soft text-accent"
                                      : "border-border-strong bg-surface/80 text-text-secondary"
                                  )}
                                  aria-label={`Drop to move to ${formatStatusLabel(targetStatus)}`}
                                  data-target-status={targetStatus}
                                  data-drop-column-id={column.id}
                                  data-drop-target-status={targetStatus}
                                  data-terminal={String(isTerminal)}
                                  data-drop-over={String(isZoneOver())}
                                >
                                  <StatusBadge status={targetStatus} />
                                  <Show when={isTerminal}>
                                    <span class="text-[11px] font-medium text-text-muted">
                                      Confirm
                                    </span>
                                  </Show>
                                </section>
                              );
                            }}
                          </For>
                        </fieldset>
                      </Show>

                      <ul class="m-0 flex list-none flex-col gap-1.5 p-0 sm:gap-2">
                        <For each={columnSlice().items} keyed={(item) => item.id}>
                          {(item) => {
                            const itemAllowedTargets = createMemo(() => {
                              const current = item();
                              return getCardAllowedTargets(
                                current,
                                props.board.project.trustBoundaryGlobs,
                                current.leaseExpiresAt !== null ||
                                  (current.reviewLeases ?? []).length > 0
                                  ? nowMs()
                                  : 0
                              );
                            });
                            const showGrip = () =>
                              props.canWriteTasks && itemAllowedTargets().length > 0;
                            const isDraggable = () => showGrip() && dnd.movingItemId === null;
                            const isDragging = () => dnd.drag?.itemId === item().id;
                            const isMoving = () => dnd.movingItemId === item().id;

                            return (
                              <li
                                class={cx(
                                  "relative min-h-11 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 rounded-lg border border-border-subtle bg-surface px-2.5 py-2 shadow-2xs transition-[border-color,box-shadow,opacity] sm:flex sm:flex-col sm:items-stretch sm:gap-2 sm:p-3",
                                  isDraggable() && "cursor-grab hover:border-border-strong",
                                  isDragging() && "opacity-45 ring-2 ring-accent/40",
                                  isMoving() && "opacity-60"
                                )}
                                data-item-id={item().id}
                                data-item-key={item().itemKey}
                                data-status={item().status}
                                data-draggable={String(isDraggable())}
                                data-dragging={String(isDragging())}
                                data-moving={String(isMoving())}
                                aria-busy={isMoving() ? "true" : undefined}
                                onPointerDown={(event) =>
                                  handleCardPointerDown(event, item().id, isDraggable())
                                }
                              >
                                <div class="col-start-1 row-start-1 flex min-w-0 items-center gap-1 sm:order-1 sm:flex-wrap sm:justify-between sm:gap-1.5">
                                  <div class="contents sm:flex sm:items-center sm:gap-1">
                                    <Show when={showGrip()}>
                                      <span class="hidden sm:inline-flex">
                                        <GripIcon />
                                      </span>
                                    </Show>
                                    <span class={cx(PILL_NEUTRAL, "font-mono shrink-0")}>
                                      {item().itemKey}
                                    </span>
                                  </div>
                                  <div class="contents sm:flex sm:flex-wrap sm:items-center sm:gap-1">
                                    <Show when={item().lane}>
                                      {(lane) => (
                                        <span class={cx(PILL_LANE, "hidden sm:inline-flex")}>
                                          {lane()}
                                        </span>
                                      )}
                                    </Show>
                                    <Show when={item().isBrief}>
                                      <span class={cx(PILL_BRIEF, "hidden sm:inline-flex")}>
                                        Brief
                                      </span>
                                    </Show>
                                    <span class="shrink-0">
                                      <PriorityBadge priority={item().priority} />
                                    </span>
                                    <span class={cx(PILL_NEUTRAL, "hidden sm:inline-flex")}>
                                      {item().type}
                                    </span>
                                  </div>
                                </div>

                                <div class="col-start-2 row-start-1 justify-self-end sm:order-3 sm:self-start">
                                  <StatusBadge status={item().status} />
                                </div>

                                <button
                                  type="button"
                                  data-compact-touch-target="true"
                                  class="col-span-2 row-start-2 cursor-pointer border-0 bg-transparent p-0 text-left text-sm font-medium leading-snug text-text-primary hover:text-accent hover:underline line-clamp-2 sm:order-2 sm:line-clamp-none max-sm:after:absolute max-sm:after:inset-0"
                                  onClick={() => {
                                    if (suppressClick) {
                                      suppressClick = false;
                                      clearSuppressClickTimer();
                                      return;
                                    }
                                    props.onSelectWorkItem(item().id);
                                  }}
                                >
                                  {item().title}
                                </button>

                                <Show
                                  when={
                                    (props.board.verdictsByWorkItemId[item().id] ?? []).length > 0
                                  }
                                >
                                  <div class="hidden sm:order-4 sm:block">
                                    <VerdictSummaryPills
                                      verdicts={props.board.verdictsByWorkItemId[item().id] ?? []}
                                      mode="compact"
                                    />
                                  </div>
                                </Show>
                                <Show
                                  when={
                                    Boolean(item().activeLeaseActorId && item().leaseExpiresAt) ||
                                    (item().reviewLeases ?? []).length > 0
                                  }
                                >
                                  <div class="hidden sm:order-5 sm:flex sm:flex-col sm:gap-1">
                                    <Show when={item().activeLeaseActorId && item().leaseExpiresAt}>
                                      <LeaseCountdown
                                        actorId={item().activeLeaseActorId}
                                        expiresAt={item().leaseExpiresAt}
                                        nowMs={nowMs()}
                                        status={item().status}
                                      />
                                    </Show>
                                    <For
                                      each={item().reviewLeases ?? []}
                                      keyed={(lease) => lease.leaseId}
                                    >
                                      {(lease) => (
                                        <ReviewLeaseBadge lease={lease()} nowMs={nowMs()} />
                                      )}
                                    </For>
                                  </div>
                                </Show>

                                <div class="hidden sm:order-6 sm:mt-0.5 sm:flex sm:flex-col sm:gap-1.5">
                                  <BudgetMeter
                                    label="Turns"
                                    used={item().turnsUsed}
                                    max={item().budget.maxAgentTurns}
                                    formatValue={(v) => String(v)}
                                  />
                                  <BudgetMeter
                                    label="Spend"
                                    used={item().costUsdUsed}
                                    max={item().budget.maxCostUsd}
                                    formatValue={(v) => `$${v.toFixed(2)}`}
                                  />
                                  <Show
                                    when={(() => {
                                      const u = props.board.usageByWorkItemId[item().id];
                                      return u &&
                                        (u.inputTokens > 0 ||
                                          u.outputTokens > 0 ||
                                          u.cachedTokens > 0)
                                        ? u
                                        : undefined;
                                    })()}
                                  >
                                    {(usage) => (
                                      <div
                                        class="text-[11px] text-text-muted tabular-nums"
                                        data-token-summary="true"
                                        title={formatTokenBreakdownTitle(
                                          usage().inputTokens,
                                          usage().outputTokens,
                                          usage().cachedTokens
                                        )}
                                      >
                                        {formatTokenCount(usage().inputTokens)} in ·{" "}
                                        {formatTokenCount(usage().outputTokens)} out ·{" "}
                                        {formatTokenCount(usage().cachedTokens)} cached
                                      </div>
                                    )}
                                  </Show>
                                </div>

                                <Show when={isOrderedByUpdated()}>
                                  <div
                                    class="hidden sm:order-7 sm:block text-[11px] text-text-muted tabular-nums"
                                    data-card-updated="true"
                                  >
                                    Updated {formatTimestamp(item().updatedAt)}
                                  </div>
                                </Show>
                              </li>
                            );
                          }}
                        </For>
                      </ul>
                      <PaginationBar
                        ariaLabel={`${column.title} pagination`}
                        page={columnSlice().page}
                        pageSize={DEFAULT_KANBAN_PAGE_SIZE}
                        totalItems={columnItems().length}
                        defaultPageSize={DEFAULT_KANBAN_PAGE_SIZE}
                        compact={true}
                        onPageChange={(next) => setColumnPage(column.id, next)}
                        class="mt-auto pt-1"
                      />
                    </section>
                  );
                }}
              </For>
            </div>
          </>
        }
      >
        <div class="flex items-center gap-2 sm:hidden">
          <div class="min-w-0 flex-1">
            <Select
              ariaLabel="Sort work items by"
              class="w-full"
              value={filters.sort.column}
              onValueChange={(val) => {
                const matched = SORTABLE_COLUMNS.find((col) => col.id === val);
                if (!matched) {
                  return;
                }
                setFilters((draft) => {
                  if (matched.id !== draft.sort.column) {
                    draft.sort = toggleBoardListSort(draft.sort, matched.id);
                  }
                });
              }}
              options={SORT_SELECT_OPTIONS}
            />
          </div>
          <Button
            type="button"
            class="shrink-0"
            aria-label={`Sort direction: ${filters.sort.direction === "asc" ? "ascending" : "descending"}`}
            onClick={() =>
              setFilters((draft) => {
                draft.sort = {
                  column: draft.sort.column,
                  direction: draft.sort.direction === "asc" ? "desc" : "asc",
                };
              })
            }
          >
            <Show
              when={filters.sort.direction === "asc"}
              fallback={
                <>
                  <ArrowDown class="size-3.5 shrink-0" aria-hidden="true" />
                  <span>Desc</span>
                </>
              }
            >
              <ArrowUp class="size-3.5 shrink-0" aria-hidden="true" />
              <span>Asc</span>
            </Show>
          </Button>
        </div>

        <section
          aria-label="Work items list"
          tabindex={0}
          class="responsive-table-wrap overflow-x-auto rounded-xl border border-border-subtle bg-surface"
        >
          <table
            data-responsive-table="true"
            data-mobile-compact-list="true"
            class="w-full border-collapse text-left text-sm"
          >
            <caption class="sr-only">
              {sortedListItems().length === 0
                ? `Work items list (0 of ${props.board.items.length})`
                : sortedListItems().length !== props.board.items.length
                  ? `Work items list (${formatPaginationRange(listSlice())}, ${props.board.items.length} total)`
                  : `Work items list (${formatPaginationRange(listSlice())})`}
            </caption>
            <thead>
              <tr class="border-b border-border-subtle bg-surface-muted/60 text-xs font-semibold text-text-secondary">
                <For each={SORTABLE_COLUMNS}>
                  {(col) => {
                    const isSorted = () => filters.sort.column === col.id;
                    const ariaSort = () =>
                      isSorted()
                        ? filters.sort.direction === "asc"
                          ? "ascending"
                          : "descending"
                        : "none";
                    return (
                      <th scope="col" aria-sort={ariaSort()} class="px-3 py-2.5">
                        <button
                          type="button"
                          class={cx(
                            "inline-flex items-center gap-1 bg-transparent p-0 text-xs font-semibold transition-colors hover:text-text-primary",
                            isSorted() ? "text-accent" : "text-text-secondary"
                          )}
                          data-sorted={String(isSorted())}
                          onClick={() =>
                            setFilters((draft) => {
                              draft.sort = toggleBoardListSort(draft.sort, col.id);
                            })
                          }
                        >
                          <span>{col.label}</span>
                          <span class="inline-flex items-center" aria-hidden="true">
                            <Show
                              when={isSorted()}
                              fallback={<ArrowUpDown class="size-3 opacity-60" />}
                            >
                              <Show
                                when={filters.sort.direction === "asc"}
                                fallback={<ArrowDown class="size-3.5" />}
                              >
                                <ArrowUp class="size-3.5" />
                              </Show>
                            </Show>
                          </span>
                        </button>
                      </th>
                    );
                  }}
                </For>
                <th scope="col" class="px-3 py-2.5">
                  Verdicts
                </th>
                <th scope="col" class="px-3 py-2.5">
                  Lease / Agent
                </th>
                <th scope="col" class="px-3 py-2.5">
                  Budget
                </th>
              </tr>
            </thead>
            <tbody class="divide-y divide-border-subtle">
              <Show
                when={sortedListItems().length > 0}
                fallback={
                  <tr>
                    <td colspan={10} class="px-4 py-8 text-center text-sm text-text-muted">
                      No work items match the current filters.
                    </td>
                  </tr>
                }
              >
                <For each={listSlice().items} keyed={(item) => item.id}>
                  {(item) => (
                    <tr
                      class="transition-colors hover:bg-surface-muted/40"
                      data-status={item().status}
                    >
                      <th scope="row" class="px-3 py-2.5 font-normal whitespace-nowrap">
                        <button
                          type="button"
                          data-compact-touch-target="true"
                          class="cursor-pointer border-0 bg-transparent p-0 text-left hover:opacity-85"
                          onClick={() => props.onSelectWorkItem(item().id)}
                        >
                          <span class={cx(PILL_NEUTRAL, "font-mono")}>{item().itemKey}</span>
                        </button>
                      </th>
                      <td
                        data-label="Title"
                        data-mobile-slot="title"
                        class="px-3 py-2.5 sm:min-w-56"
                      >
                        <div class="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            data-row-trigger="true"
                            data-compact-touch-target="true"
                            class="cursor-pointer border-0 bg-transparent p-0 text-left text-sm font-medium text-text-primary hover:text-accent hover:underline"
                            onClick={() => props.onSelectWorkItem(item().id)}
                          >
                            {item().title}
                          </button>
                          <Show when={item().isBrief}>
                            <span class={PILL_BRIEF} data-mobile-detail="true">
                              Brief
                            </span>
                          </Show>
                        </div>
                      </td>
                      <td
                        data-label="Status"
                        data-mobile-slot="status"
                        class="px-3 py-2.5 whitespace-nowrap"
                      >
                        <StatusBadge status={item().status} />
                      </td>
                      <td
                        data-label="Priority"
                        data-mobile-slot="priority"
                        class="px-3 py-2.5 whitespace-nowrap"
                      >
                        <PriorityBadge priority={item().priority} />
                      </td>
                      <td
                        data-label="Lane"
                        data-mobile-detail="true"
                        class="px-3 py-2.5 whitespace-nowrap"
                      >
                        <Show when={item().lane} fallback={<span class="text-text-muted">—</span>}>
                          {(lane) => <span class={PILL_LANE}>{lane()}</span>}
                        </Show>
                      </td>
                      <td
                        data-label="Type"
                        data-mobile-detail="true"
                        class="px-3 py-2.5 whitespace-nowrap"
                      >
                        <span class={PILL_NEUTRAL}>{item().type}</span>
                      </td>
                      <td
                        data-label="Updated"
                        data-mobile-detail="true"
                        class="px-3 py-2.5 text-xs text-text-muted whitespace-nowrap tabular-nums"
                      >
                        {formatTimestamp(item().updatedAt)}
                      </td>
                      <td data-label="Verdicts" data-mobile-detail="true" class="px-3 py-2.5">
                        <Show
                          when={(props.board.verdictsByWorkItemId[item().id] ?? []).length > 0}
                          fallback={<span class="text-text-muted">—</span>}
                        >
                          <VerdictSummaryPills
                            verdicts={props.board.verdictsByWorkItemId[item().id] ?? []}
                            mode="compact"
                          />
                        </Show>
                      </td>
                      <td
                        data-label="Lease / Agent"
                        data-mobile-detail="true"
                        class="px-3 py-2.5 whitespace-nowrap"
                      >
                        <Show
                          when={
                            Boolean(item().activeLeaseActorId && item().leaseExpiresAt) ||
                            (item().reviewLeases ?? []).length > 0
                          }
                          fallback={<span class="text-text-muted">—</span>}
                        >
                          <div class="flex flex-col gap-1">
                            <Show when={item().activeLeaseActorId && item().leaseExpiresAt}>
                              <LeaseCountdown
                                actorId={item().activeLeaseActorId}
                                expiresAt={item().leaseExpiresAt}
                                nowMs={nowMs()}
                                status={item().status}
                              />
                            </Show>
                            <For each={item().reviewLeases ?? []} keyed={(lease) => lease.leaseId}>
                              {(lease) => <ReviewLeaseBadge lease={lease()} nowMs={nowMs()} />}
                            </For>
                          </div>
                        </Show>
                      </td>
                      <td
                        data-label="Budget"
                        data-mobile-detail="true"
                        data-stack="true"
                        class="px-3 py-2.5 sm:min-w-56"
                      >
                        <div class="flex flex-col gap-1">
                          <div class="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                            <BudgetMeter
                              label="Turns"
                              used={item().turnsUsed}
                              max={item().budget.maxAgentTurns}
                              formatValue={(v) => String(v)}
                            />
                            <BudgetMeter
                              label="Spend"
                              used={item().costUsdUsed}
                              max={item().budget.maxCostUsd}
                              formatValue={(v) => `$${v.toFixed(2)}`}
                            />
                          </div>
                          <Show
                            when={(() => {
                              const u = props.board.usageByWorkItemId[item().id];
                              return u &&
                                (u.inputTokens > 0 || u.outputTokens > 0 || u.cachedTokens > 0)
                                ? u
                                : undefined;
                            })()}
                          >
                            {(usage) => (
                              <div
                                class="text-[11px] text-text-muted tabular-nums"
                                data-token-summary="true"
                                title={formatTokenBreakdownTitle(
                                  usage().inputTokens,
                                  usage().outputTokens,
                                  usage().cachedTokens
                                )}
                              >
                                {formatTokenCount(usage().inputTokens)} in ·{" "}
                                {formatTokenCount(usage().outputTokens)} out ·{" "}
                                {formatTokenCount(usage().cachedTokens)} cached
                              </div>
                            )}
                          </Show>
                        </div>
                      </td>
                    </tr>
                  )}
                </For>
              </Show>
            </tbody>
          </table>
        </section>
        <PaginationBar
          ariaLabel="Work items list pagination"
          page={listSlice().page}
          pageSize={listPageSize()}
          totalItems={sortedListItems().length}
          defaultPageSize={DEFAULT_TABLE_PAGE_SIZE}
          showPageSizeSelect={true}
          onPageChange={(next) => setListPage(next)}
          onPageSizeChange={(next) => {
            setListPageSize(next);
            setListPage(1);
          }}
        />
      </Show>

      <Show when={dragPreview()}>
        {(preview) => (
          <div
            class="pointer-events-none fixed z-110 flex w-68 flex-col gap-1.5 rounded-lg border border-accent bg-elevated p-3 shadow-2xl"
            style={{
              left: `${preview().ds.x + 14}px`,
              top: `${preview().ds.y + 14}px`,
            }}
            aria-hidden="true"
          >
            <div class="flex items-center justify-between gap-2">
              <span class={cx(PILL_NEUTRAL, "font-mono")}>{preview().item.itemKey}</span>
              <StatusBadge status={preview().item.status} />
            </div>
            <div class="truncate text-sm font-medium text-text-primary">{preview().item.title}</div>
          </div>
        )}
      </Show>

      <StatusMoveDialog
        item={pendingStatusMove()?.item ?? null}
        targetStatus={pendingStatusMove()?.toStatus ?? null}
        pending={dnd.movingItemId !== null}
        onOpenChange={(open) => {
          if (!open && dnd.movingItemId === null) {
            setDnd((draft) => {
              draft.pendingStatusMove = null;
            });
          }
        }}
        onConfirm={(reason) => void executeStatusMove(reason)}
      />
    </section>
  );
}
