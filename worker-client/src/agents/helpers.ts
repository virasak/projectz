import type { CodingAgentAdapter, CodingAgentCommandConfig } from "./types";

const MAX_LOG_LINE_LENGTH = 2_000;
const EFFORT_KEYS = ["effort", "reasoning_effort", "reasoningEffort", "thinking_effort"] as const;

export interface ExtractedTokens {
  hasAny: boolean;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
}

export function hasFlag(args: readonly string[], flag: string): boolean {
  const prefix = `${flag}=`;
  return args.some((arg) => arg === flag || arg.startsWith(prefix));
}

function normalizeOptionalString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function extractFlagValue(args: readonly string[], flags: readonly string[]): string | null {
  const flagSet = new Set(flags);
  let lastValue: string | null = null;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) {
      continue;
    }
    if (flagSet.has(arg)) {
      const next = args[i + 1];
      if (typeof next === "string") {
        const trimmed = next.trim();
        if (trimmed.length > 0) {
          lastValue = trimmed;
        }
        i += 1;
      }
      continue;
    }
    const eqIndex = arg.indexOf("=");
    if (eqIndex > 0) {
      const name = arg.slice(0, eqIndex);
      if (flagSet.has(name)) {
        const trimmed = arg.slice(eqIndex + 1).trim();
        if (trimmed.length > 0) {
          lastValue = trimmed;
        }
      }
    }
  }
  return lastValue;
}

export function resolveEffectiveModelAndEffort(
  config: Pick<CodingAgentCommandConfig, "agentArgs" | "model" | "effort">,
  adapter: Pick<CodingAgentAdapter, "supportsEffort">
): { model: string | null; effort: string | null } {
  const model =
    extractFlagValue(config.agentArgs, ["--model", "-m"]) ?? normalizeOptionalString(config.model);
  const effort =
    extractFlagValue(config.agentArgs, ["--effort", "--reasoning-effort"]) ??
    (adapter.supportsEffort ? normalizeOptionalString(config.effort) : null);
  return { model, effort };
}

export function readEffortValue(obj: Record<string, unknown>): string | null {
  for (const key of EFFORT_KEYS) {
    const normalized = normalizeOptionalString(obj[key]);
    if (normalized !== null) {
      return normalized;
    }
  }
  return null;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asNonNegativeFinite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export function asNonNegativeInt(value: unknown): number | null {
  const num = asNonNegativeFinite(value);
  return num === null ? null : Math.trunc(num);
}

export function firstNonNegativeFinite(
  obj: Record<string, unknown>,
  keys: readonly string[]
): number | null {
  for (const key of keys) {
    const val = asNonNegativeFinite(obj[key]);
    if (val !== null) {
      return val;
    }
  }
  return null;
}

export function firstNonNegativeInt(
  obj: Record<string, unknown>,
  keys: readonly string[]
): number | null {
  for (const key of keys) {
    const val = asNonNegativeInt(obj[key]);
    if (val !== null) {
      return val;
    }
  }
  return null;
}

export function truncateLogLine(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.length <= MAX_LOG_LINE_LENGTH) {
    return trimmed;
  }
  return `${trimmed.slice(0, MAX_LOG_LINE_LENGTH - 3)}...`;
}

export function readCostUsd(obj: Record<string, unknown>): number | null {
  return firstNonNegativeFinite(obj, ["total_cost_usd", "cost_usd", "totalCostUsd", "costUsd"]);
}

export function readUsageTokens(obj: Record<string, unknown>): ExtractedTokens {
  const input = firstNonNegativeInt(obj, ["input_tokens", "inputTokens", "prompt_tokens"]);
  const output = firstNonNegativeInt(obj, ["output_tokens", "outputTokens", "completion_tokens"]);
  const cached = firstNonNegativeInt(obj, [
    "cached_tokens",
    "cachedTokens",
    "cached_input_tokens",
    "cache_read_input_tokens",
    "cacheReadInputTokens",
    "cache_read_tokens",
    "cacheReadTokens",
    "cachedContentTokenCount",
  ]);
  return {
    hasAny: input !== null || output !== null || cached !== null,
    inputTokens: input ?? 0,
    outputTokens: output ?? 0,
    cachedTokens: cached ?? 0,
  };
}

export function extractContentBlocksText(content: unknown): string | null {
  if (typeof content === "string") {
    return truncateLogLine(content);
  }
  if (!Array.isArray(content)) {
    return null;
  }
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block)) {
      continue;
    }
    if (block.type === "text" && typeof block.text === "string" && block.text.trim().length > 0) {
      parts.push(block.text.trim());
    }
  }
  if (parts.length === 0) {
    return null;
  }
  return truncateLogLine(parts.join("\n"));
}

export function extractErrorMessage(value: unknown): string | null {
  if (typeof value === "string") {
    return truncateLogLine(value);
  }
  if (isRecord(value) && typeof value.message === "string") {
    return truncateLogLine(value.message);
  }
  return null;
}

export function extractGenericReadableText(event: Record<string, unknown>): string | null {
  if (typeof event.result === "string") {
    const text = truncateLogLine(event.result);
    if (text !== null) {
      return text;
    }
  }
  if (typeof event.text === "string") {
    const text = truncateLogLine(event.text);
    if (text !== null) {
      return text;
    }
  }
  if (typeof event.delta === "string") {
    const text = truncateLogLine(event.delta);
    if (text !== null) {
      return text;
    }
  }
  if (isRecord(event.message)) {
    if (typeof event.message.text === "string") {
      const text = truncateLogLine(event.message.text);
      if (text !== null) {
        return text;
      }
    }
    const contentText = extractContentBlocksText(event.message.content);
    if (contentText !== null) {
      return contentText;
    }
  }
  const errorText = extractErrorMessage(event.error);
  if (errorText !== null) {
    return errorText;
  }
  return null;
}
