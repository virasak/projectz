import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { WorkerReadyTicket } from "../../src/domain/worker-protocol";
import type { ResolvedProject } from "./api-client";
import type { WorkerClaimMode, WorkerClientConfig } from "./config";
import type { WorkerLogger } from "./logger";

const execFileAsync = promisify(execFile);

export interface PreClaimResult {
  fencingToken: number;
  expiresAt: string;
  recommendedBranch: string;
}

export interface BuildWorkerAgentPromptInput {
  skill: string;
  skillPath?: string;
  url: string;
  mcpUrl: string;
  projectId: string;
  projectKey: string;
  ticket: WorkerReadyTicket;
  claimMode: WorkerClaimMode;
  claimResult: PreClaimResult | null;
}

export interface SpawnCommandContext {
  prompt: string;
  workItemId: string;
  itemKey: string;
  projectId: string;
  projectKey: string;
  branch: string;
  repoDir: string;
  fencingToken: number | null;
}

export interface SpawnCommandSpec {
  bin: string;
  args: string[];
}

export interface SpawnAgentProcessOptions {
  runId: string;
  config: WorkerClientConfig;
  project: ResolvedProject;
  ticket: WorkerReadyTicket;
  claimResult: PreClaimResult | null;
  cwd: string;
  branch: string;
  prompt: string;
  logger: WorkerLogger;
}

export interface SpawnedAgentExit {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
}

export interface SpawnedAgentHandle {
  runId: string;
  pid: number | null;
  workItemId: string;
  itemKey: string;
  branch: string;
  completion: Promise<SpawnedAgentExit>;
  terminate: (signal?: NodeJS.Signals) => void;
}

export function buildDefaultBranchName(
  ticket: Pick<WorkerReadyTicket, "type" | "itemKey">
): string {
  const prefix = ticket.type === "bug" ? "fix" : "feat";
  return `${prefix}/${ticket.itemKey.toLowerCase()}`;
}

export function buildWorkerAgentPrompt(input: BuildWorkerAgentPromptInput): string {
  const lines: string[] = [
    `Execute /${input.skill} for the assigned projectz work item.`,
    "",
    `Control plane URL: ${input.url}`,
    `MCP endpoint: ${input.mcpUrl}`,
    `projectId: ${input.projectId}`,
    `projectKey: ${input.projectKey}`,
    `workItemId: ${input.ticket.workItemId}`,
    `itemKey: ${input.ticket.itemKey}`,
    `title: ${input.ticket.title}`,
    `type: ${input.ticket.type}`,
    `status: ${input.ticket.status}`,
  ];

  if (input.ticket.lane) {
    lines.push(`lane: ${input.ticket.lane}`);
  }
  if (input.skillPath) {
    lines.push(`Skill instructions: ${input.skillPath}`);
  }

  lines.push("");

  if (input.claimResult !== null) {
    lines.push(
      "This ticket has already been pre-claimed by the worker daemon:",
      `fencingToken: ${input.claimResult.fencingToken}`,
      `recommendedBranch: ${input.claimResult.recommendedBranch}`,
      `leaseExpiresAt: ${input.claimResult.expiresAt}`,
      "",
      "Instructions:",
      "- Do NOT call claim_task again.",
      `- Start immediately by calling get_task_context with workItemId "${input.ticket.workItemId}".`,
      `- Use branch "${input.claimResult.recommendedBranch}" (or the current worktree branch if already prepared).`,
      `- Pass fencingToken ${input.claimResult.fencingToken} to save_checkpoint, renew_lease, pause_for_external, and submit_for_review.`
    );
  } else {
    lines.push(
      `Claim mode is "${input.claimMode}".`,
      "",
      "Instructions:",
      `- Call get_task_context with workItemId "${input.ticket.workItemId}".`,
      `- Call claim_task for workItemId "${input.ticket.workItemId}" per /${input.skill} before making edits.`,
      "- Pass the returned fencingToken to save_checkpoint, renew_lease, pause_for_external, and submit_for_review."
    );
  }

  return lines.join("\n");
}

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

const PLACEHOLDER_REGEX =
  /\{(prompt|workItemId|itemKey|projectId|projectKey|branch|repoDir|fencingToken)\}/g;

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
      case "fencingToken":
        return context.fencingToken !== null ? String(context.fencingToken) : "";
      default:
        return "";
    }
  });
}

export function buildSpawnCommand(
  config: Pick<
    WorkerClientConfig,
    "runtime" | "agentBin" | "agentArgs" | "customCmd" | "model" | "effort"
  >,
  context: SpawnCommandContext
): SpawnCommandSpec {
  switch (config.runtime) {
    case "agy": {
      const args = ["-p", context.prompt, "--dangerously-skip-permissions", "--mode", "auto"];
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
    }

    case "claude": {
      const args = ["-p", context.prompt, "--dangerously-skip-permissions"];
      if (config.model) {
        args.push("--model", config.model);
      }
      args.push(...config.agentArgs);
      return {
        bin: config.agentBin ?? "claude",
        args,
      };
    }

    case "codex": {
      const args = ["exec", context.prompt];
      if (config.model) {
        args.push("-m", config.model);
      }
      args.push(...config.agentArgs);
      return {
        bin: config.agentBin ?? "codex",
        args,
      };
    }

    case "custom": {
      if (!config.customCmd) {
        throw new Error("customCmd is required when runtime is 'custom'");
      }
      const tokens = tokenizeCommandTemplate(config.customCmd).map((token) =>
        substituteCommandPlaceholders(token, context)
      );
      const bin = tokens[0];
      if (!bin) {
        throw new Error("Custom command template must include an executable");
      }
      return {
        bin,
        args: [...tokens.slice(1), ...config.agentArgs],
      };
    }

    default: {
      const _exhaustive: never = config.runtime;
      return _exhaustive;
    }
  }
}

function sanitizeWorktreeDirName(branchName: string): string {
  return branchName.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "worktree";
}

async function localBranchExists(repoDir: string, branchName: string): Promise<boolean> {
  try {
    await execFileAsync("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branchName}`], {
      cwd: repoDir,
    });
    return true;
  } catch {
    return false;
  }
}

export async function prepareWorktreeIfConfigured(
  config: Pick<WorkerClientConfig, "repoDir" | "worktreeDir">,
  branchName: string
): Promise<string> {
  if (!config.worktreeDir) {
    return config.repoDir;
  }

  await mkdir(config.worktreeDir, { recursive: true });
  const targetDir = path.join(config.worktreeDir, sanitizeWorktreeDirName(branchName));
  if (existsSync(path.join(targetDir, ".git"))) {
    return targetDir;
  }

  const branchExists = await localBranchExists(config.repoDir, branchName);
  const gitArgs = branchExists
    ? ["worktree", "add", targetDir, branchName]
    : ["worktree", "add", "-b", branchName, targetDir];

  await execFileAsync("git", gitArgs, { cwd: config.repoDir });
  return targetDir;
}

function attachLineStream(
  stream: NodeJS.ReadableStream | null,
  onLine: (line: string) => void
): () => void {
  if (!stream) {
    return () => {};
  }
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line.length > 0) {
        onLine(line);
      }
    }
  });
  return () => {
    if (buffer.length > 0) {
      onLine(buffer);
      buffer = "";
    }
  };
}

export function spawnAgentProcess(options: SpawnAgentProcessOptions): SpawnedAgentHandle {
  const command = buildSpawnCommand(options.config, {
    prompt: options.prompt,
    workItemId: options.ticket.workItemId,
    itemKey: options.ticket.itemKey,
    projectId: options.project.id,
    projectKey: options.project.key,
    branch: options.branch,
    repoDir: options.cwd,
    fencingToken: options.claimResult?.fencingToken ?? null,
  });

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PROJECTZ_URL: options.config.url,
    PROJECTZ_MCP_URL: `${options.config.url}/mcp`,
    PROJECTZ_PROJECT_ID: options.project.id,
    PROJECTZ_PROJECT_KEY: options.project.key,
    PROJECTZ_WORK_ITEM_ID: options.ticket.workItemId,
    PROJECTZ_ITEM_KEY: options.ticket.itemKey,
    PROJECTZ_SKILL: options.config.skill,
    PROJECTZ_PROMPT: options.prompt,
  };

  if (options.claimResult !== null) {
    childEnv.PROJECTZ_FENCING_TOKEN = String(options.claimResult.fencingToken);
  } else {
    delete childEnv.PROJECTZ_FENCING_TOKEN;
  }

  if (options.branch) {
    childEnv.PROJECTZ_BRANCH = options.branch;
  }
  if (options.config.token) {
    childEnv.PROJECTZ_TOKEN = options.config.token;
  }
  if (options.config.devActorId) {
    childEnv.PROJECTZ_DEV_ACTOR_ID = options.config.devActorId;
  }

  const child = spawn(command.bin, command.args, {
    cwd: options.cwd,
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const flushStdout = attachLineStream(child.stdout, (line) => {
    options.logger.info("agent_stdout", {
      runId: options.runId,
      itemKey: options.ticket.itemKey,
      line,
    });
  });

  const flushStderr = attachLineStream(child.stderr, (line) => {
    options.logger.warn("agent_stderr", {
      runId: options.runId,
      itemKey: options.ticket.itemKey,
      line,
    });
  });

  let settled = false;

  const completion = new Promise<SpawnedAgentExit>((resolve) => {
    const settle = (result: SpawnedAgentExit): void => {
      if (settled) {
        return;
      }
      settled = true;
      flushStdout();
      flushStderr();
      resolve(result);
    };

    child.once("error", (error) => {
      settle({ exitCode: null, signal: null, error });
    });

    child.once("close", (exitCode, signal) => {
      settle({ exitCode, signal });
    });
  });

  return {
    runId: options.runId,
    pid: child.pid ?? null,
    workItemId: options.ticket.workItemId,
    itemKey: options.ticket.itemKey,
    branch: options.branch,
    completion,
    terminate(signal = "SIGTERM") {
      if (!settled && !child.killed) {
        child.kill(signal);
      }
    },
  };
}
