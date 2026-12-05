import { useEffect, useId, useMemo, useState } from "react";
import type { ProjectBoard, WorkItemRecord, WorkItemStatus } from "../api";
import {
  BudgetMeter,
  LeaseCountdown,
  PriorityBadge,
  StatusBadge,
} from "../components/StatusBadge";
import { Button } from "../components/ui/Button";
import { Label, TextInput } from "../components/ui/Field";
import { Select, type SelectOption } from "../components/ui/Select";

interface BoardViewProps {
  board: ProjectBoard;
  onSelectWorkItem: (id: string) => void;
  onOpenNewItem: () => void;
}

interface KanbanColumnDef {
  id: string;
  title: string;
  statuses: readonly WorkItemStatus[];
}

const KANBAN_COLUMNS: readonly KanbanColumnDef[] = [
  {
    id: "backlog-blocked",
    title: "Backlog / Blocked",
    statuses: ["backlog", "blocked"],
  },
  {
    id: "ready",
    title: "Ready",
    statuses: ["ready", "changes_requested"],
  },
  {
    id: "active",
    title: "Active / Waiting",
    statuses: ["leased", "in_progress", "awaiting_external"],
  },
  {
    id: "review",
    title: "In Review",
    statuses: ["in_review"],
  },
  {
    id: "approval",
    title: "Awaiting Approval",
    statuses: ["awaiting_human_approval"],
  },
  {
    id: "terminal",
    title: "Quarantined / Done",
    statuses: ["quarantined", "done", "canceled"],
  },
];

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

const ALL_LANES_VALUE = "__all__";

export function BoardView({
  board,
  onSelectWorkItem,
  onOpenNewItem,
}: BoardViewProps) {
  const searchInputId = useId();
  const laneFilterId = useId();
  const [query, setQuery] = useState("");
  const [selectedLane, setSelectedLane] = useState(ALL_LANES_VALUE);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const hasActiveLeases = useMemo(
    () =>
      board.items.some(
        (item) => item.activeLeaseActorId !== null && item.leaseExpiresAt !== null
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

  const filteredItems = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    return board.items.filter((item) => {
      if (effectiveLane !== ALL_LANES_VALUE && item.lane?.trim() !== effectiveLane) {
        return false;
      }
      if (!trimmed) {
        return true;
      }
      return (
        item.itemKey.toLowerCase().includes(trimmed) ||
        item.title.toLowerCase().includes(trimmed) ||
        item.type.toLowerCase().includes(trimmed) ||
        item.status.toLowerCase().includes(trimmed) ||
        (item.lane?.toLowerCase().includes(trimmed) ?? false) ||
        (item.activeLeaseActorId?.toLowerCase().includes(trimmed) ?? false) ||
        item.labels.some((label) => label.toLowerCase().includes(trimmed))
      );
    });
  }, [board.items, effectiveLane, query]);

  return (
    <section aria-labelledby="board-heading">
      <div className="page-header">
        <div>
          <h1 id="board-heading">Execution Board</h1>
          <p className="page-subtitle">
            {board.project.key} · {board.project.name} ({board.items.length} work items)
          </p>
        </div>
        <Button variant="primary" onClick={onOpenNewItem}>
          New Work Item
        </Button>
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

      <div className="kanban-grid">
        {KANBAN_COLUMNS.map((column) => {
          const columnItems = sortColumnItems(
            column.id,
            filteredItems.filter((item) => column.statuses.includes(item.status))
          );

          return (
            <section
              key={column.id}
              className="kanban-column"
              aria-labelledby={`col-${column.id}`}
            >
              <header className="kanban-column-header">
                <h2 id={`col-${column.id}`}>{column.title}</h2>
                <span className="pill pill-neutral tabular">{columnItems.length}</span>
              </header>

              <ul className="kanban-list">
                {columnItems.map((item) => (
                  <li
                    key={item.id}
                    className="work-card"
                    data-status={item.status}
                  >
                    <div className="work-card-top">
                      <span className="pill pill-neutral mono">{item.itemKey}</span>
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
                      onClick={() => onSelectWorkItem(item.id)}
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
                ))}
              </ul>
            </section>
          );
        })}
      </div>
    </section>
  );
}
