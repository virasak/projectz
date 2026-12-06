export const PR_COMMENT_MARKER = "<!-- agent-pm-tracking -->";
export const MAX_PR_COMMENT_CHARS = 59_999;

const TRUNCATION_NOTICE = "\n\n...[truncated: comment exceeded 60000 character limit]";

/** Prepends the tracking marker if absent and truncates comments under 60,000 characters. */
export function formatPrCommentBody(rawBody: string): string {
  const bodyWithMarker = rawBody.includes(PR_COMMENT_MARKER)
    ? rawBody
    : `${PR_COMMENT_MARKER}\n${rawBody}`;

  if (bodyWithMarker.length <= MAX_PR_COMMENT_CHARS) {
    return bodyWithMarker;
  }

  const maxPrefixLength = MAX_PR_COMMENT_CHARS - TRUNCATION_NOTICE.length;
  return `${bodyWithMarker.slice(0, maxPrefixLength)}${TRUNCATION_NOTICE}`;
}

/** Returns true when a PR/MR comment body contains the agent-pm tracking marker. */
export function isTrackingCommentBody(body: string): boolean {
  return body.includes(PR_COMMENT_MARKER);
}
