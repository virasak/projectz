import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  ArrowUpDown,
  GripVertical,
  Plus,
  Search,
} from "lucide-react";
import {
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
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
  PILL_BASE,
  PILL_BRIEF,
  PILL_LANE,
  PILL_NEUTRAL,
  PriorityBadge,
  StatusBadge,
  STATUS_PILL_CLASSES,
} from "../components/StatusBadge";
import { Button } from "../components/ui/Button";
import { cx } from "../components/ui/classes";
import { Dialog, DialogClose } from "../components/ui/Dialog";
import { Label, TextInput } from "../components/ui/Field";
import {
  SegmentedControl,
  type SegmentedOption,
} from "../components/ui/SegmentedControl";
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
    <span className="inline-flex shrink-0 text-text-muted" aria-hidden="true">
      <GripVertical className="size-3.5" />
    </span>
  );
}

export function BoardView({
  board,
  viewMode,
  onViewModeChange,
  canWriteTasks,
  onSelectWorkItem,
  onOpenNewItem,
  onMutated,
}: BoardViewProps) {
  const searchInputId = useId();
  const laneFilterId = useId();
  const statusFilterId = useId();
  const [query, setQuery] = useState("");
  const [selectedLane, setSelectedLane] = useState(ALL_LANES_VALUE);
  const [selectedStatus, setSelectedStatus] = useState(ALL_STATUSES_VALUE);
  const [listSort, setListSort] = useState<BoardListSort>(DEFAULT_BOARD_LIST_SORT);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [dragState, setDragState] = useState<ActiveDragState | null>(null);
  const [activeDropTarget, setActiveDropTarget] = useState<DropTargetHit | null>(null);
  const [movingItemId, setMovingItemId] = useState<string | null>(null);
  const [pendingTerminalMove, setPendingTerminalMove] = useState<{
    item: WorkItemRecord;
    toStatus: "done" | "canceled";
  } | null>(null);

  const pendingDragRef = useRef<PendingPointerDrag | null>(null);
  const suppressClickRef = useRef(false);
  const cleanupListenersRef = useRef<(() => void) | null>(null);

  const latestBoardRef = useRef(board);
  latestBoardRef.current = board;
  const latestNowMsRef = useRef(nowMs);
  latestNowMsRef.current = nowMs;
  const latestCanWriteRef = useRef(canWriteTasks);
  latestCanWriteRef.current = canWriteTasks;
  const latestMovingIdRef = useRef(movingItemId);
  latestMovingIdRef.current = movingItemId;
  const latestActiveDropTargetRef = useRef(activeDropTarget);
  latestActiveDropTargetRef.current = activeDropTarget;

  const hasActiveLeases = useMemo(
    () =>
      board.items.some(
        (item) =>
          item.leaseExpiresAt !== null &&
          (item.activeLeaseActorId !== null ||
            item.status === "leased" ||
            item.status === "in_progress")
      ),
    [board.items]
  );

  useEffect(() => {
    if (!hasActiveLeases) {
      return;
    }
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [hasActiveLeases]);

  useEffect(() => {
    return () => {
      cleanupListenersRef.current?.();
      cleanupListenersRef.current = null;
    };
  }, []);

  const laneOptions = useMemo<SelectOption[]>(() => {
    const lanes = new Set<string>();
    for (const item of board.items) {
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
  }, [board.items]);

  const effectiveLane = useMemo(() => {
    if (selectedLane === ALL_LANES_VALUE) {
      return ALL_LANES_VALUE;
    }
    return laneOptions.some((opt) => opt.value === selectedLane)
      ? selectedLane
      : ALL_LANES_VALUE;
  }, [laneOptions, selectedLane]);

  const statusOptions = useMemo<SelectOption[]>(
    () => buildStatusFilterOptions(board.countsByStatus),
    [board.countsByStatus]
  );

  const filteredItems = useMemo(
    () =>
      filterBoardItems(board.items, {
        query,
        lane: effectiveLane,
        statusFilter: selectedStatus,
      }),
    [board.items, effectiveLane, query, selectedStatus]
  );

  const sortedListItems = useMemo(
    () => sortBoardListItems(filteredItems, listSort),
    [filteredItems, listSort]
  );

  const draggedItem = useMemo(
    () =>
      dragState
        ? (board.items.find((item) => item.id === dragState.itemId) ?? null)
        : null,
    [board.items, dragState]
  );

  const draggedAllowedTargets = useMemo(
    () =>
      draggedItem
        ? getCardAllowedTargets(draggedItem, board.project.trustBoundaryGlobs, nowMs)
        : [],
    [board.project.trustBoundaryGlobs, draggedItem, nowMs]
  );

  const executeStatusMove = useCallback(
    async (item: WorkItemRecord, targetStatus: WorkItemStatus) => {
      setMovingItemId(item.id);
      try {
        const updated = await updateWorkItem(item.id, { status: targetStatus });
        setPendingTerminalMove(null);
        onMutated(`Moved ${updated.itemKey} to ${formatStatusLabel(updated.status)}`);
      } catch (error) {
        toast.error("Status move failed", {
          description:
            error instanceof Error ? error.message : "Failed to update work item status",
        });
      } finally {
        setMovingItemId(null);
      }
    },
    [onMutated]
  );

  const handleDropOnStatus = useCallback(
    (item: WorkItemRecord, targetStatus: WorkItemStatus) => {
      setDragState(null);
      setActiveDropTarget(null);

      if (!latestCanWriteRef.current || latestMovingIdRef.current !== null) {
        return;
      }

      const latestAllowed = getCardAllowedTargets(
        item,
        latestBoardRef.current.project.trustBoundaryGlobs,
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
    },
    [executeStatusMove]
  );

  const handleCardPointerDown = (
    event: ReactPointerEvent<HTMLLIElement>,
    itemId: string,
    isDraggable: boolean
  ) => {
    if (!isDraggable || event.button !== 0) {
      return;
    }

    cleanupListenersRef.current?.();
    pendingDragRef.current = {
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
      cleanupListenersRef.current = null;
    };

    const cancelDrag = () => {
      detachListeners();
      pendingDragRef.current = null;
      setDragState(null);
      setActiveDropTarget(null);
      window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 0);
    };

    const handleWindowPointerMove = (moveEvent: PointerEvent) => {
      const pending = pendingDragRef.current;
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
        suppressClickRef.current = true;
        window.getSelection()?.removeAllRanges();
      }

      setDragState({
        itemId: pending.itemId,
        x: moveEvent.clientX,
        y: moveEvent.clientY,
      });

      const currentBoard = latestBoardRef.current;
      const currentItem = currentBoard.items.find((entry) => entry.id === pending.itemId);
      if (!currentItem) {
        cancelDrag();
        return;
      }

      const allowed = getCardAllowedTargets(
        currentItem,
        currentBoard.project.trustBoundaryGlobs,
        latestNowMsRef.current
      );
      const hitTarget = resolveHitDropTarget(moveEvent.clientX, moveEvent.clientY, allowed);
      setActiveDropTarget((prev) => {
        if (
          prev?.columnId === hitTarget?.columnId &&
          prev?.status === hitTarget?.status
        ) {
          return prev;
        }
        return hitTarget;
      });
    };

    const handleWindowPointerUp = (upEvent: PointerEvent) => {
      const pending = pendingDragRef.current;
      if (!pending || upEvent.pointerId !== pending.pointerId) {
        return;
      }
      detachListeners();
      pendingDragRef.current = null;

      if (!pending.active) {
        return;
      }

      const currentBoard = latestBoardRef.current;
      const currentItem = currentBoard.items.find((entry) => entry.id === pending.itemId);
      const fallbackTarget = latestActiveDropTargetRef.current;
      let hitTarget: DropTargetHit | null = null;
      if (currentItem) {
        const allowed = getCardAllowedTargets(
          currentItem,
          currentBoard.project.trustBoundaryGlobs,
          Date.now()
        );
        hitTarget =
          resolveHitDropTarget(upEvent.clientX, upEvent.clientY, allowed) ??
          (fallbackTarget && allowed.includes(fallbackTarget.status)
            ? fallbackTarget
            : null);
      }

      setDragState(null);
      setActiveDropTarget(null);
      window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 0);

      if (currentItem && hitTarget) {
        handleDropOnStatus(currentItem, hitTarget.status);
      }
    };

    const handleWindowPointerCancel = (cancelEvent: PointerEvent) => {
      const pending = pendingDragRef.current;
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
    cleanupListenersRef.current = detachListeners;
  };

  return (
    <section
      aria-labelledby="board-heading"
      className={cx("flex flex-col gap-4", draggedItem && "select-none")}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1
            id="board-heading"
            className="m-0 text-xl font-semibold tracking-tight text-text-primary"
          >
            Execution Board
          </h1>
          <p className="mt-0.5 mb-0 text-xs text-text-secondary">
            <span className="font-mono">{board.project.key}</span> · {board.project.name} (
            <span className="tabular-nums">{board.items.length}</span> work items)
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl
            ariaLabel="Board display mode"
            value={viewMode}
            onValueChange={onViewModeChange}
            options={VIEW_MODE_OPTIONS}
          />
          <Button variant="primary" onClick={onOpenNewItem}>
            <Plus className="size-4 shrink-0" aria-hidden="true" />
            <span>New Work Item</span>
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border-subtle bg-surface px-3 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <search className="relative flex items-center">
            <Label htmlFor={searchInputId} className="sr-only">
              Filter work items
            </Label>
            <Search
              className="pointer-events-none absolute left-2.5 size-3.5 text-text-muted"
              aria-hidden="true"
            />
            <TextInput
              id={searchInputId}
              type="search"
              value={query}
              onValueChange={setQuery}
              placeholder="Filter by key, title, agent, lane, or label…"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              className="w-64 pl-8 sm:w-72"
            />
          </search>
          <div className="flex items-center">
            <Label htmlFor={laneFilterId} className="sr-only">
              Filter by lane
            </Label>
            <Select
              id={laneFilterId}
              ariaLabel="Filter by lane"
              className="w-40"
              value={effectiveLane}
              onValueChange={setSelectedLane}
              options={laneOptions}
            />
          </div>
          <div className="flex items-center">
            <Label htmlFor={statusFilterId} className="sr-only">
              Filter by status
            </Label>
            <Select
              id={statusFilterId}
              ariaLabel="Filter by status"
              className="w-44"
              value={selectedStatus}
              onValueChange={setSelectedStatus}
              options={statusOptions}
            />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className={cx(PILL_NEUTRAL, "tabular-nums")}>
            Ready: {board.countsByStatus.ready}
          </span>
          <span className={cx(PILL_NEUTRAL, "tabular-nums")}>
            Active: {board.countsByStatus.leased + board.countsByStatus.in_progress}
          </span>
          {board.countsByStatus.awaiting_external > 0 ? (
            <span
              className={cx(PILL_BASE, STATUS_PILL_CLASSES.awaiting_external, "tabular-nums")}
              data-status="awaiting_external"
            >
              Awaiting External: {board.countsByStatus.awaiting_external}
            </span>
          ) : null}
          <span className={cx(PILL_NEUTRAL, "tabular-nums")}>
            Blocked: {board.countsByStatus.blocked}
          </span>
          <span className={cx(PILL_NEUTRAL, "tabular-nums")}>
            Done: {board.countsByStatus.done}
          </span>
        </div>
      </div>

      {viewMode === "list" ? (
        <div className="overflow-x-auto rounded-xl border border-border-subtle bg-surface">
          <table className="w-full border-collapse text-left text-sm">
            <caption className="sr-only">
              Work items list ({sortedListItems.length} of {board.items.length})
            </caption>
            <thead>
              <tr className="border-b border-border-subtle bg-surface-muted/60 text-xs font-semibold text-text-secondary">
                {SORTABLE_COLUMNS.map((col) => {
                  const isSorted = listSort.column === col.id;
                  const ariaSort = isSorted
                    ? listSort.direction === "asc"
                      ? "ascending"
                      : "descending"
                    : "none";
                  return (
                    <th key={col.id} scope="col" aria-sort={ariaSort} className="px-3 py-2.5">
                      <button
                        type="button"
                        className={cx(
                          "inline-flex items-center gap-1 bg-transparent p-0 text-xs font-semibold transition-colors hover:text-text-primary",
                          isSorted ? "text-accent" : "text-text-secondary"
                        )}
                        data-sorted={String(isSorted)}
                        onClick={() =>
                          setListSort((current) => toggleBoardListSort(current, col.id))
                        }
                      >
                        <span>{col.label}</span>
                        <span className="inline-flex items-center" aria-hidden="true">
                          {isSorted ? (
                            listSort.direction === "asc" ? (
                              <ArrowUp className="size-3.5" />
                            ) : (
                              <ArrowDown className="size-3.5" />
                            )
                          ) : (
                            <ArrowUpDown className="size-3 opacity-60" />
                          )}
                        </span>
                      </button>
                    </th>
                  );
                })}
                <th scope="col" className="px-3 py-2.5">
                  Lease / Agent
                </th>
                <th scope="col" className="px-3 py-2.5">
                  Budget
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-subtle">
              {sortedListItems.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-4 py-8 text-center text-sm text-text-muted">
                    No work items match the current filters.
                  </td>
                </tr>
              ) : (
                sortedListItems.map((item) => (
                  <tr
                    key={item.id}
                    className="transition-colors hover:bg-surface-muted/40"
                    data-status={item.status}
                  >
                    <th scope="row" className="px-3 py-2.5 font-normal whitespace-nowrap">
                      <button
                        type="button"
                        className="cursor-pointer border-0 bg-transparent p-0 text-left hover:opacity-85"
                        onClick={() => onSelectWorkItem(item.id)}
                      >
                        <span className={cx(PILL_NEUTRAL, "font-mono")}>{item.itemKey}</span>
                      </button>
                    </th>
                    <td className="min-w-56 px-3 py-2.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          className="cursor-pointer border-0 bg-transparent p-0 text-left text-sm font-medium text-text-primary hover:text-accent hover:underline"
                          onClick={() => onSelectWorkItem(item.id)}
                        >
                          {item.title}
                        </button>
                        {item.isBrief ? <span className={PILL_BRIEF}>Brief</span> : null}
                      </div>
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      <StatusBadge status={item.status} />
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      <PriorityBadge priority={item.priority} />
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      {item.lane ? (
                        <span className={PILL_LANE}>{item.lane}</span>
                      ) : (
                        <span className="text-text-muted">—</span>
                      )}
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      <span className={PILL_NEUTRAL}>{item.type}</span>
                    </td>
                    <td className="px-3 py-2.5 whitespace-nowrap">
                      {item.activeLeaseActorId && item.leaseExpiresAt ? (
                        <LeaseCountdown
                          actorId={item.activeLeaseActorId}
                          expiresAt={item.leaseExpiresAt}
                          nowMs={nowMs}
                        />
                      ) : (
                        <span className="text-text-muted">—</span>
                      )}
                    </td>
                    <td className="min-w-44 px-3 py-2.5">
                      <div className="flex flex-col gap-1.5">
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
                ))
              )}
            </tbody>
          </table>
        </div>
      ) : (
        <>
          {draggedItem ? (
            <div
              className="flex items-center gap-2 rounded-lg border border-accent/40 bg-accent-soft px-3.5 py-2 text-xs font-medium text-accent"
              role="status"
              aria-live="polite"
            >
              <span>
                Moving <strong className="font-mono">{draggedItem.itemKey}</strong> from{" "}
                <strong>{formatStatusLabel(draggedItem.status)}</strong> — drop on a highlighted
                status target.
              </span>
            </div>
          ) : null}

          <div className="grid grid-flow-col auto-cols-[minmax(272px,1fr)] gap-3.5 overflow-x-auto pb-2">
            {KANBAN_COLUMNS.map((column) => {
              const columnItems = sortColumnItems(
                column.id,
                filteredItems.filter((item) => column.statuses.includes(item.status))
              );
              const columnTargets = draggedItem
                ? getColumnDropTargets(column, draggedAllowedTargets)
                : [];
              const dropMode = resolveColumnDropMode(draggedItem !== null, columnTargets);
              const singleTarget = dropMode === "single" ? columnTargets[0] : undefined;
              const isSingleDropOver =
                singleTarget !== undefined &&
                activeDropTarget?.columnId === column.id &&
                activeDropTarget.status === singleTarget;

              return (
                <section
                  key={column.id}
                  className={cx(
                    "flex min-h-64 flex-col gap-2.5 rounded-xl border p-2.5 transition-colors",
                    dropMode === "invalid"
                      ? "border-border-subtle/50 bg-surface-muted/35 opacity-60"
                      : isSingleDropOver
                        ? "border-accent bg-accent-soft/45 ring-2 ring-accent/50"
                        : dropMode === "single" || dropMode === "multi"
                          ? "border-accent/45 bg-surface-muted/70"
                          : "border-border-subtle bg-surface-muted/55"
                  )}
                  aria-labelledby={`col-${column.id}`}
                  data-column-id={column.id}
                  data-drop-state={dropMode}
                  data-drop-over={singleTarget ? String(isSingleDropOver) : undefined}
                  data-drop-column-id={singleTarget ? column.id : undefined}
                  data-drop-target-status={singleTarget}
                >
                  <header className="flex items-center justify-between gap-2 px-1 pt-0.5">
                    <h2
                      id={`col-${column.id}`}
                      className="m-0 text-xs font-semibold uppercase tracking-wider text-text-secondary"
                    >
                      {column.title}
                    </h2>
                    <span className={cx(PILL_NEUTRAL, "tabular-nums")}>{columnItems.length}</span>
                  </header>

                  {singleTarget ? (
                    <div className="flex flex-col gap-1.5">
                      <div
                        className={cx(
                          "flex flex-wrap items-center justify-between gap-1.5 rounded-lg border border-dashed px-2.5 py-2 text-xs transition-colors",
                          isSingleDropOver
                            ? "border-accent bg-accent-soft text-accent"
                            : "border-border-strong bg-surface/80 text-text-secondary"
                        )}
                        data-target-status={singleTarget}
                        data-terminal={String(isTerminalWorkItemStatus(singleTarget))}
                        data-drop-over={String(isSingleDropOver)}
                      >
                        <span className="font-medium">Drop to move to</span>
                        <StatusBadge status={singleTarget} />
                        {isTerminalWorkItemStatus(singleTarget) ? (
                          <span className="text-[11px] font-medium text-text-muted">Confirm</span>
                        ) : null}
                      </div>
                    </div>
                  ) : null}

                  {dropMode === "multi" ? (
                    <fieldset
                      className="m-0 flex flex-col gap-1.5 border-0 p-0"
                      aria-label={`Drop targets in ${column.title}`}
                    >
                      {columnTargets.map((targetStatus) => {
                        const isZoneOver =
                          activeDropTarget?.columnId === column.id &&
                          activeDropTarget.status === targetStatus;
                        const isTerminal = isTerminalWorkItemStatus(targetStatus);
                        return (
                          <section
                            key={targetStatus}
                            className={cx(
                              "flex items-center justify-between gap-2 rounded-lg border border-dashed px-2.5 py-2 text-xs transition-colors",
                              isZoneOver
                                ? "border-accent bg-accent-soft ring-2 ring-accent/40"
                                : "border-border-strong bg-surface/80"
                            )}
                            aria-label={`Drop to move to ${formatStatusLabel(targetStatus)}`}
                            data-target-status={targetStatus}
                            data-drop-column-id={column.id}
                            data-drop-target-status={targetStatus}
                            data-terminal={String(isTerminal)}
                            data-drop-over={String(isZoneOver)}
                          >
                            <StatusBadge status={targetStatus} />
                            {isTerminal ? (
                              <span className="text-[11px] font-medium text-text-muted">
                                Confirm
                              </span>
                            ) : null}
                          </section>
                        );
                      })}
                    </fieldset>
                  ) : null}

                  <ul className="m-0 flex list-none flex-col gap-2 p-0">
                    {columnItems.map((item) => {
                      const itemAllowedTargets = getCardAllowedTargets(
                        item,
                        board.project.trustBoundaryGlobs,
                        nowMs
                      );
                      const showGrip = canWriteTasks && itemAllowedTargets.length > 0;
                      const isDraggable = showGrip && movingItemId === null;
                      const isDragging = dragState?.itemId === item.id;
                      const isMoving = movingItemId === item.id;

                      return (
                        <li
                          key={item.id}
                          className={cx(
                            "flex flex-col gap-2 rounded-lg border border-border-subtle bg-surface p-3 shadow-2xs transition-[border-color,box-shadow,opacity]",
                            isDraggable && "cursor-grab hover:border-border-strong",
                            isDragging && "opacity-45 ring-2 ring-accent/40",
                            isMoving && "opacity-60"
                          )}
                          data-item-id={item.id}
                          data-item-key={item.itemKey}
                          data-status={item.status}
                          data-draggable={String(isDraggable)}
                          data-dragging={String(isDragging)}
                          data-moving={String(isMoving)}
                          aria-busy={isMoving ? true : undefined}
                          onPointerDown={(event) =>
                            handleCardPointerDown(event, item.id, isDraggable)
                          }
                        >
                          <div className="flex flex-wrap items-center justify-between gap-1.5">
                            <div className="flex items-center gap-1">
                              {showGrip ? <GripIcon /> : null}
                              <span className={cx(PILL_NEUTRAL, "font-mono")}>{item.itemKey}</span>
                            </div>
                            <div className="flex flex-wrap items-center gap-1">
                              {item.lane ? <span className={PILL_LANE}>{item.lane}</span> : null}
                              {item.isBrief ? <span className={PILL_BRIEF}>Brief</span> : null}
                              <PriorityBadge priority={item.priority} />
                              <span className={PILL_NEUTRAL}>{item.type}</span>
                            </div>
                          </div>

                          <button
                            type="button"
                            className="cursor-pointer border-0 bg-transparent p-0 text-left text-sm font-medium leading-snug text-text-primary hover:text-accent hover:underline"
                            onClick={() => {
                              if (suppressClickRef.current) {
                                suppressClickRef.current = false;
                                return;
                              }
                              onSelectWorkItem(item.id);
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
                            nowMs={nowMs}
                          />

                          <div className="mt-0.5 flex flex-col gap-1.5">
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
                    })}
                  </ul>
                </section>
              );
            })}
          </div>
        </>
      )}

      {draggedItem && dragState ? (
        <div
          className="pointer-events-none fixed z-110 flex w-68 flex-col gap-1.5 rounded-lg border border-accent bg-elevated p-3 shadow-2xl"
          style={{ left: dragState.x + 14, top: dragState.y + 14 }}
          aria-hidden="true"
        >
          <div className="flex items-center justify-between gap-2">
            <span className={cx(PILL_NEUTRAL, "font-mono")}>{draggedItem.itemKey}</span>
            <StatusBadge status={draggedItem.status} />
          </div>
          <div className="truncate text-sm font-medium text-text-primary">{draggedItem.title}</div>
        </div>
      ) : null}

      <Dialog
        open={pendingTerminalMove !== null}
        onOpenChange={(open) => {
          if (!open && movingItemId === null) {
            setPendingTerminalMove(null);
          }
        }}
        className="max-w-lg"
        title={
          pendingTerminalMove
            ? `Move ${pendingTerminalMove.item.itemKey} to ${formatStatusLabel(pendingTerminalMove.toStatus)}?`
            : ""
        }
        description="Terminal states cannot be reverted from the board or detail view."
        footer={
          pendingTerminalMove ? (
            <>
              <DialogClose disabled={movingItemId !== null}>Cancel</DialogClose>
              <Button
                type="button"
                variant={pendingTerminalMove.toStatus === "canceled" ? "danger" : "approve"}
                disabled={movingItemId !== null}
                onClick={() =>
                  void executeStatusMove(
                    pendingTerminalMove.item,
                    pendingTerminalMove.toStatus
                  )
                }
              >
                {movingItemId !== null
                  ? "Updating…"
                  : pendingTerminalMove.toStatus === "done"
                    ? "Mark as Done"
                    : "Cancel Work Item"}
              </Button>
            </>
          ) : null
        }
      >
        {pendingTerminalMove ? (
          <div className="flex flex-col gap-3">
            <p className="m-0 text-sm text-text-primary">
              <strong className="font-mono">{pendingTerminalMove.item.itemKey}</strong> ·{" "}
              {pendingTerminalMove.item.title}
            </p>
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border-subtle bg-canvas p-3">
              <StatusBadge status={pendingTerminalMove.item.status} />
              <ArrowRight className="size-4 text-text-muted" aria-hidden="true" />
              <StatusBadge status={pendingTerminalMove.toStatus} />
            </div>
          </div>
        ) : null}
      </Dialog>
    </section>
  );
}
