import { type ChildProcess, execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { UsageReportInput } from "../../src/domain/schemas";
import type {
  WorkerBacklogTicket,
  WorkerClientRole,
  WorkerReadyTicket,
  WorkerReviewTicket,
} from "../../src/domain/worker-protocol";
import type { ResolvedProject } from "./api-client";
import type { WorkerClaimMode, WorkerClientConfig } from "./config";
import type { WorkerLogger } from "./logger";
import { createUsageStreamParser } from "./usage-parser";

const execFileAsync = promisify(execFile);

export interface PreClaimResult {
  fencingToken: number;
  expiresAt: string;
  recommendedBranch: string;
}

export interface BuildWorkerAgentPromptInput {
  skill: string;
  skillPath?: string;
  mcpServer?: string;
  url: string;
  mcpUrl: string;
  projectId: string;
  projectKey: string;
  ticket: WorkerReadyTicket;
  claimMode: WorkerClaimMode;
  claimResult: PreClaimResult | null;
}

export interface PreparedReviewWorktree {
  cwd: string;
  reviewedSha: string;
  baseSha: string;
  frozenDefaultSha: string;
  cleanup: () => Promise<void>;
}

export interface ReviewAgentEnvContext {
  role: WorkerClientRole;
  reviewFocus: string;
  isAdvisory: boolean;
  reviewedSha: string;
  baseSha: string;
  frozenDefaultSha: string;
  reviewLeaseId: string | null;
}

export interface BuildReviewerAgentPromptInput {
  skill: string;
  skillPath?: string;
  mcpServer?: string;
  url: string;
  mcpUrl: string;
  projectId: string;
  projectKey: string;
  ticket: WorkerReviewTicket;
  isAdvisory: boolean;
  reviewedSha: string;
  baseSha: string;
  frozenDefaultSha: string;
  reviewLeaseId: string | null;
}

export interface BuildPmAgentPromptInput {
  skill: string;
  skillPath?: string;
  mcpServer?: string;
  url: string;
  mcpUrl: string;
  projectId: string;
  projectKey: string;
  ticket: WorkerBacklogTicket;
  claimMode: WorkerClaimMode;
  preClaimed: boolean;
}

export interface SpawnCommandContext {
  prompt: string;
  workItemId: string;
  itemKey: string;
  projectId: string;
  projectKey: string;
  branch: string;
  repoDir: string;
  mcpServer?: string | null;
  model?: string | null;
  fencingToken: number | null;
  reviewedSha?: string | null;
  baseSha?: string | null;
  frozenDefaultSha?: string | null;
  reviewFocus?: string | null;
}

export interface SpawnCommandSpec {
  bin: string;
  args: string[];
}

export interface BuildChildAgentEnvOptions {
  config: Pick<
    WorkerClientConfig,
    "url" | "mcpServer" | "skill" | "role" | "runtime" | "token" | "devActorId"
  >;
  project: Pick<ResolvedProject, "id" | "key">;
  ticket: Pick<
    WorkerReadyTicket | WorkerReviewTicket | WorkerBacklogTicket,
    "workItemId" | "itemKey"
  >;
  claimResult?: PreClaimResult | null;
  reviewContext?: ReviewAgentEnvContext;
  branch: string;
  prompt: string;
}

export interface SpawnAgentProcessOptions {
  runId: string;
  config: WorkerClientConfig;
  project: ResolvedProject;
  ticket: WorkerReadyTicket | WorkerReviewTicket | WorkerBacklogTicket;
  claimResult?: PreClaimResult | null;
  reviewContext?: ReviewAgentEnvContext;
  cwd: string;
  branch: string;
  prompt: string;
  logger: WorkerLogger;
}

export interface SpawnedAgentExit {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
  usage?: UsageReportInput;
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
  const mcpServer = input.mcpServer ?? "projectz-builder";
  const lines: string[] = [
    `Execute /${input.skill} for the assigned projectz work item.`,
    "",
    `Control plane URL: ${input.url}`,
    `MCP endpoint: ${input.mcpUrl}`,
    `MCP server: ${mcpServer}`,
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
      `- Call projectz tools using the "${mcpServer}" MCP server (never use a triage or reviewer MCP server).`,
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
      `- Call projectz tools using the "${mcpServer}" MCP server (never use a triage or reviewer MCP server).`,
      `- Call get_task_context with workItemId "${input.ticket.workItemId}".`,
      `- Call claim_task for workItemId "${input.ticket.workItemId}" per /${input.skill} before making edits.`,
      "- Pass the returned fencingToken to save_checkpoint, renew_lease, pause_for_external, and submit_for_review."
    );
  }

  return lines.join("\n");
}

export function buildReviewerAgentPrompt(input: BuildReviewerAgentPromptInput): string {
  const mcpServer = input.mcpServer ?? "projectz-reviewer";
  const lines: string[] = [
    `Execute /${input.skill} for the assigned projectz review.`,
    "",
    `Control plane URL: ${input.url}`,
    `MCP endpoint: ${input.mcpUrl}`,
    `MCP server: ${mcpServer}`,
    `projectId: ${input.projectId}`,
    `projectKey: ${input.projectKey}`,
    `workItemId: ${input.ticket.workItemId}`,
    `itemKey: ${input.ticket.itemKey}`,
    `title: ${input.ticket.title}`,
    `type: ${input.ticket.type}`,
    `focus: ${input.ticket.focus}`,
    `isAdvisory: ${String(input.isAdvisory)}`,
    `reviewedSha: ${input.reviewedSha}`,
    `baseSha: ${input.baseSha}`,
    `frozenDefaultSha: ${input.frozenDefaultSha}`,
  ];

  if (input.ticket.lastReviewedSha) {
    lines.push(`lastReviewedSha: ${input.ticket.lastReviewedSha}`);
  }
  if (input.ticket.prNumber !== null) {
    lines.push(`prNumber: ${input.ticket.prNumber}`);
  }
  if (input.ticket.prUrl) {
    lines.push(`prUrl: ${input.ticket.prUrl}`);
  }
  if (input.ticket.branchName) {
    lines.push(`branchName: ${input.ticket.branchName}`);
  }
  if (input.reviewLeaseId) {
    lines.push(`reviewLeaseId: ${input.reviewLeaseId}`);
  }
  if (input.skillPath) {
    lines.push(`Skill instructions: ${input.skillPath}`);
  }

  const deltaHint = input.ticket.lastReviewedSha
    ? `${input.ticket.lastReviewedSha}...HEAD when lastReviewedSha is an ancestor of HEAD, otherwise ${input.frozenDefaultSha}...HEAD / ${input.baseSha}...HEAD`
    : `lastReviewedSha...HEAD when lastReviewedSha is an ancestor of HEAD, otherwise ${input.frozenDefaultSha}...HEAD / ${input.baseSha}...HEAD`;

  const leaseInstruction = input.reviewLeaseId
    ? `- Pass reviewLeaseId "${input.reviewLeaseId}" to submit_review_verdict (and to record_review_finding or request_human_approval if called).`
    : `- Call claim_review first with workItemId "${input.ticket.workItemId}", focus "${input.ticket.focus}", and reviewedSha "${input.reviewedSha}" (call renew_review to extend or release_review if aborting) and pass the returned leaseId as reviewLeaseId to submit_review_verdict (and to record_review_finding or request_human_approval if called).`;

  const verdictLine = input.reviewLeaseId
    ? `- Submit verdict via submit_review_verdict with workItemId "${input.ticket.workItemId}", focus "${input.ticket.focus}", isAdvisory ${String(input.isAdvisory)}, verdict ("pass" | "block" | "error"), reviewedSha "${input.reviewedSha}", baseSha "${input.baseSha}", frozenDefaultSha "${input.frozenDefaultSha}", reviewLeaseId "${input.reviewLeaseId}", and findings.`
    : `- Submit verdict via submit_review_verdict with workItemId "${input.ticket.workItemId}", focus "${input.ticket.focus}", isAdvisory ${String(input.isAdvisory)}, verdict ("pass" | "block" | "error"), reviewedSha "${input.reviewedSha}", baseSha "${input.baseSha}", frozenDefaultSha "${input.frozenDefaultSha}", reviewLeaseId (from claim_review), and findings.`;

  lines.push(
    "",
    "Instructions:",
    `- Call projectz tools using the "${mcpServer}" MCP server (never use the builder MCP server).`,
    `- Confirm a clean detached-HEAD tip: verify \`git rev-parse HEAD\` equals "${input.reviewedSha}" and \`git status --porcelain\` is empty without fetching or mutating refs.`,
    leaseInstruction,
    `- Call get_task_context with workItemId "${input.ticket.workItemId}".`,
    `- Review the committed delta (${deltaHint}).`,
    verdictLine
  );

  return lines.join("\n");
}

export function buildPmAgentPrompt(input: BuildPmAgentPromptInput): string {
  const mcpServer = input.mcpServer ?? "projectz-triage";
  const lines: string[] = [
    `Execute /${input.skill} for the assigned projectz backlog item.`,
    "",
    `Control plane URL: ${input.url}`,
    `MCP endpoint: ${input.mcpUrl}`,
    `MCP server: ${mcpServer}`,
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

  const claimInstruction = input.preClaimed
    ? `- This item has already been pre-claimed (status moved to "specifying"). Do NOT move it back to "backlog" before editing; start immediately by calling get_task_context with workItemId "${input.ticket.workItemId}".`
    : `- Claim mode is "${input.claimMode}". Call get_task_context with workItemId "${input.ticket.workItemId}", then call update_work_item with status: "specifying" and expectedStatus: "backlog" before writing the spec. If you receive a CONFLICT error, abort immediately without modifying the ticket.`;

  lines.push(
    "Instructions:",
    `- Call projectz tools using the "${mcpServer}" MCP server (never use projectz-builder or projectz-reviewer).`,
    claimInstruction,
    "- **Autonomous mode (no human wait)**: Do NOT wait for or ask the human to decide. Read .agent/orchestrate.md, relevant repo docs, and existing code, choose the best/recommended option grounded in repository conventions and architecture invariants, and record the chosen approach and concise rationale inside specMarkdown.",
    `- Produce complete, actionable specMarkdown and non-empty acceptanceCriteria, then call update_work_item with workItemId "${input.ticket.workItemId}" and status "ready".`,
    `- If a spec genuinely cannot be created (e.g., contradictory requirements, missing external asset/credentials/product decision that cannot be reasonably inferred, or missing target repo/dependency), call update_work_item with workItemId "${input.ticket.workItemId}" and status "blocked", and write a clear "## Blocked Reason" section in specMarkdown detailing what is missing and how to unblock.`
  );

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
  /\{(prompt|workItemId|itemKey|projectId|projectKey|branch|repoDir|mcpServer|model|fencingToken|reviewedSha|baseSha|frozenDefaultSha|reviewFocus)\}/g;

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

const CODEX_HEADLESS_OVERRIDE_FLAGS = [
  "--full-auto",
  "--dangerously-bypass-approvals-and-sandbox",
  "--sandbox",
  "-s",
] as const;

function hasFlag(args: readonly string[], flag: string): boolean {
  const prefix = `${flag}=`;
  return args.some((arg) => arg === flag || arg.startsWith(prefix));
}

export function getEffortWarning(
  runtime: WorkerClientConfig["runtime"],
  effort: string | undefined
): string | null {
  if (!effort || effort.trim().length === 0 || runtime === "agy") {
    return null;
  }
  return `--effort is only applied for agy and is ignored for runtime '${runtime}'.`;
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
    }

    case "claude": {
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
    }

    case "codex": {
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
    }

    case "custom": {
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

async function runGit(repoDir: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd: repoDir });
  return stdout;
}

async function gitCommitExists(repoDir: string, rev: string): Promise<boolean> {
  try {
    await runGit(repoDir, ["cat-file", "-e", `${rev}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

async function gitRefExists(repoDir: string, ref: string): Promise<boolean> {
  try {
    await runGit(repoDir, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

async function tryResolveFirstRef(
  repoDir: string,
  candidates: readonly string[]
): Promise<string | null> {
  for (const candidate of candidates) {
    if (await gitRefExists(repoDir, candidate)) {
      return candidate;
    }
  }
  return null;
}

async function resolveDefaultBranchRef(repoDir: string, baseBranch?: string): Promise<string> {
  if (baseBranch) {
    const candidates = [`origin/${baseBranch}`, baseBranch];
    const localMatch = await tryResolveFirstRef(repoDir, candidates);
    if (localMatch) {
      return localMatch;
    }
    try {
      await runGit(repoDir, ["fetch", "origin", baseBranch]);
    } catch {
      // Best-effort fetch when origin/baseBranch is absent locally.
    }
    const afterFetchMatch = await tryResolveFirstRef(repoDir, candidates);
    if (afterFetchMatch) {
      return afterFetchMatch;
    }
    throw new Error(`Unable to resolve base branch '${baseBranch}' in ${repoDir}`);
  }

  try {
    const originHead = (
      await runGit(repoDir, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"])
    ).trim();
    if (originHead && (await gitRefExists(repoDir, originHead))) {
      return originHead;
    }
  } catch {
    // Fall back to standard default branch refs when origin/HEAD is unset.
  }

  const fallbackMatch = await tryResolveFirstRef(repoDir, [
    "origin/main",
    "origin/master",
    "main",
    "master",
  ]);
  if (fallbackMatch) {
    return fallbackMatch;
  }
  throw new Error(
    `Unable to resolve default branch ref in ${repoDir} (tried origin/HEAD, origin/main, origin/master, main, master)`
  );
}

export async function prepareReviewWorktree(
  config: Pick<WorkerClientConfig, "repoDir" | "worktreeDir" | "baseBranch">,
  ticket: Pick<WorkerReviewTicket, "itemKey" | "focus" | "headSha" | "branchName" | "prNumber">
): Promise<PreparedReviewWorktree> {
  if (!(await gitCommitExists(config.repoDir, ticket.headSha))) {
    try {
      await runGit(config.repoDir, ["fetch", "origin"]);
    } catch {
      // Best-effort fetch.
    }
    if (!(await gitCommitExists(config.repoDir, ticket.headSha)) && ticket.branchName) {
      try {
        await runGit(config.repoDir, ["fetch", "origin", ticket.branchName]);
      } catch {
        // Best-effort branch fetch.
      }
    }
    if (!(await gitCommitExists(config.repoDir, ticket.headSha)) && ticket.prNumber !== null) {
      try {
        await runGit(config.repoDir, ["fetch", "origin", `refs/pull/${ticket.prNumber}/head`]);
      } catch {
        // Best-effort PR ref fetch.
      }
    }
  }

  let reviewedSha: string;
  try {
    reviewedSha = (
      await runGit(config.repoDir, ["rev-parse", "--verify", `${ticket.headSha}^{commit}`])
    ).trim();
  } catch {
    throw new Error(
      `Commit '${ticket.headSha}' for ${ticket.itemKey} could not be resolved locally or from origin`
    );
  }

  const defaultRef = await resolveDefaultBranchRef(config.repoDir, config.baseBranch);
  const frozenDefaultSha = (
    await runGit(config.repoDir, ["rev-parse", "--verify", `${defaultRef}^{commit}`])
  ).trim();

  let baseSha = frozenDefaultSha;
  try {
    const mergeBase = (
      await runGit(config.repoDir, ["merge-base", frozenDefaultSha, reviewedSha])
    ).trim();
    if (mergeBase.length > 0) {
      baseSha = mergeBase;
    }
  } catch {
    // Fall back to frozenDefaultSha when histories have no merge base.
  }

  const baseDir = config.worktreeDir ?? path.join(os.tmpdir(), "projectz-review-worktrees");
  await mkdir(baseDir, { recursive: true });
  const dirName = sanitizeWorktreeDirName(
    `rev-${ticket.itemKey}-${ticket.focus}-${reviewedSha.slice(0, 8)}-${randomUUID().slice(0, 8)}`
  );
  const targetDir = path.join(baseDir, dirName);

  await runGit(config.repoDir, ["worktree", "add", "--detach", targetDir, reviewedSha]);

  const cleanup = async (): Promise<void> => {
    try {
      await runGit(config.repoDir, ["worktree", "remove", "--force", targetDir]);
    } catch {
      try {
        await rm(targetDir, { recursive: true, force: true });
      } catch {
        // Never throw from cleanup.
      }
      try {
        await runGit(config.repoDir, ["worktree", "prune"]);
      } catch {
        // Never throw from cleanup.
      }
    }
  };

  try {
    const actualHead = (await runGit(targetDir, ["rev-parse", "HEAD"])).trim();
    if (actualHead !== reviewedSha) {
      throw new Error(
        `Prepared review worktree HEAD '${actualHead}' does not match reviewedSha '${reviewedSha}'`
      );
    }
    const statusOutput = (await runGit(targetDir, ["status", "--porcelain"])).trim();
    if (statusOutput.length > 0) {
      throw new Error(`Prepared review worktree '${targetDir}' is dirty`);
    }
  } catch (error) {
    await cleanup();
    throw error;
  }

  return {
    cwd: targetDir,
    reviewedSha,
    baseSha,
    frozenDefaultSha,
    cleanup,
  };
}

const MAX_LINE_BUFFER_CHARS = 1_048_576;

function attachLineStream(
  stream: NodeJS.ReadableStream | null,
  onLine: (line: string) => void
): () => void {
  if (!stream) {
    return () => {};
  }
  let buffer = "";
  let discardingUntilNewline = false;
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    let remaining = chunk;
    while (remaining.length > 0) {
      if (discardingUntilNewline) {
        const nlIndex = remaining.indexOf("\n");
        if (nlIndex === -1) {
          return;
        }
        discardingUntilNewline = false;
        remaining = remaining.slice(nlIndex + 1);
        continue;
      }

      const nlIndex = remaining.indexOf("\n");
      if (nlIndex !== -1) {
        const part = remaining.slice(0, nlIndex);
        remaining = remaining.slice(nlIndex + 1);
        const spaceLeft = MAX_LINE_BUFFER_CHARS - buffer.length;
        const line =
          part.length > spaceLeft
            ? buffer + part.slice(0, Math.max(0, spaceLeft))
            : buffer + part;
        buffer = "";
        const normalized = line.endsWith("\r") ? line.slice(0, -1) : line;
        if (normalized.length > 0) {
          onLine(normalized);
        }
        continue;
      }

      if (buffer.length + remaining.length > MAX_LINE_BUFFER_CHARS) {
        const spaceLeft = MAX_LINE_BUFFER_CHARS - buffer.length;
        const truncated = buffer + remaining.slice(0, Math.max(0, spaceLeft));
        buffer = "";
        discardingUntilNewline = true;
        if (truncated.length > 0) {
          onLine(truncated);
        }
        return;
      }

      buffer += remaining;
      return;
    }
  });
  return () => {
    if (!discardingUntilNewline && buffer.length > 0) {
      const normalized = buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
      if (normalized.length > 0) {
        onLine(normalized);
      }
    }
    buffer = "";
    discardingUntilNewline = false;
  };
}

const ALWAYS_SCRUBBED_PARENT_ENV_KEYS = [
  "PM_ADMIN_TOKEN",
  "PROJECTZ_ADMIN_TOKEN",
  "PROJECTZ_TRIAGE_TOKEN",
] as const;

export function buildChildAgentEnv(
  parentEnv: NodeJS.ProcessEnv,
  options: BuildChildAgentEnvOptions
): NodeJS.ProcessEnv {
  const claimResult = options.claimResult ?? null;
  const childEnv: NodeJS.ProcessEnv = {
    ...parentEnv,
    PROJECTZ_URL: options.config.url,
    PROJECTZ_MCP_URL: `${options.config.url}/mcp`,
    PROJECTZ_MCP_SERVER: options.config.mcpServer,
    PROJECTZ_PROJECT_ID: options.project.id,
    PROJECTZ_PROJECT_KEY: options.project.key,
    PROJECTZ_WORK_ITEM_ID: options.ticket.workItemId,
    PROJECTZ_ITEM_KEY: options.ticket.itemKey,
    PROJECTZ_SKILL: options.config.skill,
    PROJECTZ_PROMPT: options.prompt,
    PROJECTZ_ROLE: options.config.role,
  };

  for (const key of ALWAYS_SCRUBBED_PARENT_ENV_KEYS) {
    delete childEnv[key];
  }

  if (options.config.role === "reviewer") {
    delete childEnv.PROJECTZ_BUILDER_TOKEN;
    delete childEnv.PROJECTZ_TOKEN;
    if (options.config.runtime !== "codex") {
      delete childEnv.PROJECTZ_REVIEWER_TOKEN;
    }
  } else if (options.config.role === "pm") {
    delete childEnv.PROJECTZ_BUILDER_TOKEN;
    delete childEnv.PROJECTZ_REVIEWER_TOKEN;
    if (options.config.runtime === "codex") {
      const triageToken = parentEnv.PROJECTZ_TRIAGE_TOKEN || options.config.token;
      if (triageToken) {
        childEnv.PROJECTZ_TRIAGE_TOKEN = triageToken;
      }
    }
    if (options.config.token) {
      childEnv.PROJECTZ_TOKEN = options.config.token;
    } else {
      delete childEnv.PROJECTZ_TOKEN;
    }
  } else {
    delete childEnv.PROJECTZ_REVIEWER_TOKEN;
    if (options.config.runtime !== "codex") {
      delete childEnv.PROJECTZ_BUILDER_TOKEN;
    }
    if (options.config.token) {
      childEnv.PROJECTZ_TOKEN = options.config.token;
    } else {
      delete childEnv.PROJECTZ_TOKEN;
    }
  }

  if (claimResult !== null) {
    childEnv.PROJECTZ_FENCING_TOKEN = String(claimResult.fencingToken);
  } else {
    delete childEnv.PROJECTZ_FENCING_TOKEN;
  }

  if (options.reviewContext) {
    childEnv.PROJECTZ_REVIEW_FOCUS = options.reviewContext.reviewFocus;
    childEnv.PROJECTZ_REVIEW_ADVISORY = String(options.reviewContext.isAdvisory);
    childEnv.PROJECTZ_REVIEWED_SHA = options.reviewContext.reviewedSha;
    childEnv.PROJECTZ_BASE_SHA = options.reviewContext.baseSha;
    childEnv.PROJECTZ_FROZEN_DEFAULT_SHA = options.reviewContext.frozenDefaultSha;
    if (options.reviewContext.reviewLeaseId !== null) {
      childEnv.PROJECTZ_REVIEW_LEASE_ID = options.reviewContext.reviewLeaseId;
    } else {
      delete childEnv.PROJECTZ_REVIEW_LEASE_ID;
    }
  } else {
    delete childEnv.PROJECTZ_REVIEW_FOCUS;
    delete childEnv.PROJECTZ_REVIEW_ADVISORY;
    delete childEnv.PROJECTZ_REVIEWED_SHA;
    delete childEnv.PROJECTZ_BASE_SHA;
    delete childEnv.PROJECTZ_FROZEN_DEFAULT_SHA;
    delete childEnv.PROJECTZ_REVIEW_LEASE_ID;
  }

  if (options.branch) {
    childEnv.PROJECTZ_BRANCH = options.branch;
  }
  if (options.config.devActorId) {
    childEnv.PROJECTZ_DEV_ACTOR_ID = options.config.devActorId;
  }

  return childEnv;
}

function isErrnoCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

export function signalSpawnedProcess(
  child: Pick<ChildProcess, "pid" | "kill">,
  signal: NodeJS.Signals,
  platform: NodeJS.Platform = process.platform,
  killProcess: (pid: number, sig: NodeJS.Signals) => void = process.kill
): void {
  if (platform !== "win32" && typeof child.pid === "number" && child.pid > 0) {
    try {
      killProcess(-child.pid, signal);
      return;
    } catch (error) {
      if (isErrnoCode(error, "ESRCH")) {
        return;
      }
      // Fall back to direct child signaling if process-group signaling fails.
    }
  }
  try {
    child.kill(signal);
  } catch (error) {
    if (!isErrnoCode(error, "ESRCH")) {
      throw error;
    }
  }
}

export function spawnAgentProcess(options: SpawnAgentProcessOptions): SpawnedAgentHandle {
  const claimResult = options.claimResult ?? null;
  const command = buildSpawnCommand(options.config, {
    prompt: options.prompt,
    workItemId: options.ticket.workItemId,
    itemKey: options.ticket.itemKey,
    projectId: options.project.id,
    projectKey: options.project.key,
    branch: options.branch,
    repoDir: options.cwd,
    mcpServer: options.config.mcpServer,
    model: options.config.model ?? null,
    fencingToken: claimResult?.fencingToken ?? null,
    reviewedSha: options.reviewContext?.reviewedSha ?? null,
    baseSha: options.reviewContext?.baseSha ?? null,
    frozenDefaultSha: options.reviewContext?.frozenDefaultSha ?? null,
    reviewFocus: options.reviewContext?.reviewFocus ?? null,
  });

  const childEnv = buildChildAgentEnv(process.env, {
    config: options.config,
    project: options.project,
    ticket: options.ticket,
    claimResult,
    reviewContext: options.reviewContext,
    branch: options.branch,
    prompt: options.prompt,
  });

  const child = spawn(command.bin, command.args, {
    cwd: options.cwd,
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });

  const usageParser = createUsageStreamParser({
    runId: options.runId,
    runtime: options.config.runtime,
    model: options.config.model ?? null,
    reviewFocus: options.reviewContext?.reviewFocus ?? null,
  });

  const flushStdout = attachLineStream(child.stdout, (line) => {
    const parsed = usageParser.handleLine(line);
    if (parsed.logLine !== null && parsed.logLine.length > 0) {
      options.logger.info("agent_stdout", {
        runId: options.runId,
        workItemId: options.ticket.workItemId,
        itemKey: options.ticket.itemKey,
        line: parsed.logLine,
      });
    }
  });

  const flushStderr = attachLineStream(child.stderr, (line) => {
    options.logger.warn("agent_stderr", {
      runId: options.runId,
      workItemId: options.ticket.workItemId,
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
      resolve({
        ...result,
        usage: usageParser.finalize(),
      });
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
      if (!settled) {
        signalSpawnedProcess(child, signal);
      }
    },
  };
}
