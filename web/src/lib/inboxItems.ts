import type { ProjectInbox, WorkItemDetail, WorkItemRecord } from "../api";
import type { SelectOption } from "../components/ui/Select";
import {
  BOARD_ORDER_OPTIONS,
  compareItemKeys,
  comparePriorities,
  compareTimestamps,
  parseTimestampMs,
  parseWorkItemOrderMode,
  type WorkItemOrderMode,
} from "./boardItems";

export type InboxOrderMode = "default" | WorkItemOrderMode;

export const DEFAULT_INBOX_ORDER: InboxOrderMode = "default";

export const INBOX_ORDER_OPTIONS: readonly SelectOption[] = [
  { value: "default", label: "Default order" },
  ...BOARD_ORDER_OPTIONS,
];

export function parseInboxOrderMode(value: string | null | undefined): InboxOrderMode | null {
  if (value === "default") {
    return "default";
  }
  return parseWorkItemOrderMode(value);
}

export interface InboxQueueRow {
  id: string;
  itemKey: string;
  title: string;
  gateTypes: string[];
  awaitingSpec: boolean;
  quarantined: boolean;
  snippet: string;
  priority: number | null;
  updatedAt: string | null;
}

function firstNonEmptySpecLine(markdown: string): string {
  for (const line of markdown.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  return "";
}

function finitePriority(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function latestValidTimestamp(values: readonly (string | null | undefined)[]): string | null {
  let best: string | null = null;
  let bestMs = -Infinity;
  for (const value of values) {
    const ms = parseTimestampMs(value);
    if (ms !== null && value && ms > bestMs) {
      best = value;
      bestMs = ms;
    }
  }
  return best;
}

function resolveAuthoritativeWorkItem(
  id: string,
  specById: ReadonlyMap<string, WorkItemRecord>,
  quarantineById: ReadonlyMap<string, WorkItemRecord>,
  detailsById?: Readonly<Record<string, WorkItemDetail>>
): WorkItemRecord | null {
  return specById.get(id) ?? quarantineById.get(id) ?? detailsById?.[id]?.workItem ?? null;
}

function resolveRowPriority(
  authoritative: WorkItemRecord | null,
  gates: ProjectInbox["pendingGates"]
): number | null {
  const authoritativePriority = finitePriority(authoritative?.priority);
  if (authoritativePriority !== null) {
    return authoritativePriority;
  }
  for (const gate of gates) {
    const gatePriority = finitePriority(gate.workItemPriority);
    if (gatePriority !== null) {
      return gatePriority;
    }
  }
  return null;
}

function resolveRowUpdatedAt(
  authoritative: WorkItemRecord | null,
  gates: ProjectInbox["pendingGates"]
): string | null {
  if (authoritative && parseTimestampMs(authoritative.updatedAt) !== null) {
    return authoritative.updatedAt;
  }
  return (
    latestValidTimestamp(gates.map((gate) => gate.workItemUpdatedAt)) ??
    latestValidTimestamp(gates.map((gate) => gate.createdAt)) ??
    null
  );
}

export function buildInboxRows(
  inbox: ProjectInbox,
  detailsById?: Readonly<Record<string, WorkItemDetail>>
): InboxQueueRow[] {
  const specItems = inbox.awaitingSpecApprovalItems ?? [];
  const specById = new Map(specItems.map((item) => [item.id, item]));
  const quarantineById = new Map(inbox.quarantinedItems.map((item) => [item.id, item]));
  const gatesById = new Map<string, ProjectInbox["pendingGates"]>();
  for (const gate of inbox.pendingGates) {
    const existing = gatesById.get(gate.workItemId);
    if (existing) {
      existing.push(gate);
    } else {
      gatesById.set(gate.workItemId, [gate]);
    }
  }

  const rows: InboxQueueRow[] = [];
  const seen = new Set<string>();

  for (const gate of inbox.pendingGates) {
    if (seen.has(gate.workItemId)) {
      continue;
    }
    seen.add(gate.workItemId);
    const gates = gatesById.get(gate.workItemId) ?? [gate];
    const authoritative = resolveAuthoritativeWorkItem(
      gate.workItemId,
      specById,
      quarantineById,
      detailsById
    );
    const gateTypes: string[] = [];
    for (const entry of gates) {
      if (!gateTypes.includes(entry.gateType)) {
        gateTypes.push(entry.gateType);
      }
    }
    rows.push({
      id: gate.workItemId,
      itemKey: authoritative?.itemKey ?? gate.itemKey,
      title: authoritative?.title ?? gate.workItemTitle,
      gateTypes,
      awaitingSpec: specById.has(gate.workItemId),
      quarantined: quarantineById.has(gate.workItemId),
      snippet: gate.reason,
      priority: resolveRowPriority(authoritative, gates),
      updatedAt: resolveRowUpdatedAt(authoritative, gates),
    });
  }

  for (const item of specItems) {
    if (seen.has(item.id)) {
      continue;
    }
    seen.add(item.id);
    const line = firstNonEmptySpecLine(item.specMarkdown);
    rows.push({
      id: item.id,
      itemKey: item.itemKey,
      title: item.title,
      gateTypes: [],
      awaitingSpec: true,
      quarantined: quarantineById.has(item.id),
      snippet: line.length > 0 ? line : "Quarantined",
      priority: finitePriority(item.priority),
      updatedAt: parseTimestampMs(item.updatedAt) !== null ? item.updatedAt : null,
    });
  }

  for (const item of inbox.quarantinedItems) {
    if (seen.has(item.id)) {
      continue;
    }
    seen.add(item.id);
    rows.push({
      id: item.id,
      itemKey: item.itemKey,
      title: item.title,
      gateTypes: [],
      awaitingSpec: false,
      quarantined: true,
      snippet: "Quarantined",
      priority: finitePriority(item.priority),
      updatedAt: parseTimestampMs(item.updatedAt) !== null ? item.updatedAt : null,
    });
  }

  return rows;
}

export function sortInboxRows(
  rows: readonly InboxQueueRow[],
  order: InboxOrderMode
): InboxQueueRow[] {
  if (order === "default") {
    return [...rows];
  }

  return [...rows].sort((a, b) => {
    if (order === "priority-asc" || order === "priority-desc") {
      const priorityDiff = comparePriorities(
        a.priority,
        b.priority,
        order === "priority-asc" ? "asc" : "desc"
      );
      if (priorityDiff !== 0) {
        return priorityDiff;
      }
      return compareItemKeys(a.itemKey, b.itemKey);
    }

    const tsDiff = compareTimestamps(
      a.updatedAt,
      b.updatedAt,
      order === "updatedAt-asc" ? "asc" : "desc"
    );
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

export function pageForRowId(
  rows: readonly InboxQueueRow[],
  id: string | null,
  pageSize: number
): number | null {
  if (id === null) {
    return null;
  }
  const safeSize = Number.isFinite(pageSize) ? Math.max(1, Math.floor(pageSize)) : 1;
  const index = rows.findIndex((row) => row.id === id);
  return index >= 0 ? Math.floor(index / safeSize) + 1 : null;
}
