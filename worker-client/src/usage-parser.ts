import { type UsageReportInput, UsageReportInputSchema } from "../../src/domain/schemas";
import type { WorkerAgentRuntime } from "../../src/domain/worker-protocol";

const MAX_MODEL_LENGTH = 120;
const MAX_REVIEW_FOCUS_LENGTH = 60;
const MAX_LOG_LINE_LENGTH = 2_000;
const MAX_TURNS = 1_000_000;
const MAX_TOKENS = 1_000_000_000;
const MAX_COST_USD = 100_000;

const AGY_TERMINAL_TYPES = new Set(["result", "done", "session_complete", "final"]);
const AGY_TURN_TYPES = new Set(["turn.completed", "turn_complete", "step_finish", "usage"]);

export interface ParsedLineResult {
  logLine: string | null;
}

export interface UsageStreamParser {
  handleLine(line: string): ParsedLineResult;
  finalize(): UsageReportInput;
}

interface UsageCounters {
  turns: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
  hasCost: boolean;
}

interface FinalSummary {
  hasTurns: boolean;
  turns: number;
  hasUsage: boolean;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  hasCost: boolean;
  costUsd: number;
}

interface ExtractedTokens {
  hasAny: boolean;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonNegativeFinite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function asNonNegativeInt(value: unknown): number | null {
  const num = asNonNegativeFinite(value);
  return num === null ? null : Math.trunc(num);
}

function firstNonNegativeFinite(obj: Record<string, unknown>, keys: readonly string[]): number | null {
  for (const key of keys) {
    const val = asNonNegativeFinite(obj[key]);
    if (val !== null) {
      return val;
    }
  }
  return null;
}

function firstNonNegativeInt(obj: Record<string, unknown>, keys: readonly string[]): number | null {
  for (const key of keys) {
    const val = asNonNegativeInt(obj[key]);
    if (val !== null) {
      return val;
    }
  }
  return null;
}

function roundMicroUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function clampInt(value: number, max: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.min(Math.trunc(value), max);
}

function clampCost(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.min(roundMicroUsd(value), MAX_COST_USD);
}

function normalizeModel(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  return trimmed.slice(0, MAX_MODEL_LENGTH);
}

function normalizeReviewFocus(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  return trimmed.slice(0, MAX_REVIEW_FOCUS_LENGTH);
}

function truncateLogLine(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.length <= MAX_LOG_LINE_LENGTH) {
    return trimmed;
  }
  return `${trimmed.slice(0, MAX_LOG_LINE_LENGTH - 3)}...`;
}

function readCostUsd(obj: Record<string, unknown>): number | null {
  return firstNonNegativeFinite(obj, [
    "total_cost_usd",
    "cost_usd",
    "totalCostUsd",
    "costUsd",
  ]);
}

function readUsageTokens(obj: Record<string, unknown>): ExtractedTokens {
  const input = firstNonNegativeInt(obj, ["input_tokens", "inputTokens", "prompt_tokens"]);
  const output = firstNonNegativeInt(obj, ["output_tokens", "outputTokens", "completion_tokens"]);
  const cached = firstNonNegativeInt(obj, [
    "cached_tokens",
    "cachedTokens",
    "cached_input_tokens",
    "cache_read_input_tokens",
    "cachedContentTokenCount",
  ]);
  return {
    hasAny: input !== null || output !== null || cached !== null,
    inputTokens: input ?? 0,
    outputTokens: output ?? 0,
    cachedTokens: cached ?? 0,
  };
}

function firstRecordKey(value: unknown): string | null {
  if (!isRecord(value)) {
    return null;
  }
  for (const key of Object.keys(value)) {
    const normalized = normalizeModel(key);
    if (normalized !== null) {
      return normalized;
    }
  }
  return null;
}

function extractContentBlocksText(content: unknown): string | null {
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

function extractErrorMessage(value: unknown): string | null {
  if (typeof value === "string") {
    return truncateLogLine(value);
  }
  if (isRecord(value) && typeof value.message === "string") {
    return truncateLogLine(value.message);
  }
  return null;
}

function extractGenericReadableText(event: Record<string, unknown>): string | null {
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

function extractCodexItemText(item: Record<string, unknown>): string | null {
  if (typeof item.text === "string") {
    const text = truncateLogLine(item.text);
    if (text !== null) {
      return text;
    }
  }
  if (typeof item.command === "string") {
    const text = truncateLogLine(item.command);
    if (text !== null) {
      return text;
    }
  }
  const errorText = extractErrorMessage(item.error);
  if (errorText !== null) {
    return errorText;
  }
  if (typeof item.message === "string") {
    const text = truncateLogLine(item.message);
    if (text !== null) {
      return text;
    }
  }
  return extractContentBlocksText(item.content);
}

export function createUsageStreamParser(options: {
  runId: string;
  runtime: WorkerAgentRuntime;
  model?: string | null;
  reviewFocus?: string | null;
}): UsageStreamParser {
  let model = normalizeModel(options.model);
  const reviewFocus = normalizeReviewFocus(options.reviewFocus);

  const turnTotals: UsageCounters = {
    turns: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    costUsd: 0,
    hasCost: false,
  };

  const finalSummary: FinalSummary = {
    hasTurns: false,
    turns: 0,
    hasUsage: false,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    hasCost: false,
    costUsd: 0,
  };

  function captureModel(value: unknown, onlyIfUnset = false): void {
    if (onlyIfUnset && model !== null) {
      return;
    }
    const normalized = normalizeModel(value);
    if (normalized !== null) {
      model = normalized;
    }
  }

  function applyTurnUsage(usageObj: Record<string, unknown>): boolean {
    const tokens = readUsageTokens(usageObj);
    if (tokens.hasAny) {
      turnTotals.inputTokens += tokens.inputTokens;
      turnTotals.outputTokens += tokens.outputTokens;
      turnTotals.cachedTokens += tokens.cachedTokens;
    }
    return tokens.hasAny;
  }

  function applyTurnCost(cost: number | null): void {
    if (cost !== null) {
      turnTotals.costUsd += cost;
      turnTotals.hasCost = true;
    }
  }

  function applyFinalSummary(event: Record<string, unknown>): void {
    const turns = firstNonNegativeInt(event, ["num_turns", "turns"]);
    if (turns !== null) {
      finalSummary.hasTurns = true;
      finalSummary.turns = turns;
    }

    const cost = readCostUsd(event);
    if (cost !== null) {
      finalSummary.hasCost = true;
      finalSummary.costUsd = cost;
    }

    if (isRecord(event.usage)) {
      const tokens = readUsageTokens(event.usage);
      if (tokens.hasAny) {
        finalSummary.hasUsage = true;
        finalSummary.inputTokens = tokens.inputTokens;
        finalSummary.outputTokens = tokens.outputTokens;
        finalSummary.cachedTokens = tokens.cachedTokens;
      }
    }

    captureModel(event.model);
    if (isRecord(event.message)) {
      captureModel(event.message.model);
    }
    if (model === null) {
      const fallbackModel = firstRecordKey(event.modelUsage);
      if (fallbackModel !== null) {
        model = fallbackModel;
      }
    }
  }

  function handleClaudeEvent(event: Record<string, unknown>): ParsedLineResult {
    const type = typeof event.type === "string" ? event.type : "";
    if (type === "system") {
      if (event.subtype === "init") {
        captureModel(event.model);
      }
      return { logLine: null };
    }

    if (type === "assistant") {
      captureModel(event.model);
      turnTotals.turns += 1;
      if (isRecord(event.message)) {
        captureModel(event.message.model);
        if (isRecord(event.message.usage)) {
          applyTurnUsage(event.message.usage);
        }
        return { logLine: extractContentBlocksText(event.message.content) };
      }
      return { logLine: null };
    }

    if (type === "result") {
      applyFinalSummary(event);
      const logLine = typeof event.result === "string" ? truncateLogLine(event.result) : null;
      return { logLine };
    }

    return { logLine: null };
  }

  function handleCodexEvent(event: Record<string, unknown>): ParsedLineResult {
    const type = typeof event.type === "string" ? event.type : "";
    captureModel(event.model);

    if (type === "thread.started") {
      return { logLine: null };
    }

    if (type === "turn.completed") {
      turnTotals.turns += 1;
      if (isRecord(event.usage)) {
        applyTurnUsage(event.usage);
      }
      applyTurnCost(readCostUsd(event));
      return { logLine: null };
    }

    if (type === "item.completed" || type === "item.message") {
      if (isRecord(event.item)) {
        return { logLine: extractCodexItemText(event.item) };
      }
      return { logLine: extractGenericReadableText(event) };
    }

    const errorText = extractErrorMessage(event.error);
    if (errorText !== null) {
      return { logLine: errorText };
    }
    return { logLine: null };
  }

  function handleAgyEvent(event: Record<string, unknown>): ParsedLineResult {
    const type = typeof event.type === "string" ? event.type : "";
    captureModel(event.model);
    if (isRecord(event.message)) {
      captureModel(event.message.model);
    }

    if (AGY_TERMINAL_TYPES.has(type)) {
      applyFinalSummary(event);
      return { logLine: extractGenericReadableText(event) };
    }

    const hasUsageObj = isRecord(event.usage);
    const hasMessageUsage = isRecord(event.message) && isRecord(event.message.usage);
    const isTurnType = AGY_TURN_TYPES.has(type);

    if (isTurnType || hasUsageObj || hasMessageUsage) {
      turnTotals.turns += 1;
      if (hasUsageObj && isRecord(event.usage)) {
        applyTurnUsage(event.usage);
      } else if (hasMessageUsage && isRecord(event.message) && isRecord(event.message.usage)) {
        applyTurnUsage(event.message.usage);
      }
      applyTurnCost(readCostUsd(event));
    } else {
      applyTurnCost(readCostUsd(event));
    }

    return { logLine: extractGenericReadableText(event) };
  }

  function handleCustomEvent(event: Record<string, unknown>, rawLine: string): ParsedLineResult {
    const hasUsage = isRecord(event.usage);
    const cost = readCostUsd(event);
    const hasTurns =
      firstNonNegativeInt(event, ["num_turns", "turns"]) !== null;

    if (hasUsage || cost !== null || hasTurns) {
      applyFinalSummary(event);
      const readable = extractGenericReadableText(event);
      return { logLine: readable ?? rawLine };
    }

    captureModel(event.model);
    return { logLine: rawLine };
  }

  return {
    handleLine(line: string): ParsedLineResult {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) {
        return { logLine: line };
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return { logLine: line };
      }

      if (!isRecord(parsed)) {
        return { logLine: line };
      }

      switch (options.runtime) {
        case "claude":
          return handleClaudeEvent(parsed);
        case "codex":
          return handleCodexEvent(parsed);
        case "agy":
          return handleAgyEvent(parsed);
        case "custom":
          return handleCustomEvent(parsed, line);
        default: {
          const _exhaustive: never = options.runtime;
          return _exhaustive;
        }
      }
    },

    finalize(): UsageReportInput {
      const turnsDelta = clampInt(finalSummary.hasTurns ? finalSummary.turns : turnTotals.turns, MAX_TURNS);
      const inputTokens = clampInt(
        finalSummary.hasUsage ? finalSummary.inputTokens : turnTotals.inputTokens,
        MAX_TOKENS
      );
      const outputTokens = clampInt(
        finalSummary.hasUsage ? finalSummary.outputTokens : turnTotals.outputTokens,
        MAX_TOKENS
      );
      const cachedTokens = clampInt(
        finalSummary.hasUsage ? finalSummary.cachedTokens : turnTotals.cachedTokens,
        MAX_TOKENS
      );

      const hasCost = finalSummary.hasCost || turnTotals.hasCost;
      const rawCost = finalSummary.hasCost ? finalSummary.costUsd : turnTotals.costUsd;
      const costUsdDelta = hasCost ? clampCost(rawCost) : 0;

      return UsageReportInputSchema.parse({
        runId: options.runId,
        runtime: options.runtime,
        model,
        turnsDelta,
        inputTokens,
        outputTokens,
        cachedTokens,
        costUsdDelta,
        costSource: hasCost ? "reported" : "unpriced",
        reviewFocus,
      });
    },
  };
}
