import { z } from "zod";
import type { BoardEvent as DomainBoardEvent } from "../../../src/domain/types";
import {
  type BoardEvent,
  classifyBoardEventForNotification,
  type CreatePushSubscriptionInput,
  DEFAULT_NOTIFICATION_PREFERENCES,
  GateTypeSchema,
  type NotificationDescriptor,
  NotificationPreferencesSchema,
  type NotificationPreferences,
  ReviewGateVerdictSchema,
  WorkerAgentRuntimeSchema,
  WorkerClientRoleSchema,
  WorkerLogLevelSchema,
  type WorkItemStatus,
  WorkItemStatusSchema,
} from "../api";

export const NOTIFICATION_PREFS_STORAGE_KEY = "agent-pm-notification-prefs";

export interface LocalNotificationPreferences {
  foregroundToasts: boolean;
  categories: NotificationPreferences;
}

const LocalNotificationPreferencesSchema = z.object({
  foregroundToasts: z.boolean().default(true),
  categories: NotificationPreferencesSchema.default({ ...DEFAULT_NOTIFICATION_PREFERENCES }),
});

export const DEFAULT_LOCAL_NOTIFICATION_PREFERENCES: LocalNotificationPreferences = {
  foregroundToasts: true,
  categories: { ...DEFAULT_NOTIFICATION_PREFERENCES },
};

export function readLocalNotificationPreferences(): LocalNotificationPreferences {
  if (typeof window === "undefined") {
    return {
      foregroundToasts: DEFAULT_LOCAL_NOTIFICATION_PREFERENCES.foregroundToasts,
      categories: { ...DEFAULT_LOCAL_NOTIFICATION_PREFERENCES.categories },
    };
  }
  try {
    const raw = window.localStorage.getItem(NOTIFICATION_PREFS_STORAGE_KEY);
    if (!raw) {
      return {
        foregroundToasts: DEFAULT_LOCAL_NOTIFICATION_PREFERENCES.foregroundToasts,
        categories: { ...DEFAULT_LOCAL_NOTIFICATION_PREFERENCES.categories },
      };
    }
    const parsed = LocalNotificationPreferencesSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      return {
        foregroundToasts: DEFAULT_LOCAL_NOTIFICATION_PREFERENCES.foregroundToasts,
        categories: { ...DEFAULT_LOCAL_NOTIFICATION_PREFERENCES.categories },
      };
    }
    return parsed.data;
  } catch {
    return {
      foregroundToasts: DEFAULT_LOCAL_NOTIFICATION_PREFERENCES.foregroundToasts,
      categories: { ...DEFAULT_LOCAL_NOTIFICATION_PREFERENCES.categories },
    };
  }
}

export function writeLocalNotificationPreferences(prefs: LocalNotificationPreferences): void {
  if (typeof window === "undefined") {
    return;
  }
  try {
    window.localStorage.setItem(NOTIFICATION_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
}

export interface NotificationEnvironment {
  supported: boolean;
  permission: NotificationPermission | "unsupported";
  isIos: boolean;
  isStandalone: boolean;
  needsIosHomeScreenInstall: boolean;
}

function isNavigatorStandalone(): boolean {
  if (typeof navigator === "undefined") {
    return false;
  }
  return "standalone" in navigator && navigator.standalone === true;
}

function isIosDevice(): boolean {
  if (typeof navigator === "undefined") {
    return false;
  }
  const ua = navigator.userAgent || "";
  if (/iPad|iPhone|iPod/.test(ua)) {
    return true;
  }
  return navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
}

function isStandaloneDisplayMode(): boolean {
  if (isNavigatorStandalone()) {
    return true;
  }
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(display-mode: standalone)").matches;
  }
  return false;
}

export function detectNotificationEnvironment(): NotificationEnvironment {
  const isIos = isIosDevice();
  const isStandalone = isStandaloneDisplayMode();
  const supported =
    typeof window !== "undefined" &&
    typeof navigator !== "undefined" &&
    "Notification" in window &&
    "serviceWorker" in navigator &&
    "PushManager" in window;
  const permission: NotificationPermission | "unsupported" = supported
    ? window.Notification.permission
    : "unsupported";

  return {
    supported,
    permission,
    isIos,
    isStandalone,
    needsIosHomeScreenInstall: isIos && !isStandalone && !supported,
  };
}

export function urlBase64ToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64Url.length % 4)) % 4);
  const base64 = (base64Url + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const buffer = new ArrayBuffer(raw.length);
  const output = new Uint8Array(buffer);
  for (let i = 0; i < raw.length; i += 1) {
    output[i] = raw.charCodeAt(i);
  }
  return output;
}

export function detectDefaultDeviceLabel(): string {
  if (typeof navigator === "undefined") {
    return "This browser";
  }
  const ua = navigator.userAgent || "";
  let browser = "";
  if (/Edg\//.test(ua)) {
    browser = "Edge";
  } else if (/OPR\/|Opera/.test(ua)) {
    browser = "Opera";
  } else if (/Firefox\//.test(ua)) {
    browser = "Firefox";
  } else if (/Chrome\/|CriOS\//.test(ua)) {
    browser = "Chrome";
  } else if (/Safari\//.test(ua)) {
    browser = "Safari";
  }

  let platform = "";
  if (/iPhone|iPad|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)) {
    platform = "iOS";
  } else if (/Android/.test(ua)) {
    platform = "Android";
  } else if (/Macintosh|Mac OS X/.test(ua)) {
    platform = "macOS";
  } else if (/Windows/.test(ua)) {
    platform = "Windows";
  } else if (/Linux/.test(ua)) {
    platform = "Linux";
  } else if (browser) {
    platform = "Desktop";
  }

  if (browser && platform) {
    return `${browser} on ${platform}`;
  }
  if (browser) {
    return browser;
  }
  return "This browser";
}

export async function getCurrentPushSubscription(): Promise<PushSubscription | null> {
  if (
    typeof navigator === "undefined" ||
    !("serviceWorker" in navigator) ||
    typeof window === "undefined" ||
    !("PushManager" in window)
  ) {
    return null;
  }
  try {
    const registration = await navigator.serviceWorker.ready;
    return await registration.pushManager.getSubscription();
  } catch {
    return null;
  }
}

export async function subscribeBrowserPush(
  vapidPublicKey: string
): Promise<CreatePushSubscriptionInput> {
  if (
    typeof navigator === "undefined" ||
    !("serviceWorker" in navigator) ||
    typeof window === "undefined" ||
    !("PushManager" in window)
  ) {
    throw new Error("Web Push is not supported in this browser.");
  }

  const registration = await navigator.serviceWorker.ready;
  let subscription = await registration.pushManager.getSubscription();
  if (!subscription) {
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
    });
  }

  const json = subscription.toJSON();
  const endpoint = json.endpoint ?? subscription.endpoint;
  const p256dh = json.keys?.p256dh;
  const auth = json.keys?.auth;
  if (!endpoint || !p256dh || !auth) {
    throw new Error("Browser returned an incomplete push subscription.");
  }

  return {
    endpoint,
    keys: {
      p256dh,
      auth,
    },
  };
}

export async function unsubscribeBrowserPush(): Promise<string | null> {
  const existing = await getCurrentPushSubscription();
  if (!existing) {
    return null;
  }
  const endpoint = existing.endpoint;
  await existing.unsubscribe();
  return endpoint;
}

export interface NotificationDeduper {
  shouldNotify: (key: string, now?: number) => boolean;
  markSeen: (key: string, now?: number) => void;
  clear: () => void;
}

export function createNotificationDeduper(
  ttlMs = 30_000,
  maxEntries = 200
): NotificationDeduper {
  const seen = new Map<string, number>();

  const prune = (now: number) => {
    for (const [key, seenAt] of seen) {
      if (now - seenAt >= ttlMs) {
        seen.delete(key);
      }
    }
    while (seen.size > maxEntries) {
      const oldestKey = seen.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      seen.delete(oldestKey);
    }
  };

  const markSeen = (key: string, now = Date.now()) => {
    if (!key) {
      return;
    }
    seen.delete(key);
    seen.set(key, now);
    prune(now);
  };

  const shouldNotify = (key: string, now = Date.now()): boolean => {
    if (!key) {
      return true;
    }
    prune(now);
    const existing = seen.get(key);
    if (existing !== undefined && now - existing < ttlMs) {
      return false;
    }
    markSeen(key, now);
    return true;
  };

  return {
    shouldNotify,
    markSeen,
    clear: () => {
      seen.clear();
    },
  };
}

export function buildNotificationDedupeKey(input: {
  eventId?: string | null;
  projectId?: string | null;
  seq?: number | null;
  tag?: string | null;
  kind?: string | null;
}): string | null {
  const trimmedEventId = input.eventId?.trim();
  if (trimmedEventId) {
    return trimmedEventId;
  }
  if (input.projectId && typeof input.seq === "number" && Number.isFinite(input.seq)) {
    return `${input.projectId}:${input.seq}`;
  }
  const trimmedTag = input.tag?.trim();
  const trimmedKind = input.kind?.trim();
  if (trimmedTag && trimmedKind) {
    return `${trimmedKind}:${trimmedTag}`;
  }
  if (trimmedTag) {
    return trimmedTag;
  }
  if (trimmedKind) {
    return trimmedKind;
  }
  return null;
}

const NotifiableDomainEventSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("approval_requested"),
    projectId: z.string(),
    workItemId: z.string(),
    gateId: z.string(),
    gateType: GateTypeSchema,
    timestamp: z.string(),
  }),
  z.object({
    kind: z.literal("review_submitted"),
    projectId: z.string(),
    workItemId: z.string(),
    status: WorkItemStatusSchema,
    gateId: z.string().optional(),
    timestamp: z.string(),
  }),
  z.object({
    kind: z.literal("work_item_transitioned"),
    projectId: z.string(),
    workItemId: z.string(),
    fromStatus: WorkItemStatusSchema,
    toStatus: WorkItemStatusSchema,
    reason: z.string().optional(),
    timestamp: z.string(),
  }),
  z.object({
    kind: z.literal("lease_expired"),
    projectId: z.string(),
    workItemId: z.string(),
    fencingToken: z.number(),
    toStatus: WorkItemStatusSchema,
    attemptsUsed: z.number(),
    timestamp: z.string(),
  }),
  z.object({
    kind: z.literal("review_verdict_recorded"),
    projectId: z.string(),
    workItemId: z.string(),
    itemKey: z.string(),
    verdictId: z.string(),
    actorId: z.string(),
    focus: z.string(),
    isAdvisory: z.boolean(),
    verdict: ReviewGateVerdictSchema,
    reviewedSha: z.string(),
    status: WorkItemStatusSchema,
    lane: z.string().nullable().optional(),
    timestamp: z.string(),
  }),
  z.object({
    kind: z.literal("work_item_updated"),
    projectId: z.string(),
    workItemId: z.string(),
    itemKey: z.string(),
    status: WorkItemStatusSchema,
    lane: z.string().nullable().optional(),
    timestamp: z.string(),
  }),
  z.object({
    kind: z.literal("approval_decided"),
    projectId: z.string(),
    workItemId: z.string(),
    gateId: z.string(),
    decision: z.enum(["approved", "rejected"]),
    status: WorkItemStatusSchema,
    timestamp: z.string(),
  }),
  z.object({
    kind: z.literal("items_unlocked"),
    projectId: z.string(),
    triggerWorkItemId: z.string(),
    unlockedWorkItemIds: z.array(z.string()),
    timestamp: z.string(),
  }),
  z.object({
    kind: z.literal("quarantine_reset"),
    projectId: z.string(),
    workItemId: z.string(),
    actorId: z.string(),
    timestamp: z.string(),
  }),
  z.object({
    kind: z.literal("pr_event"),
    projectId: z.string(),
    workItemId: z.string().nullable().optional(),
    itemKey: z.string().nullable().optional(),
    prNumber: z.number(),
    action: z.string(),
    headSha: z.string().nullable().optional(),
    authorLogin: z.string().nullable().optional(),
    detail: z.string().nullable().optional(),
    lane: z.string().nullable().optional(),
    timestamp: z.string(),
  }),
  z.object({
    kind: z.literal("worker_dispatch_updated"),
    projectId: z.string(),
    paused: z.boolean(),
    actorId: z.string(),
    reason: z.string().nullable().optional(),
    timestamp: z.string(),
  }),
  z.object({
    kind: z.literal("worker_disconnected"),
    projectId: z.string(),
    clientId: z.string(),
    clientName: z.string(),
    actorId: z.string(),
    reason: z.string().nullable().optional(),
    timestamp: z.string(),
  }),
  z.object({
    kind: z.literal("worker_event"),
    projectId: z.string(),
    clientId: z.string(),
    clientName: z.string(),
    actorId: z.string(),
    level: WorkerLogLevelSchema,
    event: z.string(),
    message: z.string(),
    workItemId: z.string().nullable().optional(),
    itemKey: z.string().nullable().optional(),
    runId: z.string().nullable().optional(),
    lane: z.string().nullable().optional(),
    timestamp: z.string(),
  }),
  z.object({
    kind: z.literal("worker_connected"),
    projectId: z.string(),
    clientId: z.string(),
    clientName: z.string(),
    actorId: z.string(),
    hostname: z.string(),
    lane: z.string().nullable().optional(),
    runtime: WorkerAgentRuntimeSchema,
    maxConcurrency: z.number(),
    role: WorkerClientRoleSchema.optional(),
    reviewFocus: z.string().nullable().optional(),
    timestamp: z.string(),
  }),
]);

function readOptionalFromStatus(rawEvent: BoardEvent): WorkItemStatus | null {
  if (!("fromStatus" in rawEvent)) {
    return null;
  }
  const parsed = WorkItemStatusSchema.safeParse(rawEvent.fromStatus);
  return parsed.success ? parsed.data : null;
}

export function classifyIncomingBoardEvent(
  rawEvent: BoardEvent,
  context: { projectKey: string; itemKeyById?: ReadonlyMap<string, string> }
): { descriptor: NotificationDescriptor; eventId: string | null } | null {
  const parsed = NotifiableDomainEventSchema.safeParse(rawEvent);
  if (!parsed.success) {
    return null;
  }
  const domainEvent: DomainBoardEvent = parsed.data;
  const workItemId = typeof rawEvent.workItemId === "string" ? rawEvent.workItemId : null;
  const itemKey =
    typeof rawEvent.itemKey === "string" && rawEvent.itemKey.trim().length > 0
      ? rawEvent.itemKey.trim()
      : workItemId
        ? (context.itemKeyById?.get(workItemId) ?? null)
        : null;
  const fromStatus = readOptionalFromStatus(rawEvent);

  const descriptor = classifyBoardEventForNotification(domainEvent, {
    projectKey: context.projectKey,
    itemKey,
    fromStatus,
  });
  if (!descriptor) {
    return null;
  }

  const eventId =
    rawEvent.projectId && typeof rawEvent.seq === "number" && Number.isFinite(rawEvent.seq)
      ? `${rawEvent.projectId}:${rawEvent.seq}`
      : null;

  return { descriptor, eventId };
}
