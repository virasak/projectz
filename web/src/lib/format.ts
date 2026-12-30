export function formatTimestamp(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    return iso;
  }
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(ms);
}

/** Formats token counts using compact k/M suffixes for telemetry and ticket views. */
export function formatTokenCount(count: number): string {
  if (count === 0) {
    return "0";
  }
  if (count < 1000) {
    return String(count);
  }
  if (count < 1_000_000) {
    return `${(count / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  }
  return `${(count / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
}

/** Formats USD spend with 4 decimals for sub-cent non-zero amounts and 2 decimals otherwise. */
export function formatUsd(amount: number): string {
  return `$${amount.toFixed(amount > 0 && amount < 0.01 ? 4 : 2)}`;
}

/** Builds a full comma-separated token breakdown tooltip string. */
export function formatTokenBreakdownTitle(
  inputTokens: number,
  outputTokens: number,
  cachedTokens: number
): string {
  return `${inputTokens.toLocaleString()} in · ${outputTokens.toLocaleString()} out · ${cachedTokens.toLocaleString()} cached`;
}

/** Formats a compact runtime, optional model, and optional effort label. */
export function formatModelEffortLabel(
  runtime: string,
  model?: string | null,
  effort?: string | null
): string {
  const trimmedRuntime = runtime.trim();
  const trimmedModel = model?.trim() || null;
  const trimmedEffort = effort?.trim() || null;
  const base = trimmedModel ? `${trimmedRuntime} · ${trimmedModel}` : trimmedRuntime;
  return trimmedEffort ? `${base} (${trimmedEffort})` : base;
}

/** Returns unique formatted runtime/model/effort labels preserving first-seen order. */
export function collectDistinctModelEffortLabels(
  entries: readonly { runtime: string; model?: string | null; effort?: string | null }[]
): string[] {
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const entry of entries) {
    const label = formatModelEffortLabel(entry.runtime, entry.model, entry.effort);
    if (!seen.has(label)) {
      seen.add(label);
      labels.push(label);
    }
  }
  return labels;
}
