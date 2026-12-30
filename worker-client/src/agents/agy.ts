import {
  extractErrorMessage,
  extractGenericReadableText,
  hasFlag,
  isRecord,
  readCostUsd,
  readEffortValue,
  truncateLogLine,
} from "./helpers";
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
    if (typeof event.event === "string") {
      switch (event.event) {
        case "init": {
          sink.captureModel(event.model);
          sink.captureEffort(readEffortValue(event));
          if (isRecord(event.init)) {
            sink.captureModel(event.init.model);
            sink.captureEffort(readEffortValue(event.init));
          }
          return { logLine: null };
        }
        case "step_update": {
          const step = isRecord(event.step_update) ? event.step_update : null;
          sink.captureModel(event.model);
          sink.captureEffort(readEffortValue(event));
          if (step) {
            sink.captureModel(step.model);
            sink.captureEffort(readEffortValue(step));
          }
          const stepCost = (step ? readCostUsd(step) : null) ?? readCostUsd(event);
          if (step && step.state === "DONE" && isRecord(step.usage)) {
            if (sink.applyTurnUsage(step.usage)) {
              sink.incrementTurns();
            }
            sink.applyTurnCost(stepCost);
          } else if (step && step.state === "DONE") {
            sink.applyTurnCost(stepCost);
          }
          const logLine =
            step && typeof step.text_delta === "string" ? truncateLogLine(step.text_delta) : null;
          return { logLine };
        }
        case "result": {
          const resultPayload = isRecord(event.result) ? event.result : null;
          sink.captureModel(event.model);
          sink.captureEffort(readEffortValue(event));
          const cost = (resultPayload ? readCostUsd(resultPayload) : null) ?? readCostUsd(event);
          const summaryEvent: Record<string, unknown> = resultPayload
            ? {
                ...event,
                ...resultPayload,
                ...(cost !== null ? { total_cost_usd: cost } : {}),
              }
            : event;
          sink.applyFinalSummary(summaryEvent);
          let logLine =
            resultPayload && typeof resultPayload.response === "string"
              ? truncateLogLine(resultPayload.response)
              : null;
          if (logLine === null && resultPayload) {
            logLine = extractErrorMessage(resultPayload.error);
          }
          if (logLine === null) {
            logLine = extractGenericReadableText(event);
          }
          return { logLine };
        }
        default: {
          sink.captureModel(event.model);
          sink.captureEffort(readEffortValue(event));
          return { logLine: null };
        }
      }
    }

    const type = typeof event.type === "string" ? event.type : "";
    sink.captureModel(event.model);
    sink.captureEffort(readEffortValue(event));
    if (isRecord(event.message)) {
      sink.captureModel(event.message.model);
      sink.captureEffort(readEffortValue(event.message));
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
