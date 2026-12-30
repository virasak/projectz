import { type UsageReportInput, UsageReportInputSchema } from "../../src/domain/schemas";
import type { WorkerAgentRuntime } from "../../src/domain/worker-protocol";
import {
  firstNonNegativeInt,
  isRecord,
  readCostUsd,
  readEffortValue,
  readUsageTokens,
} from "./agents/helpers";
import { getCodingAgentAdapter } from "./agents/registry";
import type { ParsedLineResult, UsageEventSink } from "./agents/types";

export type { ParsedLineResult };

const MAX_MODEL_LENGTH = 120;
const MAX_EFFORT_LENGTH = 60;
const MAX_REVIEW_FOCUS_LENGTH = 60;
const MAX_TURNS = 1_000_000;
const MAX_TOKENS = 1_000_000_000;
const MAX_COST_USD = 100_000;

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

function normalizeEffort(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  return trimmed.slice(0, MAX_EFFORT_LENGTH);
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

export function createUsageStreamParser(options: {
  runId: string;
  runtime: WorkerAgentRuntime;
  model?: string | null;
  effort?: string | null;
  reviewFocus?: string | null;
}): UsageStreamParser {
  const adapter = getCodingAgentAdapter(options.runtime);
  let model = normalizeModel(options.model);
  let effort = normalizeEffort(options.effort);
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

  function captureEffort(value: unknown, onlyIfUnset = false): void {
    if (onlyIfUnset && effort !== null) {
      return;
    }
    const normalized = normalizeEffort(value);
    if (normalized !== null) {
      effort = normalized;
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

    let appliedEventUsage = false;
    if (isRecord(event.usage)) {
      const tokens = readUsageTokens(event.usage);
      if (tokens.hasAny) {
        appliedEventUsage = true;
        finalSummary.hasUsage = true;
        finalSummary.inputTokens = tokens.inputTokens;
        finalSummary.outputTokens = tokens.outputTokens;
        finalSummary.cachedTokens = tokens.cachedTokens;
      }
    }

    if (!appliedEventUsage && isRecord(event.modelUsage)) {
      let hasAny = false;
      let inputTokens = 0;
      let outputTokens = 0;
      let cachedTokens = 0;
      for (const entry of Object.values(event.modelUsage)) {
        if (!isRecord(entry)) {
          continue;
        }
        const tokens = readUsageTokens(entry);
        if (tokens.hasAny) {
          hasAny = true;
          inputTokens += tokens.inputTokens;
          outputTokens += tokens.outputTokens;
          cachedTokens += tokens.cachedTokens;
        }
      }
      if (hasAny) {
        finalSummary.hasUsage = true;
        finalSummary.inputTokens = inputTokens;
        finalSummary.outputTokens = outputTokens;
        finalSummary.cachedTokens = cachedTokens;
      }
    }

    captureModel(event.model);
    captureEffort(readEffortValue(event));
    if (isRecord(event.init)) {
      captureModel(event.init.model);
      captureEffort(readEffortValue(event.init));
    }
    if (isRecord(event.message)) {
      captureModel(event.message.model);
      captureEffort(readEffortValue(event.message));
    }
    if (isRecord(event.result)) {
      captureModel(event.result.model);
      captureEffort(readEffortValue(event.result));
    }
    if (model === null) {
      const fallbackModel = firstRecordKey(event.modelUsage);
      if (fallbackModel !== null) {
        model = fallbackModel;
      }
    }
  }

  const sink: UsageEventSink = {
    captureModel,
    captureEffort,
    incrementTurns(delta = 1): void {
      turnTotals.turns += delta;
    },
    applyTurnUsage,
    applyTurnCost,
    applyFinalSummary,
  };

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

      return adapter.handleUsageEvent(parsed, line, sink);
    },

    finalize(): UsageReportInput {
      const turnsDelta = clampInt(
        finalSummary.hasTurns ? finalSummary.turns : turnTotals.turns,
        MAX_TURNS
      );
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
        effort,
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
