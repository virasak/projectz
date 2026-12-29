import { extractGenericReadableText, firstNonNegativeInt, isRecord, readCostUsd } from "./helpers";
import type { CodingAgentAdapter, SpawnCommandContext } from "./types";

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

export const customAdapter: CodingAgentAdapter<"custom"> = {
  id: "custom",
  supportsEffort: false,
  preservesRoleTokenEnv: false,
  dryRunPlaceholderBin: "<custom-cmd-not-set>",
  validateConfig: (config) =>
    config.customCmd ? null : "--custom-cmd is required when --runtime is 'custom'",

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
    const hasUsage = isRecord(event.usage);
    const cost = readCostUsd(event);
    const hasTurns = firstNonNegativeInt(event, ["num_turns", "turns"]) !== null;

    if (hasUsage || cost !== null || hasTurns) {
      sink.applyFinalSummary(event);
      const readable = extractGenericReadableText(event);
      return { logLine: readable ?? rawLine };
    }

    sink.captureModel(event.model);
    return { logLine: rawLine };
  },
};
