import { z } from "zod";
import { WORK_ITEM_STATUS_META } from "./state-machine";
import { GateTypeSchema, ReviewGateVerdictSchema, WorkItemStatusSchema } from "./schemas";
import {
  DECLARE_BLOCKER_EVENT_CAUSE,
  FORCE_STOP_EVENT_CAUSE,
  RELEASE_LEASE_EVENT_CAUSE,
  type BoardEvent,
  type WorkItemStatus,
} from "./types";
import {
  WorkerAgentRuntimeSchema,
  WorkerClientRoleSchema,
  WorkerLogLevelSchema,
} from "./worker-protocol";

export const NotificationCategorySchema = z.enum(["attention", "state_change", "worker"]);
export type NotificationCategory = z.infer<typeof NotificationCategorySchema>;

export const NotificationUrgencySchema = z.enum(["very-low", "low", "normal", "high"]);
export type NotificationUrgency = z.infer<typeof NotificationUrgencySchema>;

export const DEFAULT_NOTIFICATION_PREFERENCES = {
  attention: true,
  state_change: true,
  worker: false,
} as const;

export const NotificationPreferencesSchema = z.object({
  attention: z.boolean().default(DEFAULT_NOTIFICATION_PREFERENCES.attention),
  state_change: z.boolean().default(DEFAULT_NOTIFICATION_PREFERENCES.state_change),
  worker: z.boolean().default(DEFAULT_NOTIFICATION_PREFERENCES.worker),
});
export type NotificationPreferences = z.infer<typeof NotificationPreferencesSchema>;

export const MAX_PUSH_PAYLOAD_BYTES = 2048;
export const MAX_PUSH_TITLE_CHARS = 80;
export const MAX_PUSH_BODY_CHARS = 160;
export const MAX_PUSH_ENDPOINT_LENGTH = 2048;

const RELATIVE_URL_RE = /^\/(?![/\\])/;
const UTF8_ENCODER = new TextEncoder();

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function isSafeRelativeNotificationUrl(url: string): boolean {
  if (url.length === 0 || url.length > 512) {
    return false;
  }
  if (hasControlChar(url)) {
    return false;
  }
  return RELATIVE_URL_RE.test(url);
}

export function sanitizeNotificationUrl(
  url: string | undefined | null,
  fallback = "/"
): string {
  if (typeof url === "string" && isSafeRelativeNotificationUrl(url)) {
    return url;
  }
  if (isSafeRelativeNotificationUrl(fallback)) {
    return fallback;
  }
  return "/";
}

export const PushNotificationPayloadSchema = z.object({
  eventId: z.string().min(1).max(200),
  projectId: z.string().min(1).max(120),
  projectKey: z.string().min(1).max(64),
  workItemId: z.string().min(1).max(120).nullable(),
  itemKey: z.string().min(1).max(64).nullable(),
  category: NotificationCategorySchema,
  urgency: NotificationUrgencySchema,
  title: z.string().min(1).max(MAX_PUSH_TITLE_CHARS),
  body: z.string().max(MAX_PUSH_BODY_CHARS),
  tag: z.string().min(1).max(128),
  url: z.string().min(1).max(512).refine(isSafeRelativeNotificationUrl, {
    message: "Notification URL must be a safe relative path starting with a single '/'",
  }),
  requireInteraction: z.boolean(),
  timestamp: z.string().min(1).max(64),
});
export type PushNotificationPayload = z.infer<typeof PushNotificationPayloadSchema>;

export interface NotificationDescriptor {
  category: NotificationCategory;
  urgency: NotificationUrgency;
  title: string;
  body: string;
  tag: string;
  url: string;
  requireInteraction: boolean;
}

export interface NotificationEventContext {
  projectKey: string;
  itemKey?: string | null;
  fromStatus?: WorkItemStatus | null;
}

export function truncateText(text: string, maxChars: number): string {
  if (maxChars <= 0) {
    return "";
  }
  const normalized = text.replace(/\s+/g, " ").trim();
  const codePoints = Array.from(normalized);
  if (codePoints.length <= maxChars) {
    return normalized;
  }
  if (maxChars === 1) {
    return "…";
  }
  return `${codePoints.slice(0, maxChars - 1).join("").trimEnd()}…`;
}

function byteLengthUtf8(value: string): number {
  return UTF8_ENCODER.encode(value).byteLength;
}

export function buildBoundedPushPayload(input: PushNotificationPayload): PushNotificationPayload {
  let title = truncateText(input.title, MAX_PUSH_TITLE_CHARS);
  if (title.length === 0) {
    title = "ProjectZ";
  }
  let body = truncateText(input.body, MAX_PUSH_BODY_CHARS);
  const tag = truncateText(input.tag, 128) || "projz:notification";
  const url = sanitizeNotificationUrl(input.url, "/");

  let candidate: PushNotificationPayload = {
    ...input,
    title,
    body,
    tag,
    url,
  };

  if (byteLengthUtf8(JSON.stringify(candidate)) <= MAX_PUSH_PAYLOAD_BYTES) {
    return candidate;
  }

  let bodyChars = Array.from(body).length;
  while (bodyChars > 0 && byteLengthUtf8(JSON.stringify(candidate)) > MAX_PUSH_PAYLOAD_BYTES) {
    bodyChars = bodyChars > 16 ? Math.floor(bodyChars * 0.75) : bodyChars - 1;
    body = truncateText(input.body, bodyChars);
    candidate = { ...candidate, body };
  }

  let titleChars = Array.from(title).length;
  while (titleChars > 1 && byteLengthUtf8(JSON.stringify(candidate)) > MAX_PUSH_PAYLOAD_BYTES) {
    titleChars = titleChars > 8 ? Math.floor(titleChars * 0.75) : titleChars - 1;
    title = truncateText(input.title, titleChars) || "…";
    candidate = { ...candidate, title };
  }

  return candidate;
}

export const DEFAULT_PUSH_ALLOWED_HOSTS: readonly string[] = [
  "fcm.googleapis.com",
  "android.googleapis.com",
  "push.services.mozilla.com",
  "updates.push.services.mozilla.com",
  "push.apple.com",
  "web.push.apple.com",
  "notify.windows.com",
  "wns.windows.com",
];

function normalizeAllowedHostSuffix(raw: string): string | null {
  const cleaned = raw.trim().toLowerCase().replace(/^\.+/, "").replace(/\.+$/, "");
  if (cleaned.length === 0) {
    return null;
  }
  if (cleaned.includes("*") || /[\s/\\:?#@]/.test(cleaned) || !cleaned.includes(".")) {
    return null;
  }
  return cleaned;
}

function hostMatchesSuffix(host: string, suffix: string): boolean {
  return host === suffix || host.endsWith(`.${suffix}`);
}

export type PushEndpointValidationResult =
  | { ok: true; url: URL; host: string }
  | { ok: false; reason: string };

export function validatePushEndpointUrl(
  endpoint: string,
  env: { DEV_BYPASS_AUTH?: string; PUSH_ALLOWED_HOSTS?: string }
): PushEndpointValidationResult {
  if (endpoint.length === 0) {
    return { ok: false, reason: "Push endpoint URL is required" };
  }
  if (endpoint.length > MAX_PUSH_ENDPOINT_LENGTH) {
    return { ok: false, reason: `Push endpoint URL exceeds ${MAX_PUSH_ENDPOINT_LENGTH} characters` };
  }
  if (hasControlChar(endpoint)) {
    return { ok: false, reason: "Push endpoint URL contains control characters" };
  }

  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    return { ok: false, reason: "Push endpoint must be a valid URL" };
  }

  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return { ok: false, reason: "Push endpoint URL must not include credentials" };
  }

  const host = parsed.hostname.toLowerCase();
  if (host.length === 0) {
    return { ok: false, reason: "Push endpoint URL must include a hostname" };
  }

  if (parsed.protocol === "http:") {
    const isDevLocal =
      env.DEV_BYPASS_AUTH === "true" && (host === "localhost" || host === "127.0.0.1");
    if (isDevLocal) {
      return { ok: true, url: parsed, host };
    }
    return { ok: false, reason: "Push endpoint must use HTTPS" };
  }

  if (parsed.protocol !== "https:") {
    return { ok: false, reason: "Push endpoint must use HTTPS" };
  }

  const extraSuffixes: string[] = [];
  if (env.PUSH_ALLOWED_HOSTS) {
    for (const part of env.PUSH_ALLOWED_HOSTS.split(",")) {
      const normalized = normalizeAllowedHostSuffix(part);
      if (normalized) {
        extraSuffixes.push(normalized);
      }
    }
  }

  const allowed =
    DEFAULT_PUSH_ALLOWED_HOSTS.some((suffix) => hostMatchesSuffix(host, suffix)) ||
    extraSuffixes.some((suffix) => hostMatchesSuffix(host, suffix));

  if (!allowed) {
    return { ok: false, reason: `Push endpoint host '${host}' is not allowed` };
  }

  return { ok: true, url: parsed, host };
}

function buildTagPart(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9._:-]/g, "-");
  return cleaned.length > 0 ? cleaned : "item";
}

function buildTicketUrl(itemKey: string | null | undefined, fallback: string): string {
  if (itemKey && itemKey.trim().length > 0) {
    return sanitizeNotificationUrl(`/tickets/${encodeURIComponent(itemKey.trim())}`, fallback);
  }
  return sanitizeNotificationUrl(fallback, "/");
}

function buildProjectTabUrl(projectKey: string, tab: "board" | "inbox" | "telemetry"): string {
  return sanitizeNotificationUrl(
    `/?project=${encodeURIComponent(projectKey)}&tab=${tab}`,
    "/"
  );
}

function formatStatusLabel(status: WorkItemStatus): string {
  return status.replace(/_/g, " ");
}

const ATTENTION_STATUSES = new Set<WorkItemStatus>([
  "quarantined",
  "awaiting_human_approval",
  "awaiting_spec_approval",
]);

const SPEC_APPROVAL_BODY = "Spec and acceptance criteria are waiting for human approval.";

function attentionCopy(
  displayKey: string,
  status: WorkItemStatus,
  reason: string | null | undefined
): { title: string; body: string } {
  if (status === "awaiting_spec_approval") {
    return {
      title: truncateText(
        `${displayKey} ${WORK_ITEM_STATUS_META.awaiting_spec_approval.label}`,
        MAX_PUSH_TITLE_CHARS
      ),
      body: truncateText(SPEC_APPROVAL_BODY, MAX_PUSH_BODY_CHARS),
    };
  }
  const statusText = formatStatusLabel(status);
  return {
    title: truncateText(`${displayKey} ${statusText}`, MAX_PUSH_TITLE_CHARS),
    body: truncateText(
      reason ? `${displayKey} moved to ${statusText}: ${reason}` : `${displayKey} moved to ${statusText}.`,
      MAX_PUSH_BODY_CHARS
    ),
  };
}
const STATE_CHANGE_STATUSES = new Set<WorkItemStatus>([
  "ready",
  "in_review",
  "changes_requested",
  "done",
  "blocked",
  "awaiting_external",
  "canceled",
]);
const NOTIFIABLE_PR_ACTIONS = new Set<string>(["merged", "closed", "checks_failed"]);

export function classifyBoardEventForNotification(
  event: BoardEvent,
  context: NotificationEventContext
): NotificationDescriptor | null {
  const projectKey = context.projectKey || event.projectId;
  const itemKey =
    context.itemKey ??
    ("itemKey" in event && typeof event.itemKey === "string" ? event.itemKey : null);
  const workItemId =
    "workItemId" in event && typeof event.workItemId === "string" ? event.workItemId : null;
  const key = buildTagPart(itemKey || workItemId || projectKey);
  const displayKey = itemKey || projectKey;
  const boardUrl = buildProjectTabUrl(projectKey, "board");
  const inboxUrl = buildProjectTabUrl(projectKey, "inbox");
  const telemetryUrl = buildProjectTabUrl(projectKey, "telemetry");

  switch (event.kind) {
    case "work_item_created": {
      if (event.status !== "awaiting_spec_approval") {
        return null;
      }
      const copy = attentionCopy(displayKey, event.status, null);
      return {
        category: "attention",
        urgency: "high",
        title: copy.title,
        body: copy.body,
        tag: `projz:${key}:attention`,
        url: buildTicketUrl(itemKey, boardUrl),
        requireInteraction: true,
      };
    }

    case "approval_requested":
      return {
        category: "attention",
        urgency: "high",
        title: truncateText(`${displayKey} needs approval`, MAX_PUSH_TITLE_CHARS),
        body: truncateText(
          `Approval gate (${event.gateType.replace(/_/g, " ")}) is awaiting your decision.`,
          MAX_PUSH_BODY_CHARS
        ),
        tag: `projz:${key}:approval`,
        url: buildTicketUrl(itemKey, inboxUrl),
        requireInteraction: true,
      };

    case "review_submitted":
      if (event.status !== "awaiting_human_approval") {
        return null;
      }
      return {
        category: "attention",
        urgency: "high",
        title: truncateText(`${displayKey} awaiting approval`, MAX_PUSH_TITLE_CHARS),
        body: truncateText(
          "Review submitted and paused for human approval.",
          MAX_PUSH_BODY_CHARS
        ),
        tag: `projz:${key}:approval`,
        url: buildTicketUrl(itemKey, inboxUrl),
        requireInteraction: true,
      };

    case "work_item_transitioned": {
      if (event.suppressNotification) {
        return null;
      }
      if (ATTENTION_STATUSES.has(event.toStatus)) {
        const copy = attentionCopy(displayKey, event.toStatus, event.reason);
        return {
          category: "attention",
          urgency: "high",
          title: copy.title,
          body: copy.body,
          tag: `projz:${key}:attention`,
          url: buildTicketUrl(itemKey, boardUrl),
          requireInteraction: true,
        };
      }
      if (STATE_CHANGE_STATUSES.has(event.toStatus)) {
        const statusText = formatStatusLabel(event.toStatus);
        return {
          category: "state_change",
          urgency: "normal",
          title: truncateText(`${displayKey} → ${statusText}`, MAX_PUSH_TITLE_CHARS),
          body: truncateText(
            event.reason ? event.reason : `Status changed from ${formatStatusLabel(event.fromStatus)} to ${statusText}.`,
            MAX_PUSH_BODY_CHARS
          ),
          tag: `projz:${key}:state`,
          url: buildTicketUrl(itemKey, boardUrl),
          requireInteraction: false,
        };
      }
      return null;
    }

    case "lease_expired":
      if (event.toStatus !== "quarantined") {
        return null;
      }
      return {
        category: "attention",
        urgency: "high",
        title: truncateText(`${displayKey} quarantined`, MAX_PUSH_TITLE_CHARS),
        body: truncateText(
          `Lease expired after ${event.attemptsUsed} attempt${event.attemptsUsed === 1 ? "" : "s"}.`,
          MAX_PUSH_BODY_CHARS
        ),
        tag: `projz:${key}:attention`,
        url: buildTicketUrl(itemKey, boardUrl),
        requireInteraction: true,
      };

    case "review_verdict_recorded":
      if (!event.isAdvisory && event.verdict === "block") {
        return {
          category: "attention",
          urgency: "high",
          title: truncateText(`${displayKey} review blocked`, MAX_PUSH_TITLE_CHARS),
          body: truncateText(
            `${event.focus} review blocked (${formatStatusLabel(event.status)}).`,
            MAX_PUSH_BODY_CHARS
          ),
          tag: `projz:${key}:review`,
          url: buildTicketUrl(itemKey, boardUrl),
          requireInteraction: true,
        };
      }
      return {
        category: "state_change",
        urgency: "normal",
        title: truncateText(`${displayKey} review: ${event.verdict}`, MAX_PUSH_TITLE_CHARS),
        body: truncateText(
          `${event.isAdvisory ? "Advisory " : ""}${event.focus} review recorded (${formatStatusLabel(event.status)}).`,
          MAX_PUSH_BODY_CHARS
        ),
        tag: `projz:${key}:review`,
        url: buildTicketUrl(itemKey, boardUrl),
        requireInteraction: false,
      };

    case "work_item_updated": {
      if (!context.fromStatus || context.fromStatus === event.status) {
        return null;
      }
      const isUrgent = ATTENTION_STATUSES.has(event.status);
      if (event.status === "awaiting_spec_approval") {
        const copy = attentionCopy(displayKey, event.status, null);
        return {
          category: "attention",
          urgency: "high",
          title: copy.title,
          body: copy.body,
          tag: `projz:${key}:attention`,
          url: buildTicketUrl(itemKey, boardUrl),
          requireInteraction: true,
        };
      }
      const statusText = formatStatusLabel(event.status);
      return {
        category: isUrgent ? "attention" : "state_change",
        urgency: isUrgent ? "high" : "normal",
        title: truncateText(`${displayKey} → ${statusText}`, MAX_PUSH_TITLE_CHARS),
        body: truncateText(
          `Status updated from ${formatStatusLabel(context.fromStatus)} to ${statusText}.`,
          MAX_PUSH_BODY_CHARS
        ),
        tag: `projz:${key}:${isUrgent ? "attention" : "state"}`,
        url: buildTicketUrl(itemKey, boardUrl),
        requireInteraction: isUrgent,
      };
    }

    case "approval_decided":
      return {
        category: "state_change",
        urgency: "normal",
        title: truncateText(`${displayKey} approval ${event.decision}`, MAX_PUSH_TITLE_CHARS),
        body: truncateText(
          `Gate ${event.decision}; item is now ${formatStatusLabel(event.status)}.`,
          MAX_PUSH_BODY_CHARS
        ),
        tag: `projz:${key}:approval`,
        url: buildTicketUrl(itemKey, boardUrl),
        requireInteraction: false,
      };

    case "items_unlocked": {
      const count = event.unlockedWorkItemIds.length;
      return {
        category: "state_change",
        urgency: "normal",
        title: truncateText(
          `${projectKey}: ${count} item${count === 1 ? "" : "s"} unlocked`,
          MAX_PUSH_TITLE_CHARS
        ),
        body: truncateText(
          `Dependency completed; ${count} dependent work item${count === 1 ? " is" : "s are"} now ready.`,
          MAX_PUSH_BODY_CHARS
        ),
        tag: `projz:${buildTagPart(projectKey)}:unlocked`,
        url: boardUrl,
        requireInteraction: false,
      };
    }

    case "quarantine_reset":
      return {
        category: "state_change",
        urgency: "normal",
        title: truncateText(`${displayKey} quarantine reset`, MAX_PUSH_TITLE_CHARS),
        body: truncateText(
          "Item returned to ready queue.",
          MAX_PUSH_BODY_CHARS
        ),
        tag: `projz:${key}:attention`,
        url: buildTicketUrl(itemKey, boardUrl),
        requireInteraction: false,
      };

    case "pr_event":
      if (!NOTIFIABLE_PR_ACTIONS.has(event.action)) {
        return null;
      }
      return {
        category: "state_change",
        urgency: "normal",
        title: truncateText(
          `${projectKey} PR #${event.prNumber} ${event.action.replace(/_/g, " ")}`,
          MAX_PUSH_TITLE_CHARS
        ),
        body: truncateText(
          event.detail || `Pull request #${event.prNumber} reported ${event.action.replace(/_/g, " ")}.`,
          MAX_PUSH_BODY_CHARS
        ),
        tag: `projz:${buildTagPart(projectKey)}:pr-${event.prNumber}`,
        url: buildTicketUrl(itemKey, boardUrl),
        requireInteraction: false,
      };

    case "worker_dispatch_updated":
      return {
        category: "worker",
        urgency: "low",
        title: truncateText(
          `${projectKey} dispatch ${event.paused ? "paused" : "resumed"}`,
          MAX_PUSH_TITLE_CHARS
        ),
        body: truncateText(
          event.reason || `Worker dispatch ${event.paused ? "paused" : "resumed"} by ${event.actorId}.`,
          MAX_PUSH_BODY_CHARS
        ),
        tag: `projz:${buildTagPart(projectKey)}:dispatch`,
        url: telemetryUrl,
        requireInteraction: false,
      };

    case "worker_job_stop_requested":
      return {
        category: "worker",
        urgency: "normal",
        title: truncateText(`${displayKey} stop requested`, MAX_PUSH_TITLE_CHARS),
        body: truncateText(
          event.reason?.trim()
            ? `${event.clientName} stop requested by ${event.actorId}: ${event.reason}`
            : `${event.clientName} stop requested by ${event.actorId}.`,
          MAX_PUSH_BODY_CHARS
        ),
        tag: `projz:${buildTagPart(projectKey)}:worker-stop-${buildTagPart(event.runId)}`,
        url: telemetryUrl,
        requireInteraction: false,
      };

    case "worker_job_stopped":
      return {
        category: "worker",
        urgency: "low",
        title: truncateText(`${displayKey} worker stopped`, MAX_PUSH_TITLE_CHARS),
        body: truncateText(
          event.reason?.trim()
            ? `${event.clientName} stopped: ${event.reason}`
            : `${event.clientName} stopped.`,
          MAX_PUSH_BODY_CHARS
        ),
        tag: `projz:${buildTagPart(projectKey)}:worker-stop-${buildTagPart(event.runId)}`,
        url: telemetryUrl,
        requireInteraction: false,
      };

    case "worker_disconnected":
      return {
        category: "worker",
        urgency: "low",
        title: truncateText(`${projectKey} worker disconnected`, MAX_PUSH_TITLE_CHARS),
        body: truncateText(
          event.reason ? `${event.clientName}: ${event.reason}` : `${event.clientName} disconnected.`,
          MAX_PUSH_BODY_CHARS
        ),
        tag: `projz:${buildTagPart(projectKey)}:worker-${buildTagPart(event.clientId)}`,
        url: telemetryUrl,
        requireInteraction: false,
      };

    case "worker_event":
      if (event.level !== "error") {
        return null;
      }
      return {
        category: "worker",
        urgency: "normal",
        title: truncateText(`${projectKey} worker error`, MAX_PUSH_TITLE_CHARS),
        body: truncateText(`${event.clientName}: ${event.message}`, MAX_PUSH_BODY_CHARS),
        tag: `projz:${buildTagPart(projectKey)}:worker-err`,
        url: telemetryUrl,
        requireInteraction: false,
      };

    case "worker_connected":
      return {
        category: "worker",
        urgency: "low",
        title: truncateText(`${projectKey} worker connected`, MAX_PUSH_TITLE_CHARS),
        body: truncateText(
          `${event.clientName} (${event.runtime}) connected from ${event.hostname}.`,
          MAX_PUSH_BODY_CHARS
        ),
        tag: `projz:${buildTagPart(projectKey)}:worker-${buildTagPart(event.clientId)}`,
        url: telemetryUrl,
        requireInteraction: false,
      };

    default:
      return null;
  }
}

export const NotifiableDomainEventSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("work_item_created"),
    projectId: z.string(),
    workItemId: z.string(),
    itemKey: z.string(),
    status: WorkItemStatusSchema,
    timestamp: z.string(),
  }),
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
    cause: z
      .union([
        z.literal(DECLARE_BLOCKER_EVENT_CAUSE),
        z.literal(FORCE_STOP_EVENT_CAUSE),
        z.literal(RELEASE_LEASE_EVENT_CAUSE),
      ])
      .optional(),
    suppressNotification: z.boolean().optional(),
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
    kind: z.literal("worker_job_stop_requested"),
    projectId: z.string(),
    clientId: z.string(),
    clientName: z.string(),
    runId: z.string(),
    workItemId: z.string(),
    itemKey: z.string(),
    actorId: z.string(),
    reason: z.string().nullable().optional(),
    lane: z.string().nullable().optional(),
    timestamp: z.string(),
  }),
  z.object({
    kind: z.literal("worker_job_stopped"),
    projectId: z.string(),
    clientId: z.string(),
    clientName: z.string(),
    runId: z.string(),
    workItemId: z.string(),
    itemKey: z.string(),
    actorId: z.string(),
    reason: z.string().nullable().optional(),
    lane: z.string().nullable().optional(),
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
export type NotifiableDomainEvent = z.infer<typeof NotifiableDomainEventSchema> & BoardEvent;

export const NotificationConfigResponseSchema = z.object({
  webPushConfigured: z.boolean(),
  vapidPublicKey: z.string().nullable(),
  defaultCategories: NotificationPreferencesSchema,
});
export type NotificationConfigResponse = z.infer<typeof NotificationConfigResponseSchema>;

export const PushSubscriptionKeysSchema = z.object({
  p256dh: z.string().min(16).max(512),
  auth: z.string().min(8).max(128),
});
export type PushSubscriptionKeys = z.infer<typeof PushSubscriptionKeysSchema>;

export const CreatePushSubscriptionInputSchema = z.object({
  endpoint: z.string().min(1).max(MAX_PUSH_ENDPOINT_LENGTH),
  keys: PushSubscriptionKeysSchema,
  projectId: z.string().min(1).nullable().optional(),
  deviceLabel: z.string().trim().min(1).max(120).optional(),
  categories: NotificationPreferencesSchema.partial().optional(),
});
export type CreatePushSubscriptionInput = z.infer<typeof CreatePushSubscriptionInputSchema>;

export const UpdatePushSubscriptionInputSchema = z.object({
  projectId: z.string().min(1).nullable().optional(),
  deviceLabel: z.string().trim().min(1).max(120).optional(),
  categories: NotificationPreferencesSchema.partial().optional(),
  enabled: z.boolean().optional(),
});
export type UpdatePushSubscriptionInput = z.infer<typeof UpdatePushSubscriptionInputSchema>;

export const PushSubscriptionViewSchema = z.object({
  id: z.string(),
  projectId: z.string().nullable(),
  endpointHost: z.string(),
  deviceLabel: z.string(),
  categories: NotificationPreferencesSchema,
  enabled: z.boolean(),
  failureCount: z.number().int().min(0),
  lastSentAt: z.string().nullable(),
  lastError: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type PushSubscriptionView = z.infer<typeof PushSubscriptionViewSchema>;

export const PushSubscriptionListResponseSchema = z.object({
  subscriptions: z.array(PushSubscriptionViewSchema),
});
export type PushSubscriptionListResponse = z.infer<typeof PushSubscriptionListResponseSchema>;

export const TestPushNotificationInputSchema = z.object({
  subscriptionId: z.string().min(1).optional(),
});
export type TestPushNotificationInput = z.infer<typeof TestPushNotificationInputSchema>;

export const TestPushNotificationResultSchema = z.object({
  subscriptionId: z.string(),
  endpointHost: z.string(),
  ok: z.boolean(),
  status: z.number().int().nullable(),
  removed: z.boolean(),
  error: z.string().nullable(),
});
export type TestPushNotificationResult = z.infer<typeof TestPushNotificationResultSchema>;

export const TestPushNotificationResponseSchema = z.object({
  ok: z.boolean(),
  sent: z.number().int().min(0),
  removed: z.number().int().min(0),
  failed: z.number().int().min(0),
  results: z.array(TestPushNotificationResultSchema),
});
export type TestPushNotificationResponse = z.infer<typeof TestPushNotificationResponseSchema>;
