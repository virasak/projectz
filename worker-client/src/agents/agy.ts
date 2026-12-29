import { extractGenericReadableText, hasFlag, isRecord, readCostUsd } from "./helpers";
import type { CodingAgentAdapter } from "./types";

const AGY_TERMINAL_TYPES = new Set(["result", "done", "session_complete", "final"]);
const AGY_TURN_TYPES = new Set(["turn.completed", "turn_complete", "step_finish", "usage"]);

export const agyAdapter: CodingAgentAdapter<"agy"> = {
  id: "agy",
  supportsEffort: true,
  preservesRoleTokenEnv: false,

  buildCommand(config, context) {
    const args = ["-p", context.prompt, "--dangerously-skip-permissions", "--mode", "auto"];
    if (!hasFlag(config.agentArgs, "--output-format")) {
      args.push("--output-format", "stream-json");
    }
    if (config.model) {
      args.push("--model", config.model);
    }
    if (config.effort) {
      args.push("--effort", config.effort);
    }
    args.push(...config.agentArgs);
    return {
      bin: config.agentBin ?? "agy",
      args,
    };
  },

  handleUsageEvent(event, _rawLine, sink) {
    const type = typeof event.type === "string" ? event.type : "";
    sink.captureModel(event.model);
    if (isRecord(event.message)) {
      sink.captureModel(event.message.model);
    }

    if (AGY_TERMINAL_TYPES.has(type)) {
      sink.applyFinalSummary(event);
      return { logLine: extractGenericReadableText(event) };
    }

    const hasUsageObj = isRecord(event.usage);
    const hasMessageUsage = isRecord(event.message) && isRecord(event.message.usage);
    const isTurnType = AGY_TURN_TYPES.has(type);

    if (isTurnType || hasUsageObj || hasMessageUsage) {
      sink.incrementTurns();
      if (hasUsageObj && isRecord(event.usage)) {
        sink.applyTurnUsage(event.usage);
      } else if (hasMessageUsage && isRecord(event.message) && isRecord(event.message.usage)) {
        sink.applyTurnUsage(event.message.usage);
      }
      sink.applyTurnCost(readCostUsd(event));
    } else {
      sink.applyTurnCost(readCostUsd(event));
    }

    return { logLine: extractGenericReadableText(event) };
  },
};
