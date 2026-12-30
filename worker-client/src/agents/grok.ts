import {
  extractContentBlocksText,
  extractErrorMessage,
  hasFlag,
  isRecord,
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

// Values grok 1.0.122 accepts on `--reasoning-effort` / `--effort` for the default
// model ("use one of: xhigh, high, medium, low"). none, minimal, and max are
// rejected at flag parse before a session starts. No process is spawned to check effort.
export const GROK_EFFORT_LEVELS = ["low", "medium", "high", "xhigh"] as const;

const GROK_MODEL_BULLET = /^\s*[*+-]\s+(\S+)/;

export function parseGrokModelIds(stdout: string): string[] {
  const lines = stdout.split(/\r?\n/);
  const headerIndex = lines.findIndex((line) => line.trim() === "Available models:");
  const catalogLines = headerIndex >= 0 ? lines.slice(headerIndex + 1) : lines;
  const ids: string[] = [];
  for (const line of catalogLines) {
    const id = GROK_MODEL_BULLET.exec(line)?.[1];
    if (id) {
      ids.push(id);
    }
  }
  return ids;
}

export function grokEffortError(effort: string): string {
  return `Effort '${effort}' is not available for runtime 'grok'. Expected one of: ${GROK_EFFORT_LEVELS.join(", ")}.`;
}

function grokEffortWarning(effort: string | undefined): string | null {
  if (effort === undefined || effort.trim().length === 0) {
    return null;
  }
  return (GROK_EFFORT_LEVELS as readonly string[]).includes(effort)
    ? null
    : grokEffortError(effort);
}

function grokModelListError(reason: string): Error {
  return new Error(`Could not list models for runtime 'grok': ${reason}`);
}

function collectGrokInspectWarnings(
  config: AgentStartupConfig,
  lookup: AgentCommandLookup
): string[] {
  const bin = runtimeExecutable(config, "grok");
  const warnings = executableWarnings("grok", bin, lookup);
  const effortWarning = grokEffortWarning(config.effort);
  if (effortWarning) {
    warnings.push(effortWarning);
  }
  return warnings;
}

async function validateGrokStartup(
  config: AgentStartupConfig,
  access: AgentProcessAccess
): Promise<void> {
  const bin = runtimeExecutable(config, "grok");
  const missing = executableWarnings("grok", bin, access)[0];
  if (missing) {
    throw new Error(missing);
  }
  const effortWarning = grokEffortWarning(config.effort);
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
    throw grokModelListError(describeExecFailure(error));
  }

  const ids = parseGrokModelIds(stdout);
  if (ids.length === 0) {
    throw grokModelListError("catalog returned no model ids");
  }
  if (!ids.includes(config.model)) {
    throw new Error(
      `Model '${config.model}' is not available for runtime 'grok'. Run '${redactExecutableToken(bin)} models' to list available models.`
    );
  }
}

export const grokAdapter: CodingAgentAdapter<"grok"> = {
  id: "grok",
  supportsEffort: true,
  preservesRoleTokenEnv: false,
  spawnProcess: spawnCliAgentProcess,

  collectInspectWarnings(config, lookup) {
    return collectGrokInspectWarnings(config, lookup);
  },

  async validateStartup(config, access) {
    await validateGrokStartup(config, access);
  },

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
