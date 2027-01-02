import { WORK_ITEM_STATUS_META } from "../../../src/domain/state-machine";
import type { WorkItemRecord, WorkItemStatus } from "../api";
import type { SelectOption } from "../components/ui/Select";

export const ALL_LANES_VALUE = "__all__";
export const ALL_STATUSES_VALUE = "__all__";
export const OPEN_STATUSES_VALUE = "__open__";

export const WORKFLOW_STATUS_ORDER: readonly WorkItemStatus[] = [
  "backlog",
  "specifying",
  "awaiting_spec_approval",
  "blocked",
  "ready",
  "changes_requested",
  "leased",
  "in_progress",
  "awaiting_external",
  "in_review",
  "awaiting_human_approval",
  "quarantined",
  "done",
  "canceled",
];

const WORKFLOW_STATUS_RANK: ReadonlyMap<WorkItemStatus, number> = new Map(
  WORKFLOW_STATUS_ORDER.map((status, index) => [status, index])
);

export const TERMINAL_STATUSES: ReadonlySet<WorkItemStatus> = new Set(["done", "canceled"]);

export type BoardListSortColumn =
  | "itemKey"
  | "title"
  | "status"
  | "priority"
  | "lane"
  | "type"
  | "updatedAt";

export type SortDirection = "asc" | "desc";

export type WorkItemOrderMode =
  | "priority-asc"
  | "priority-desc"
  | "updatedAt-desc"
  | "updatedAt-asc";

export const DEFAULT_BOARD_ORDER: WorkItemOrderMode = "priority-asc";

export const BOARD_ORDER_OPTIONS: readonly SelectOption[] = [
  { value: "priority-asc", label: "Priority (P0 → P4)" },
  { value: "priority-desc", label: "Priority (P4 → P0)" },
  { value: "updatedAt-desc", label: "Updated (Newest)" },
  { value: "updatedAt-asc", label: "Updated (Oldest)" },
];

export function parseWorkItemOrderMode(
  value: string | null | undefined
): WorkItemOrderMode | null {
  switch (value) {
    case "priority-asc":
    case "priority-desc":
    case "updatedAt-desc":
    case "updatedAt-asc":
      return value;
    default:
      return null;
  }
}

export interface BoardListSort {
  column: BoardListSortColumn;
  direction: SortDirection;
}

export const DEFAULT_BOARD_LIST_SORT: BoardListSort = {
  column: "status",
  direction: "asc",
};

export function toggleBoardListSort(
  current: BoardListSort,
  column: BoardListSortColumn
): BoardListSort {
  if (current.column === column) {
    return {
      column,
      direction: current.direction === "asc" ? "desc" : "asc",
    };
  }
  return { column, direction: column === "updatedAt" ? "desc" : "asc" };
}

export function buildStatusFilterOptions(
  countsByStatus: Readonly<Record<WorkItemStatus, number>>
): SelectOption[] {
  const openCount = WORKFLOW_STATUS_ORDER.reduce(
    (sum, status) => (TERMINAL_STATUSES.has(status) ? sum : sum + (countsByStatus[status] ?? 0)),
    0
  );

  return [
    { value: ALL_STATUSES_VALUE, label: "All statuses" },
    { value: OPEN_STATUSES_VALUE, label: `Open only (${openCount})` },
    ...WORKFLOW_STATUS_ORDER.map((status) => {
      const count = countsByStatus[status] ?? 0;
      const metaLabel = WORK_ITEM_STATUS_META[status].label;
      return {
        value: status,
        label: count > 0 ? `${metaLabel} (${count})` : metaLabel,
      };
    }),
  ];
}

export function filterBoardItems(
  items: readonly WorkItemRecord[],
  options: {
    query: string;
    lane: string;
    statusFilter: string;
  }
): WorkItemRecord[] {
  const trimmed = options.query.trim().toLowerCase();
  return items.filter((item) => {
    if (options.lane !== ALL_LANES_VALUE && item.lane?.trim() !== options.lane) {
      return false;
    }

    if (options.statusFilter === OPEN_STATUSES_VALUE) {
      if (TERMINAL_STATUSES.has(item.status)) {
        return false;
      }
    } else if (
      options.statusFilter !== ALL_STATUSES_VALUE &&
      item.status !== options.statusFilter
    ) {
      return false;
    }

    if (!trimmed) {
      return true;
    }

    const statusLabel = WORK_ITEM_STATUS_META[item.status].label.toLowerCase();
    return (
      item.itemKey.toLowerCase().includes(trimmed) ||
      item.title.toLowerCase().includes(trimmed) ||
      item.type.toLowerCase().includes(trimmed) ||
      item.status.toLowerCase().includes(trimmed) ||
      statusLabel.includes(trimmed) ||
      (item.lane?.toLowerCase().includes(trimmed) ?? false) ||
      (item.activeLeaseActorId?.toLowerCase().includes(trimmed) ?? false) ||
      (item.reviewLeases ?? []).some(
        (lease) =>
          lease.actorId.toLowerCase().includes(trimmed) ||
          lease.focus.toLowerCase().includes(trimmed)
      ) ||
      item.labels.some((label) => label.toLowerCase().includes(trimmed))
    );
  });
}

export function compareItemKeys(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

export function parseTimestampMs(iso: string | null | undefined): number | null {
  if (typeof iso !== "string" || iso.length === 0) {
    return null;
  }
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

export function compareTimestamps(
  a: string | null | undefined,
  b: string | null | undefined,
  direction: SortDirection
): number {
  const msA = parseTimestampMs(a);
  const msB = parseTimestampMs(b);
  if (msA === null && msB === null) {
    return 0;
  }
  if (msA === null) {
    return 1;
  }
  if (msB === null) {
    return -1;
  }
  return direction === "asc" ? msA - msB : msB - msA;
}

export function comparePriorities(
  a: number | null | undefined,
  b: number | null | undefined,
  direction: SortDirection
): number {
  const validA = typeof a === "number" && Number.isFinite(a);
  const validB = typeof b === "number" && Number.isFinite(b);
  if (!validA && !validB) {
    return 0;
  }
  if (!validA) {
    return 1;
  }
  if (!validB) {
    return -1;
  }
  return direction === "asc" ? a - b : b - a;
}

export function sortColumnItems(
  colId: string,
  items: readonly WorkItemRecord[],
  order: WorkItemOrderMode = DEFAULT_BOARD_ORDER
): WorkItemRecord[] {
  return [...items].sort((a, b) => {
    if (order === "priority-asc") {
      if (colId === "terminal") {
        const rank = (status: WorkItemStatus) => {
          const tone = WORK_ITEM_STATUS_META[status].tone;
          return tone === "danger" ? 0 : tone === "done" ? 1 : 2;
        };
        const diff = rank(a.status) - rank(b.status);
        if (diff !== 0) {
          return diff;
        }
      }
      const priorityDiff = comparePriorities(a.priority, b.priority, "asc");
      if (priorityDiff !== 0) {
        return priorityDiff;
      }
      return compareItemKeys(a.itemKey, b.itemKey);
    }

    if (order === "priority-desc") {
      const priorityDiff = comparePriorities(a.priority, b.priority, "desc");
      if (priorityDiff !== 0) {
        return priorityDiff;
      }
      return compareItemKeys(a.itemKey, b.itemKey);
    }

    const direction: SortDirection = order === "updatedAt-asc" ? "asc" : "desc";
    const tsDiff = compareTimestamps(a.updatedAt, b.updatedAt, direction);
    if (tsDiff !== 0) {
      return tsDiff;
    }
    const priorityDiff = comparePriorities(a.priority, b.priority, "asc");
    if (priorityDiff !== 0) {
      return priorityDiff;
    }
    return compareItemKeys(a.itemKey, b.itemKey);
  });
}

export function sortBoardListItems(
  items: readonly WorkItemRecord[],
  sort: BoardListSort
): WorkItemRecord[] {
  const factor = sort.direction === "asc" ? 1 : -1;

  return [...items].sort((a, b) => {
    let diff = 0;

    switch (sort.column) {
      case "status": {
        const rankA = WORKFLOW_STATUS_RANK.get(a.status) ?? Number.MAX_SAFE_INTEGER;
        const rankB = WORKFLOW_STATUS_RANK.get(b.status) ?? Number.MAX_SAFE_INTEGER;
        diff = rankA - rankB;
        break;
      }
      case "priority":
        diff = a.priority - b.priority;
        break;
      case "itemKey":
        diff = compareItemKeys(a.itemKey, b.itemKey);
        break;
      case "title":
        diff = a.title.localeCompare(b.title, undefined, { sensitivity: "base" });
        break;
      case "lane": {
        const laneA = a.lane?.trim() ?? "";
        const laneB = b.lane?.trim() ?? "";
        if (!laneA && !laneB) {
          diff = 0;
        } else if (!laneA) {
          return 1;
        } else if (!laneB) {
          return -1;
        } else {
          diff = laneA.localeCompare(laneB, undefined, { sensitivity: "base" });
        }
        break;
      }
      case "type":
        diff = a.type.localeCompare(b.type, undefined, { sensitivity: "base" });
        break;
      case "updatedAt": {
        const tsDiff = compareTimestamps(a.updatedAt, b.updatedAt, sort.direction);
        if (tsDiff !== 0) {
          return tsDiff;
        }
        diff = 0;
        break;
      }
    }

    if (diff !== 0) {
      return diff * factor;
    }

    if (a.priority !== b.priority) {
      return a.priority - b.priority;
    }
    return compareItemKeys(a.itemKey, b.itemKey);
  });
}
