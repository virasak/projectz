import {
  extractContentBlocksText,
  extractErrorMessage,
  extractGenericReadableText,
  hasFlag,
  isRecord,
  readCostUsd,
  readEffortValue,
  truncateLogLine,
} from "./helpers";
import { executableStartupMethods, spawnCliAgentProcess } from "./process";
import type { CodingAgentAdapter } from "./types";

const CODEX_HEADLESS_OVERRIDE_FLAGS = [
  "--full-auto",
  "--dangerously-bypass-approvals-and-sandbox",
  "--sandbox",
  "-s",
] as const;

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

export const codexAdapter: CodingAgentAdapter<"codex"> = {
  id: "codex",
  supportsEffort: false,
  preservesRoleTokenEnv: true,
  spawnProcess: spawnCliAgentProcess,
  ...executableStartupMethods("codex", "codex"),

  buildCommand(config, context) {
    const args = ["exec", context.prompt];
    if (!CODEX_HEADLESS_OVERRIDE_FLAGS.some((flag) => hasFlag(config.agentArgs, flag))) {
      args.push("--full-auto");
    }
    if (!hasFlag(config.agentArgs, "--json")) {
      args.push("--json");
    }
    if (config.model) {
      args.push("-m", config.model);
    }
    args.push(...config.agentArgs);
    return {
      bin: config.agentBin ?? "codex",
      args,
    };
  },

  handleUsageEvent(event, _rawLine, sink) {
    const type = typeof event.type === "string" ? event.type : "";
    sink.captureModel(event.model);
    sink.captureEffort(readEffortValue(event));
    if (isRecord(event.message)) {
      sink.captureModel(event.message.model);
      sink.captureEffort(readEffortValue(event.message));
    }

    if (type === "thread.started") {
      return { logLine: null };
    }

    if (type === "turn.completed") {
      sink.incrementTurns();
      if (isRecord(event.usage)) {
        sink.applyTurnUsage(event.usage);
      }
      sink.applyTurnCost(readCostUsd(event));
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
  },
};
