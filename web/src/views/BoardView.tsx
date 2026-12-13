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
  PriorityBadge,
  StatusBadge,
} from "../components/StatusBadge";
import { Button } from "../components/ui/Button";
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
    <svg
      className="work-card-grip"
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
      className={draggedItem ? "board-dragging" : undefined}
    >
      <div className="page-header">
        <div>
          <h1 id="board-heading">Execution Board</h1>
          <p className="page-subtitle">
            {board.project.key} · {board.project.name} ({board.items.length} work items)
          </p>
        </div>
        <div className="page-header-actions">
          <SegmentedControl
            ariaLabel="Board display mode"
            value={viewMode}
            onValueChange={onViewModeChange}
            options={VIEW_MODE_OPTIONS}
            className="board-view-toggle"
          />
          <Button variant="primary" onClick={onOpenNewItem}>
            New Work Item
          </Button>
        </div>
      </div>

      <div className="board-toolbar">
        <div className="board-toolbar-filters">
          <search>
            <Label htmlFor={searchInputId} className="visually-hidden">
              Filter work items
            </Label>
            <TextInput
              id={searchInputId}
              type="search"
              value={query}
              onValueChange={setQuery}
              placeholder="Filter by key, title, agent, lane, or label…"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
            />
          </search>
          <div className="field-inline">
            <Label htmlFor={laneFilterId} className="visually-hidden">
              Filter by lane
            </Label>
            <Select
              id={laneFilterId}
              ariaLabel="Filter by lane"
              className="lane-filter-select"
              value={effectiveLane}
              onValueChange={setSelectedLane}
              options={laneOptions}
            />
          </div>
          <div className="field-inline">
            <Label htmlFor={statusFilterId} className="visually-hidden">
              Filter by status
            </Label>
            <Select
              id={statusFilterId}
              ariaLabel="Filter by status"
              className="status-filter-select"
              value={selectedStatus}
              onValueChange={setSelectedStatus}
              options={statusOptions}
            />
          </div>
        </div>
        <div className="inbox-meta">
          <span className="pill pill-neutral tabular">
            Ready: {board.countsByStatus.ready}
          </span>
          <span className="pill pill-neutral tabular">
            Active: {board.countsByStatus.leased + board.countsByStatus.in_progress}
          </span>
          {board.countsByStatus.awaiting_external > 0 ? (
            <span className="pill pill-status tabular" data-status="awaiting_external">
              Awaiting External: {board.countsByStatus.awaiting_external}
            </span>
          ) : null}
          <span className="pill pill-neutral tabular">
            Blocked: {board.countsByStatus.blocked}
          </span>
          <span className="pill pill-neutral tabular">
            Done: {board.countsByStatus.done}
          </span>
        </div>
      </div>

      {viewMode === "list" ? (
        <div className="table-wrapper board-list-wrapper">
          <table className="board-list-table">
            <caption className="visually-hidden">
              Work items list ({sortedListItems.length} of {board.items.length})
            </caption>
            <thead>
              <tr>
                {SORTABLE_COLUMNS.map((col) => {
                  const isSorted = listSort.column === col.id;
                  const ariaSort = isSorted
                    ? listSort.direction === "asc"
                      ? "ascending"
                      : "descending"
                    : "none";
                  return (
                    <th key={col.id} scope="col" aria-sort={ariaSort}>
                      <button
                        type="button"
                        className="table-sort-button"
                        data-sorted={String(isSorted)}
                        onClick={() =>
                          setListSort((current) => toggleBoardListSort(current, col.id))
                        }
                      >
                        <span>{col.label}</span>
                        <span className="table-sort-indicator" aria-hidden="true">
                          {isSorted ? (listSort.direction === "asc" ? "↑" : "↓") : "↕"}
                        </span>
                      </button>
                    </th>
                  );
                })}
                <th scope="col">Lease / Agent</th>
                <th scope="col">Budget</th>
              </tr>
            </thead>
            <tbody>
              {sortedListItems.length === 0 ? (
                <tr className="board-list-empty-row">
                  <td colSpan={8}>No work items match the current filters.</td>
                </tr>
              ) : (
                sortedListItems.map((item) => (
                  <tr
                    key={item.id}
                    className="board-list-row"
                    data-status={item.status}
                  >
                    <th scope="row" className="board-list-key-cell">
                      <button
                        type="button"
                        className="board-list-key-trigger"
                        onClick={() => onSelectWorkItem(item.id)}
                      >
                        <span className="pill pill-neutral mono">{item.itemKey}</span>
                      </button>
                    </th>
                    <td className="board-list-title-cell">
                      <div className="board-list-title-wrap">
                        <button
                          type="button"
                          className="card-trigger board-list-title-trigger"
                          onClick={() => onSelectWorkItem(item.id)}
                        >
                          {item.title}
                        </button>
                        {item.isBrief ? (
                          <span className="pill pill-brief">Brief</span>
                        ) : null}
                      </div>
                    </td>
                    <td>
                      <StatusBadge status={item.status} />
                    </td>
                    <td>
                      <PriorityBadge priority={item.priority} />
                    </td>
                    <td>
                      {item.lane ? (
                        <span className="pill pill-lane">{item.lane}</span>
                      ) : (
                        <span className="board-list-muted">—</span>
                      )}
                    </td>
                    <td>
                      <span className="pill pill-neutral">{item.type}</span>
                    </td>
                    <td className="board-list-lease-cell">
                      {item.activeLeaseActorId && item.leaseExpiresAt ? (
                        <LeaseCountdown
                          actorId={item.activeLeaseActorId}
                          expiresAt={item.leaseExpiresAt}
                          nowMs={nowMs}
                        />
                      ) : (
                        <span className="board-list-muted">—</span>
                      )}
                    </td>
                    <td className="board-list-budget-cell">
                      <div className="budget-meters board-list-budget-meters">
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
            <div className="board-drag-hint" role="status" aria-live="polite">
              <span>
                Moving <strong className="mono">{draggedItem.itemKey}</strong> from{" "}
                <strong>{formatStatusLabel(draggedItem.status)}</strong> — drop on a highlighted
                status target.
              </span>
            </div>
          ) : null}

          <div className="kanban-grid">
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
                  className="kanban-column"
                  aria-labelledby={`col-${column.id}`}
                  data-column-id={column.id}
                  data-drop-state={dropMode}
                  data-drop-over={singleTarget ? String(isSingleDropOver) : undefined}
                  data-drop-column-id={singleTarget ? column.id : undefined}
                  data-drop-target-status={singleTarget}
                >
                  <header className="kanban-column-header">
                    <h2 id={`col-${column.id}`}>{column.title}</h2>
                    <span className="pill pill-neutral tabular">{columnItems.length}</span>
                  </header>

                  {singleTarget ? (
                    <div className="kanban-drop-zones">
                      <div
                        className="kanban-drop-zone"
                        data-target-status={singleTarget}
                        data-terminal={String(isTerminalWorkItemStatus(singleTarget))}
                        data-drop-over={String(isSingleDropOver)}
                      >
                        <span className="kanban-drop-zone-label">Drop to move to</span>
                        <StatusBadge status={singleTarget} />
                        {isTerminalWorkItemStatus(singleTarget) ? (
                          <span className="kanban-drop-zone-note">Confirm</span>
                        ) : null}
                      </div>
                    </div>
                  ) : null}

                  {dropMode === "multi" ? (
                    <fieldset
                      className="kanban-drop-zones"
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
                            className="kanban-drop-zone"
                            aria-label={`Drop to move to ${formatStatusLabel(targetStatus)}`}
                            data-target-status={targetStatus}
                            data-drop-column-id={column.id}
                            data-drop-target-status={targetStatus}
                            data-terminal={String(isTerminal)}
                            data-drop-over={String(isZoneOver)}
                          >
                            <StatusBadge status={targetStatus} />
                            {isTerminal ? (
                              <span className="kanban-drop-zone-note">Confirm</span>
                            ) : null}
                          </section>
                        );
                      })}
                    </fieldset>
                  ) : null}

                  <ul className="kanban-list">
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
                          className="work-card"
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
                          <div className="work-card-top">
                            <div className="work-card-key-group">
                              {showGrip ? <GripIcon /> : null}
                              <span className="pill pill-neutral mono">{item.itemKey}</span>
                            </div>
                            <div className="work-card-badges">
                              {item.lane ? <span className="pill pill-lane">{item.lane}</span> : null}
                              {item.isBrief ? <span className="pill pill-brief">Brief</span> : null}
                              <PriorityBadge priority={item.priority} />
                              <span className="pill pill-neutral">{item.type}</span>
                            </div>
                          </div>

                          <button
                            type="button"
                            className="card-trigger"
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

                      <div className="budget-meters">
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
          className="work-card-drag-preview"
          style={{ left: dragState.x + 14, top: dragState.y + 14 }}
          aria-hidden="true"
        >
          <div className="work-card-top">
            <span className="pill pill-neutral mono">{draggedItem.itemKey}</span>
            <StatusBadge status={draggedItem.status} />
          </div>
          <div className="work-card-drag-preview-title">{draggedItem.title}</div>
        </div>
      ) : null}

      <Dialog
        open={pendingTerminalMove !== null}
        onOpenChange={(open) => {
          if (!open && movingItemId === null) {
            setPendingTerminalMove(null);
          }
        }}
        className="terminal-confirm-dialog"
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
          <div className="dialog-section">
            <p>
              <strong className="mono">{pendingTerminalMove.item.itemKey}</strong> ·{" "}
              {pendingTerminalMove.item.title}
            </p>
            <div className="terminal-transition-preview">
              <StatusBadge status={pendingTerminalMove.item.status} />
              <span aria-hidden="true">→</span>
              <StatusBadge status={pendingTerminalMove.toStatus} />
            </div>
          </div>
        ) : null}
      </Dialog>
    </section>
  );
}
