import {
  extractContentBlocksText,
  extractErrorMessage,
  hasFlag,
  isRecord,
  readEffortValue,
  truncateLogLine,
} from "./helpers";
import { executableStartupMethods } from "./process";
import type { CodingAgentAdapter } from "./types";

export const grokAdapter: CodingAgentAdapter<"grok"> = {
  id: "grok",
  supportsEffort: true,
  preservesRoleTokenEnv: false,
  ...executableStartupMethods("grok", "grok"),

  buildCommand(config, context) {
    const args = ["-p", context.prompt];
    if (
      !hasFlag(config.agentArgs, "--always-approve") &&
      !hasFlag(config.agentArgs, "--permission-mode")
    ) {
      args.push("--always-approve");
    }
    if (!hasFlag(config.agentArgs, "--output-format")) {
      args.push("--output-format", "stream-json");
    }
    if (config.model) {
      args.push("--model", config.model);
    }
    if (
      config.effort &&
      !hasFlag(config.agentArgs, "--reasoning-effort") &&
      !hasFlag(config.agentArgs, "--effort")
    ) {
      args.push("--reasoning-effort", config.effort);
    }
    args.push(...config.agentArgs);
    return {
      bin: config.agentBin ?? "grok",
      args,
    };
  },

  handleUsageEvent(event, _rawLine, sink) {
    const type = typeof event.type === "string" ? event.type : "";
    switch (type) {
      case "system": {
        if (event.subtype === "init") {
          sink.captureModel(event.model);
          sink.captureEffort(readEffortValue(event));
          if (isRecord(event.init)) {
            sink.captureModel(event.init.model);
            sink.captureEffort(readEffortValue(event.init));
          }
        }
        return { logLine: null };
      }
      case "user":
      case "thinking":
      case "tool_call": {
        return { logLine: null };
      }
      case "assistant": {
        sink.captureModel(event.model);
        sink.captureEffort(readEffortValue(event));
        sink.incrementTurns();
        if (isRecord(event.message)) {
          sink.captureModel(event.message.model);
          sink.captureEffort(readEffortValue(event.message));
          if (isRecord(event.message.usage)) {
            sink.applyTurnUsage(event.message.usage);
          }
          return { logLine: extractContentBlocksText(event.message.content) };
        }
        return { logLine: null };
      }
      case "retry": {
        return {
          logLine:
            extractErrorMessage(event.error) ??
            (typeof event.message === "string" ? truncateLogLine(event.message) : null),
        };
      }
      case "result": {
        sink.applyFinalSummary(event);
        return {
          logLine:
            (typeof event.result === "string" ? truncateLogLine(event.result) : null) ??
            extractErrorMessage(event.error) ??
            (typeof event.text === "string" ? truncateLogLine(event.text) : null),
        };
      }
      default: {
        sink.captureModel(event.model);
        sink.captureEffort(readEffortValue(event));
        return { logLine: null };
      }
    }
  },
};
