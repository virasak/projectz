const CLOSING_FENCE_RE = /<\/\s*untrusted_github_data\s*>/gi;

/** Escapes closing fence tags inside raw external text and wraps it in untrusted delimiters. */
export function fenceUntrustedGitHubText(raw: string): string {
  const escaped = raw.replace(CLOSING_FENCE_RE, "&lt;/untrusted_github_data&gt;");
  return `<untrusted_github_data>\n${escaped}\n</untrusted_github_data>`;
}

/** Truncates text to fit within `maxChars` while preserving a clear truncation indicator. */
export function truncateToTokenBudget(text: string, maxChars: number): string {
  if (maxChars <= 0) {
    return "";
  }
  if (text.length <= maxChars) {
    return text;
  }
  const marker = "\n...[truncated]";
  if (maxChars <= marker.length) {
    return text.slice(0, maxChars);
  }
  return `${text.slice(0, maxChars - marker.length)}${marker}`;
}
