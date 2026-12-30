import type { WorkItemStatus } from "../../../src/domain/schemas";

export const DEFAULT_COORDINATION_ROLE = "pm-product";
export const COORDINATION_STORAGE_PREFIX = "agent-pm-coordination:";
export const COORDINATION_POLL_MS = 15_000;
export const COORDINATION_EVENT_WINDOW = 100;
export const COORDINATION_EVENT_CAP = 200;
export const COORDINATION_BUCKET_LIMIT = 50;
export const COORDINATION_UNREAD_LIMIT = 100;
export const COORDINATION_SEEN_LIMIT = 50;

export interface CoordinationPrefs {
  roleId: string;
  lane: string;
}

export interface CoordinationCountCards {
  ready: number;
  active: number;
  awaitingExternal: number;
  gates: number;
  quarantine: number;
  unread: number;
}

export function coordinationStorageKey(projectId: string): string {
  return `${COORDINATION_STORAGE_PREFIX}${projectId}`;
}

function browserStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readCoordinationPrefs(
  projectId: string,
  storage: Storage | null = browserStorage()
): CoordinationPrefs {
  const fallback: CoordinationPrefs = { roleId: DEFAULT_COORDINATION_ROLE, lane: "" };
  if (!storage) {
    return fallback;
  }
  try {
    const raw = storage.getItem(coordinationStorageKey(projectId));
    if (!raw) {
      return fallback;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") {
      return fallback;
    }
    const record = parsed as { roleId?: unknown; lane?: unknown };
    const roleId = typeof record.roleId === "string" ? record.roleId.trim() : "";
    const lane = typeof record.lane === "string" ? record.lane.trim() : "";
    return {
      roleId: roleId.length >= 1 && roleId.length <= 100 ? roleId : DEFAULT_COORDINATION_ROLE,
      lane: lane.length <= 100 ? lane : "",
    };
  } catch {
    return fallback;
  }
}

export function writeCoordinationPrefs(
  projectId: string,
  prefs: CoordinationPrefs,
  storage: Storage | null = browserStorage()
): void {
  if (!storage) {
    return;
  }
  try {
    storage.setItem(
      coordinationStorageKey(projectId),
      JSON.stringify({ roleId: prefs.roleId, lane: prefs.lane })
    );
  } catch {
    // Ignore storage write blocks
  }
}

export function coordinationCountCards(input: {
  countsByStatus: Partial<Record<WorkItemStatus, number>>;
  pendingGateCount: number;
  unreadCount: number;
}): CoordinationCountCards {
  const count = (status: WorkItemStatus) => input.countsByStatus[status] ?? 0;
  return {
    ready: count("ready") + count("changes_requested"),
    active:
      count("leased") +
      count("in_progress") +
      count("in_review") +
      count("awaiting_human_approval"),
    awaitingExternal: count("awaiting_external"),
    gates: input.pendingGateCount,
    quarantine: count("quarantined"),
    unread: input.unreadCount,
  };
}

export function bucketListNote(length: number): string | null {
  if (length === 0) {
    return "None in the latest 50.";
  }
  if (length === COORDINATION_BUCKET_LIMIT) {
    return "Showing the first 50. The count includes the rest.";
  }
  return null;
}
