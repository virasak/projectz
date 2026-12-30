import {
  extractErrorMessage,
  extractGenericReadableText,
  hasFlag,
  isRecord,
  readCostUsd,
  readEffortValue,
  truncateLogLine,
} from "./helpers";
import {
  MODEL_CATALOG_PROBE_TIMEOUT_MS,
  describeExecFailure,
  executableWarnings,
  redactExecutableToken,
  runtimeExecutable,
  spawnCliAgentProcess,
} from "./process";
import type {
  AgentCommandLookup,
  AgentProcessAccess,
  AgentStartupConfig,
  CodingAgentAdapter,
} from "./types";

const AGY_TERMINAL_TYPES = new Set(["result", "done", "session_complete", "final"]);
const AGY_TURN_TYPES = new Set(["turn.completed", "turn_complete", "step_finish", "usage"]);

export const AGY_EFFORT_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"] as const;

export function parseAgyModelIds(stdout: string): string[] {
  const ids: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const id = trimmed.split(/\s+/)[0];
    if (id) {
      ids.push(id);
    }
  }
  return ids;
}

export function agyEffortError(effort: string): string {
  return `Effort '${effort}' is not available for runtime 'agy'. Expected one of: ${AGY_EFFORT_LEVELS.join(", ")}.`;
}

function agyEffortWarning(effort: string | undefined): string | null {
  if (effort === undefined || effort.trim().length === 0) {
    return null;
  }
  return (AGY_EFFORT_LEVELS as readonly string[]).includes(effort) ? null : agyEffortError(effort);
}

function agyModelListError(reason: string): Error {
  return new Error(`Could not list models for runtime 'agy': ${reason}`);
}

function collectAgyInspectWarnings(
  config: AgentStartupConfig,
  lookup: AgentCommandLookup
): string[] {
  const bin = runtimeExecutable(config, "agy");
  const warnings = executableWarnings("agy", bin, lookup);
  const effortWarning = agyEffortWarning(config.effort);
  if (effortWarning) {
    warnings.push(effortWarning);
  }
  return warnings;
}

async function validateAgyStartup(
  config: AgentStartupConfig,
  access: AgentProcessAccess
): Promise<void> {
  const bin = runtimeExecutable(config, "agy");
  const missing = executableWarnings("agy", bin, access)[0];
  if (missing) {
    throw new Error(missing);
  }
  const effortWarning = agyEffortWarning(config.effort);
  if (effortWarning) {
    throw new Error(effortWarning);
  }
  if (config.model === undefined || config.model.trim().length === 0) {
    return;
  }

  let stdout: string;
  try {
    const result = await access.execFile(bin, ["models"], {
      timeout: MODEL_CATALOG_PROBE_TIMEOUT_MS,
    });
    stdout = result.stdout;
  } catch (error) {
    throw agyModelListError(describeExecFailure(error));
  }

  const ids = parseAgyModelIds(stdout);
  if (ids.length === 0) {
    throw agyModelListError("catalog returned no model ids");
  }
  if (!ids.includes(config.model)) {
    throw new Error(
      `Model '${config.model}' is not available for runtime 'agy'. Run '${redactExecutableToken(bin)} models' to list available models.`
    );
  }
}

export const agyAdapter: CodingAgentAdapter<"agy"> = {
  id: "agy",
  supportsEffort: true,
  preservesRoleTokenEnv: false,
  spawnProcess: spawnCliAgentProcess,

  collectInspectWarnings(config, lookup) {
    return collectAgyInspectWarnings(config, lookup);
  },

  async validateStartup(config, access) {
    await validateAgyStartup(config, access);
  },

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
