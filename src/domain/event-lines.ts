import type { BoardEvent } from "./types";

export interface FormattedBoardEvent {
  source: string;
  lane: string | null;
  workItemId: string | null;
  eventType: string;
  eventLine: string;
}

export function shortSha(sha: string | null | undefined): string {
  if (!sha) {
    return "unknown";
  }
  return sha.slice(0, 9);
}

export function quoteEventText(text: string): string {
  return JSON.stringify(text.replace(/\s+/g, " ").trim());
}

export function formatPrEventLine(input: {
  prNumber: number;
  action: string;
  headSha?: string | null;
  authorLogin?: string | null;
  detail?: string | null;
}): string {
  const { prNumber, action, headSha, authorLogin, detail } = input;
  switch (action) {
    case "merged":
      return `pr:${prNumber} merged ${shortSha(headSha)}`;
    case "closed":
      return `pr:${prNumber} closed`;
    case "checks_success":
      return `pr:${prNumber} checks success ${shortSha(headSha)}`;
    case "checks_failed":
      return `pr:${prNumber} checks failed ${shortSha(headSha)}`;
    case "requests_changes":
      return `pr:${prNumber} ${authorLogin ?? "reviewer"} requests-changes${detail?.trim() ? ` ${quoteEventText(detail)}` : ""}`;
    case "approved":
      return `pr:${prNumber} ${authorLogin ?? "reviewer"} approved${detail?.trim() ? ` ${quoteEventText(detail)}` : ""}`;
    case "comments":
      return `pr:${prNumber} ${authorLogin ?? "reviewer"} comments${detail?.trim() ? ` ${quoteEventText(detail)}` : ""}`;
    default:
      return `pr:${prNumber} ${action}${headSha ? ` ${shortSha(headSha)}` : ""}`;
  }
}

export function formatGitHubPrMergedLine(prNumber: number, headSha: string): string {
  return formatPrEventLine({ prNumber, action: "merged", headSha });
}

export function formatGitHubPrClosedLine(prNumber: number): string {
  return formatPrEventLine({ prNumber, action: "closed" });
}

export function formatGitHubPrSyncedLine(
  prNumber: number,
  action: string,
  headSha: string
): string {
  return formatPrEventLine({ prNumber, action, headSha });
}

export function formatGitHubChecksLine(
  prNumber: number,
  status: "success" | "failure",
  headSha: string
): string {
  return formatPrEventLine({
    prNumber,
    action: status === "success" ? "checks_success" : "checks_failed",
    headSha,
  });
}

export function formatGitHubPrReviewLine(
  prNumber: number,
  authorLogin: string,
  reviewState: string,
  body?: string
): string {
  const normalized = reviewState.toLowerCase();
  const action =
    normalized === "changes_requested"
      ? "requests_changes"
      : normalized === "approved"
        ? "approved"
        : "comments";
  return formatPrEventLine({ prNumber, action, authorLogin, detail: body });
}

export function formatGitHubIssueCommentLine(
  prNumber: number,
  authorLogin: string,
  body?: string
): string {
  return formatPrEventLine({ prNumber, action: "comments", authorLogin, detail: body });
}

export function formatBoardEventLine(
  event: BoardEvent,
  options?: { itemKey?: string | null; lane?: string | null; source?: string }
): FormattedBoardEvent {
  const itemKey = options?.itemKey;
  const fallbackLane = options?.lane ?? null;

  switch (event.kind) {
    case "work_item_created":
      return {
        source: options?.source ?? "worker",
        lane: fallbackLane,
        workItemId: event.workItemId,
        eventType: event.kind,
        eventLine: `worker:${event.itemKey} created ${event.status}`,
      };
    case "work_item_updated":
      return {
        source: options?.source ?? "worker",
        lane: event.lane ?? fallbackLane,
        workItemId: event.workItemId,
        eventType: event.kind,
        eventLine: `worker:${event.itemKey} updated ${event.status}`,
      };
    case "work_item_transitioned":
      return {
        source: options?.source ?? "worker",
        lane: fallbackLane,
        workItemId: event.workItemId,
        eventType: event.kind,
        eventLine: `worker:${itemKey ?? event.workItemId} status ${event.fromStatus}->${event.toStatus}${event.reason ? ` ${quoteEventText(event.reason)}` : ""}`,
      };
    case "lease_claimed":
      return {
        source: options?.source ?? "worker",
        lane: fallbackLane,
        workItemId: event.workItemId,
        eventType: event.kind,
        eventLine: `worker:${itemKey ?? event.workItemId} claimed ${event.actorId} token=${event.fencingToken}`,
      };
    case "lease_renewed":
      return {
        source: options?.source ?? "worker",
        lane: fallbackLane,
        workItemId: event.workItemId,
        eventType: event.kind,
        eventLine: `worker:${itemKey ?? event.workItemId} renewed ${event.actorId} token=${event.fencingToken}`,
      };
    case "lease_expired":
      return {
        source: options?.source ?? "worker",
        lane: fallbackLane,
        workItemId: event.workItemId,
        eventType: event.kind,
        eventLine: `worker:${itemKey ?? event.workItemId} lease-expired ->${event.toStatus} attempts=${event.attemptsUsed}`,
      };
    case "checkpoint_saved":
      return {
        source: options?.source ?? "worker",
        lane: fallbackLane,
        workItemId: event.workItemId,
        eventType: event.kind,
        eventLine: `worker:${itemKey ?? event.workItemId} checkpoint ${event.checkpointId} ${event.status}`,
      };
    case "usage_recorded": {
      const modelPart = event.model ? ` model=${event.model}` : "";
      const effortPart = event.effort ? ` effort=${event.effort}` : "";
      const hasTokens =
        event.inputTokens !== undefined ||
        event.outputTokens !== undefined ||
        event.cachedTokens !== undefined;
      const tokensPart = hasTokens
        ? ` tokens=${event.inputTokens ?? 0}/${event.outputTokens ?? 0}/${event.cachedTokens ?? 0}`
        : "";
      return {
        source: options?.source ?? (event.actorRole === "reviewer_agent" ? "reviewer" : "worker"),
        lane: fallbackLane,
        workItemId: event.workItemId,
        eventType: event.kind,
        eventLine: `usage:${itemKey ?? event.workItemId} ${event.runtime}${modelPart}${effortPart}${tokensPart} ${event.costSource} ${event.status}`,
      };
    }
    case "review_submitted":
      return {
        source: options?.source ?? "worker",
        lane: fallbackLane,
        workItemId: event.workItemId,
        eventType: event.kind,
        eventLine: `worker:${itemKey ?? event.workItemId} submit-review ${event.status}`,
      };
    case "review_finding_recorded":
      return {
        source: options?.source ?? "worker",
        lane: fallbackLane,
        workItemId: event.workItemId,
        eventType: event.kind,
        eventLine: `worker:${itemKey ?? event.workItemId} finding ${event.verdict} ${event.status}`,
      };
    case "review_lease_claimed":
      return {
        source: options?.source ?? "reviewer",
        lane: event.lane ?? fallbackLane,
        workItemId: event.workItemId,
        eventType: event.kind,
        eventLine: `reviewer:${itemKey ?? event.itemKey ?? event.workItemId} claimed ${event.actorId} focus=${event.focus} sha=${shortSha(event.reviewedSha)}`,
      };
    case "review_lease_renewed":
      return {
        source: options?.source ?? "reviewer",
        lane: event.lane ?? fallbackLane,
        workItemId: event.workItemId,
        eventType: event.kind,
        eventLine: `reviewer:${itemKey ?? event.itemKey ?? event.workItemId} renewed ${event.actorId} focus=${event.focus} sha=${shortSha(event.reviewedSha)}`,
      };
    case "review_lease_released":
      return {
        source: options?.source ?? "reviewer",
        lane: event.lane ?? fallbackLane,
        workItemId: event.workItemId,
        eventType: event.kind,
        eventLine: `reviewer:${itemKey ?? event.itemKey ?? event.workItemId} released ${event.actorId} focus=${event.focus} sha=${shortSha(event.reviewedSha)}`,
      };
    case "review_lease_expired":
      return {
        source: options?.source ?? "reviewer",
        lane: event.lane ?? fallbackLane,
        workItemId: event.workItemId,
        eventType: event.kind,
        eventLine: `reviewer:${itemKey ?? event.itemKey ?? event.workItemId} lease-expired ${event.actorId} focus=${event.focus} sha=${shortSha(event.reviewedSha)}`,
      };
    case "review_verdict_recorded":
      return {
        source: options?.source ?? "worker",
        lane: event.lane ?? fallbackLane,
        workItemId: event.workItemId,
        eventType: event.kind,
        eventLine: `worker:${event.itemKey} review ${event.verdict.toUpperCase()} ${event.focus} ${shortSha(event.reviewedSha)}`,
      };
    case "external_wait_paused":
      return {
        source: options?.source ?? "worker",
        lane: event.lane ?? fallbackLane,
        workItemId: event.workItemId,
        eventType: event.kind,
        eventLine: `worker:${event.itemKey} waiting ${event.externalRef}`,
      };
    case "external_wait_resumed":
      return {
        source: options?.source ?? "worker",
        lane: event.lane ?? fallbackLane,
        workItemId: event.workItemId,
        eventType: event.kind,
        eventLine: `worker:${event.itemKey} waiting-done ${event.externalRef} ${event.outcome}`,
      };
    case "approval_requested":
      return {
        source: options?.source ?? "worker",
        lane: fallbackLane,
        workItemId: event.workItemId,
        eventType: event.kind,
        eventLine: `worker:${itemKey ?? event.workItemId} approval-requested ${event.gateType} ${event.gateId}`,
      };
    case "approval_decided":
      return {
        source: options?.source ?? "worker",
        lane: fallbackLane,
        workItemId: event.workItemId,
        eventType: event.kind,
        eventLine: `worker:${itemKey ?? event.workItemId} approval-${event.decision} ${event.gateId} ${event.status}`,
      };
    case "dependency_updated":
      return {
        source: options?.source ?? "board",
        lane: fallbackLane,
        workItemId: event.blockedId,
        eventType: event.kind,
        eventLine: `board:${event.projectId} dep-${event.action} ${event.blockerId}->${event.blockedId}`,
      };
    case "items_unlocked":
      return {
        source: options?.source ?? "board",
        lane: fallbackLane,
        workItemId: event.triggerWorkItemId,
        eventType: event.kind,
        eventLine: `board:${event.projectId} unlocked ${event.unlockedWorkItemIds.join(",")}`,
      };
    case "quarantine_reset":
      return {
        source: options?.source ?? "worker",
        lane: fallbackLane,
        workItemId: event.workItemId,
        eventType: event.kind,
        eventLine: `worker:${itemKey ?? event.workItemId} quarantine-reset ${event.actorId}`,
      };
    case "media_uploaded":
      return {
        source: options?.source ?? "worker",
        lane: event.lane ?? fallbackLane,
        workItemId: event.workItemId,
        eventType: event.kind,
        eventLine: `worker:${event.itemKey} media ${event.label} ${event.r2Key}`,
      };
    case "role_message_created":
      return {
        source: options?.source ?? "bus",
        lane: event.lane ?? fallbackLane,
        workItemId: event.workItemId ?? null,
        eventType: event.kind,
        eventLine: `bus:${event.toRole} ${event.messageId} ${quoteEventText(event.subject)}`,
      };
    case "pr_event":
      return {
        source: options?.source ?? "pr",
        lane: event.lane ?? fallbackLane,
        workItemId: event.workItemId ?? null,
        eventType: event.kind,
        eventLine: formatPrEventLine({
          prNumber: event.prNumber,
          action: event.action,
          headSha: event.headSha,
          authorLogin: event.authorLogin,
          detail: event.detail,
        }),
      };
    case "worker_connected": {
      const reviewerSuffix =
        event.role === "reviewer" ? ` role=reviewer focus=${event.reviewFocus ?? "code"}` : "";
      return {
        source: options?.source ?? "worker-client",
        lane: event.lane ?? fallbackLane,
        workItemId: null,
        eventType: event.kind,
        eventLine: `worker-client:${event.clientName} connected runtime=${event.runtime} lane=${event.lane ?? "all"}${reviewerSuffix}`,
      };
    }
    case "worker_disconnected":
      return {
        source: options?.source ?? "worker-client",
        lane: fallbackLane,
        workItemId: null,
        eventType: event.kind,
        eventLine: `worker-client:${event.clientName} disconnected${event.reason ? ` reason=${quoteEventText(event.reason)}` : ""}`,
      };
    case "worker_status_updated":
      return {
        source: options?.source ?? "worker-client",
        lane: fallbackLane,
        workItemId: null,
        eventType: event.kind,
        eventLine: `worker-client:${event.clientName} ${event.status} active=${event.activeJobCount}${event.activeItemKeys.length > 0 ? ` items=${event.activeItemKeys.join(",")}` : ""}`,
      };
    case "worker_event": {
      const itemPart = event.itemKey ? ` ${event.itemKey}` : "";
      const msgPart = event.message.trim() ? ` ${quoteEventText(event.message)}` : "";
      return {
        source: options?.source ?? "worker-client",
        lane: event.lane ?? fallbackLane,
        workItemId: event.workItemId ?? null,
        eventType: event.kind,
        eventLine: `worker-client:${event.clientName} ${event.level} ${event.event}${itemPart}${msgPart}`,
      };
    }
    case "worker_dispatch_updated": {
      const action = event.paused ? "paused" : "resumed";
      const reasonPart = event.reason?.trim() ? ` ${quoteEventText(event.reason)}` : "";
      return {
        source: options?.source ?? "worker-client",
        lane: fallbackLane,
        workItemId: null,
        eventType: event.kind,
        eventLine: `workers:${action} ${event.actorId}${reasonPart}`,
      };
    }
    case "worker_job_stop_requested": {
      const reasonPart = event.reason?.trim() ? ` ${quoteEventText(event.reason)}` : "";
      return {
        source: options?.source ?? "worker-client",
        lane: event.lane ?? fallbackLane,
        workItemId: event.workItemId,
        eventType: event.kind,
        eventLine: `worker-client:${event.clientName} stop-requested ${event.itemKey} run=${event.runId} by=${event.actorId}${reasonPart}`,
      };
    }
    case "worker_job_stopped": {
      const reasonPart = event.reason?.trim() ? ` ${quoteEventText(event.reason)}` : "";
      return {
        source: options?.source ?? "worker-client",
        lane: event.lane ?? fallbackLane,
        workItemId: event.workItemId,
        eventType: event.kind,
        eventLine: `worker-client:${event.clientName} stopped ${event.itemKey} run=${event.runId} by=${event.actorId}${reasonPart}`,
      };
    }
    default: {
      const _exhaustive: never = event;
      return _exhaustive;
    }
  }
}
