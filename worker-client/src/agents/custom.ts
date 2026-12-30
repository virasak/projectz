import {
  extractGenericReadableText,
  firstNonNegativeInt,
  isRecord,
  readCostUsd,
  readEffortValue,
} from "./helpers";
import { executableWarnings, spawnCliAgentProcess } from "./process";
import type {
  AgentCommandLookup,
  AgentProcessAccess,
  AgentStartupConfig,
  CodingAgentAdapter,
  SpawnCommandContext,
} from "./types";

const CUSTOM_TERMINAL_TYPES = new Set(["result", "done", "session_complete", "final"]);
const PLACEHOLDER_REGEX =
  /\{(prompt|workItemId|itemKey|projectId|projectKey|branch|repoDir|mcpServer|model|fencingToken|reviewedSha|baseSha|frozenDefaultSha|reviewFocus)\}/g;

export function tokenizeCommandTemplate(template: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;
  let escaping = false;

  for (let i = 0; i < template.length; i += 1) {
    const ch = template[i];
    if (ch === undefined) {
      continue;
    }

    if (escaping) {
      current += ch;
      inToken = true;
      escaping = false;
      continue;
    }

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      inToken = true;
      continue;
    }

    if (quote === '"') {
      if (ch === "\\") {
        escaping = true;
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      inToken = true;
      continue;
    }

    if (ch === "\\") {
      escaping = true;
      inToken = true;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (escaping) {
    throw new Error("Trailing escape backslash in custom command template");
  }
  if (quote !== null) {
    throw new Error("Unterminated quote in custom command template");
  }
  if (inToken) {
    tokens.push(current);
  }
  if (tokens.length === 0) {
    throw new Error("Custom command template cannot be empty");
  }

  return tokens;
}

function substituteCommandPlaceholders(token: string, context: SpawnCommandContext): string {
  return token.replace(PLACEHOLDER_REGEX, (_full, key: string) => {
    switch (key) {
      case "prompt":
        return context.prompt;
      case "workItemId":
        return context.workItemId;
      case "itemKey":
        return context.itemKey;
      case "projectId":
        return context.projectId;
      case "projectKey":
        return context.projectKey;
      case "branch":
        return context.branch;
      case "repoDir":
        return context.repoDir;
      case "mcpServer":
        return context.mcpServer ?? "";
      case "model":
        return context.model ?? "";
      case "fencingToken":
        return context.fencingToken !== null ? String(context.fencingToken) : "";
      case "reviewedSha":
        return context.reviewedSha ?? "";
      case "baseSha":
        return context.baseSha ?? "";
      case "frozenDefaultSha":
        return context.frozenDefaultSha ?? "";
      case "reviewFocus":
        return context.reviewFocus ?? "";
      default:
        return "";
    }
  });
}

function customExecutableToken(customCmd: string): string {
  const tokens = tokenizeCommandTemplate(customCmd);
  const bin = tokens[0];
  if (!bin) {
    throw new Error("Custom command template must include an executable");
  }
  return bin;
}

function customExecutableWarnings(
  config: AgentStartupConfig,
  lookup: AgentCommandLookup
): string[] {
  if (!config.customCmd) {
    return [];
  }
  try {
    const bin = customExecutableToken(config.customCmd);
    return executableWarnings("custom", bin, lookup);
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
}

export const customAdapter: CodingAgentAdapter<"custom"> = {
  id: "custom",
  supportsEffort: false,
  preservesRoleTokenEnv: false,
  spawnProcess: spawnCliAgentProcess,
  dryRunPlaceholderBin: "<custom-cmd-not-set>",
  validateConfig: (config) =>
    config.customCmd ? null : "--custom-cmd is required when --runtime is 'custom'",

  collectInspectWarnings(config, lookup) {
    return customExecutableWarnings(config, lookup);
  },

  async validateStartup(config, access: AgentProcessAccess) {
    if (!config.customCmd) {
      if (config.dryRun) {
        return;
      }
      throw new Error("--custom-cmd is required when --runtime is 'custom'");
    }
    const bin = customExecutableToken(config.customCmd);
    const missing = executableWarnings("custom", bin, access)[0];
    if (missing) {
      throw new Error(missing);
    }
  },

  buildCommand(config, context) {
    if (!config.customCmd) {
      throw new Error("customCmd is required when runtime is 'custom'");
    }
    const customContext: SpawnCommandContext = {
      ...context,
      model: context.model ?? config.model ?? null,
    };
    const tokens = tokenizeCommandTemplate(config.customCmd).map((token) =>
      substituteCommandPlaceholders(token, customContext)
    );
    const bin = tokens[0];
    if (!bin) {
      throw new Error("Custom command template must include an executable");
    }
    return {
      bin,
      args: [...tokens.slice(1), ...config.agentArgs],
    };
  },

  handleUsageEvent(event, rawLine, sink) {
    const type = typeof event.type === "string" ? event.type : "";
    const eventKind = typeof event.event === "string" ? event.event : "";
    sink.captureModel(event.model);
    sink.captureEffort(readEffortValue(event));
    if (isRecord(event.init)) {
      sink.captureModel(event.init.model);
      sink.captureEffort(readEffortValue(event.init));
    }
    if (isRecord(event.message)) {
      sink.captureModel(event.message.model);
      sink.captureEffort(readEffortValue(event.message));
    }

    if (CUSTOM_TERMINAL_TYPES.has(type) || CUSTOM_TERMINAL_TYPES.has(eventKind)) {
      sink.applyFinalSummary(event);
      const readable = extractGenericReadableText(event);
      return { logLine: readable ?? rawLine };
    }

    const usageObj = isRecord(event.usage)
      ? event.usage
      : isRecord(event.message) && isRecord(event.message.usage)
        ? event.message.usage
        : null;
    const cost = readCostUsd(event);
    const explicitTurns = firstNonNegativeInt(event, ["num_turns", "turns"]);

    if (usageObj !== null || cost !== null || explicitTurns !== null) {
      const appliedUsage = usageObj !== null ? sink.applyTurnUsage(usageObj) : false;
      sink.applyTurnCost(cost);
      if (explicitTurns !== null) {
        sink.incrementTurns(explicitTurns);
      } else if (appliedUsage) {
        sink.incrementTurns();
      }
      const readable = extractGenericReadableText(event);
      return { logLine: readable ?? rawLine };
    }

    return { logLine: rawLine };
  },
};
