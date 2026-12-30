import {
  extractContentBlocksText,
  hasFlag,
  isRecord,
  readEffortValue,
  truncateLogLine,
} from "./helpers";
import { executableStartupMethods, spawnCliAgentProcess } from "./process";
import type { CodingAgentAdapter } from "./types";

export const claudeAdapter: CodingAgentAdapter<"claude"> = {
  id: "claude",
  supportsEffort: false,
  preservesRoleTokenEnv: false,
  spawnProcess: spawnCliAgentProcess,
  ...executableStartupMethods("claude", "claude"),

  buildCommand(config, context) {
    const args = ["-p", context.prompt, "--dangerously-skip-permissions"];
    if (!hasFlag(config.agentArgs, "--output-format")) {
      args.push("--output-format", "stream-json");
    }
    if (!hasFlag(config.agentArgs, "--verbose")) {
      args.push("--verbose");
    }
    if (config.model) {
      args.push("--model", config.model);
    }
    args.push(...config.agentArgs);
    return {
      bin: config.agentBin ?? "claude",
      args,
    };
  },

  handleUsageEvent(event, _rawLine, sink) {
    const type = typeof event.type === "string" ? event.type : "";
    if (type === "system") {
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

    if (type === "assistant") {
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

    if (type === "result") {
      sink.applyFinalSummary(event);
      const logLine = typeof event.result === "string" ? truncateLogLine(event.result) : null;
      return { logLine };
    }

    return { logLine: null };
  },
};
