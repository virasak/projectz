/** Newest-first `detail.events` (`seq DESC`). Returns the latest runtime blocker reason. */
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
      continue;
    }
    const reason = event.payload.reason;
    if (typeof reason === "string" && reason.trim().length > 0) {
      return reason.trim();
    }
  }
  return null;
}
