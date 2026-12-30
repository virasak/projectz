import { DECLARE_BLOCKER_EVENT_CAUSE } from "../../../../src/domain/types";

/**
 * Newest-first `detail.events` (`seq DESC`).
 * Returns the reason only when the newest transition into `blocked` was a
 * lease-holder `declare_blocker`. DAG edges, webhooks, and status edits share
 * `toStatus: "blocked"` and a reason, and must not be labeled as a declared blocker.
 */
export function declaredBlockerReason(
  status: string,
  events: readonly { eventType: string; payload: Record<string, unknown> }[] | undefined
): string | null {
  if (status !== "blocked" || events === undefined) {
    return null;
  }
  for (const event of events) {
    if (event.eventType !== "work_item_transitioned") {
      continue;
    }
    if (event.payload.toStatus !== "blocked") {
      return null;
    }
    if (event.payload.cause !== DECLARE_BLOCKER_EVENT_CAUSE) {
      return null;
    }
    const reason = event.payload.reason;
    if (typeof reason !== "string") {
      return null;
    }
    const trimmed = reason.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}
