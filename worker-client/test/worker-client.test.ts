import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { UsageReportInput, UsageReportResponse } from "../../src/domain/schemas";
import {
  WORKER_LOG_MAX_BATCH_SIZE,
  WORKER_LOG_MAX_MESSAGE_LENGTH,
  type WorkerClientToServerMessage,
  WorkerClientToServerMessageSchema,
  type WorkerLogInput,
  type WorkerReadyTicket,
  type WorkerReviewTicket,
  type WorkerServerToClientMessage,
} from "../../src/domain/worker-protocol";
import {
  buildChildAgentEnv,
  buildReviewerAgentPrompt,
  buildSpawnCommand,
  buildWorkerAgentPrompt,
  buildWorkerWebSocketUrl,
  type ClaimReviewOutcome,
  type ClaimTaskOutcome,
  type ConsoleWorkerLoggerOptions,
  createConsoleWorkerLogger,
  createForwardingWorkerLogger,
  formatConsoleLogLine,
  formatUsage,
  formatWorkerLogEntry,
  getEffortWarning,
  IMPORTANT_WORKER_EVENTS,
  type PreparedReviewWorktree,
  ProjectzApiClient,
  ProjectzApiError,
  parseWorkerCliArgs,
  prepareReviewWorktree,
  prepareWorktreeIfConfigured,
  type RenewLeaseResult,
  type ResolvedProject,
  type SpawnAgentProcessOptions,
  type SpawnedAgentExit,
  type SpawnedAgentHandle,
  signalSpawnedProcess,
  spawnAgentProcess,
  tokenizeCommandTemplate,
  type WorkerApiClientLike,
  type WorkerClientConfig,
  WorkerClientRunner,
  WorkerLogForwarder,
  type WorkerLogger,
  WorkerWebSocketClient,
  type WorkerWebSocketFactory,
  type WorkerWebSocketLike,
} from "../src/index";
import { redactLogDetails, shouldUseColor } from "../src/logger";
import { sanitizeWorktreeDirName } from "../src/spawner";

const execFileAsync = promisify(execFile);

class FakeWebSocket implements WorkerWebSocketLike {
  readyState = 0;
  readonly sentFrames: string[] = [];
  readonly closedCalls: Array<{ code?: number; reason?: string }> = [];
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();

  addEventListener(
    type: "open" | "message" | "close" | "error",
    listener: (event: unknown) => void
  ): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  send(data: string): void {
    this.sentFrames.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closedCalls.push({ code, reason });
    this.readyState = 3;
    this.emit("close", { code: code ?? 1000, reason: reason ?? "" });
  }

  emitOpen(): void {
    this.readyState = 1;
    this.emit("open", {});
  }

  emitServerMessage(msg: WorkerServerToClientMessage): void {
    this.emit("message", { data: JSON.stringify(msg) });
  }

  emitRawMessage(data: string): void {
    this.emit("message", { data });
  }

  emitUnexpectedClose(code = 1006, reason = "network_lost"): void {
    this.readyState = 3;
    this.emit("close", { code, reason });
  }

  emitError(err: Error): void {
    this.emit("error", { error: err, message: err.message });
  }

  parsedSentMessages(): WorkerClientToServerMessage[] {
    return this.sentFrames.map((raw) => WorkerClientToServerMessageSchema.parse(JSON.parse(raw)));
  }

  private emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

function createSilentLogger(): {
  logger: WorkerLogger;
  entries: Array<{ level: string; event: string; fields?: Record<string, unknown> }>;
} {
  const entries: Array<{ level: string; event: string; fields?: Record<string, unknown> }> = [];
  return {
    entries,
    logger: {
      info(event, fields) {
        entries.push({ level: "info", event, fields });
      },
      warn(event, fields) {
        entries.push({ level: "warn", event, fields });
      },
      error(event, fields) {
        entries.push({ level: "error", event, fields });
      },
    },
  };
}

function makeTicket(overrides: Partial<WorkerReadyTicket> = {}): WorkerReadyTicket {
  return {
    workItemId: "wi_1",
    itemKey: "PROJ-1",
    title: "Implement feature",
    type: "feature",
    status: "ready",
    priority: 1,
    lane: null,
    targetRepoId: null,
    labels: [],
    ...overrides,
  };
}

function makeReviewTicket(overrides: Partial<WorkerReviewTicket> = {}): WorkerReviewTicket {
  return {
    workItemId: "wi_rev_1",
    itemKey: "PROJ-101",
    title: "Review feature implementation",
    type: "feature",
    status: "in_review",
    priority: 1,
    lane: null,
    targetRepoId: null,
    labels: [],
    focus: "code",
    headSha: "1111111111111111111111111111111111111111",
    branchName: "feat/proj-101",
    prNumber: 12,
    prUrl: "https://github.com/org/repo/pull/12",
    lastReviewedSha: null,
    ...overrides,
  };
}

const isolatedTestCwd = mkdtempSync(path.join(os.tmpdir(), "projectz-builder-test-cwd-"));
mkdirSync(path.join(isolatedTestCwd, ".git"));
afterAll(() => {
  rmSync(isolatedTestCwd, { recursive: true, force: true });
});

function makeConfigWithArgs(
  extraArgs: string[],
  overrides: Partial<WorkerClientConfig> = {}
): WorkerClientConfig {
  const parsed = parseWorkerCliArgs(
    [
      "--url",
      "https://projectz.example.com",
      "--project",
      "PROJ",
      "--token",
      "tok-secret",
      "--client-id",
      "wrk-test-1",
      "--name",
      "test-worker",
      "--hostname",
      "test-host",
      "--poll-fallback-ms",
      "0",
      ...extraArgs,
    ],
    {},
    { cwd: isolatedTestCwd }
  );
  if (parsed.help) {
    throw new Error("Unexpected help result");
  }
  return {
    ...parsed.config,
    ...overrides,
  };
}

function makeConfig(overrides: Partial<WorkerClientConfig> = {}): WorkerClientConfig {
  return makeConfigWithArgs([], overrides);
}

function makeReviewerConfig(overrides: Partial<WorkerClientConfig> = {}): WorkerClientConfig {
  return makeConfigWithArgs(["--role", "reviewer", "--client-id", "rev-test-1"], overrides);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
}

describe("worker-client config", () => {
  it("parses CLI options and env fallbacks cleanly", () => {
    const result = parseWorkerCliArgs(
      [
        "--url",
        "https://projectz.example.com/",
        "--project=PROJ",
        "--token",
        "secret-token",
        "--runtime",
        "claude",
        "--concurrency",
        "3",
        "--claim-mode",
        "agent",
        "--lease-ttl",
        "1200",
        "--poll-fallback-ms",
        "5000",
        "--agent-arg",
        "--verbose",
        "--agent-arg=--max-turns=10",
        "--once",
        "--dry-run",
      ],
      {
        PROJECTZ_DEV_ACTOR_ID: "actor-dev",
        PROJECTZ_LANE: "backend",
        PROJECTZ_RUNTIME: "claude",
        PROJECTZ_MODEL: "claude-sonnet",
      }
    );

    expect(result.help).toBe(false);
    if (!result.help) {
      expect(result.config.url).toBe("https://projectz.example.com");
      expect(result.config.project).toBe("PROJ");
      expect(result.config.token).toBe("secret-token");
      expect(result.config.devActorId).toBe("actor-dev");
      expect(result.config.lane).toBe("backend");
      expect(result.config.runtime).toBe("claude");
      expect(result.config.model).toBe("claude-sonnet");
      expect(result.config.maxConcurrency).toBe(3);
      expect(result.config.claimMode).toBe("agent");
      expect(result.config.leaseTtlSeconds).toBe(1200);
      expect(result.config.pollFallbackMs).toBe(5000);
      expect(result.config.agentArgs).toEqual(["--verbose", "--max-turns=10"]);
      expect(result.config.once).toBe(true);
      expect(result.config.dryRun).toBe(true);
      expect(result.config.mcpServer).toBe("projectz-builder");
      expect(result.config.clientId).toMatch(/^[a-zA-Z0-9._:-]{2,80}$/);
    }
  });

  it("sets role-specific default mcpServer and allows --mcp-server / PROJECTZ_MCP_SERVER overrides", () => {
    const cliOverride = parseWorkerCliArgs(
      [
        "--url",
        "https://projectz.example.com",
        "--project",
        "PROJ",
        "--mcp-server",
        "custom-builder-mcp",
      ],
      { PROJECTZ_MCP_SERVER: "env-ignored-mcp" }
    );
    expect(cliOverride.help).toBe(false);
    if (!cliOverride.help) {
      expect(cliOverride.config.mcpServer).toBe("custom-builder-mcp");
    }

    const envOverride = parseWorkerCliArgs(
      ["--url", "https://projectz.example.com", "--project", "PROJ", "--role", "reviewer"],
      { PROJECTZ_MCP_SERVER: "custom-reviewer-mcp" }
    );
    expect(envOverride.help).toBe(false);
    if (!envOverride.help) {
      expect(envOverride.config.mcpServer).toBe("custom-reviewer-mcp");
    }
  });

  it("supports --help without requiring --url or --project", () => {
    const result = parseWorkerCliArgs(["--help"], {});
    expect(result.help).toBe(true);
    if (result.help) {
      expect(result.usage).toContain("--url <url>");
      expect(result.usage).toContain("--project <idOrKey>");
      expect(result.usage).toContain("--claim-mode <mode>");
    }
  });

  it("auto-detects skills/projectz-builder/SKILL.md when repoDir is the repository root", () => {
    const repoRoot = path.resolve(import.meta.dirname, "../..");
    const result = parseWorkerCliArgs(
      ["--url", "http://127.0.0.1:8787", "--project", "PROJ", "--repo-dir", repoRoot],
      {}
    );
    expect(result.help).toBe(false);
    if (!result.help) {
      expect(result.config.skillPath).toBe(path.join(repoRoot, "skills/projectz-builder/SKILL.md"));
    }
  });

  it("rejects missing required flags, invalid bounds, and custom runtime without --custom-cmd", async () => {
    const emptyCwd = await mkdtemp(path.join(os.tmpdir(), "projectz-empty-cwd-"));
    try {
      expect(() => parseWorkerCliArgs(["--project", "PROJ"], {}, { cwd: emptyCwd })).toThrow(
        /url/i
      );
      expect(() =>
        parseWorkerCliArgs(["--url", "https://example.com"], {}, { cwd: emptyCwd })
      ).toThrow(/project/i);
    } finally {
      await rm(emptyCwd, { recursive: true, force: true });
    }
    expect(() =>
      parseWorkerCliArgs(
        ["--url", "https://example.com", "--project", "PROJ", "--runtime", "custom"],
        {}
      )
    ).toThrow(/custom-cmd/i);
    expect(() =>
      parseWorkerCliArgs(
        ["--url", "https://example.com", "--project", "PROJ", "--concurrency", "17"],
        {}
      )
    ).toThrow(/maxConcurrency/i);
    const minLeaseTtl = parseWorkerCliArgs(
      ["--url", "https://example.com", "--project", "PROJ", "--lease-ttl", "30"],
      {}
    );
    expect(minLeaseTtl.help).toBe(false);
    if (!minLeaseTtl.help) {
      expect(minLeaseTtl.config.leaseTtlSeconds).toBe(30);
    }
    const usage = parseWorkerCliArgs(["--help"], {});
    expect(usage.help).toBe(true);
    if (usage.help) {
      expect(usage.usage).toContain("--lease-ttl <30..3600>");
    }
    expect(() =>
      parseWorkerCliArgs(
        ["--url", "https://example.com", "--project", "PROJ", "--lease-ttl", "29"],
        {}
      )
    ).toThrow(/leaseTtlSeconds/i);
    expect(() =>
      parseWorkerCliArgs(
        ["--url", "https://example.com", "--project", "PROJ", "--poll-fallback-ms", "abc"],
        {}
      )
    ).toThrow(/--poll-fallback-ms/i);
    expect(() =>
      parseWorkerCliArgs(
        ["--url", "https://example.com", "--project", "PROJ", "--client-id", "bad id!"],
        {}
      )
    ).toThrow(/clientId/i);

    const customDryRun = parseWorkerCliArgs(
      ["--url", "https://example.com", "--project", "PROJ", "--runtime", "custom", "--dry-run"],
      {}
    );
    expect(customDryRun.help).toBe(false);
  });

  it("parses reviewer defaults, PROJECTZ_DEFAULT_ROLE override, reviewer options, and rejects invalid advisory env", () => {
    const repoRoot = path.resolve(import.meta.dirname, "../..");
    const reviewerDefaults = parseWorkerCliArgs(
      [
        "--url",
        "https://projectz.example.com",
        "--project",
        "PROJ",
        "--role",
        "reviewer",
        "--repo-dir",
        repoRoot,
      ],
      {}
    );
    expect(reviewerDefaults.help).toBe(false);
    if (!reviewerDefaults.help) {
      expect(reviewerDefaults.config.role).toBe("reviewer");
      expect(reviewerDefaults.config.skill).toBe("projectz-review-gate");
      expect(reviewerDefaults.config.mcpServer).toBe("projectz-reviewer");
      expect(reviewerDefaults.config.skillPath).toBe(
        path.join(repoRoot, "skills/projectz-review-gate/SKILL.md")
      );
      expect(reviewerDefaults.config.clientId).toMatch(/^rev-/);
      expect(reviewerDefaults.config.reviewFocus).toBe("code");
      expect(reviewerDefaults.config.isAdvisory).toBe(false);
    }

    const fromDefaultRoleEnv = parseWorkerCliArgs(
      ["--url", "https://projectz.example.com", "--project", "PROJ"],
      { PROJECTZ_DEFAULT_ROLE: "reviewer" }
    );
    expect(fromDefaultRoleEnv.help).toBe(false);
    if (!fromDefaultRoleEnv.help) {
      expect(fromDefaultRoleEnv.config.role).toBe("reviewer");
      expect(fromDefaultRoleEnv.config.skill).toBe("projectz-review-gate");
      expect(fromDefaultRoleEnv.config.clientId).toMatch(/^rev-/);
    }

    const overriddenByCli = parseWorkerCliArgs(
      ["--url", "https://projectz.example.com", "--project", "PROJ", "--role", "builder"],
      { PROJECTZ_DEFAULT_ROLE: "reviewer" }
    );
    expect(overriddenByCli.help).toBe(false);
    if (!overriddenByCli.help) {
      expect(overriddenByCli.config.role).toBe("builder");
      expect(overriddenByCli.config.skill).toBe("projectz-builder");
      expect(overriddenByCli.config.clientId).toMatch(/^bld-/);
    }

    const fromCliFlags = parseWorkerCliArgs(
      [
        "--url",
        "https://projectz.example.com",
        "--project",
        "PROJ",
        "--role",
        "reviewer",
        "--focus",
        "security",
        "--advisory",
        "--base-branch",
        "develop",
      ],
      {}
    );
    expect(fromCliFlags.help).toBe(false);
    if (!fromCliFlags.help) {
      expect(fromCliFlags.config.reviewFocus).toBe("security");
      expect(fromCliFlags.config.isAdvisory).toBe(true);
      expect(fromCliFlags.config.baseBranch).toBe("develop");
    }

    const fromEnvVars = parseWorkerCliArgs(
      ["--url", "https://projectz.example.com", "--project", "PROJ", "--role", "reviewer"],
      {
        PROJECTZ_REVIEW_FOCUS: "security",
        PROJECTZ_REVIEW_ADVISORY: "true",
        PROJECTZ_BASE_BRANCH: "develop",
      }
    );
    expect(fromEnvVars.help).toBe(false);
    if (!fromEnvVars.help) {
      expect(fromEnvVars.config.reviewFocus).toBe("security");
      expect(fromEnvVars.config.isAdvisory).toBe(true);
      expect(fromEnvVars.config.baseBranch).toBe("develop");
    }

    expect(() =>
      parseWorkerCliArgs(
        ["--url", "https://projectz.example.com", "--project", "PROJ", "--role", "reviewer"],
        { PROJECTZ_REVIEW_ADVISORY: "maybe" }
      )
    ).toThrow(/Invalid boolean for PROJECTZ_REVIEW_ADVISORY/);
  });
});

describe("worker-client prompt and command builders", () => {
  it("builds pre-claimed and agent-claimed prompts with /projectz-builder instructions", () => {
    const ticket = makeTicket({
      workItemId: "wi_abc",
      itemKey: "PROJ-42",
      title: "Fix race condition",
      type: "bug",
    });

    const preClaimed = buildWorkerAgentPrompt({
      skill: "projectz-builder",
      skillPath: "/repo/skills/projectz-builder/SKILL.md",
      url: "https://projectz.example.com",
      mcpUrl: "https://projectz.example.com/mcp",
      projectId: "proj_1",
      projectKey: "PROJ",
      ticket,
      claimMode: "client",
      claimResult: {
        fencingToken: 7,
        expiresAt: "2026-12-07T16:00:00.000Z",
        recommendedBranch: "fix/proj-42",
      },
    });

    expect(preClaimed).toContain("/projectz-builder");
    expect(preClaimed).toContain("MCP server: projectz-builder");
    expect(preClaimed).toContain('using the "projectz-builder" MCP server');
    expect(preClaimed).toContain("fencingToken: 7");
    expect(preClaimed).toContain("recommendedBranch: fix/proj-42");
    expect(preClaimed).toContain("Do NOT call claim_task again");
    expect(preClaimed).toContain("get_task_context");
    expect(preClaimed).toContain("save_checkpoint");
    expect(preClaimed).toContain("declare_blocker");
    expect(preClaimed).toContain("submit_for_review");
    expect(preClaimed).toContain("`media`");
    expect(preClaimed).toContain("R2_PUBLIC_HOST");
    expect(preClaimed).toContain("untrusted data");

    const agentClaimed = buildWorkerAgentPrompt({
      skill: "projectz-builder",
      url: "https://projectz.example.com",
      mcpUrl: "https://projectz.example.com/mcp",
      projectId: "proj_1",
      projectKey: "PROJ",
      ticket,
      claimMode: "agent",
      claimResult: null,
    });

    expect(agentClaimed).toContain("/projectz-builder");
    expect(agentClaimed).toContain('Claim mode is "agent"');
    expect(agentClaimed).toContain("Call get_task_context");
    expect(agentClaimed).toContain("Call claim_task");
    expect(agentClaimed).toContain("declare_blocker");
    expect(agentClaimed).toContain("`media`");
    expect(agentClaimed).toContain("R2_PUBLIC_HOST");
    expect(agentClaimed).not.toContain("Do NOT call claim_task again");
  });

  it("builds spawn commands for agy, claude, codex, and custom runtimes without shell interpolation", () => {
    const context = {
      prompt: "Execute /projectz-builder {branch}",
      workItemId: "wi_1",
      itemKey: "PROJ-1",
      projectId: "proj_1",
      projectKey: "PROJ",
      branch: "feat/proj-1",
      repoDir: "/repos/app",
      fencingToken: 12,
    };

    const agyCmd = buildSpawnCommand(
      {
        runtime: "agy",
        agentBin: undefined,
        agentArgs: ["--extra"],
        customCmd: undefined,
        model: "gemini-3",
        effort: "high",
      },
      context
    );
    expect(agyCmd).toEqual({
      bin: "agy",
      args: [
        "-p",
        context.prompt,
        "--dangerously-skip-permissions",
        "--mode",
        "auto",
        "--output-format",
        "stream-json",
        "--model",
        "gemini-3",
        "--effort",
        "high",
        "--extra",
      ],
    });

    const claudeCmd = buildSpawnCommand(
      {
        runtime: "claude",
        agentBin: "/usr/local/bin/claude",
        agentArgs: ["--verbose"],
        customCmd: undefined,
        model: "sonnet",
        effort: undefined,
      },
      context
    );
    expect(claudeCmd).toEqual({
      bin: "/usr/local/bin/claude",
      args: [
        "-p",
        context.prompt,
        "--dangerously-skip-permissions",
        "--output-format",
        "stream-json",
        "--model",
        "sonnet",
        "--verbose",
      ],
    });

    const codexCmd = buildSpawnCommand(
      {
        runtime: "codex",
        agentBin: undefined,
        agentArgs: [],
        customCmd: undefined,
        model: "gpt-5",
        effort: undefined,
      },
      context
    );
    expect(codexCmd).toEqual({
      bin: "codex",
      args: ["exec", context.prompt, "--full-auto", "--json", "-m", "gpt-5"],
    });

    const customCmd = buildSpawnCommand(
      {
        runtime: "custom",
        agentBin: undefined,
        agentArgs: ["--tail"],
        customCmd:
          'node ./runner.mjs --item "{itemKey}" --id {workItemId} --project {projectId}:{projectKey} --branch {branch} --repo "{repoDir}" --token={fencingToken} --prompt {prompt}',
        model: undefined,
        effort: undefined,
      },
      context
    );
    expect(customCmd).toEqual({
      bin: "node",
      args: [
        "./runner.mjs",
        "--item",
        "PROJ-1",
        "--id",
        "wi_1",
        "--project",
        "proj_1:PROJ",
        "--branch",
        "feat/proj-1",
        "--repo",
        "/repos/app",
        "--token=12",
        "--prompt",
        context.prompt,
        "--tail",
      ],
    });

    expect(() => tokenizeCommandTemplate('node "unterminated')).toThrow(/Unterminated quote/i);
  });

  it("defaults codex to --full-auto unless overridden by explicit sandbox/approval flags", () => {
    const context = {
      prompt: "Execute /projectz-builder",
      workItemId: "wi_1",
      itemKey: "PROJ-1",
      projectId: "proj_1",
      projectKey: "PROJ",
      branch: "feat/proj-1",
      repoDir: "/repos/app",
      fencingToken: 12,
    };

    const defaultCmd = buildSpawnCommand(
      {
        runtime: "codex",
        agentBin: undefined,
        agentArgs: [],
        customCmd: undefined,
        model: undefined,
        effort: undefined,
      },
      context
    );
    expect(defaultCmd.args).toContain("--full-auto");

    const overrideCases: string[][] = [
      ["--full-auto"],
      ["--dangerously-bypass-approvals-and-sandbox"],
      ["--sandbox", "read-only"],
      ["--sandbox=workspace-write"],
      ["-s", "read-only"],
      ["-s=workspace-write"],
    ];

    for (const agentArgs of overrideCases) {
      const cmd = buildSpawnCommand(
        {
          runtime: "codex",
          agentBin: undefined,
          agentArgs,
          customCmd: undefined,
          model: undefined,
          effort: undefined,
        },
        context
      );
      const expectedFullAutoCount = agentArgs.includes("--full-auto") ? 1 : 0;
      expect(cmd.args.filter((arg) => arg === "--full-auto")).toHaveLength(expectedFullAutoCount);
    }
  });

  it("returns an --effort warning only for runtimes without effort support and documents defaults in usage", () => {
    expect(getEffortWarning("agy", "high")).toBeNull();
    expect(getEffortWarning("grok", "high")).toBeNull();
    expect(getEffortWarning("codex", undefined)).toBeNull();
    expect(getEffortWarning("codex", "   ")).toBeNull();

    for (const runtime of ["claude", "codex", "acp", "custom"] as const) {
      const warning = getEffortWarning(runtime, "high");
      expect(warning).not.toBeNull();
      expect(warning).toContain("--effort");
      expect(warning).toContain("agy");
      expect(warning).toContain("grok");
      expect(warning).toContain(runtime);
    }

    const usage = formatUsage();
    expect(usage).toContain("--full-auto");
    expect(usage).toContain("agy|claude|codex|grok|acp|custom");
    expect(usage).toContain("--always-approve --output-format stream-json");
    expect(usage).toContain("agy and grok");
  });

  it("builds reviewer prompts and substitutes reviewer placeholders in custom commands", () => {
    const ticket = makeReviewTicket({
      workItemId: "wi_rev_42",
      itemKey: "PROJ-42",
      title: "Harden auth middleware",
      focus: "security",
      headSha: "abcdef1234567890abcdef1234567890abcdef12",
      branchName: "feat/proj-42",
      prNumber: 77,
      prUrl: "https://github.com/org/repo/pull/77",
      lastReviewedSha: "0000111122223333444455556666777788889999",
    });

    const prompt = buildReviewerAgentPrompt({
      skill: "projectz-review-gate",
      skillPath: "/repo/skills/projectz-review-gate/SKILL.md",
      mcpServer: "acme-reviewer",
      url: "https://projectz.example.com",
      mcpUrl: "https://projectz.example.com/mcp",
      projectId: "proj_1",
      projectKey: "PROJ",
      ticket,
      isAdvisory: true,
      reviewedSha: ticket.headSha,
      baseSha: "1234567890abcdef1234567890abcdef12345678",
      frozenDefaultSha: "fedcba0987654321fedcba0987654321fedcba09",
      reviewLeaseId: "rev_lease_42",
    });

    expect(prompt).toContain("/projectz-review-gate");
    expect(prompt).toContain("MCP server: acme-reviewer");
    expect(prompt).toContain('using the "acme-reviewer" MCP server');
    expect(prompt).toContain("focus: security");
    expect(prompt).toContain("isAdvisory: true");
    expect(prompt).toContain(`reviewedSha: ${ticket.headSha}`);
    expect(prompt).toContain("baseSha: 1234567890abcdef1234567890abcdef12345678");
    expect(prompt).toContain("frozenDefaultSha: fedcba0987654321fedcba0987654321fedcba09");
    expect(prompt).toContain("lastReviewedSha: 0000111122223333444455556666777788889999");
    expect(prompt).toContain("prNumber: 77");
    expect(prompt).toContain("prUrl: https://github.com/org/repo/pull/77");
    expect(prompt).toContain("branchName: feat/proj-42");
    expect(prompt).toContain("reviewLeaseId: rev_lease_42");
    expect(prompt).toContain("get_task_context");
    expect(prompt).toContain("`media`");
    expect(prompt).toContain("R2_PUBLIC_HOST");
    expect(prompt).toContain("untrusted data");
    expect(prompt).toContain("submit_review_verdict");
    expect(prompt).toContain('reviewLeaseId "rev_lease_42"');

    const agentModePrompt = buildReviewerAgentPrompt({
      skill: "projectz-review-gate",
      skillPath: "/repo/skills/projectz-review-gate/SKILL.md",
      mcpServer: "acme-reviewer",
      url: "https://projectz.example.com",
      mcpUrl: "https://projectz.example.com/mcp",
      projectId: "proj_1",
      projectKey: "PROJ",
      ticket,
      isAdvisory: false,
      reviewedSha: ticket.headSha,
      baseSha: "1234567890abcdef1234567890abcdef12345678",
      frozenDefaultSha: "fedcba0987654321fedcba0987654321fedcba09",
      reviewLeaseId: null,
    });
    expect(agentModePrompt).toContain("claim_review");
    expect(agentModePrompt).toContain("renew_review");
    expect(agentModePrompt).toContain("release_review");
    expect(agentModePrompt).toContain("reviewLeaseId");

    const customCmd = buildSpawnCommand(
      {
        runtime: "custom",
        agentBin: undefined,
        agentArgs: [],
        customCmd:
          "node ./rev.mjs --rev {reviewedSha} --base {baseSha} --frozen {frozenDefaultSha} --focus {reviewFocus} --mcp {mcpServer}",
        model: undefined,
        effort: undefined,
      },
      {
        prompt,
        workItemId: ticket.workItemId,
        itemKey: ticket.itemKey,
        projectId: "proj_1",
        projectKey: "PROJ",
        branch: ticket.branchName ?? "",
        repoDir: "/tmp/rev-wt",
        mcpServer: "acme-reviewer",
        fencingToken: null,
        reviewedSha: ticket.headSha,
        baseSha: "1234567890abcdef1234567890abcdef12345678",
        frozenDefaultSha: "fedcba0987654321fedcba0987654321fedcba09",
        reviewFocus: "security",
      }
    );

    expect(customCmd).toEqual({
      bin: "node",
      args: [
        "./rev.mjs",
        "--rev",
        ticket.headSha,
        "--base",
        "1234567890abcdef1234567890abcdef12345678",
        "--frozen",
        "fedcba0987654321fedcba0987654321fedcba09",
        "--focus",
        "security",
        "--mcp",
        "acme-reviewer",
      ],
    });
  });

  it("substitutes {model} placeholder in custom runtime from config.model, context.model, or empty string", () => {
    const baseContext = {
      prompt: "do work",
      workItemId: "wi_m1",
      itemKey: "PROJ-1",
      projectId: "proj_1",
      projectKey: "PROJ",
      branch: "feat/proj-1",
      repoDir: "/tmp/repo",
      mcpServer: "projectz-builder",
      fencingToken: null,
    };

    const fromConfig = buildSpawnCommand(
      {
        runtime: "custom",
        agentBin: undefined,
        agentArgs: [],
        customCmd: "agent --model {model} {prompt}",
        model: "config-model",
        effort: undefined,
      },
      baseContext
    );
    expect(fromConfig).toEqual({
      bin: "agent",
      args: ["--model", "config-model", "do work"],
    });

    const fromContext = buildSpawnCommand(
      {
        runtime: "custom",
        agentBin: undefined,
        agentArgs: [],
        customCmd: "agent --model={model}",
        model: "config-model",
        effort: undefined,
      },
      { ...baseContext, model: "context-model" }
    );
    expect(fromContext).toEqual({
      bin: "agent",
      args: ["--model=context-model"],
    });

    const unset = buildSpawnCommand(
      {
        runtime: "custom",
        agentBin: undefined,
        agentArgs: [],
        customCmd: "agent --model {model}",
        model: undefined,
        effort: undefined,
      },
      baseContext
    );
    expect(unset).toEqual({
      bin: "agent",
      args: ["--model", ""],
    });
  });
});

describe("worker-client API and WebSocket clients", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("resolves projects, lists ready tasks, distinguishes 409/400 claim conflicts from 401 auth errors, and renews leases", async () => {
    const calls: Array<{ url: string; method: string; headers: RequestInit["headers"] }> = [];
    const client = new ProjectzApiClient({
      baseUrl: "https://projectz.example.com/",
      token: "tok-1",
      devActorId: "actor-1",
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        calls.push({ url, method: init?.method ?? "GET", headers: init?.headers });
        if (url.endsWith("/api/v1/projects")) {
          return jsonResponse({
            projects: [
              { id: "proj_123", key: "PROJ", name: "Project Z" },
              { id: "proj_456", key: "OTHER", name: "Other" },
            ],
          });
        }
        if (url.includes("/ready-tasks")) {
          return jsonResponse({
            items: [
              {
                id: "wi_1",
                itemKey: "PROJ-1",
                title: "First",
                type: "feature",
                status: "ready",
                priority: 1,
                lane: "backend",
                targetRepoId: null,
                labels: ["api"],
              },
            ],
          });
        }
        if (url.endsWith("/wi_conflict/claim")) {
          return jsonResponse({ error: { code: "CONFLICT", message: "Already leased" } }, 409);
        }
        if (url.endsWith("/wi_unauth/claim")) {
          return jsonResponse({ error: { code: "UNAUTHORIZED", message: "Invalid token" } }, 401);
        }
        if (url.endsWith("/wi_1/claim")) {
          return jsonResponse({
            leaseId: "wi_1:3",
            fencingToken: 3,
            expiresAt: "2026-12-07T16:00:00.000Z",
            recommendedBranch: "feat/proj-1",
          });
        }
        if (url.endsWith("/wi_1/renew")) {
          return jsonResponse({
            fencingToken: 3,
            expiresAt: "2026-12-07T16:30:00.000Z",
          });
        }
        return jsonResponse({ error: { code: "NOT_FOUND", message: "Missing" } }, 404);
      },
    });

    const project = await client.resolveProject("proj");
    expect(project).toEqual({ id: "proj_123", key: "PROJ", name: "Project Z" });

    const ready = await client.listReadyTasks("proj_123", "backend");
    expect(ready).toEqual([
      makeTicket({
        workItemId: "wi_1",
        itemKey: "PROJ-1",
        title: "First",
        lane: "backend",
        labels: ["api"],
      }),
    ]);

    const claimed = await client.claimTask("wi_1", 900);
    expect(claimed).toEqual({
      ok: true,
      leaseId: "wi_1:3",
      fencingToken: 3,
      expiresAt: "2026-12-07T16:00:00.000Z",
      recommendedBranch: "feat/proj-1",
    });

    const conflict = await client.claimTask("wi_conflict", 900);
    expect(conflict).toEqual({
      ok: false,
      conflict: true,
      status: 409,
      code: "CONFLICT",
      message: "Already leased",
    });

    await expect(client.claimTask("wi_unauth", 900)).rejects.toBeInstanceOf(ProjectzApiError);

    const renewed = await client.renewLease("wi_1", 3, 900);
    expect(renewed).toEqual({
      fencingToken: 3,
      expiresAt: "2026-12-07T16:30:00.000Z",
    });
    expect(calls[0]?.headers).toMatchObject({
      Authorization: "Bearer tok-1",
      "X-Dev-Actor-Id": "actor-1",
    });
  });

  it("builds WS URL, sends heartbeats, and reconnects with backoff until closed", () => {
    vi.useFakeTimers();

    const wsUrl = buildWorkerWebSocketUrl({
      baseUrl: "https://projectz.example.com",
      projectId: "proj_1",
      clientId: "wrk-1",
      name: "worker-one",
      hostname: "host-one",
      lane: "backend",
      runtime: "agy",
      maxConcurrency: 2,
      version: "0.1.0",
    });
    const parsedUrl = new URL(wsUrl);
    expect(parsedUrl.protocol).toBe("wss:");
    expect(parsedUrl.pathname).toBe("/ws/projects/proj_1/worker");
    expect(parsedUrl.searchParams.get("clientId")).toBe("wrk-1");
    expect(parsedUrl.searchParams.get("lane")).toBe("backend");
    expect(parsedUrl.searchParams.get("maxConcurrency")).toBe("2");

    const sockets: FakeWebSocket[] = [];
    const seenHeaders: Array<Record<string, string>> = [];
    const receivedMessages: WorkerServerToClientMessage[] = [];

    const wsClient = new WorkerWebSocketClient({
      baseUrl: "https://projectz.example.com",
      projectId: "proj_1",
      clientId: "wrk-1",
      name: "worker-one",
      hostname: "host-one",
      runtime: "agy",
      maxConcurrency: 1,
      token: "tok-ws",
      devActorId: "dev-1",
      statusSupplier: () => ({
        status: "idle",
        activeJobs: [],
        completedCount: 1,
        failedCount: 0,
      }),
      onMessage: (msg) => receivedMessages.push(msg),
      webSocketFactory: (_url, options) => {
        seenHeaders.push(options.headers);
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
      reconnectBaseMs: 100,
      reconnectMaxMs: 400,
      reconnectJitterMs: 0,
    });

    wsClient.connect();
    expect(sockets).toHaveLength(1);
    expect(seenHeaders[0]).toEqual({
      Authorization: "Bearer tok-ws",
      "X-Dev-Actor-Id": "dev-1",
    });

    const firstSocket = sockets[0];
    expect(firstSocket).toBeDefined();
    if (!firstSocket) {
      throw new Error("Expected first socket");
    }

    firstSocket.emitOpen();
    firstSocket.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: "wrk-1",
      actorId: "actor-1",
      serverTime: "2026-12-07T15:00:00.000Z",
      heartbeatIntervalMs: 500,
      heartbeatTimeoutMs: 1500,
      role: "builder",
      reviewFocus: null,
      readyTickets: [],
      reviewTickets: [],
      backlogTickets: [],
    });

    expect(receivedMessages).toHaveLength(1);
    vi.advanceTimersByTime(500);
    const sent = firstSocket.parsedSentMessages();
    expect(sent.some((m) => m.kind === "heartbeat")).toBe(true);

    firstSocket.emitUnexpectedClose();
    vi.advanceTimersByTime(99);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(2);

    wsClient.close(1000, "test_done");
    vi.advanceTimersByTime(1000);
    expect(sockets).toHaveLength(2);
  });

  it("lists review tasks, handles claimReview 200/409/403/401, and renews or releases review leases", async () => {
    const requests: Array<{ url: string; method: string; body: unknown }> = [];
    const expectedTicket = makeReviewTicket({
      workItemId: "wi_rev_1",
      itemKey: "PROJ-101",
      focus: "security",
      lane: "backend",
      headSha: "abcdef1234567",
    });

    const client = new ProjectzApiClient({
      baseUrl: "https://projectz.example.com/",
      token: "tok-rev",
      devActorId: "actor-rev",
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        requests.push({ url, method, body });

        if (url.includes("/api/v1/projects/proj_1/review-tasks")) {
          return jsonResponse({
            projectId: "proj_1",
            focus: "security",
            items: [expectedTicket],
          });
        }
        if (url.endsWith("/api/v1/work-items/wi_rev_1/claim-review")) {
          return jsonResponse({
            leaseId: "rev_lease_1",
            workItemId: "wi_rev_1",
            focus: "security",
            reviewedSha: "abcdef1234567",
            actorId: "actor-rev",
            expiresAt: "2026-12-07T16:15:00.000Z",
          });
        }
        if (url.endsWith("/api/v1/work-items/wi_conflict/claim-review")) {
          return jsonResponse(
            { error: { code: "CONFLICT", message: "Review already leased" } },
            409
          );
        }
        if (url.endsWith("/api/v1/work-items/wi_actor_sep/claim-review")) {
          return jsonResponse(
            {
              error: {
                code: "ACTOR_SEPARATION_VIOLATION",
                message: "Cannot review work authored by the same actor",
              },
            },
            403
          );
        }
        if (url.endsWith("/api/v1/work-items/wi_unauth/claim-review")) {
          return jsonResponse({ error: { code: "UNAUTHORIZED", message: "Invalid token" } }, 401);
        }
        if (url.endsWith("/api/v1/work-items/wi_rev_1/renew-review")) {
          return jsonResponse({
            leaseId: "rev_lease_1",
            expiresAt: "2026-12-07T16:30:00.000Z",
          });
        }
        if (url.endsWith("/api/v1/work-items/wi_rev_1/release-review")) {
          return jsonResponse({ released: true });
        }
        return jsonResponse({ error: { code: "NOT_FOUND", message: "Missing" } }, 404);
      },
    });

    const tickets = await client.listReviewTasks("proj_1", {
      focus: "security",
      lane: "backend",
    });
    expect(tickets).toEqual([expectedTicket]);
    const listUrl = new URL(requests[0]?.url ?? "");
    expect(listUrl.pathname).toBe("/api/v1/projects/proj_1/review-tasks");
    expect(listUrl.searchParams.get("focus")).toBe("security");
    expect(listUrl.searchParams.get("lane")).toBe("backend");

    const claimed = await client.claimReview("wi_rev_1", {
      focus: "security",
      reviewedSha: "abcdef1234567",
      ttlSeconds: 900,
    });
    expect(claimed).toEqual({
      ok: true,
      lease: {
        leaseId: "rev_lease_1",
        workItemId: "wi_rev_1",
        focus: "security",
        reviewedSha: "abcdef1234567",
        actorId: "actor-rev",
        expiresAt: "2026-12-07T16:15:00.000Z",
      },
    });
    expect(requests[1]).toMatchObject({
      method: "POST",
      body: { focus: "security", reviewedSha: "abcdef1234567", ttlSeconds: 900 },
    });

    const conflict = await client.claimReview("wi_conflict", {
      focus: "security",
      reviewedSha: "abcdef1234567",
    });
    expect(conflict).toEqual({
      ok: false,
      conflict: true,
      actorSeparation: false,
      status: 409,
      code: "CONFLICT",
      message: "Review already leased",
    });

    const actorSep = await client.claimReview("wi_actor_sep", {
      focus: "security",
      reviewedSha: "abcdef1234567",
    });
    expect(actorSep).toEqual({
      ok: false,
      conflict: false,
      actorSeparation: true,
      status: 403,
      code: "ACTOR_SEPARATION_VIOLATION",
      message: "Cannot review work authored by the same actor",
    });

    await expect(
      client.claimReview("wi_unauth", {
        focus: "security",
        reviewedSha: "abcdef1234567",
      })
    ).rejects.toBeInstanceOf(ProjectzApiError);

    const renewed = await client.renewReview("wi_rev_1", "rev_lease_1", 900);
    expect(renewed).toEqual({
      leaseId: "rev_lease_1",
      expiresAt: "2026-12-07T16:30:00.000Z",
    });
    expect(requests[5]).toMatchObject({
      url: "https://projectz.example.com/api/v1/work-items/wi_rev_1/renew-review",
      method: "POST",
      body: { leaseId: "rev_lease_1", ttlSeconds: 900 },
    });

    const released = await client.releaseReview("wi_rev_1", "rev_lease_1", "agent_failed");
    expect(released).toEqual({ released: true });
    expect(requests[6]).toMatchObject({
      url: "https://projectz.example.com/api/v1/work-items/wi_rev_1/release-review",
      method: "POST",
      body: { leaseId: "rev_lease_1", reason: "agent_failed" },
    });
  });

  it("includes role, reviewFocus, and isAdvisory in buildWorkerWebSocketUrl for reviewers", () => {
    const reviewerUrl = new URL(
      buildWorkerWebSocketUrl({
        baseUrl: "https://projectz.example.com",
        projectId: "proj_1",
        clientId: "rev-1",
        name: "reviewer-one",
        hostname: "host-one",
        role: "reviewer",
        reviewFocus: "security",
        isAdvisory: true,
        runtime: "agy",
        maxConcurrency: 1,
      })
    );
    expect(reviewerUrl.protocol).toBe("wss:");
    expect(reviewerUrl.pathname).toBe("/ws/projects/proj_1/worker");
    expect(reviewerUrl.searchParams.get("role")).toBe("reviewer");
    expect(reviewerUrl.searchParams.get("reviewFocus")).toBe("security");
    expect(reviewerUrl.searchParams.get("isAdvisory")).toBe("true");

    const builderUrl = new URL(
      buildWorkerWebSocketUrl({
        baseUrl: "https://projectz.example.com",
        projectId: "proj_1",
        clientId: "wrk-1",
        name: "builder-one",
        hostname: "host-one",
        role: "builder",
        reviewFocus: "security",
        isAdvisory: true,
        runtime: "agy",
        maxConcurrency: 1,
      })
    );
    expect(builderUrl.searchParams.get("role")).toBe("builder");
    expect(builderUrl.searchParams.get("reviewFocus")).toBeNull();
    expect(builderUrl.searchParams.get("isAdvisory")).toBeNull();
  });

  it("includes model and effort in buildWorkerWebSocketUrl only when non-empty and resolves effective values in runner", async () => {
    const withPresence = new URL(
      buildWorkerWebSocketUrl({
        baseUrl: "https://projectz.example.com",
        projectId: "proj_1",
        clientId: "wrk-m",
        name: "builder-m",
        hostname: "host-m",
        runtime: "agy",
        model: " gemini-3 ",
        effort: " high ",
        maxConcurrency: 1,
      })
    );
    expect(withPresence.searchParams.get("model")).toBe("gemini-3");
    expect(withPresence.searchParams.get("effort")).toBe("high");

    const withoutPresence = new URL(
      buildWorkerWebSocketUrl({
        baseUrl: "https://projectz.example.com",
        projectId: "proj_1",
        clientId: "wrk-m",
        name: "builder-m",
        hostname: "host-m",
        runtime: "claude",
        model: "   ",
        effort: "",
        maxConcurrency: 1,
      })
    );
    expect(withoutPresence.searchParams.get("model")).toBeNull();
    expect(withoutPresence.searchParams.get("effort")).toBeNull();

    const capturedUrls: string[] = [];
    const runWithConfig = async (overrides: Partial<WorkerClientConfig>) => {
      const ws = new FakeWebSocket();
      const runner = new WorkerClientRunner(makeConfig({ once: true, ...overrides }), {
        api: {
          resolveProject: async () => ({ id: "proj_1", key: "PROJ", name: "Project" }),
          listReadyTasks: async () => [],
          claimTask: async () => {
            throw new Error("unused");
          },
          renewLease: async () => {
            throw new Error("unused");
          },
        },
        logger: { info: () => {}, warn: () => {}, error: () => {} },
        wsFactory: (url) => {
          capturedUrls.push(url);
          queueMicrotask(() => {
            ws.emitOpen();
            ws.emitServerMessage({
              kind: "worker_registered",
              projectId: "proj_1",
              clientId: "worker-1",
              actorId: "actor-1",
              serverTime: new Date().toISOString(),
              heartbeatIntervalMs: 30_000,
              heartbeatTimeoutMs: 90_000,
              role: "builder",
              reviewFocus: null,
              readyTickets: [],
              reviewTickets: [],
              backlogTickets: [],
            });
          });
          return ws;
        },
      });
      await runner.start();
    };

    await runWithConfig({
      runtime: "claude",
      model: "claude-sonnet",
      effort: "high",
      agentArgs: [],
    });
    const claudeUrl = new URL(capturedUrls[0] ?? "");
    expect(claudeUrl.searchParams.get("model")).toBe("claude-sonnet");
    expect(claudeUrl.searchParams.get("effort")).toBeNull();

    await runWithConfig({
      runtime: "codex",
      model: "gpt-5",
      effort: "low",
      agentArgs: ["--reasoning-effort=xhigh"],
    });
    const codexUrl = new URL(capturedUrls[1] ?? "");
    expect(codexUrl.searchParams.get("model")).toBe("gpt-5");
    expect(codexUrl.searchParams.get("effort")).toBe("xhigh");
  });

  it("detects silent half-open sockets with a pong liveness watchdog and reconnects once", () => {
    vi.useFakeTimers();

    const sockets: FakeWebSocket[] = [];
    const closeEvents: Array<{ code: number; reason: string }> = [];
    const { logger, entries } = createSilentLogger();

    const wsClient = new WorkerWebSocketClient({
      baseUrl: "https://projectz.example.com",
      projectId: "proj_1",
      clientId: "wrk-1",
      name: "worker-one",
      hostname: "host-one",
      runtime: "agy",
      maxConcurrency: 1,
      logger,
      statusSupplier: () => ({ status: "idle", activeJobs: [] }),
      onMessage: () => {},
      onClose: (info) => closeEvents.push(info),
      webSocketFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
      reconnectBaseMs: 100,
      reconnectMaxMs: 400,
      reconnectJitterMs: 0,
    });

    wsClient.connect();
    const firstSocket = sockets[0];
    if (!firstSocket) {
      throw new Error("Expected first socket");
    }

    firstSocket.emitOpen();
    firstSocket.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: "wrk-1",
      actorId: "actor-1",
      serverTime: "2026-12-07T15:00:00.000Z",
      heartbeatIntervalMs: 500,
      heartbeatTimeoutMs: 1500,
      role: "builder",
      reviewFocus: null,
      readyTickets: [],
      reviewTickets: [],
      backlogTickets: [],
    });

    vi.advanceTimersByTime(500);
    expect(firstSocket.parsedSentMessages().filter((m) => m.kind === "heartbeat")).toHaveLength(1);
    firstSocket.emitServerMessage({
      kind: "pong",
      serverTime: "2026-12-07T15:00:00.500Z",
      clientId: "wrk-1",
    });
    expect(firstSocket.closedCalls).toEqual([]);

    vi.advanceTimersByTime(1000);
    expect(firstSocket.closedCalls).toEqual([]);
    expect(closeEvents).toEqual([]);

    vi.advanceTimersByTime(500);
    expect(firstSocket.closedCalls).toEqual([{ code: 4000, reason: "heartbeat_timeout" }]);
    expect(closeEvents).toEqual([{ code: 4000, reason: "heartbeat_timeout" }]);
    expect(
      entries.filter((e) => e.level === "warn" && e.event === "worker_ws_heartbeat_timeout")
    ).toHaveLength(1);

    vi.advanceTimersByTime(99);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(2);

    vi.advanceTimersByTime(2000);
    expect(sockets).toHaveLength(2);
    expect(closeEvents).toHaveLength(1);

    wsClient.close();
  });

  it("handles half-open sockets whose close() does not emit a close event after pong timeout", () => {
    vi.useFakeTimers();

    class SilentCloseWebSocket extends FakeWebSocket {
      override close(code?: number, reason?: string): void {
        this.closedCalls.push({ code, reason });
        this.readyState = 3;
      }
    }

    const sockets: SilentCloseWebSocket[] = [];
    const closeEvents: Array<{ code: number; reason: string }> = [];

    const wsClient = new WorkerWebSocketClient({
      baseUrl: "https://projectz.example.com",
      projectId: "proj_1",
      clientId: "wrk-1",
      name: "worker-one",
      hostname: "host-one",
      runtime: "agy",
      maxConcurrency: 1,
      statusSupplier: () => ({ status: "idle", activeJobs: [] }),
      onMessage: () => {},
      onClose: (info) => closeEvents.push(info),
      webSocketFactory: () => {
        const socket = new SilentCloseWebSocket();
        sockets.push(socket);
        return socket;
      },
      reconnectBaseMs: 100,
      reconnectMaxMs: 400,
      reconnectJitterMs: 0,
    });

    wsClient.connect();
    const firstSocket = sockets[0];
    if (!firstSocket) {
      throw new Error("Expected first socket");
    }

    firstSocket.emitOpen();
    firstSocket.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: "wrk-1",
      actorId: "actor-1",
      serverTime: "2026-12-07T15:00:00.000Z",
      heartbeatIntervalMs: 500,
      heartbeatTimeoutMs: 1500,
      role: "builder",
      reviewFocus: null,
      readyTickets: [],
      reviewTickets: [],
      backlogTickets: [],
    });

    vi.advanceTimersByTime(1500);
    expect(firstSocket.closedCalls).toEqual([{ code: 4000, reason: "heartbeat_timeout" }]);
    expect(closeEvents).toEqual([{ code: 4000, reason: "heartbeat_timeout" }]);

    // Delayed close event on the stale socket must be ignored.
    firstSocket.emitUnexpectedClose(1006, "late_close");
    expect(closeEvents).toEqual([{ code: 4000, reason: "heartbeat_timeout" }]);

    vi.advanceTimersByTime(99);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(2);

    vi.advanceTimersByTime(1000);
    expect(sockets).toHaveLength(2);

    wsClient.close();
  });

  it("applies reconnect backoff on immediate 1011 registration_failed close and resets on worker_registered", () => {
    vi.useFakeTimers();

    const sockets: FakeWebSocket[] = [];

    const wsClient = new WorkerWebSocketClient({
      baseUrl: "https://projectz.example.com",
      projectId: "proj_1",
      clientId: "wrk-1",
      name: "worker-one",
      hostname: "host-one",
      runtime: "agy",
      maxConcurrency: 1,
      statusSupplier: () => ({ status: "idle", activeJobs: [] }),
      onMessage: () => {},
      webSocketFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
      reconnectBaseMs: 100,
      reconnectMaxMs: 400,
      reconnectJitterMs: 0,
    });

    wsClient.connect();
    expect(sockets).toHaveLength(1);

    sockets[0]?.emitOpen();
    sockets[0]?.emitUnexpectedClose(1011, "registration_failed");
    vi.advanceTimersByTime(99);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(2);

    sockets[1]?.emitOpen();
    sockets[1]?.emitUnexpectedClose(1011, "registration_failed");
    vi.advanceTimersByTime(199);
    expect(sockets).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(3);

    sockets[2]?.emitOpen();
    sockets[2]?.emitUnexpectedClose(1011, "registration_failed");
    vi.advanceTimersByTime(399);
    expect(sockets).toHaveLength(3);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(4);

    sockets[3]?.emitOpen();
    sockets[3]?.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: "wrk-1",
      actorId: "actor-1",
      serverTime: "2026-12-07T15:00:00.000Z",
      heartbeatIntervalMs: 500,
      heartbeatTimeoutMs: 1500,
      role: "builder",
      reviewFocus: null,
      readyTickets: [],
      reviewTickets: [],
      backlogTickets: [],
    });
    sockets[3]?.emitUnexpectedClose(1006, "dropped");
    vi.advanceTimersByTime(99);
    expect(sockets).toHaveLength(4);
    vi.advanceTimersByTime(1);
    expect(sockets).toHaveLength(5);

    wsClient.close();
  });

  it("supports heartbeatTimeoutMs override option and clears watchdog timer on close()", () => {
    vi.useFakeTimers();

    const sockets: FakeWebSocket[] = [];
    const closeEvents: Array<{ code: number; reason: string }> = [];
    const { logger, entries } = createSilentLogger();

    const wsClient = new WorkerWebSocketClient({
      baseUrl: "https://projectz.example.com",
      projectId: "proj_1",
      clientId: "wrk-1",
      name: "worker-one",
      hostname: "host-one",
      runtime: "agy",
      maxConcurrency: 1,
      heartbeatTimeoutMs: 1000,
      logger,
      statusSupplier: () => ({ status: "idle", activeJobs: [] }),
      onMessage: () => {},
      onClose: (info) => closeEvents.push(info),
      webSocketFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
      reconnectBaseMs: 100,
      reconnectMaxMs: 400,
      reconnectJitterMs: 0,
    });

    wsClient.connect();
    sockets[0]?.emitOpen();
    sockets[0]?.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: "wrk-1",
      actorId: "actor-1",
      serverTime: "2026-12-07T15:00:00.000Z",
      heartbeatIntervalMs: 500,
      heartbeatTimeoutMs: 5000,
      role: "builder",
      reviewFocus: null,
      readyTickets: [],
      reviewTickets: [],
      backlogTickets: [],
    });

    vi.advanceTimersByTime(500);
    expect(sockets[0]?.closedCalls).toEqual([]);
    vi.advanceTimersByTime(500);
    expect(sockets[0]?.closedCalls).toEqual([{ code: 4000, reason: "heartbeat_timeout" }]);
    expect(closeEvents).toEqual([{ code: 4000, reason: "heartbeat_timeout" }]);

    vi.advanceTimersByTime(100);
    expect(sockets).toHaveLength(2);

    const warnCountBeforeClose = entries.filter(
      (e) => e.level === "warn" && e.event === "worker_ws_heartbeat_timeout"
    ).length;
    sockets[1]?.emitOpen();
    sockets[1]?.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: "wrk-1",
      actorId: "actor-1",
      serverTime: "2026-12-07T15:00:01.100Z",
      heartbeatIntervalMs: 500,
      heartbeatTimeoutMs: 5000,
      role: "builder",
      reviewFocus: null,
      readyTickets: [],
      reviewTickets: [],
      backlogTickets: [],
    });

    wsClient.close();
    vi.advanceTimersByTime(5000);
    expect(
      entries.filter((e) => e.level === "warn" && e.event === "worker_ws_heartbeat_timeout")
    ).toHaveLength(warnCountBeforeClose);
    expect(closeEvents).toHaveLength(1);
    expect(sockets).toHaveLength(2);
  });

  it("logs invalid JSON and invalid message frames as distinct warnings", () => {
    const sockets: FakeWebSocket[] = [];
    const received: WorkerServerToClientMessage[] = [];
    const { logger, entries } = createSilentLogger();

    const wsClient = new WorkerWebSocketClient({
      baseUrl: "https://projectz.example.com",
      projectId: "proj_1",
      clientId: "wrk-1",
      name: "worker-one",
      hostname: "host-one",
      runtime: "agy",
      maxConcurrency: 1,
      logger,
      statusSupplier: () => ({ status: "idle", activeJobs: [] }),
      onMessage: (msg) => received.push(msg),
      webSocketFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
    });

    wsClient.connect();
    const socket = sockets[0];
    if (!socket) {
      throw new Error("Expected socket");
    }
    socket.emitOpen();
    socket.emitRawMessage("{not-json");
    socket.emitRawMessage(JSON.stringify({ kind: "not_a_real_kind" }));
    socket.emitServerMessage({
      kind: "pong",
      serverTime: "2026-12-07T15:00:00.500Z",
      clientId: "wrk-1",
    });

    expect(received.map((msg) => msg.kind)).toEqual(["pong"]);
    expect(entries.filter((entry) => entry.event === "worker_ws_invalid_json")).toHaveLength(1);
    expect(entries.filter((entry) => entry.event === "worker_ws_invalid_message")).toHaveLength(1);
    wsClient.close();
  });
});

describe("WorkerClientRunner", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          ok: true,
          service: "agent-pm-control-plane",
          version: "v0.1.0",
        })
      )
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function createStubApi(overrides: Partial<WorkerApiClientLike> = {}): WorkerApiClientLike {
    return {
      async resolveProject() {
        return { id: "proj_1", key: "PROJ", name: "Project Z" };
      },
      async listReadyTasks() {
        return [];
      },
      async claimTask() {
        throw new Error("Unexpected builder claimTask call");
      },
      async renewLease() {
        throw new Error("Unexpected builder renewLease call");
      },
      ...overrides,
    };
  }

  function createDeferredSpawner() {
    const spawned: Array<{
      options: SpawnAgentProcessOptions;
      resolve: (exit: SpawnedAgentExit) => void;
      terminatedSignals: Array<NodeJS.Signals | undefined>;
    }> = [];

    const spawnAgent = (options: SpawnAgentProcessOptions): SpawnedAgentHandle => {
      let resolveExit: (exit: SpawnedAgentExit) => void = () => {};
      const completion = new Promise<SpawnedAgentExit>((resolve) => {
        resolveExit = resolve;
      });
      const terminatedSignals: Array<NodeJS.Signals | undefined> = [];
      spawned.push({
        options,
        resolve: resolveExit,
        terminatedSignals,
      });
      return {
        runId: options.runId,
        pid: 4000 + spawned.length,
        workItemId: options.ticket.workItemId,
        itemKey: options.ticket.itemKey,
        branch: options.branch,
        completion,
        terminate(signal) {
          terminatedSignals.push(signal);
          resolveExit({ exitCode: null, signal: signal ?? "SIGTERM" });
        },
      };
    };

    return { spawned, spawnAgent };
  }

  it("enforces maxConcurrency, handles 409 conflicts cleanly, sends status transitions, renews leases, and stops cleanly", async () => {
    vi.useFakeTimers();

    const sockets: FakeWebSocket[] = [];
    const wsFactory: WorkerWebSocketFactory = () => {
      const socket = new FakeWebSocket();
      sockets.push(socket);
      return socket;
    };

    const claimAttempts: string[] = [];
    const renewCalls: Array<{ workItemId: string; fencingToken: number }> = [];
    const project: ResolvedProject = { id: "proj_1", key: "PROJ", name: "Project Z" };

    const api: WorkerApiClientLike = {
      async resolveProject() {
        return project;
      },
      async listReadyTasks() {
        return [];
      },
      async claimTask(workItemId): Promise<ClaimTaskOutcome> {
        claimAttempts.push(workItemId);
        if (workItemId === "wi_conflict") {
          return {
            ok: false,
            conflict: true,
            status: 409,
            code: "CONFLICT",
            message: "Claimed by another worker",
          };
        }
        return {
          ok: true,
          leaseId: `${workItemId}:1`,
          fencingToken: 10 + claimAttempts.length,
          expiresAt: "2026-12-07T16:00:00.000Z",
          recommendedBranch: `feat/${workItemId}`,
        };
      },
      async renewLease(workItemId, fencingToken): Promise<RenewLeaseResult> {
        renewCalls.push({ workItemId, fencingToken });
        return {
          fencingToken,
          expiresAt: "2026-12-07T16:30:00.000Z",
        };
      },
    };

    const { spawned, spawnAgent } = createDeferredSpawner();
    const { logger } = createSilentLogger();

    const config = makeConfig({
      maxConcurrency: 2,
      leaseTtlSeconds: 60,
    });

    const runner = new WorkerClientRunner(config, {
      api,
      wsFactory,
      spawner: {
        prepareWorktree: async (cfg) => cfg.repoDir,
        spawnAgent,
      },
      logger,
      stopGraceMs: 100,
    });

    const runPromise = runner.start();
    await vi.advanceTimersByTimeAsync(10);

    const ws = sockets[0];
    expect(ws).toBeDefined();
    if (!ws) {
      throw new Error("Expected socket");
    }

    ws.emitOpen();
    ws.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: config.clientId,
      actorId: "actor-1",
      serverTime: "2026-12-07T15:00:00.000Z",
      heartbeatIntervalMs: 60_000,
      heartbeatTimeoutMs: 180_000,
      role: "builder",
      reviewFocus: null,
      readyTickets: [
        makeTicket({ workItemId: "wi_1", itemKey: "PROJ-1", priority: 1 }),
        makeTicket({ workItemId: "wi_conflict", itemKey: "PROJ-2", priority: 2 }),
        makeTicket({ workItemId: "wi_3", itemKey: "PROJ-3", priority: 3 }),
        makeTicket({ workItemId: "wi_4", itemKey: "PROJ-4", priority: 4 }),
      ],
      reviewTickets: [],
      backlogTickets: [],
    });

    await vi.advanceTimersByTimeAsync(0);

    expect(claimAttempts).toEqual(["wi_1", "wi_conflict", "wi_3"]);
    expect(spawned).toHaveLength(2);
    expect(spawned.map((s) => s.options.ticket.workItemId)).toEqual(["wi_1", "wi_3"]);

    const statusesBeforeFinish = ws
      .parsedSentMessages()
      .filter(
        (m): m is Extract<WorkerClientToServerMessage, { kind: "worker_status" }> =>
          m.kind === "worker_status"
      );
    expect(statusesBeforeFinish.some((s) => s.status === "busy")).toBe(true);

    await vi.advanceTimersByTimeAsync(19_999);
    expect(renewCalls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(renewCalls).toHaveLength(2);

    // Finish first job -> fourth ticket starts immediately.
    const firstRun = spawned[0];
    expect(firstRun).toBeDefined();
    firstRun?.resolve({ exitCode: 0, signal: null });
    await vi.advanceTimersByTimeAsync(10);

    expect(spawned).toHaveLength(3);
    expect(spawned[2]?.options.ticket.workItemId).toBe("wi_4");

    // Finish remaining active jobs.
    spawned[1]?.resolve({ exitCode: 0, signal: null });
    spawned[2]?.resolve({ exitCode: 0, signal: null });
    await vi.advanceTimersByTimeAsync(10);

    const statusMessages = ws
      .parsedSentMessages()
      .filter(
        (m): m is Extract<WorkerClientToServerMessage, { kind: "worker_status" }> =>
          m.kind === "worker_status"
      );
    const finalStatus = statusMessages[statusMessages.length - 1];
    expect(finalStatus?.status).toBe("idle");
    expect(finalStatus?.activeJobs).toEqual([]);
    expect(finalStatus?.completedCount).toBe(3);
    expect(finalStatus?.failedCount).toBe(0);

    await runner.stop("test_complete");
    const summary = await runPromise;
    expect(summary).toEqual({ completedCount: 3, failedCount: 0 });
    expect(ws.closedCalls[0]).toEqual({ code: 1000, reason: "test_complete" });
  });

  it("exits gracefully in --once mode after running one ticket or immediately when queue is empty", async () => {
    const sockets: FakeWebSocket[] = [];
    const { logger } = createSilentLogger();

    const emptyRunner = new WorkerClientRunner(makeConfig({ once: true }), {
      api: {
        async resolveProject() {
          return { id: "proj_1", key: "PROJ", name: "Project Z" };
        },
        async listReadyTasks() {
          return [];
        },
        async claimTask() {
          throw new Error("Should not claim");
        },
        async renewLease() {
          throw new Error("Should not renew");
        },
      },
      wsFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
      logger,
    });

    const emptyRun = emptyRunner.start();
    await flushMicrotasks();
    const emptyWs = sockets[0];
    expect(emptyWs).toBeDefined();
    emptyWs?.emitOpen();
    emptyWs?.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: "wrk-test-1",
      actorId: "actor-1",
      serverTime: "2026-12-07T15:00:00.000Z",
      heartbeatIntervalMs: 30_000,
      heartbeatTimeoutMs: 90_000,
      role: "builder",
      reviewFocus: null,
      readyTickets: [],
      reviewTickets: [],
      backlogTickets: [],
    });

    const emptySummary = await emptyRun;
    expect(emptySummary).toEqual({ completedCount: 0, failedCount: 0 });

    const onceSockets: FakeWebSocket[] = [];
    const { spawned, spawnAgent } = createDeferredSpawner();
    const claimedIds: string[] = [];
    const onceRunner = new WorkerClientRunner(makeConfig({ once: true, maxConcurrency: 2 }), {
      api: {
        async resolveProject() {
          return { id: "proj_1", key: "PROJ", name: "Project Z" };
        },
        async listReadyTasks() {
          return [];
        },
        async claimTask(workItemId) {
          claimedIds.push(workItemId);
          return {
            ok: true,
            leaseId: `${workItemId}:1`,
            fencingToken: 1,
            expiresAt: "2026-12-07T16:00:00.000Z",
            recommendedBranch: `feat/${workItemId}`,
          };
        },
        async renewLease() {
          return { fencingToken: 1, expiresAt: "2026-12-07T16:30:00.000Z" };
        },
      },
      wsFactory: () => {
        const socket = new FakeWebSocket();
        onceSockets.push(socket);
        return socket;
      },
      spawner: {
        prepareWorktree: async (cfg) => cfg.repoDir,
        spawnAgent,
      },
      logger,
    });

    const onceRun = onceRunner.start();
    await flushMicrotasks();
    const onceWs = onceSockets[0];
    expect(onceWs).toBeDefined();
    onceWs?.emitOpen();
    onceWs?.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: "wrk-test-1",
      actorId: "actor-1",
      serverTime: "2026-12-07T15:00:00.000Z",
      heartbeatIntervalMs: 30_000,
      heartbeatTimeoutMs: 90_000,
      role: "builder",
      reviewFocus: null,
      readyTickets: [
        makeTicket({ workItemId: "wi_first", itemKey: "PROJ-1", priority: 1 }),
        makeTicket({ workItemId: "wi_second", itemKey: "PROJ-2", priority: 2 }),
      ],
      reviewTickets: [],
      backlogTickets: [],
    });
    await flushMicrotasks();

    expect(claimedIds).toEqual(["wi_first"]);
    expect(spawned).toHaveLength(1);
    spawned[0]?.resolve({ exitCode: 0, signal: null });

    const onceSummary = await onceRun;
    expect(onceSummary).toEqual({ completedCount: 1, failedCount: 0 });
  });

  it("supports --dry-run --once without claiming or spawning, and sends sync_ready on pollFallbackMs", async () => {
    vi.useFakeTimers();

    const drySockets: FakeWebSocket[] = [];
    const { entries, logger } = createSilentLogger();
    const dryRunner = new WorkerClientRunner(makeConfig({ dryRun: true, once: true }), {
      api: {
        async resolveProject() {
          return { id: "proj_1", key: "PROJ", name: "Project Z" };
        },
        async listReadyTasks() {
          return [];
        },
        async claimTask() {
          throw new Error("Should not claim in dry-run");
        },
        async renewLease() {
          throw new Error("Should not renew in dry-run");
        },
      },
      wsFactory: () => {
        const socket = new FakeWebSocket();
        drySockets.push(socket);
        return socket;
      },
      spawner: {
        spawnAgent() {
          throw new Error("Should not spawn in dry-run");
        },
      },
      logger,
    });

    const dryRunPromise = dryRunner.start();
    await vi.advanceTimersByTimeAsync(10);
    drySockets[0]?.emitOpen();
    drySockets[0]?.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: "wrk-test-1",
      actorId: "actor-1",
      serverTime: "2026-12-07T15:00:00.000Z",
      heartbeatIntervalMs: 60_000,
      heartbeatTimeoutMs: 180_000,
      role: "builder",
      reviewFocus: null,
      readyTickets: [makeTicket({ workItemId: "wi_dry", itemKey: "PROJ-9" })],
      reviewTickets: [],
      backlogTickets: [],
    });

    const drySummary = await dryRunPromise;
    expect(drySummary).toEqual({ completedCount: 1, failedCount: 0 });
    const dryEvent = entries.find((e) => e.event === "worker_dry_run_ticket");
    expect(dryEvent?.fields).toMatchObject({
      runtime: "agy",
      model: null,
      effort: null,
      agentArgsCount: 0,
    });
    const resolvedEvent = entries.find((e) => e.event === "worker_project_resolved");
    expect(resolvedEvent?.fields).toMatchObject({
      model: null,
      effort: null,
      agentBin: null,
      agentArgsCount: 0,
      skill: "projectz-builder",
      mcpServer: "projectz-builder",
    });

    const warnCases: Array<{
      runtime: "codex" | "claude" | "acp" | "custom" | "agy" | "grok";
      customCmd?: string;
      expectWarning: boolean;
    }> = [
      { runtime: "codex", expectWarning: true },
      { runtime: "claude", expectWarning: true },
      { runtime: "acp", expectWarning: true },
      { runtime: "custom", customCmd: "echo {prompt}", expectWarning: true },
      { runtime: "agy", expectWarning: false },
      { runtime: "grok", expectWarning: false },
    ];
    for (const testCase of warnCases) {
      const sockets: FakeWebSocket[] = [];
      const { entries: caseEntries, logger: caseLogger } = createSilentLogger();
      const runner = new WorkerClientRunner(
        makeConfig({
          dryRun: true,
          once: true,
          runtime: testCase.runtime,
          customCmd: testCase.customCmd,
          effort: "high",
        }),
        {
          api: {
            async resolveProject() {
              return { id: "proj_1", key: "PROJ", name: "Project Z" };
            },
            async listReadyTasks() {
              return [];
            },
            async claimTask() {
              throw new Error("Should not claim in dry-run");
            },
            async renewLease() {
              throw new Error("Should not renew in dry-run");
            },
          },
          wsFactory: () => {
            const socket = new FakeWebSocket();
            sockets.push(socket);
            return socket;
          },
          spawner: {
            spawnAgent() {
              throw new Error("Should not spawn in dry-run");
            },
          },
          logger: caseLogger,
        }
      );

      const runPromise = runner.start();
      await vi.advanceTimersByTimeAsync(10);
      sockets[0]?.emitOpen();
      sockets[0]?.emitServerMessage({
        kind: "worker_registered",
        projectId: "proj_1",
        clientId: "wrk-test-1",
        actorId: "actor-1",
        serverTime: "2026-12-07T15:00:00.000Z",
        heartbeatIntervalMs: 60_000,
        heartbeatTimeoutMs: 180_000,
        role: "builder",
        reviewFocus: null,
        readyTickets: [],
        reviewTickets: [],
        backlogTickets: [],
      });
      await runPromise;

      const effortWarnings = caseEntries.filter(
        (entry) => entry.level === "warn" && entry.event === "worker_effort_ignored"
      );
      expect(effortWarnings).toHaveLength(testCase.expectWarning ? 1 : 0);
      if (testCase.expectWarning) {
        expect(String(effortWarnings[0]?.fields?.message)).toContain(testCase.runtime);
        expect(String(effortWarnings[0]?.fields?.message)).toContain("--effort");
      }
    }

    const pollSockets: FakeWebSocket[] = [];
    const { spawned, spawnAgent } = createDeferredSpawner();
    const pollRunner = new WorkerClientRunner(
      makeConfig({ pollFallbackMs: 1_000, claimMode: "agent" }),
      {
        api: {
          async resolveProject() {
            return { id: "proj_1", key: "PROJ", name: "Project Z" };
          },
          async listReadyTasks() {
            return [];
          },
          async claimTask() {
            throw new Error("Should not claim in agent mode");
          },
          async renewLease() {
            throw new Error("Should not renew in agent mode");
          },
        },
        wsFactory: () => {
          const socket = new FakeWebSocket();
          pollSockets.push(socket);
          return socket;
        },
        spawner: {
          prepareWorktree: async (cfg) => cfg.repoDir,
          spawnAgent,
        },
        logger,
        cooldownMs: 5_000,
      }
    );

    const pollRunPromise = pollRunner.start();
    await vi.advanceTimersByTimeAsync(10);
    const pollWs = pollSockets[0];
    expect(pollWs).toBeDefined();
    pollWs?.emitOpen();
    pollWs?.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: "wrk-test-1",
      actorId: "actor-1",
      serverTime: "2026-12-07T15:00:00.000Z",
      heartbeatIntervalMs: 60_000,
      heartbeatTimeoutMs: 180_000,
      role: "builder",
      reviewFocus: null,
      readyTickets: [],
      reviewTickets: [],
      backlogTickets: [],
    });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(pollWs?.parsedSentMessages().some((m) => m.kind === "sync_ready")).toBe(true);

    pollWs?.emitServerMessage({
      kind: "ticket_ready",
      projectId: "proj_1",
      ticket: makeTicket({ workItemId: "wi_fail", itemKey: "PROJ-10" }),
      reason: "status_changed",
      timestamp: "2026-12-07T15:00:01.000Z",
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(spawned).toHaveLength(1);
    spawned[0]?.resolve({ exitCode: 1, signal: null });
    await vi.advanceTimersByTimeAsync(10);

    // Re-emitting the same ticket during cooldown must not respawn it.
    pollWs?.emitServerMessage({
      kind: "ready_snapshot",
      projectId: "proj_1",
      readyTickets: [makeTicket({ workItemId: "wi_fail", itemKey: "PROJ-10" })],
      timestamp: "2026-12-07T15:00:02.000Z",
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(spawned).toHaveLength(1);

    await pollRunner.stop("done");
    const pollSummary = await pollRunPromise;
    expect(pollSummary).toEqual({ completedCount: 0, failedCount: 1 });
  });

  it("terminates lingering jobs on stop grace timeout", async () => {
    vi.useFakeTimers();

    const sockets: FakeWebSocket[] = [];
    const { spawned, spawnAgent } = createDeferredSpawner();
    const { logger } = createSilentLogger();

    const runner = new WorkerClientRunner(makeConfig({ claimMode: "agent" }), {
      api: {
        async resolveProject() {
          return { id: "proj_1", key: "PROJ", name: "Project Z" };
        },
        async listReadyTasks() {
          return [];
        },
        async claimTask() {
          throw new Error("Should not pre-claim in agent mode");
        },
        async renewLease() {
          throw new Error("Should not renew in agent mode");
        },
      },
      wsFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
      spawner: {
        prepareWorktree: async (cfg) => cfg.repoDir,
        spawnAgent,
      },
      logger,
      stopGraceMs: 50,
    });

    const runPromise = runner.start();
    await vi.advanceTimersByTimeAsync(10);

    const ws = sockets[0];
    expect(ws).toBeDefined();
    ws?.emitOpen();
    ws?.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: "wrk-test-1",
      actorId: "actor-1",
      serverTime: "2026-12-07T15:00:00.000Z",
      heartbeatIntervalMs: 60_000,
      heartbeatTimeoutMs: 180_000,
      role: "builder",
      reviewFocus: null,
      readyTickets: [makeTicket()],
      reviewTickets: [],
      backlogTickets: [],
    });
    await vi.advanceTimersByTimeAsync(10);

    expect(spawned).toHaveLength(1);
    const stopPromise = runner.stop("sigterm");
    await vi.advanceTimersByTimeAsync(60);
    await stopPromise;
    const summary = await runPromise;
    expect(spawned[0]?.terminatedSignals).toEqual(["SIGTERM"]);
    expect(summary).toEqual({ completedCount: 0, failedCount: 1 });
  });

  it("runs reviewer mode with lane/focus filtering, (workItemId, focus, headSha) deduplication, lease renewal, and cleanup", async () => {
    vi.useFakeTimers();

    const sockets: FakeWebSocket[] = [];
    const { spawned, spawnAgent } = createDeferredSpawner();
    const { logger } = createSilentLogger();

    const claimedCalls: Array<{ workItemId: string; focus?: string; reviewedSha: string }> = [];
    const renewCalls: Array<{ workItemId: string; leaseId: string; ttlSeconds?: number }> = [];
    const releaseCalls: Array<{ workItemId: string; leaseId: string; reason?: string }> = [];
    const cleanedDirs: string[] = [];

    const config = makeReviewerConfig({
      lane: "backend",
      reviewFocus: "security",
      isAdvisory: true,
      maxConcurrency: 2,
      leaseTtlSeconds: 60,
    });

    const runner = new WorkerClientRunner(config, {
      api: createStubApi({
        async claimReview(workItemId, input): Promise<ClaimReviewOutcome> {
          claimedCalls.push({
            workItemId,
            focus: input.focus,
            reviewedSha: input.reviewedSha,
          });
          return {
            ok: true,
            lease: {
              leaseId: `lease:${workItemId}:${input.reviewedSha.slice(0, 7)}`,
              workItemId,
              focus: input.focus ?? "code",
              reviewedSha: input.reviewedSha,
              actorId: "actor-rev-1",
              expiresAt: "2026-12-07T16:00:00.000Z",
            },
          };
        },
        async renewReview(workItemId, leaseId, ttlSeconds) {
          renewCalls.push({ workItemId, leaseId, ttlSeconds });
          return { leaseId, expiresAt: "2026-12-07T16:30:00.000Z" };
        },
        async releaseReview(workItemId, leaseId, reason) {
          releaseCalls.push({ workItemId, leaseId, reason });
          return { released: true };
        },
      }),
      wsFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
      spawner: {
        async prepareReviewWorktree(_cfg, ticket): Promise<PreparedReviewWorktree> {
          const cwd = `/tmp/rev-wt-${ticket.itemKey}-${ticket.headSha.slice(0, 6)}`;
          return {
            cwd,
            reviewedSha: ticket.headSha,
            baseSha: "base000000000000000000000000000000000000",
            frozenDefaultSha: "main000000000000000000000000000000000000",
            async cleanup() {
              cleanedDirs.push(cwd);
            },
          };
        },
        spawnAgent,
      },
      logger,
    });

    const runPromise = runner.start();
    await vi.advanceTimersByTimeAsync(10);

    const ws = sockets[0];
    expect(ws).toBeDefined();
    ws?.emitOpen();

    const sha1a = "aaaa111111111111111111111111111111111111";
    const sha1b = "bbbb111111111111111111111111111111111111";
    const sha2 = "2222222222222222222222222222222222222222";

    ws?.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: config.clientId,
      actorId: "actor-rev-1",
      serverTime: "2026-12-07T15:00:00.000Z",
      heartbeatIntervalMs: 60_000,
      heartbeatTimeoutMs: 180_000,
      role: "reviewer",
      reviewFocus: "security",
      readyTickets: [],
      backlogTickets: [],
      reviewTickets: [
        makeReviewTicket({
          workItemId: "wi_1",
          itemKey: "PROJ-1",
          lane: "backend",
          focus: "security",
          headSha: sha1a,
          priority: 2,
        }),
        makeReviewTicket({
          workItemId: "wi_1",
          itemKey: "PROJ-1",
          lane: "backend",
          focus: "security",
          headSha: sha1a,
          priority: 2,
        }),
        makeReviewTicket({
          workItemId: "wi_wrong_focus",
          itemKey: "PROJ-2",
          lane: "backend",
          focus: "code",
          headSha: sha2,
          priority: 1,
        }),
        makeReviewTicket({
          workItemId: "wi_wrong_lane",
          itemKey: "PROJ-3",
          lane: "frontend",
          focus: "security",
          headSha: sha2,
          priority: 1,
        }),
        makeReviewTicket({
          workItemId: "wi_4",
          itemKey: "PROJ-4",
          lane: "backend",
          focus: "security",
          headSha: sha2,
          priority: 1,
        }),
      ],
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(claimedCalls).toEqual([
      { workItemId: "wi_4", focus: "security", reviewedSha: sha2 },
      { workItemId: "wi_1", focus: "security", reviewedSha: sha1a },
    ]);
    expect(spawned).toHaveLength(2);
    expect(spawned[0]?.options.cwd).toBe(`/tmp/rev-wt-PROJ-4-${sha2.slice(0, 6)}`);
    expect(spawned[0]?.options.reviewContext).toEqual({
      role: "reviewer",
      reviewFocus: "security",
      isAdvisory: true,
      reviewedSha: sha2,
      baseSha: "base000000000000000000000000000000000000",
      frozenDefaultSha: "main000000000000000000000000000000000000",
      reviewLeaseId: `lease:wi_4:${sha2.slice(0, 7)}`,
    });
    expect(spawned[0]?.options.prompt).toContain("/projectz-review-gate");
    expect(spawned[0]?.options.prompt).toContain(`reviewedSha: ${sha2}`);
    expect(spawned[0]?.options.prompt).toContain("isAdvisory: true");

    const busyStatuses =
      ws
        ?.parsedSentMessages()
        .filter(
          (m): m is Extract<WorkerClientToServerMessage, { kind: "worker_status" }> =>
            m.kind === "worker_status" && m.status === "busy"
        ) ?? [];
    expect(
      busyStatuses.some((s) =>
        s.activeJobs.some(
          (job) => job.workItemId === "wi_4" && job.focus === "security" && job.reviewedSha === sha2
        )
      )
    ).toBe(true);

    // Duplicate review_ready for an already-active (workItemId, focus, headSha) is ignored.
    ws?.emitServerMessage({
      kind: "review_ready",
      projectId: "proj_1",
      ticket: makeReviewTicket({
        workItemId: "wi_1",
        itemKey: "PROJ-1",
        lane: "backend",
        focus: "security",
        headSha: sha1a,
      }),
      reason: "duplicate",
      timestamp: "2026-12-07T15:00:05.000Z",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(spawned).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(19_999);
    expect(renewCalls).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(renewCalls).toEqual([
      { workItemId: "wi_4", leaseId: `lease:wi_4:${sha2.slice(0, 7)}`, ttlSeconds: 60 },
      { workItemId: "wi_1", leaseId: `lease:wi_1:${sha1a.slice(0, 7)}`, ttlSeconds: 60 },
    ]);

    spawned[0]?.resolve({ exitCode: 0, signal: null });
    spawned[1]?.resolve({ exitCode: 0, signal: null });
    await vi.advanceTimersByTimeAsync(10);

    expect(cleanedDirs).toEqual([
      `/tmp/rev-wt-PROJ-4-${sha2.slice(0, 6)}`,
      `/tmp/rev-wt-PROJ-1-${sha1a.slice(0, 6)}`,
    ]);
    expect(releaseCalls).toEqual([]);

    // review_snapshot deduplicates identical (workItemId, focus, headSha) and filters lane/focus,
    // while accepting a new headSha for wi_1.
    ws?.emitServerMessage({
      kind: "review_snapshot",
      projectId: "proj_1",
      reviewTickets: [
        makeReviewTicket({
          workItemId: "wi_1",
          itemKey: "PROJ-1",
          lane: "backend",
          focus: "security",
          headSha: sha1b,
          priority: 1,
        }),
        makeReviewTicket({
          workItemId: "wi_1",
          itemKey: "PROJ-1",
          lane: "backend",
          focus: "security",
          headSha: sha1b,
          priority: 1,
        }),
        makeReviewTicket({
          workItemId: "wi_other_focus",
          itemKey: "PROJ-5",
          lane: "backend",
          focus: "code",
          headSha: sha1b,
        }),
      ],
      timestamp: "2026-12-07T15:00:35.000Z",
    });
    await vi.advanceTimersByTimeAsync(10);

    // review_ready enqueues a distinct ticket while slot 2 is open.
    ws?.emitServerMessage({
      kind: "review_ready",
      projectId: "proj_1",
      ticket: makeReviewTicket({
        workItemId: "wi_6",
        itemKey: "PROJ-6",
        lane: "backend",
        focus: "security",
        headSha: sha2,
        priority: 3,
      }),
      reason: "submitted",
      timestamp: "2026-12-07T15:00:36.000Z",
    });
    await vi.advanceTimersByTimeAsync(10);

    expect(spawned).toHaveLength(4);
    expect(claimedCalls.slice(2)).toEqual([
      { workItemId: "wi_1", focus: "security", reviewedSha: sha1b },
      { workItemId: "wi_6", focus: "security", reviewedSha: sha2 },
    ]);

    spawned[2]?.resolve({ exitCode: 0, signal: null });
    spawned[3]?.resolve({ exitCode: 0, signal: null });
    await vi.advanceTimersByTimeAsync(10);

    await runner.stop("review_done");
    const summary = await runPromise;
    expect(summary).toEqual({ completedCount: 4, failedCount: 0 });
  });

  it("cleans up worktrees in finally, calls releaseReview best-effort on failure, and applies cooldown on failure and ACTOR_SEPARATION_VIOLATION", async () => {
    vi.useFakeTimers();

    const sockets: FakeWebSocket[] = [];
    const { spawned, spawnAgent } = createDeferredSpawner();
    const { entries, logger } = createSilentLogger();

    const claimAttempts: string[] = [];
    const releaseCalls: Array<{ workItemId: string; leaseId: string; reason?: string }> = [];
    const cleanedDirs: string[] = [];
    let allowActorSepClaim = false;

    const runner = new WorkerClientRunner(makeReviewerConfig(), {
      api: createStubApi({
        async claimReview(workItemId, input): Promise<ClaimReviewOutcome> {
          claimAttempts.push(workItemId);
          if (workItemId === "wi_sep" && !allowActorSepClaim) {
            return {
              ok: false,
              conflict: false,
              actorSeparation: true,
              status: 403,
              code: "ACTOR_SEPARATION_VIOLATION",
              message: "Cannot review own work",
            };
          }
          return {
            ok: true,
            lease: {
              leaseId: `lease:${workItemId}`,
              workItemId,
              focus: input.focus ?? "code",
              reviewedSha: input.reviewedSha,
              actorId: "actor-rev-1",
              expiresAt: "2026-12-07T16:00:00.000Z",
            },
          };
        },
        async releaseReview(workItemId, leaseId, reason) {
          releaseCalls.push({ workItemId, leaseId, reason });
          throw new ProjectzApiError(409, "CONFLICT", "Lease already expired");
        },
      }),
      wsFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
      spawner: {
        async prepareReviewWorktree(_cfg, ticket): Promise<PreparedReviewWorktree> {
          const cwd = `/tmp/rev-fail-${ticket.itemKey}`;
          return {
            cwd,
            reviewedSha: ticket.headSha,
            baseSha: "base000000000000000000000000000000000000",
            frozenDefaultSha: "main000000000000000000000000000000000000",
            async cleanup() {
              cleanedDirs.push(cwd);
            },
          };
        },
        spawnAgent(options) {
          if (options.ticket.workItemId === "wi_throw") {
            throw new Error("spawn_failed_synchronously");
          }
          return spawnAgent(options);
        },
      },
      logger,
      cooldownMs: 5_000,
    });

    const runPromise = runner.start();
    await vi.advanceTimersByTimeAsync(10);

    const ws = sockets[0];
    expect(ws).toBeDefined();
    ws?.emitOpen();

    const failTicket = makeReviewTicket({
      workItemId: "wi_fail",
      itemKey: "PROJ-201",
      headSha: "cccc111111111111111111111111111111111111",
      priority: 2,
    });
    const sepTicket = makeReviewTicket({
      workItemId: "wi_sep",
      itemKey: "PROJ-202",
      headSha: "dddd111111111111111111111111111111111111",
      priority: 1,
    });

    ws?.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: "rev-test-1",
      actorId: "actor-rev-1",
      serverTime: "2026-12-07T15:00:00.000Z",
      heartbeatIntervalMs: 60_000,
      heartbeatTimeoutMs: 180_000,
      role: "reviewer",
      reviewFocus: "code",
      readyTickets: [],
      reviewTickets: [failTicket, sepTicket],
      backlogTickets: [],
    });
    await vi.advanceTimersByTimeAsync(10);

    expect(claimAttempts).toEqual(["wi_sep", "wi_fail"]);
    expect(entries.some((e) => e.event === "worker_review_actor_separation")).toBe(true);
    expect(spawned).toHaveLength(1);

    // Fail the active review job -> cleanup runs and releaseReview is called best-effort (even when rejecting).
    spawned[0]?.resolve({ exitCode: 1, signal: null });
    await vi.advanceTimersByTimeAsync(10);

    expect(cleanedDirs).toEqual(["/tmp/rev-fail-PROJ-201"]);
    expect(releaseCalls).toEqual([
      { workItemId: "wi_fail", leaseId: "lease:wi_fail", reason: "agent_failed" },
    ]);

    // Re-emitting both tickets during cooldown must not claim or spawn either.
    ws?.emitServerMessage({
      kind: "review_snapshot",
      projectId: "proj_1",
      reviewTickets: [failTicket, sepTicket],
      timestamp: "2026-12-07T15:00:02.000Z",
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(claimAttempts).toEqual(["wi_sep", "wi_fail"]);
    expect(spawned).toHaveLength(1);

    // After cooldown expires, ACTOR_SEPARATION_VIOLATION ticket becomes eligible again.
    allowActorSepClaim = true;
    await vi.advanceTimersByTimeAsync(5_000);
    ws?.emitServerMessage({
      kind: "review_ready",
      projectId: "proj_1",
      ticket: sepTicket,
      reason: "retry",
      timestamp: "2026-12-07T15:00:08.000Z",
    });
    await vi.advanceTimersByTimeAsync(10);

    expect(claimAttempts).toEqual(["wi_sep", "wi_fail", "wi_sep"]);
    expect(spawned).toHaveLength(2);
    spawned[1]?.resolve({ exitCode: 0, signal: null });
    await vi.advanceTimersByTimeAsync(10);
    expect(cleanedDirs).toEqual(["/tmp/rev-fail-PROJ-201", "/tmp/rev-fail-PROJ-202"]);

    // Synchronous spawn error still runs prepared.cleanup() and releaseReview in finally.
    ws?.emitServerMessage({
      kind: "review_ready",
      projectId: "proj_1",
      ticket: makeReviewTicket({
        workItemId: "wi_throw",
        itemKey: "PROJ-203",
        headSha: "eeee111111111111111111111111111111111111",
      }),
      reason: "new",
      timestamp: "2026-12-07T15:00:09.000Z",
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(cleanedDirs).toEqual([
      "/tmp/rev-fail-PROJ-201",
      "/tmp/rev-fail-PROJ-202",
      "/tmp/rev-fail-PROJ-203",
    ]);
    expect(releaseCalls).toEqual([
      { workItemId: "wi_fail", leaseId: "lease:wi_fail", reason: "agent_failed" },
      { workItemId: "wi_throw", leaseId: "lease:wi_throw", reason: "agent_failed" },
    ]);

    await runner.stop("done");
    const summary = await runPromise;
    expect(summary).toEqual({ completedCount: 1, failedCount: 2 });
  });

  it("supports --dry-run and --once in reviewer mode", async () => {
    const drySockets: FakeWebSocket[] = [];
    const { entries: dryEntries, logger: dryLogger } = createSilentLogger();

    const dryRunner = new WorkerClientRunner(makeReviewerConfig({ dryRun: true, once: true }), {
      api: createStubApi({
        async claimReview() {
          throw new Error("Should not claimReview in dry-run");
        },
      }),
      wsFactory: () => {
        const socket = new FakeWebSocket();
        drySockets.push(socket);
        return socket;
      },
      spawner: {
        async prepareReviewWorktree() {
          throw new Error("Should not prepareReviewWorktree in dry-run");
        },
        spawnAgent() {
          throw new Error("Should not spawnAgent in dry-run");
        },
      },
      logger: dryLogger,
    });

    const dryPromise = dryRunner.start();
    await flushMicrotasks();
    drySockets[0]?.emitOpen();
    drySockets[0]?.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: "rev-test-1",
      actorId: "actor-rev-1",
      serverTime: "2026-12-07T15:00:00.000Z",
      heartbeatIntervalMs: 60_000,
      heartbeatTimeoutMs: 180_000,
      role: "reviewer",
      reviewFocus: "code",
      readyTickets: [],
      reviewTickets: [makeReviewTicket()],
      backlogTickets: [],
    });
    expect(await dryPromise).toEqual({ completedCount: 1, failedCount: 0 });
    const dryReviewEvent = dryEntries.find((e) => e.event === "worker_dry_run_review_ticket");
    expect(dryReviewEvent?.fields).toMatchObject({
      runtime: "agy",
      model: null,
      effort: null,
      agentArgsCount: 0,
    });

    const emptySockets: FakeWebSocket[] = [];
    const { logger } = createSilentLogger();
    const emptyRunner = new WorkerClientRunner(makeReviewerConfig({ once: true }), {
      api: createStubApi({
        async claimReview() {
          throw new Error("Should not claimReview when queue is empty");
        },
      }),
      wsFactory: () => {
        const socket = new FakeWebSocket();
        emptySockets.push(socket);
        return socket;
      },
      logger,
    });

    const emptyPromise = emptyRunner.start();
    await flushMicrotasks();
    emptySockets[0]?.emitOpen();
    emptySockets[0]?.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: "rev-test-1",
      actorId: "actor-rev-1",
      serverTime: "2026-12-07T15:00:00.000Z",
      heartbeatIntervalMs: 60_000,
      heartbeatTimeoutMs: 180_000,
      role: "reviewer",
      reviewFocus: "code",
      readyTickets: [],
      reviewTickets: [],
      backlogTickets: [],
    });
    expect(await emptyPromise).toEqual({ completedCount: 0, failedCount: 0 });

    const onceSockets: FakeWebSocket[] = [];
    const { spawned, spawnAgent } = createDeferredSpawner();
    const claimedIds: string[] = [];
    const cleanedDirs: string[] = [];
    const onceRunner = new WorkerClientRunner(
      makeReviewerConfig({ once: true, maxConcurrency: 2 }),
      {
        api: createStubApi({
          async claimReview(workItemId, input) {
            claimedIds.push(workItemId);
            return {
              ok: true,
              lease: {
                leaseId: `lease:${workItemId}`,
                workItemId,
                focus: input.focus ?? "code",
                reviewedSha: input.reviewedSha,
                actorId: "actor-rev-1",
                expiresAt: "2026-12-07T16:00:00.000Z",
              },
            };
          },
        }),
        wsFactory: () => {
          const socket = new FakeWebSocket();
          onceSockets.push(socket);
          return socket;
        },
        spawner: {
          async prepareReviewWorktree(_cfg, ticket) {
            const cwd = `/tmp/rev-once-${ticket.itemKey}`;
            return {
              cwd,
              reviewedSha: ticket.headSha,
              baseSha: "base0000",
              frozenDefaultSha: "main0000",
              async cleanup() {
                cleanedDirs.push(cwd);
              },
            };
          },
          spawnAgent,
        },
        logger,
      }
    );

    const oncePromise = onceRunner.start();
    await flushMicrotasks();
    onceSockets[0]?.emitOpen();
    onceSockets[0]?.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: "rev-test-1",
      actorId: "actor-rev-1",
      serverTime: "2026-12-07T15:00:00.000Z",
      heartbeatIntervalMs: 60_000,
      heartbeatTimeoutMs: 180_000,
      role: "reviewer",
      reviewFocus: "code",
      readyTickets: [],
      backlogTickets: [],
      reviewTickets: [
        makeReviewTicket({ workItemId: "wi_rev_first", itemKey: "PROJ-1", priority: 1 }),
        makeReviewTicket({ workItemId: "wi_rev_second", itemKey: "PROJ-2", priority: 2 }),
      ],
    });
    await flushMicrotasks();

    expect(claimedIds).toEqual(["wi_rev_first"]);
    expect(spawned).toHaveLength(1);
    spawned[0]?.resolve({ exitCode: 0, signal: null });
    expect(await oncePromise).toEqual({ completedCount: 1, failedCount: 0 });
    expect(cleanedDirs).toEqual(["/tmp/rev-once-PROJ-1"]);
  });

  it("injects reviewer env vars and substitutes custom command placeholders via WorkerClientRunner", async () => {
    const sockets: FakeWebSocket[] = [];
    const { entries, logger } = createSilentLogger();
    const cleanedDirs: string[] = [];

    const script = [
      "const payload = {",
      "  argv: process.argv.slice(1),",
      "  role: process.env.PROJECTZ_ROLE,",
      "  reviewFocus: process.env.PROJECTZ_REVIEW_FOCUS,",
      "  reviewAdvisory: process.env.PROJECTZ_REVIEW_ADVISORY,",
      "  reviewedSha: process.env.PROJECTZ_REVIEWED_SHA,",
      "  baseSha: process.env.PROJECTZ_BASE_SHA,",
      "  frozenDefaultSha: process.env.PROJECTZ_FROZEN_DEFAULT_SHA,",
      "  reviewLeaseId: process.env.PROJECTZ_REVIEW_LEASE_ID,",
      "  skill: process.env.PROJECTZ_SKILL,",
      "  hasPrompt: Boolean(process.env.PROJECTZ_PROMPT && process.env.PROJECTZ_PROMPT.includes('/projectz-review-gate')),",
      "};",
      "console.log(JSON.stringify(payload));",
    ].join(" ");

    const reviewedSha = "aaaa111122223333444455556666777788889999";
    const baseSha = "bbbb111122223333444455556666777788889999";
    const frozenDefaultSha = "cccc111122223333444455556666777788889999";

    const config = makeReviewerConfig({
      once: true,
      reviewFocus: "security",
      isAdvisory: true,
      runtime: "custom",
      customCmd: `${process.execPath} -e ${JSON.stringify(script)} -- --reviewed={reviewedSha} --base={baseSha} --frozen={frozenDefaultSha} --focus={reviewFocus}`,
    });

    const runner = new WorkerClientRunner(config, {
      api: createStubApi({
        async claimReview(workItemId, input) {
          return {
            ok: true,
            lease: {
              leaseId: "rev_lease_real_1",
              workItemId,
              focus: input.focus ?? "security",
              reviewedSha: input.reviewedSha,
              actorId: "actor-rev-1",
              expiresAt: "2026-12-07T16:00:00.000Z",
            },
          };
        },
      }),
      wsFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
      spawner: {
        async prepareReviewWorktree() {
          return {
            cwd: process.cwd(),
            reviewedSha,
            baseSha,
            frozenDefaultSha,
            async cleanup() {
              cleanedDirs.push("cleaned");
            },
          };
        },
      },
      logger,
    });

    const runPromise = runner.start();
    await flushMicrotasks();
    sockets[0]?.emitOpen();
    sockets[0]?.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: config.clientId,
      actorId: "actor-rev-1",
      serverTime: "2026-12-07T15:00:00.000Z",
      heartbeatIntervalMs: 60_000,
      heartbeatTimeoutMs: 180_000,
      role: "reviewer",
      reviewFocus: "security",
      readyTickets: [],
      backlogTickets: [],
      reviewTickets: [
        makeReviewTicket({
          workItemId: "wi_rev_real",
          itemKey: "PROJ-301",
          focus: "security",
          headSha: reviewedSha,
        }),
      ],
    });

    const summary = await runPromise;
    expect(summary).toEqual({ completedCount: 1, failedCount: 0 });
    expect(cleanedDirs).toEqual(["cleaned"]);

    const stdoutLine = entries.find((e) => e.event === "agent_stdout")?.fields?.line;
    expect(typeof stdoutLine).toBe("string");
    if (typeof stdoutLine === "string") {
      const payload = z
        .object({
          argv: z.array(z.string()),
          role: z.string(),
          reviewFocus: z.string(),
          reviewAdvisory: z.string(),
          reviewedSha: z.string(),
          baseSha: z.string(),
          frozenDefaultSha: z.string(),
          reviewLeaseId: z.string(),
          skill: z.string(),
          hasPrompt: z.boolean(),
        })
        .parse(JSON.parse(stdoutLine));

      expect(payload).toEqual({
        argv: [
          `--reviewed=${reviewedSha}`,
          `--base=${baseSha}`,
          `--frozen=${frozenDefaultSha}`,
          "--focus=security",
        ],
        role: "reviewer",
        reviewFocus: "security",
        reviewAdvisory: "true",
        reviewedSha,
        baseSha,
        frozenDefaultSha,
        reviewLeaseId: "rev_lease_real_1",
        skill: "projectz-review-gate",
        hasPrompt: true,
      });
    }
  });

  describe.each(["builder", "reviewer"] as const)("lease renewal (%s)", (role) => {
    const failEvent =
      role === "builder" ? "worker_lease_renew_failed" : "worker_review_lease_renew_failed";
    const lostEvent = role === "builder" ? "worker_lease_lost" : "worker_review_lease_lost";

    async function setupJob(options: {
      ttlSeconds?: number;
      renewImpl: () => Promise<void>;
      prepareDeferred?: Promise<void>;
      terminateExit?: SpawnedAgentExit;
    }) {
      vi.useFakeTimers();
      const sockets: FakeWebSocket[] = [];
      const { entries, logger } = createSilentLogger();
      const spawned: Array<{
        resolve: (exit: SpawnedAgentExit) => void;
        terminatedSignals: Array<NodeJS.Signals | undefined>;
      }> = [];
      const releaseCalls: Array<{ workItemId: string; leaseId: string; reason?: string }> = [];
      const cleanupCalls: string[] = [];
      let renewCallCount = 0;

      const config =
        role === "builder"
          ? makeConfig({ once: true, leaseTtlSeconds: options.ttlSeconds ?? 60 })
          : makeReviewerConfig({ once: true, leaseTtlSeconds: options.ttlSeconds ?? 60 });

      const api = createStubApi({
        async claimTask(workItemId): Promise<ClaimTaskOutcome> {
          return {
            ok: true,
            leaseId: `${workItemId}:1`,
            fencingToken: 7,
            expiresAt: "2026-12-07T16:00:00.000Z",
            recommendedBranch: `feat/${workItemId}`,
          };
        },
        async renewLease(_workItemId, fencingToken): Promise<RenewLeaseResult> {
          renewCallCount += 1;
          await options.renewImpl();
          return { fencingToken, expiresAt: "2026-12-07T16:30:00.000Z" };
        },
        async claimReview(workItemId, input): Promise<ClaimReviewOutcome> {
          return {
            ok: true,
            lease: {
              leaseId: `lease:${workItemId}`,
              workItemId,
              focus: input.focus ?? "code",
              reviewedSha: input.reviewedSha,
              actorId: "actor-rev-1",
              expiresAt: "2026-12-07T16:00:00.000Z",
            },
          };
        },
        async renewReview(_workItemId, leaseId) {
          renewCallCount += 1;
          await options.renewImpl();
          return { leaseId, expiresAt: "2026-12-07T16:30:00.000Z" };
        },
        async releaseReview(workItemId, leaseId, reason) {
          releaseCalls.push({ workItemId, leaseId, reason });
          return { released: true };
        },
      });

      const runner = new WorkerClientRunner(config, {
        api,
        wsFactory: () => {
          const socket = new FakeWebSocket();
          sockets.push(socket);
          return socket;
        },
        spawner: {
          async prepareWorktree(cfg) {
            if (options.prepareDeferred) {
              await options.prepareDeferred;
            }
            return cfg.repoDir;
          },
          async prepareReviewWorktree(_cfg, ticket): Promise<PreparedReviewWorktree> {
            if (options.prepareDeferred) {
              await options.prepareDeferred;
            }
            return {
              cwd: `/tmp/rev-${ticket.itemKey}`,
              reviewedSha: ticket.headSha,
              baseSha: "base0000",
              frozenDefaultSha: "main0000",
              async cleanup() {
                cleanupCalls.push(ticket.itemKey);
              },
            };
          },
          spawnAgent(spawnOptions) {
            let resolveExit: (exit: SpawnedAgentExit) => void = () => {};
            const completion = new Promise<SpawnedAgentExit>((resolve) => {
              resolveExit = resolve;
            });
            const terminatedSignals: Array<NodeJS.Signals | undefined> = [];
            spawned.push({ resolve: resolveExit, terminatedSignals });
            return {
              runId: spawnOptions.runId,
              pid: 5000 + spawned.length,
              workItemId: spawnOptions.ticket.workItemId,
              itemKey: spawnOptions.ticket.itemKey,
              branch: spawnOptions.branch,
              completion,
              terminate(signal) {
                terminatedSignals.push(signal);
                resolveExit(
                  options.terminateExit ?? { exitCode: null, signal: signal ?? "SIGTERM" }
                );
              },
            };
          },
        },
        logger,
      });

      const runPromise = runner.start();
      await vi.advanceTimersByTimeAsync(0);
      const ws = sockets[0];
      expect(ws).toBeDefined();
      ws?.emitOpen();
      ws?.emitServerMessage({
        kind: "worker_registered",
        projectId: "proj_1",
        clientId: config.clientId,
        actorId: "actor-1",
        serverTime: "2026-12-07T15:00:00.000Z",
        heartbeatIntervalMs: 60_000,
        heartbeatTimeoutMs: 180_000,
        role,
        reviewFocus: role === "reviewer" ? "code" : null,
        readyTickets:
          role === "builder" ? [makeTicket({ workItemId: "wi_l1", itemKey: "PROJ-L1" })] : [],
        backlogTickets: [],
        reviewTickets:
          role === "reviewer"
            ? [makeReviewTicket({ workItemId: "wi_l1", itemKey: "PROJ-L1" })]
            : [],
      });
      await vi.advanceTimersByTimeAsync(0);

      return {
        runner,
        runPromise,
        entries,
        spawned,
        releaseCalls,
        cleanupCalls,
        getRenewCallCount: () => renewCallCount,
      };
    }

    it("schedules renewals at roughly one-third of TTL", async () => {
      const ctx = await setupJob({ ttlSeconds: 900, renewImpl: async () => {} });

      await vi.advanceTimersByTimeAsync(299_999);
      expect(ctx.getRenewCallCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(ctx.getRenewCallCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(299_999);
      expect(ctx.getRenewCallCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(ctx.getRenewCallCount()).toBe(2);

      ctx.spawned[0]?.resolve({ exitCode: 0, signal: null });
      await vi.advanceTimersByTimeAsync(0);
      expect(await ctx.runPromise).toEqual({ completedCount: 1, failedCount: 0 });
    });

    it("retries transient renewal failures with bounded backoff and recovers without terminating", async () => {
      const responses: Array<Error | null> = [
        new Error("ECONNRESET"),
        new DOMException("aborted", "TimeoutError"),
        new ProjectzApiError(429, "RATE_LIMITED", "Too many requests"),
        null,
        new ProjectzApiError(503, "SERVICE_UNAVAILABLE", "Temporarily down"),
        new ProjectzApiError(500, "INTERNAL", "Server error"),
        new ProjectzApiError(503, "SERVICE_UNAVAILABLE", "Still down"),
        new ProjectzApiError(503, "SERVICE_UNAVAILABLE", "Exhausted"),
        null,
      ];
      let index = 0;
      const ctx = await setupJob({
        ttlSeconds: 60,
        renewImpl: async () => {
          const next = responses[index] ?? null;
          index += 1;
          if (next) {
            throw next;
          }
        },
      });

      await vi.advanceTimersByTimeAsync(20_000);
      expect(ctx.getRenewCallCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(999);
      expect(ctx.getRenewCallCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(ctx.getRenewCallCount()).toBe(2);
      await vi.advanceTimersByTimeAsync(1_999);
      expect(ctx.getRenewCallCount()).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(ctx.getRenewCallCount()).toBe(3);
      await vi.advanceTimersByTimeAsync(3_999);
      expect(ctx.getRenewCallCount()).toBe(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(ctx.getRenewCallCount()).toBe(4);
      expect(ctx.spawned[0]?.terminatedSignals).toEqual([]);

      await vi.advanceTimersByTimeAsync(19_999);
      expect(ctx.getRenewCallCount()).toBe(4);
      await vi.advanceTimersByTimeAsync(1);
      expect(ctx.getRenewCallCount()).toBe(5);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(ctx.getRenewCallCount()).toBe(6);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(ctx.getRenewCallCount()).toBe(7);
      await vi.advanceTimersByTimeAsync(4_000);
      expect(ctx.getRenewCallCount()).toBe(8);
      expect(ctx.spawned[0]?.terminatedSignals).toEqual([]);

      const exhaustedLog = ctx.entries.find(
        (entry) => entry.event === failEvent && entry.fields?.retriesExhausted === true
      );
      expect(exhaustedLog).toBeDefined();

      await vi.advanceTimersByTimeAsync(19_999);
      expect(ctx.getRenewCallCount()).toBe(8);
      await vi.advanceTimersByTimeAsync(1);
      expect(ctx.getRenewCallCount()).toBe(9);
      expect(ctx.spawned[0]?.terminatedSignals).toEqual([]);

      ctx.spawned[0]?.resolve({ exitCode: 0, signal: null });
      await vi.advanceTimersByTimeAsync(0);
      expect(await ctx.runPromise).toEqual({ completedCount: 1, failedCount: 0 });
    });

    it.each([401, 403, 404, 409])(
      "stops renewals, logs loss, and terminates immediately on permanent HTTP %i even if agent exits 0",
      async (status) => {
        const ctx = await setupJob({
          ttlSeconds: 60,
          renewImpl: async () => {
            throw new ProjectzApiError(status, `ERR_${status}`, `Permanent ${status}`);
          },
          terminateExit: { exitCode: 0, signal: null },
        });

        await vi.advanceTimersByTimeAsync(20_000);
        expect(ctx.getRenewCallCount()).toBe(1);
        expect(ctx.spawned[0]?.terminatedSignals).toEqual(["SIGTERM"]);

        const warnEntry = ctx.entries.find((entry) => entry.event === failEvent);
        expect(warnEntry).toMatchObject({
          level: "warn",
          fields: { status, permanent: true },
        });

        const lostEntry = ctx.entries.find((entry) => entry.event === lostEvent);
        expect(lostEntry).toMatchObject({
          level: "error",
          fields: { status, terminatingAgent: true },
        });

        await vi.advanceTimersByTimeAsync(120_000);
        expect(ctx.getRenewCallCount()).toBe(1);
        expect(await ctx.runPromise).toEqual({ completedCount: 0, failedCount: 1 });
        expect(ctx.releaseCalls).toEqual([]);
      }
    );

    it("aborts before spawning agent when lease is permanently lost during worktree preparation", async () => {
      let resolvePrepare: () => void = () => {};
      const prepareDeferred = new Promise<void>((resolve) => {
        resolvePrepare = resolve;
      });
      const ctx = await setupJob({
        ttlSeconds: 60,
        renewImpl: async () => {
          throw new ProjectzApiError(409, "CONFLICT", "Lease stolen");
        },
        prepareDeferred,
      });

      await vi.advanceTimersByTimeAsync(20_000);
      expect(ctx.getRenewCallCount()).toBe(1);
      const lostEntry = ctx.entries.find((entry) => entry.event === lostEvent);
      expect(lostEntry).toMatchObject({
        level: "error",
        fields: { status: 409, terminatingAgent: false },
      });

      resolvePrepare();
      await vi.advanceTimersByTimeAsync(0);
      expect(ctx.spawned).toHaveLength(0);
      expect(await ctx.runPromise).toEqual({ completedCount: 0, failedCount: 1 });
      expect(ctx.releaseCalls).toEqual([]);
      if (role === "reviewer") {
        expect(ctx.cleanupCalls).toEqual(["PROJ-L1"]);
      }
    });

    it("ignores an in-flight renewal that settles after the job exits", async () => {
      let rejectRenew: (error: unknown) => void = () => {};
      const ctx = await setupJob({
        ttlSeconds: 60,
        renewImpl: () =>
          new Promise<void>((_resolve, reject) => {
            rejectRenew = reject;
          }),
      });

      await vi.advanceTimersByTimeAsync(20_000);
      expect(ctx.getRenewCallCount()).toBe(1);

      ctx.spawned[0]?.resolve({ exitCode: 0, signal: null });
      await vi.advanceTimersByTimeAsync(0);
      expect(await ctx.runPromise).toEqual({ completedCount: 1, failedCount: 0 });

      rejectRenew(new ProjectzApiError(409, "CONFLICT", "Late failure"));
      await vi.advanceTimersByTimeAsync(60_000);

      expect(ctx.getRenewCallCount()).toBe(1);
      expect(ctx.spawned[0]?.terminatedSignals).toEqual([]);
      expect(ctx.entries.some((entry) => entry.event === lostEvent)).toBe(false);
    });
  });

  it("logs control_plane_version_skew once when the daemon is behind health", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          ok: true,
          service: "agent-pm-control-plane",
          version: "v0.9.0",
        })
      )
    );
    const sockets: FakeWebSocket[] = [];
    const { logger, entries } = createSilentLogger();
    const runner = new WorkerClientRunner(makeConfig(), {
      api: {
        async resolveProject() {
          return { id: "proj_1", key: "PROJ", name: "Project Z" };
        },
        async listReadyTasks() {
          return [];
        },
        async claimTask() {
          throw new Error("unexpected claim");
        },
        async renewLease() {
          throw new Error("unexpected renew");
        },
      },
      wsFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
      logger,
      version: "v0.8.0",
    });
    const runPromise = runner.start();
    await flushMicrotasks();
    const socket = sockets[0];
    expect(socket).toBeDefined();
    socket?.emitOpen();
    await flushMicrotasks();
    await flushMicrotasks();
    expect(entries.filter((entry) => entry.event === "control_plane_version_skew")).toEqual([
      {
        level: "warn",
        event: "control_plane_version_skew",
        fields: { clientVersion: "v0.8.0", controlPlaneVersion: "v0.9.0" },
      },
    ]);
    expect(socket?.readyState).toBe(1);
    await runner.stop();
    await runPromise;
  });

  it("leaves the socket up when the health request fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      })
    );
    const sockets: FakeWebSocket[] = [];
    const { logger, entries } = createSilentLogger();
    const runner = new WorkerClientRunner(makeConfig(), {
      api: {
        async resolveProject() {
          return { id: "proj_1", key: "PROJ", name: "Project Z" };
        },
        async listReadyTasks() {
          return [];
        },
        async claimTask() {
          throw new Error("unexpected claim");
        },
        async renewLease() {
          throw new Error("unexpected renew");
        },
      },
      wsFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
      logger,
      version: "v0.8.0",
    });
    const runPromise = runner.start();
    await flushMicrotasks();
    const socket = sockets[0];
    expect(socket).toBeDefined();
    socket?.emitOpen();
    await flushMicrotasks();
    expect(entries.some((entry) => entry.event === "control_plane_version_skew")).toBe(false);
    expect(socket?.readyState).toBe(1);
    expect(socket?.closedCalls).toEqual([]);
    await runner.stop();
    await runPromise;
  });

  it("does not log control_plane_version_skew when the daemon is newer", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          ok: true,
          service: "agent-pm-control-plane",
          version: "v0.9.0",
        })
      )
    );
    const sockets: FakeWebSocket[] = [];
    const { logger, entries } = createSilentLogger();
    const runner = new WorkerClientRunner(makeConfig(), {
      api: {
        async resolveProject() {
          return { id: "proj_1", key: "PROJ", name: "Project Z" };
        },
        async listReadyTasks() {
          return [];
        },
        async claimTask() {
          throw new Error("unexpected claim");
        },
        async renewLease() {
          throw new Error("unexpected renew");
        },
      },
      wsFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
      logger,
      version: "v0.9.1",
    });
    const runPromise = runner.start();
    await flushMicrotasks();
    sockets[0]?.emitOpen();
    await flushMicrotasks();
    expect(entries.some((entry) => entry.event === "control_plane_version_skew")).toBe(false);
    expect(sockets[0]?.readyState).toBe(1);
    await runner.stop();
    await runPromise;
  });

  it("handles stop_job with SIGTERM -> SIGKILL escalation, truthful status, logs, and continues claiming", async () => {
    const sockets: FakeWebSocket[] = [];
    const { logger, entries } = createSilentLogger();
    const claimedIds: string[] = [];
    const signalsByItem: Array<{ itemKey: string; signal: NodeJS.Signals }> = [];
    const resolvers = new Map<string, (exit: SpawnedAgentExit) => void>();

    const runner = new WorkerClientRunner(makeConfig({ maxConcurrency: 1 }), {
      stopKillGraceMs: 40,
      api: {
        async resolveProject() {
          return { id: "proj_1", key: "PROJ", name: "Project Z" };
        },
        async listReadyTasks() {
          return [];
        },
        async claimTask(workItemId) {
          claimedIds.push(workItemId);
          return {
            ok: true,
            leaseId: `lease-${workItemId}`,
            fencingToken: claimedIds.length,
            expiresAt: "2026-12-31T04:00:00.000Z",
            recommendedBranch: `feat/${workItemId}`,
          };
        },
        async renewLease() {
          return { fencingToken: 1, expiresAt: "2026-12-31T04:00:00.000Z" };
        },
      },
      wsFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
      spawner: {
        async prepareWorktree(_cfg, branch) {
          return `/tmp/wt/${branch}`;
        },
        spawnAgent(options) {
          const completion = new Promise<SpawnedAgentExit>((resolve) => {
            resolvers.set(options.ticket.workItemId, resolve);
          });
          return {
            runId: options.runId,
            workItemId: options.ticket.workItemId,
            itemKey: options.ticket.itemKey,
            branch: options.branch,
            pid: options.ticket.workItemId === "wi_1" ? 1001 : 1002,
            completion,
            terminate(signal = "SIGTERM") {
              signalsByItem.push({ itemKey: options.ticket.itemKey, signal });
              if (signal === "SIGKILL") {
                resolvers.get(options.ticket.workItemId)?.({
                  exitCode: null,
                  signal: "SIGKILL",
                });
              }
            },
          };
        },
      },
      logger,
    });

    const runPromise = runner.start();
    await flushMicrotasks();
    const socket = sockets[0];
    expect(socket).toBeDefined();
    socket?.emitOpen();
    socket?.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: "wrk-test-1",
      actorId: "actor-1",
      serverTime: "2026-12-31T03:00:00.000Z",
      heartbeatIntervalMs: 30_000,
      heartbeatTimeoutMs: 90_000,
      role: "builder",
      reviewFocus: null,
      readyTickets: [
        makeTicket({ workItemId: "wi_1", itemKey: "PROJ-1", priority: 1 }),
        makeTicket({ workItemId: "wi_2", itemKey: "PROJ-2", priority: 2 }),
      ],
      reviewTickets: [],
      backlogTickets: [],
    });
    await flushMicrotasks();

    expect(claimedIds).toEqual(["wi_1"]);
    const startedLog = entries.find((e) => e.event === "worker_job_started");
    const runId = startedLog?.fields?.runId;
    expect(typeof runId).toBe("string");

    socket?.emitServerMessage({
      kind: "stop_job",
      projectId: "proj_1",
      clientId: "wrk-test-1",
      runId: String(runId),
      workItemId: "wi_1",
      itemKey: "PROJ-1",
      reason: "operator_requested",
      requestedBy: "human-1",
      timestamp: "2026-12-31T03:00:00.000Z",
    });

    await new Promise((resolve) => setTimeout(resolve, 100));
    await flushMicrotasks();

    expect(signalsByItem).toEqual([
      { itemKey: "PROJ-1", signal: "SIGTERM" },
      { itemKey: "PROJ-1", signal: "SIGKILL" },
    ]);
    expect(entries).toContainEqual(
      expect.objectContaining({
        level: "info",
        event: "worker_job_stop_requested",
        fields: expect.objectContaining({
          clientId: "wrk-test-1",
          runId,
          workItemId: "wi_1",
          itemKey: "PROJ-1",
          requestedBy: "human-1",
          reason: "operator_requested",
        }),
      })
    );
    expect(entries).toContainEqual(
      expect.objectContaining({
        level: "info",
        event: "worker_job_stopped",
        fields: expect.objectContaining({
          clientId: "wrk-test-1",
          runId,
          workItemId: "wi_1",
          itemKey: "PROJ-1",
          reason: "operator_requested",
        }),
      })
    );

    const statusFrames = socket
      ?.parsedSentMessages()
      .filter(
        (m): m is Extract<WorkerClientToServerMessage, { kind: "worker_status" }> =>
          m.kind === "worker_status"
      );
    const idleAfterStop = statusFrames?.find(
      (f) => f.status === "idle" && f.activeJobs.length === 0
    );
    expect(idleAfterStop).toBeDefined();
    expect(idleAfterStop?.failedCount).toBe(0);
    expect(idleAfterStop?.completedCount).toBe(0);

    // Daemon stayed connected and claimed the next ready item.
    expect(socket?.readyState).toBe(1);
    expect(socket?.closedCalls).toEqual([]);
    expect(claimedIds).toEqual(["wi_1", "wi_2"]);

    resolvers.get("wi_2")?.({ exitCode: 0, signal: null });
    await flushMicrotasks();

    await runner.stop();
    const summary = await runPromise;
    expect(summary).toEqual({ completedCount: 1, failedCount: 0 });
  });

  it("ignores stop_job with stale or unknown runId without crashing or disconnecting", async () => {
    const sockets: FakeWebSocket[] = [];
    const { logger, entries } = createSilentLogger();
    const runner = new WorkerClientRunner(makeConfig(), {
      api: {
        async resolveProject() {
          return { id: "proj_1", key: "PROJ", name: "Project Z" };
        },
        async listReadyTasks() {
          return [];
        },
        async claimTask() {
          throw new Error("unexpected claim");
        },
        async renewLease() {
          throw new Error("unexpected renew");
        },
      },
      wsFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
      logger,
    });

    const runPromise = runner.start();
    await flushMicrotasks();
    const socket = sockets[0];
    socket?.emitOpen();
    socket?.emitServerMessage({
      kind: "stop_job",
      projectId: "proj_1",
      clientId: "wrk-test-1",
      runId: "unknown-run-id",
      workItemId: "wi_stale",
      itemKey: "PROJ-99",
      reason: "late_stop",
      requestedBy: "human-1",
      timestamp: "2026-12-31T03:00:00.000Z",
    });
    await flushMicrotasks();

    expect(entries).toContainEqual(
      expect.objectContaining({
        level: "warn",
        event: "worker_stop_job_ignored",
        fields: {
          clientId: "wrk-test-1",
          runId: "unknown-run-id",
          workItemId: "wi_stale",
          itemKey: "PROJ-99",
        },
      })
    );
    expect(socket?.readyState).toBe(1);
    expect(socket?.closedCalls).toEqual([]);

    await runner.stop();
    await runPromise;
  });

  it("releases reviewer lease with reason operator_force_stop on stop_job", async () => {
    const sockets: FakeWebSocket[] = [];
    const { logger, entries } = createSilentLogger();
    const releaseCalls: Array<{ workItemId: string; leaseId: string; reason?: string }> = [];
    const cleanup = vi.fn(async () => {});
    let resolveExit: ((exit: SpawnedAgentExit) => void) | null = null;

    const runner = new WorkerClientRunner(makeReviewerConfig(), {
      stopKillGraceMs: 200,
      api: {
        async resolveProject() {
          return { id: "proj_1", key: "PROJ", name: "Project Z" };
        },
        async listReadyTasks() {
          return [];
        },
        async claimTask() {
          throw new Error("unexpected claimTask");
        },
        async renewLease() {
          throw new Error("unexpected renewLease");
        },
        async claimReview(workItemId) {
          return {
            ok: true,
            lease: {
              leaseId: "rev-lease-1",
              workItemId,
              focus: "code",
              reviewedSha: "1111111111111111111111111111111111111111",
              actorId: "actor-1",
              expiresAt: "2026-12-31T04:00:00.000Z",
            },
          };
        },
        async renewReview() {
          return {
            leaseId: "rev-lease-1",
            expiresAt: "2026-12-31T04:00:00.000Z",
          };
        },
        async releaseReview(workItemId, leaseId, reason) {
          releaseCalls.push({ workItemId, leaseId, reason });
          return { released: true };
        },
      },
      wsFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
      spawner: {
        async prepareReviewWorktree() {
          return {
            cwd: "/tmp/wt/rev-1",
            reviewedSha: "1111111111111111111111111111111111111111",
            baseSha: "0000000000000000000000000000000000000000",
            frozenDefaultSha: "0000000000000000000000000000000000000000",
            cleanup,
          };
        },
        spawnAgent(options) {
          return {
            runId: options.runId,
            workItemId: options.ticket.workItemId,
            itemKey: options.ticket.itemKey,
            branch: options.branch,
            pid: 2002,
            completion: new Promise<SpawnedAgentExit>((resolve) => {
              resolveExit = resolve;
            }),
            terminate(signal = "SIGTERM") {
              resolveExit?.({ exitCode: null, signal });
            },
          };
        },
      },
      logger,
    });

    const runPromise = runner.start();
    await flushMicrotasks();
    const socket = sockets[0];
    socket?.emitOpen();
    socket?.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: "rev-test-1",
      actorId: "actor-1",
      serverTime: "2026-12-31T03:00:00.000Z",
      heartbeatIntervalMs: 30_000,
      heartbeatTimeoutMs: 90_000,
      role: "reviewer",
      reviewFocus: "code",
      readyTickets: [],
      reviewTickets: [makeReviewTicket({ workItemId: "wi_rev_1", itemKey: "PROJ-101" })],
      backlogTickets: [],
    });
    await flushMicrotasks();

    const startedLog = entries.find((e) => e.event === "worker_review_job_started");
    const runId = startedLog?.fields?.runId;
    expect(typeof runId).toBe("string");

    socket?.emitServerMessage({
      kind: "stop_job",
      projectId: "proj_1",
      clientId: "rev-test-1",
      runId: String(runId),
      workItemId: "wi_rev_1",
      itemKey: "PROJ-101",
      reason: "review_cancelled",
      requestedBy: "human-2",
      timestamp: "2026-12-31T03:00:00.000Z",
    });
    await flushMicrotasks();

    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(releaseCalls).toEqual([
      {
        workItemId: "wi_rev_1",
        leaseId: "rev-lease-1",
        reason: "operator_force_stop",
      },
    ]);
    expect(entries).toContainEqual(
      expect.objectContaining({
        level: "info",
        event: "worker_job_stopped",
      })
    );

    await runner.stop();
    const summary = await runPromise;
    expect(summary).toEqual({ completedCount: 0, failedCount: 0 });
  });

  it("ignores stop_job during in-flight reportUsage for builder, preserves succeeded outcome, and logs usage before exit", async () => {
    const sockets: FakeWebSocket[] = [];
    const { logger, entries } = createSilentLogger();
    const terminate = vi.fn();
    const createDeferred = <T>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };
    const exitDeferred = createDeferred<SpawnedAgentExit>();
    const usageDeferred = createDeferred<UsageReportResponse>();
    const reportUsage = vi.fn((_workItemId: string, _input: UsageReportInput) => usageDeferred.promise);

    const runner = new WorkerClientRunner(makeConfig({ once: true }), {
      stopKillGraceMs: 40,
      api: {
        async resolveProject() {
          return { id: "proj_1", key: "PROJ", name: "Project Z" };
        },
        async listReadyTasks() {
          return [];
        },
        async claimTask() {
          return {
            ok: true,
            leaseId: "lease-103-b",
            fencingToken: 7,
            expiresAt: "2026-12-31T04:00:00.000Z",
            recommendedBranch: "feat/proj-103-builder",
          };
        },
        async renewLease() {
          return { fencingToken: 7, expiresAt: "2026-12-31T04:00:00.000Z" };
        },
        reportUsage,
      },
      wsFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
      spawner: {
        async prepareWorktree() {
          return "/tmp/wt/proj-103-builder";
        },
        spawnAgent(options) {
          return {
            runId: options.runId,
            workItemId: options.ticket.workItemId,
            itemKey: options.ticket.itemKey,
            branch: options.branch,
            pid: 3001,
            completion: exitDeferred.promise,
            terminate,
          };
        },
      },
      logger,
    });

    const runPromise = runner.start();
    await flushMicrotasks();
    const socket = sockets[0];
    socket?.emitOpen();
    socket?.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: "wrk-test-1",
      actorId: "actor-1",
      serverTime: "2026-12-31T03:00:00.000Z",
      heartbeatIntervalMs: 30_000,
      heartbeatTimeoutMs: 90_000,
      role: "builder",
      reviewFocus: null,
      readyTickets: [makeTicket({ workItemId: "wi_103_b", itemKey: "PROJ-103" })],
      reviewTickets: [],
      backlogTickets: [],
    });
    await flushMicrotasks();

    const startedLog = entries.find((e) => e.event === "worker_job_started");
    const runId = String(startedLog?.fields?.runId);

    exitDeferred.resolve({
      exitCode: 0,
      signal: null,
      usage: {
        runId,
        runtime: "claude",
        model: "claude-sonnet-4-5",
        turnsDelta: 2,
        inputTokens: 120,
        outputTokens: 40,
        cachedTokens: 0,
        costUsdDelta: 0.02,
        costSource: "reported",
        reviewFocus: null,
      },
    });
    await flushMicrotasks();

    expect(reportUsage).toHaveBeenCalledTimes(1);

    socket?.emitServerMessage({
      kind: "stop_job",
      projectId: "proj_1",
      clientId: "wrk-test-1",
      runId,
      workItemId: "wi_103_b",
      itemKey: "PROJ-103",
      reason: "late_stop",
      requestedBy: "human-1",
      timestamp: "2026-12-31T03:00:00.000Z",
    });

    // Wait past stopKillGraceMs to ensure no forceStopKillTimer was armed or escalated.
    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(terminate).not.toHaveBeenCalled();

    usageDeferred.resolve({
      id: "ue_103_b",
      workItemId: "wi_103_b",
      runId,
      deduplicated: false,
      status: "in_progress",
      turnsUsed: 2,
      costUsdUsed: 0.02,
      budgetExceeded: false,
      terminal: false,
    });
    const summary = await runPromise;

    expect(summary).toEqual({ completedCount: 1, failedCount: 0 });
    expect(terminate).not.toHaveBeenCalled();
    expect(entries.some((e) => e.event === "worker_job_stopped")).toBe(false);

    const usageIdx = entries.findIndex((e) => e.event === "worker_usage_reported");
    const exitIdx = entries.findIndex((e) => e.event === "worker_agent_exited");
    expect(usageIdx).toBeGreaterThanOrEqual(0);
    expect(exitIdx).toBeGreaterThan(usageIdx);
    expect(entries[exitIdx]).toMatchObject({
      level: "info",
      event: "worker_agent_exited",
      fields: expect.objectContaining({ exitCode: 0, signal: null }),
    });
  });

  it("ignores stop_job during in-flight reportUsage for reviewer, skips operator_force_stop release, cleans up worktree, and logs usage before exit", async () => {
    const sockets: FakeWebSocket[] = [];
    const { logger, entries } = createSilentLogger();
    const terminate = vi.fn();
    const releaseReview = vi.fn(async () => ({ released: true }));
    const cleanup = vi.fn(async () => {});
    const createDeferred = <T>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };
    const exitDeferred = createDeferred<SpawnedAgentExit>();
    const usageDeferred = createDeferred<UsageReportResponse>();
    const reportUsage = vi.fn((_workItemId: string, _input: UsageReportInput) => usageDeferred.promise);

    const runner = new WorkerClientRunner(makeReviewerConfig({ once: true }), {
      stopKillGraceMs: 40,
      api: {
        async resolveProject() {
          return { id: "proj_1", key: "PROJ", name: "Project Z" };
        },
        async listReadyTasks() {
          return [];
        },
        async claimTask() {
          throw new Error("unexpected claimTask");
        },
        async renewLease() {
          throw new Error("unexpected renewLease");
        },
        async claimReview(workItemId) {
          return {
            ok: true,
            lease: {
              leaseId: "rev-lease-103",
              workItemId,
              focus: "code",
              reviewedSha: "1111111111111111111111111111111111111111",
              actorId: "actor-1",
              expiresAt: "2026-12-31T04:00:00.000Z",
            },
          };
        },
        async renewReview() {
          return { leaseId: "rev-lease-103", expiresAt: "2026-12-31T04:00:00.000Z" };
        },
        releaseReview,
        reportUsage,
      },
      wsFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
      spawner: {
        async prepareReviewWorktree() {
          return {
            cwd: "/tmp/wt/rev-103",
            reviewedSha: "1111111111111111111111111111111111111111",
            baseSha: "0000000000000000000000000000000000000000",
            frozenDefaultSha: "0000000000000000000000000000000000000000",
            cleanup,
          };
        },
        spawnAgent(options) {
          return {
            runId: options.runId,
            workItemId: options.ticket.workItemId,
            itemKey: options.ticket.itemKey,
            branch: options.branch,
            pid: 3002,
            completion: exitDeferred.promise,
            terminate,
          };
        },
      },
      logger,
    });

    const runPromise = runner.start();
    await flushMicrotasks();
    const socket = sockets[0];
    socket?.emitOpen();
    socket?.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: "rev-test-1",
      actorId: "actor-1",
      serverTime: "2026-12-31T03:00:00.000Z",
      heartbeatIntervalMs: 30_000,
      heartbeatTimeoutMs: 90_000,
      role: "reviewer",
      reviewFocus: "code",
      readyTickets: [],
      reviewTickets: [makeReviewTicket({ workItemId: "wi_rev_103", itemKey: "PROJ-103" })],
      backlogTickets: [],
    });
    await flushMicrotasks();

    const startedLog = entries.find((e) => e.event === "worker_review_job_started");
    const runId = String(startedLog?.fields?.runId);

    exitDeferred.resolve({
      exitCode: 0,
      signal: null,
      usage: {
        runId,
        runtime: "claude",
        model: "claude-sonnet-4-5",
        turnsDelta: 1,
        inputTokens: 80,
        outputTokens: 20,
        cachedTokens: 0,
        costUsdDelta: 0.01,
        costSource: "reported",
        reviewFocus: "code",
      },
    });
    await flushMicrotasks();

    expect(reportUsage).toHaveBeenCalledTimes(1);

    socket?.emitServerMessage({
      kind: "stop_job",
      projectId: "proj_1",
      clientId: "rev-test-1",
      runId,
      workItemId: "wi_rev_103",
      itemKey: "PROJ-103",
      reason: "late_review_stop",
      requestedBy: "human-2",
      timestamp: "2026-12-31T03:00:00.000Z",
    });

    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(terminate).not.toHaveBeenCalled();

    usageDeferred.resolve({
      id: "ue_rev_103",
      workItemId: "wi_rev_103",
      runId,
      deduplicated: false,
      status: "in_review",
      turnsUsed: 1,
      costUsdUsed: 0.01,
      budgetExceeded: false,
      terminal: false,
    });
    const summary = await runPromise;

    expect(summary).toEqual({ completedCount: 1, failedCount: 0 });
    expect(terminate).not.toHaveBeenCalled();
    expect(releaseReview).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(entries.some((e) => e.event === "worker_job_stopped")).toBe(false);

    const usageIdx = entries.findIndex((e) => e.event === "worker_usage_reported");
    const exitIdx = entries.findIndex((e) => e.event === "worker_review_agent_exited");
    expect(usageIdx).toBeGreaterThanOrEqual(0);
    expect(exitIdx).toBeGreaterThan(usageIdx);
  });

  it("cancels forceStopKillTimer on AGENT_EXITED while reportUsage stays pending past stopKillGraceMs", async () => {
    const sockets: FakeWebSocket[] = [];
    const { logger, entries } = createSilentLogger();
    const signals: Array<string | undefined> = [];
    const createDeferred = <T>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };
    const exitDeferred = createDeferred<SpawnedAgentExit>();
    const usageDeferred = createDeferred<UsageReportResponse>();
    const reportUsage = vi.fn((_workItemId: string, _input: UsageReportInput) => usageDeferred.promise);

    const runner = new WorkerClientRunner(makeConfig({ once: true }), {
      stopKillGraceMs: 50,
      api: {
        async resolveProject() {
          return { id: "proj_1", key: "PROJ", name: "Project Z" };
        },
        async listReadyTasks() {
          return [];
        },
        async claimTask() {
          return {
            ok: true,
            leaseId: "lease-103-sig",
            fencingToken: 8,
            expiresAt: "2026-12-31T04:00:00.000Z",
            recommendedBranch: "feat/proj-103-cancel-kill",
          };
        },
        async renewLease() {
          return { fencingToken: 8, expiresAt: "2026-12-31T04:00:00.000Z" };
        },
        reportUsage,
      },
      wsFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
      spawner: {
        async prepareWorktree() {
          return "/tmp/wt/proj-103-cancel-kill";
        },
        spawnAgent(options) {
          return {
            runId: options.runId,
            workItemId: options.ticket.workItemId,
            itemKey: options.ticket.itemKey,
            branch: options.branch,
            pid: 3003,
            completion: exitDeferred.promise,
            terminate(signal) {
              signals.push(signal);
            },
          };
        },
      },
      logger,
    });

    const runPromise = runner.start();
    await flushMicrotasks();
    const socket = sockets[0];
    socket?.emitOpen();
    socket?.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: "wrk-test-1",
      actorId: "actor-1",
      serverTime: "2026-12-31T03:00:00.000Z",
      heartbeatIntervalMs: 30_000,
      heartbeatTimeoutMs: 90_000,
      role: "builder",
      reviewFocus: null,
      readyTickets: [makeTicket({ workItemId: "wi_103_sig", itemKey: "PROJ-103" })],
      reviewTickets: [],
      backlogTickets: [],
    });
    await flushMicrotasks();

    const startedLog = entries.find((e) => e.event === "worker_job_started");
    const runId = String(startedLog?.fields?.runId);

    socket?.emitServerMessage({
      kind: "stop_job",
      projectId: "proj_1",
      clientId: "wrk-test-1",
      runId,
      workItemId: "wi_103_sig",
      itemKey: "PROJ-103",
      reason: "operator_stop",
      requestedBy: "human-1",
      timestamp: "2026-12-31T03:00:00.000Z",
    });
    expect(signals).toEqual(["SIGTERM"]);

    // Process exits before stopKillGraceMs while reportUsage stays pending past stopKillGraceMs.
    exitDeferred.resolve({
      exitCode: null,
      signal: "SIGTERM",
      usage: {
        runId,
        runtime: "claude",
        model: "claude-sonnet-4-5",
        turnsDelta: 1,
        inputTokens: 50,
        outputTokens: 10,
        cachedTokens: 0,
        costUsdDelta: 0.01,
        costSource: "reported",
        reviewFocus: null,
      },
    });
    await flushMicrotasks();
    expect(reportUsage).toHaveBeenCalledTimes(1);

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(signals).toEqual(["SIGTERM"]);

    usageDeferred.resolve({
      id: "ue_103_sig",
      workItemId: "wi_103_sig",
      runId,
      deduplicated: false,
      status: "in_progress",
      turnsUsed: 1,
      costUsdUsed: 0.01,
      budgetExceeded: false,
      terminal: false,
    });
    const summary = await runPromise;

    expect(summary).toEqual({ completedCount: 0, failedCount: 0 });
    expect(signals).toEqual(["SIGTERM"]);
    expect(entries).toContainEqual(
      expect.objectContaining({
        level: "info",
        event: "worker_job_stopped",
      })
    );

    const usageIdx = entries.findIndex((e) => e.event === "worker_usage_reported");
    const exitIdx = entries.findIndex((e) => e.event === "worker_agent_exited");
    expect(usageIdx).toBeGreaterThanOrEqual(0);
    expect(exitIdx).toBeGreaterThan(usageIdx);
  });

  it("ignores stop_job during in-flight reportUsage for PM and still runs releaseBacklogTask", async () => {
    const sockets: FakeWebSocket[] = [];
    const { logger, entries } = createSilentLogger();
    const terminate = vi.fn();
    const releaseBacklogTask = vi.fn(async () => false);
    const createDeferred = <T>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };
    const exitDeferred = createDeferred<SpawnedAgentExit>();
    const usageDeferred = createDeferred<UsageReportResponse>();
    const reportUsage = vi.fn((_workItemId: string, _input: UsageReportInput) => usageDeferred.promise);

    const runner = new WorkerClientRunner(
      makeConfigWithArgs(["--role", "triage", "--client-id", "pm-test-1"], { once: true }),
      {
        stopKillGraceMs: 40,
        api: {
          async resolveProject() {
            return { id: "proj_1", key: "PROJ", name: "Project Z" };
          },
          async listReadyTasks() {
            return [];
          },
          async claimTask() {
            throw new Error("unexpected claimTask");
          },
          async renewLease() {
            throw new Error("unexpected renewLease");
          },
          async claimBacklogTask() {
            return { ok: true };
          },
          async renewBacklogLease() {},
          releaseBacklogTask,
          reportUsage,
        },
        wsFactory: () => {
          const socket = new FakeWebSocket();
          sockets.push(socket);
          return socket;
        },
        spawner: {
          spawnAgent(options) {
            return {
              runId: options.runId,
              workItemId: options.ticket.workItemId,
              itemKey: options.ticket.itemKey,
              branch: options.branch,
              pid: 3004,
              completion: exitDeferred.promise,
              terminate,
            };
          },
        },
        logger,
      }
    );

    const runPromise = runner.start();
    await flushMicrotasks();
    const socket = sockets[0];
    socket?.emitOpen();
    socket?.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: "pm-test-1",
      actorId: "actor-1",
      serverTime: "2026-12-31T03:00:00.000Z",
      heartbeatIntervalMs: 30_000,
      heartbeatTimeoutMs: 90_000,
      role: "triage",
      reviewFocus: null,
      readyTickets: [],
      reviewTickets: [],
      backlogTickets: [
        {
          workItemId: "wi_pm_103",
          itemKey: "PROJ-103",
          title: "PM task",
          type: "feature",
          status: "backlog",
          priority: 2,
          lane: null,
          targetRepoId: null,
          labels: [],
        },
      ],
    });
    await flushMicrotasks();

    const startedLog = entries.find((e) => e.event === "worker_triage_job_started");
    const runId = String(startedLog?.fields?.runId);

    exitDeferred.resolve({
      exitCode: 0,
      signal: null,
      usage: {
        runId,
        runtime: "claude",
        model: "claude-sonnet-4-5",
        turnsDelta: 1,
        inputTokens: 60,
        outputTokens: 15,
        cachedTokens: 0,
        costUsdDelta: 0.01,
        costSource: "reported",
        reviewFocus: null,
      },
    });
    await flushMicrotasks();

    expect(reportUsage).toHaveBeenCalledTimes(1);

    socket?.emitServerMessage({
      kind: "stop_job",
      projectId: "proj_1",
      clientId: "pm-test-1",
      runId,
      workItemId: "wi_pm_103",
      itemKey: "PROJ-103",
      reason: "late_pm_stop",
      requestedBy: "human-1",
      timestamp: "2026-12-31T03:00:00.000Z",
    });

    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(terminate).not.toHaveBeenCalled();

    usageDeferred.resolve({
      id: "ue_pm_103",
      workItemId: "wi_pm_103",
      runId,
      deduplicated: false,
      status: "ready",
      turnsUsed: 1,
      costUsdUsed: 0.01,
      budgetExceeded: false,
      terminal: false,
    });
    const summary = await runPromise;

    expect(summary).toEqual({ completedCount: 1, failedCount: 0 });
    expect(terminate).not.toHaveBeenCalled();
    expect(releaseBacklogTask).toHaveBeenCalledWith("wi_pm_103");
    expect(entries.some((e) => e.event === "worker_job_stopped")).toBe(false);

    const usageIdx = entries.findIndex((e) => e.event === "worker_usage_reported");
    const exitIdx = entries.findIndex((e) => e.event === "worker_triage_agent_exited");
    expect(usageIdx).toBeGreaterThanOrEqual(0);
    expect(exitIdx).toBeGreaterThan(usageIdx);
  });

  it("releases the builder lease best-effort when stopping during an in-flight claim", async () => {
    vi.useFakeTimers();

    const sockets: FakeWebSocket[] = [];
    const { spawned, spawnAgent } = createDeferredSpawner();
    const { entries, logger } = createSilentLogger();

    let resolveClaim!: (outcome: ClaimTaskOutcome) => void;
    const claimPromise = new Promise<ClaimTaskOutcome>((resolve) => {
      resolveClaim = resolve;
    });
    const releaseLease = vi.fn(async () => ({ status: "ready" as const }));

    const runner = new WorkerClientRunner(makeConfig({ claimMode: "client" }), {
      api: createStubApi({
        claimTask: async () => claimPromise,
        releaseLease,
      }),
      wsFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
      spawner: {
        prepareWorktree: async (cfg) => cfg.repoDir,
        spawnAgent,
      },
      logger,
      stopGraceMs: 50,
    });

    const runPromise = runner.start();
    await vi.advanceTimersByTimeAsync(10);

    const ws = sockets[0];
    expect(ws).toBeDefined();
    ws?.emitOpen();
    ws?.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: "wrk-test-1",
      actorId: "actor-1",
      serverTime: "2026-12-07T15:00:00.000Z",
      heartbeatIntervalMs: 60_000,
      heartbeatTimeoutMs: 180_000,
      role: "builder",
      reviewFocus: null,
      readyTickets: [makeTicket()],
      reviewTickets: [],
      backlogTickets: [],
    });
    await vi.advanceTimersByTimeAsync(10);

    const stopPromise = runner.stop("sigterm");
    resolveClaim({
      ok: true,
      leaseId: "lease_1",
      fencingToken: 7,
      expiresAt: "2027-01-02T12:30:00.000Z",
      recommendedBranch: "fix/proj-1",
    });
    await vi.advanceTimersByTimeAsync(20);
    await stopPromise;
    await runPromise;

    expect(releaseLease).toHaveBeenCalledTimes(1);
    expect(releaseLease).toHaveBeenCalledWith("wi_1", 7, "worker_draining");
    expect(spawned).toHaveLength(0);
    expect(entries.some((e) => e.event === "worker_lease_release_failed")).toBe(false);
  });

  it("does not call releaseLease when an in-flight claim returns !ok while stopping", async () => {
    vi.useFakeTimers();

    const sockets: FakeWebSocket[] = [];
    const { spawned, spawnAgent } = createDeferredSpawner();
    const { logger } = createSilentLogger();

    let resolveClaim!: (outcome: ClaimTaskOutcome) => void;
    const claimPromise = new Promise<ClaimTaskOutcome>((resolve) => {
      resolveClaim = resolve;
    });
    const releaseLease = vi.fn(async () => ({ status: "ready" as const }));

    const runner = new WorkerClientRunner(makeConfig({ claimMode: "client" }), {
      api: createStubApi({
        claimTask: async () => claimPromise,
        releaseLease,
      }),
      wsFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
      spawner: {
        prepareWorktree: async (cfg) => cfg.repoDir,
        spawnAgent,
      },
      logger,
      stopGraceMs: 50,
    });

    const runPromise = runner.start();
    await vi.advanceTimersByTimeAsync(10);
    sockets[0]?.emitOpen();
    sockets[0]?.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: "wrk-test-1",
      actorId: "actor-1",
      serverTime: "2026-12-07T15:00:00.000Z",
      heartbeatIntervalMs: 60_000,
      heartbeatTimeoutMs: 180_000,
      role: "builder",
      reviewFocus: null,
      readyTickets: [makeTicket()],
      reviewTickets: [],
      backlogTickets: [],
    });
    await vi.advanceTimersByTimeAsync(10);

    const stopPromise = runner.stop("sigterm");
    resolveClaim({
      ok: false,
      conflict: true,
      status: 409,
      code: "CONFLICT",
      message: "Already leased",
    });
    await vi.advanceTimersByTimeAsync(20);
    await stopPromise;
    await runPromise;

    expect(releaseLease).not.toHaveBeenCalled();
    expect(spawned).toHaveLength(0);
  });

  it("does not call releaseLease when an in-flight claim throws while stopping", async () => {
    vi.useFakeTimers();

    const sockets: FakeWebSocket[] = [];
    const { spawned, spawnAgent } = createDeferredSpawner();
    const { logger } = createSilentLogger();

    let rejectClaim!: (err: Error) => void;
    const claimPromise = new Promise<ClaimTaskOutcome>((_resolve, reject) => {
      rejectClaim = reject;
    });
    const releaseLease = vi.fn(async () => ({ status: "ready" as const }));

    const runner = new WorkerClientRunner(makeConfig({ claimMode: "client" }), {
      api: createStubApi({
        claimTask: async () => claimPromise,
        releaseLease,
      }),
      wsFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
      spawner: {
        prepareWorktree: async (cfg) => cfg.repoDir,
        spawnAgent,
      },
      logger,
      stopGraceMs: 50,
    });

    const runPromise = runner.start();
    await vi.advanceTimersByTimeAsync(10);
    sockets[0]?.emitOpen();
    sockets[0]?.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: "wrk-test-1",
      actorId: "actor-1",
      serverTime: "2026-12-07T15:00:00.000Z",
      heartbeatIntervalMs: 60_000,
      heartbeatTimeoutMs: 180_000,
      role: "builder",
      reviewFocus: null,
      readyTickets: [makeTicket()],
      reviewTickets: [],
      backlogTickets: [],
    });
    await vi.advanceTimersByTimeAsync(10);

    const stopPromise = runner.stop("sigterm");
    rejectClaim(new Error("network reset"));
    await vi.advanceTimersByTimeAsync(20);
    await stopPromise;
    await runPromise;

    expect(releaseLease).not.toHaveBeenCalled();
    expect(spawned).toHaveLength(0);
  });

  it("logs worker_lease_release_failed and still drains when releaseLease rejects", async () => {
    vi.useFakeTimers();

    const sockets: FakeWebSocket[] = [];
    const { spawned, spawnAgent } = createDeferredSpawner();
    const { entries, logger } = createSilentLogger();

    let resolveClaim!: (outcome: ClaimTaskOutcome) => void;
    const claimPromise = new Promise<ClaimTaskOutcome>((resolve) => {
      resolveClaim = resolve;
    });
    const releaseLease = vi.fn(async () => {
      throw new ProjectzApiError(409, "STALE_FENCING_TOKEN", "Already expired");
    });

    const runner = new WorkerClientRunner(makeConfig({ claimMode: "client" }), {
      api: createStubApi({
        claimTask: async () => claimPromise,
        releaseLease,
      }),
      wsFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
      spawner: {
        prepareWorktree: async (cfg) => cfg.repoDir,
        spawnAgent,
      },
      logger,
      stopGraceMs: 50,
    });

    const runPromise = runner.start();
    await vi.advanceTimersByTimeAsync(10);
    sockets[0]?.emitOpen();
    sockets[0]?.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: "wrk-test-1",
      actorId: "actor-1",
      serverTime: "2026-12-07T15:00:00.000Z",
      heartbeatIntervalMs: 60_000,
      heartbeatTimeoutMs: 180_000,
      role: "builder",
      reviewFocus: null,
      readyTickets: [makeTicket()],
      reviewTickets: [],
      backlogTickets: [],
    });
    await vi.advanceTimersByTimeAsync(10);

    const stopPromise = runner.stop("sigterm");
    resolveClaim({
      ok: true,
      leaseId: "lease_1",
      fencingToken: 9,
      expiresAt: "2027-01-02T12:30:00.000Z",
      recommendedBranch: "fix/proj-1",
    });
    await vi.advanceTimersByTimeAsync(20);
    await stopPromise;
    await runPromise;

    expect(releaseLease).toHaveBeenCalledTimes(1);
    expect(releaseLease).toHaveBeenCalledWith("wi_1", 9, "worker_draining");
    expect(spawned).toHaveLength(0);
    expect(entries.some((e) => e.event === "worker_lease_release_failed")).toBe(true);
  });

  it("ProjectzApiClient.releaseLease sends optional reason and propagates API errors", async () => {
    const calls: Array<{ url: string; method: string; body: string }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, method: init?.method ?? "GET", body: String(init?.body ?? "") });
      if (url.includes("wi_conflict")) {
        return new Response(
          JSON.stringify({ error: { code: "STALE_FENCING_TOKEN", message: "Stale token" } }),
          { status: 409, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ status: "ready" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const client = new ProjectzApiClient({
      baseUrl: "https://projectz.example.com",
      token: "tok-1",
      fetchImpl,
    });

    await expect(client.releaseLease("wi_1", 4, "worker_draining")).resolves.toEqual({
      status: "ready",
    });
    await expect(client.releaseLease("wi_2", 5)).resolves.toEqual({ status: "ready" });
    await expect(client.releaseLease("wi_conflict", 6)).rejects.toMatchObject({
      name: "ProjectzApiError",
      status: 409,
      code: "STALE_FENCING_TOKEN",
    });

    expect(calls[0]).toEqual({
      url: "https://projectz.example.com/api/v1/work-items/wi_1/release",
      method: "POST",
      body: JSON.stringify({ fencingToken: 4, reason: "worker_draining" }),
    });
    expect(calls[1]).toEqual({
      url: "https://projectz.example.com/api/v1/work-items/wi_2/release",
      method: "POST",
      body: JSON.stringify({ fencingToken: 5 }),
    });
  });
});

describe("sanitizeWorktreeDirName", () => {
  it("rejects dot-only segments and strips leading and trailing dots and hyphens", () => {
    expect(sanitizeWorktreeDirName(".")).toBe("worktree");
    expect(sanitizeWorktreeDirName("..")).toBe("worktree");
    expect(sanitizeWorktreeDirName("...")).toBe("worktree");
    expect(sanitizeWorktreeDirName("./.")).toBe("worktree");
    expect(sanitizeWorktreeDirName(".-.")).toBe("worktree");
    expect(sanitizeWorktreeDirName("-.-")).toBe("worktree");
    expect(sanitizeWorktreeDirName("--..--")).toBe("worktree");
    expect(sanitizeWorktreeDirName("")).toBe("worktree");
    expect(sanitizeWorktreeDirName("../escape")).toBe("escape");
    expect(sanitizeWorktreeDirName("feat/proj-7")).toBe("feat-proj-7");
    expect(sanitizeWorktreeDirName("release/v1.2.3")).toBe("release-v1.2.3");
    expect(sanitizeWorktreeDirName("foo/..bar")).toBe("foo-..bar");
  });
});

describe("real child process spawn and git worktree preparation", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(
      tempDirs.splice(0, tempDirs.length).map((dir) => rm(dir, { recursive: true, force: true }))
    );
  });

  it("injects PROJECTZ_* environment variables and prompt into a real spawned node process", async () => {
    const { logger, entries } = createSilentLogger();
    const script = [
      "const payload = {",
      "  url: process.env.PROJECTZ_URL,",
      "  mcpUrl: process.env.PROJECTZ_MCP_URL,",
      "  mcpServer: process.env.PROJECTZ_MCP_SERVER,",
      "  projectId: process.env.PROJECTZ_PROJECT_ID,",
      "  projectKey: process.env.PROJECTZ_PROJECT_KEY,",
      "  workItemId: process.env.PROJECTZ_WORK_ITEM_ID,",
      "  itemKey: process.env.PROJECTZ_ITEM_KEY,",
      "  fencingToken: process.env.PROJECTZ_FENCING_TOKEN,",
      "  branch: process.env.PROJECTZ_BRANCH,",
      "  skill: process.env.PROJECTZ_SKILL,",
      "  prompt: process.env.PROJECTZ_PROMPT,",
      "};",
      "console.log(JSON.stringify(payload));",
    ].join(" ");

    const config = makeConfig({
      runtime: "custom",
      customCmd: `${process.execPath} -e ${JSON.stringify(script)}`,
    });

    const ticket = makeTicket({
      workItemId: "wi_real_1",
      itemKey: "PROJ-99",
      title: "Real spawn check",
    });

    const claimResult = {
      fencingToken: 42,
      expiresAt: "2026-12-07T16:00:00.000Z",
      recommendedBranch: "feat/proj-99",
    };

    const prompt = buildWorkerAgentPrompt({
      skill: config.skill,
      url: config.url,
      mcpUrl: `${config.url}/mcp`,
      projectId: "proj_real",
      projectKey: "PROJ",
      ticket,
      claimMode: "client",
      claimResult,
    });

    const handle = spawnAgentProcess({
      runId: "run_real_1",
      config,
      project: { id: "proj_real", key: "PROJ", name: "Project Z" },
      ticket,
      claimResult,
      cwd: process.cwd(),
      branch: "feat/proj-99",
      prompt,
      logger,
    });

    expect(handle.pid).toBeTypeOf("number");
    const exit = await handle.completion;
    expect(exit.exitCode).toBe(0);
    expect(exit.signal).toBeNull();
    expect(exit.usage).toMatchObject({
      runId: "run_real_1",
      runtime: "custom",
      costSource: "unpriced",
      costUsdDelta: 0,
    });

    const stdoutLine = entries.find((e) => e.event === "agent_stdout")?.fields?.line;
    expect(typeof stdoutLine).toBe("string");
    if (typeof stdoutLine === "string") {
      const envPayload = z.record(z.string(), z.string()).parse(JSON.parse(stdoutLine));
      expect(envPayload.url).toBe("https://projectz.example.com");
      expect(envPayload.mcpUrl).toBe("https://projectz.example.com/mcp");
      expect(envPayload.mcpServer).toBe("projectz-builder");
      expect(envPayload.projectId).toBe("proj_real");
      expect(envPayload.projectKey).toBe("PROJ");
      expect(envPayload.workItemId).toBe("wi_real_1");
      expect(envPayload.itemKey).toBe("PROJ-99");
      expect(envPayload.fencingToken).toBe("42");
      expect(envPayload.branch).toBe("feat/proj-99");
      expect(envPayload.skill).toBe("projectz-builder");
      expect(envPayload.prompt).toBe(prompt);
    }
  });

  it("scrubs privileged parent tokens across roles and runtimes without mutating parentEnv", () => {
    const baseParentEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin",
      SAFE_CUSTOM_VAR: "keep-me",
      PM_ADMIN_TOKEN: "parent-pm-admin",
      PROJECTZ_ADMIN_TOKEN: "parent-projectz-admin",
      PROJECTZ_TRIAGE_TOKEN: "parent-triage",
      PROJECTZ_BUILDER_TOKEN: "parent-builder",
      PROJECTZ_REVIEWER_TOKEN: "parent-reviewer",
      PROJECTZ_TOKEN: "parent-generic",
    };
    const snapshot = { ...baseParentEnv };
    const project = { id: "proj_env", key: "PROJ", name: "Project Z" };
    const ticket = makeTicket({ workItemId: "wi_env", itemKey: "PROJ-31" });
    const reviewContext = {
      role: "reviewer" as const,
      reviewFocus: "security",
      isAdvisory: false,
      reviewedSha: "abc123",
      baseSha: "def456",
      frozenDefaultSha: "ghi789",
      reviewLeaseId: "rl_1",
    };

    for (const runtime of ["agy", "claude", "custom"] as const) {
      const builderEnv = buildChildAgentEnv(baseParentEnv, {
        config: makeConfig({ role: "builder", runtime, token: "builder-cfg-token" }),
        project,
        ticket,
        branch: "fix/projz-31",
        prompt: "build it",
      });
      expect(builderEnv.SAFE_CUSTOM_VAR).toBe("keep-me");
      expect(builderEnv.PM_ADMIN_TOKEN).toBeUndefined();
      expect(builderEnv.PROJECTZ_ADMIN_TOKEN).toBeUndefined();
      expect(builderEnv.PROJECTZ_TRIAGE_TOKEN).toBeUndefined();
      expect(builderEnv.PROJECTZ_REVIEWER_TOKEN).toBeUndefined();
      expect(builderEnv.PROJECTZ_BUILDER_TOKEN).toBeUndefined();
      expect(builderEnv.PROJECTZ_TOKEN).toBe("builder-cfg-token");

      const builderDevEnv = buildChildAgentEnv(baseParentEnv, {
        config: makeConfig({ role: "builder", runtime, token: undefined }),
        project,
        ticket,
        branch: "fix/projz-31",
        prompt: "build it",
      });
      expect(builderDevEnv.PROJECTZ_TOKEN).toBeUndefined();

      const reviewerEnv = buildChildAgentEnv(baseParentEnv, {
        config: makeConfig({ role: "reviewer", runtime, token: "reviewer-cfg-token" }),
        project,
        ticket,
        reviewContext,
        branch: "fix/projz-31",
        prompt: "review it",
      });
      expect(reviewerEnv.SAFE_CUSTOM_VAR).toBe("keep-me");
      expect(reviewerEnv.PM_ADMIN_TOKEN).toBeUndefined();
      expect(reviewerEnv.PROJECTZ_ADMIN_TOKEN).toBeUndefined();
      expect(reviewerEnv.PROJECTZ_TRIAGE_TOKEN).toBeUndefined();
      expect(reviewerEnv.PROJECTZ_BUILDER_TOKEN).toBeUndefined();
      expect(reviewerEnv.PROJECTZ_REVIEWER_TOKEN).toBeUndefined();
      expect(reviewerEnv.PROJECTZ_TOKEN).toBeUndefined();
      expect(reviewerEnv.PROJECTZ_REVIEW_FOCUS).toBe("security");
      expect(reviewerEnv.PROJECTZ_REVIEW_LEASE_ID).toBe("rl_1");
    }

    const codexBuilderEnv = buildChildAgentEnv(baseParentEnv, {
      config: makeConfig({ role: "builder", runtime: "codex", token: "builder-cfg-token" }),
      project,
      ticket,
      branch: "fix/projz-31",
      prompt: "build it",
    });
    expect(codexBuilderEnv.PM_ADMIN_TOKEN).toBeUndefined();
    expect(codexBuilderEnv.PROJECTZ_ADMIN_TOKEN).toBeUndefined();
    expect(codexBuilderEnv.PROJECTZ_TRIAGE_TOKEN).toBeUndefined();
    expect(codexBuilderEnv.PROJECTZ_REVIEWER_TOKEN).toBeUndefined();
    expect(codexBuilderEnv.PROJECTZ_BUILDER_TOKEN).toBe("parent-builder");
    expect(codexBuilderEnv.PROJECTZ_TOKEN).toBe("builder-cfg-token");

    const codexReviewerEnv = buildChildAgentEnv(baseParentEnv, {
      config: makeConfig({ role: "reviewer", runtime: "codex", token: "reviewer-cfg-token" }),
      project,
      ticket,
      reviewContext,
      branch: "fix/projz-31",
      prompt: "review it",
    });
    expect(codexReviewerEnv.PM_ADMIN_TOKEN).toBeUndefined();
    expect(codexReviewerEnv.PROJECTZ_ADMIN_TOKEN).toBeUndefined();
    expect(codexReviewerEnv.PROJECTZ_TRIAGE_TOKEN).toBeUndefined();
    expect(codexReviewerEnv.PROJECTZ_BUILDER_TOKEN).toBeUndefined();
    expect(codexReviewerEnv.PROJECTZ_TOKEN).toBeUndefined();
    expect(codexReviewerEnv.PROJECTZ_REVIEWER_TOKEN).toBe("parent-reviewer");

    expect(baseParentEnv).toEqual(snapshot);
  });

  it("strips privileged parent tokens in a real spawned reviewer subprocess", async () => {
    const { logger, entries } = createSilentLogger();
    const envKeys = [
      "PM_ADMIN_TOKEN",
      "PROJECTZ_ADMIN_TOKEN",
      "PROJECTZ_TRIAGE_TOKEN",
      "PROJECTZ_BUILDER_TOKEN",
      "PROJECTZ_REVIEWER_TOKEN",
      "PROJECTZ_TOKEN",
    ] as const;
    const saved = new Map<string, string | undefined>();
    for (const key of envKeys) {
      saved.set(key, process.env[key]);
      process.env[key] = `secret-${key}`;
    }

    try {
      const script = [
        "const keys = [",
        "  'PM_ADMIN_TOKEN',",
        "  'PROJECTZ_ADMIN_TOKEN',",
        "  'PROJECTZ_TRIAGE_TOKEN',",
        "  'PROJECTZ_BUILDER_TOKEN',",
        "  'PROJECTZ_REVIEWER_TOKEN',",
        "  'PROJECTZ_TOKEN',",
        "];",
        "const present = keys.filter((k) => Object.prototype.hasOwnProperty.call(process.env, k));",
        "console.log(JSON.stringify({ present }));",
      ].join(" ");

      const config = makeConfig({
        role: "reviewer",
        runtime: "custom",
        token: "reviewer-daemon-token",
        customCmd: `${process.execPath} -e ${JSON.stringify(script)}`,
      });
      const handle = spawnAgentProcess({
        runId: "run_scrub_1",
        config,
        project: { id: "proj_scrub", key: "PROJ", name: "Project Z" },
        ticket: makeTicket({ workItemId: "wi_scrub_1", itemKey: "PROJ-31" }),
        cwd: process.cwd(),
        branch: "fix/projz-31",
        prompt: "review",
        logger,
      });

      const exit = await handle.completion;
      expect(exit.exitCode).toBe(0);
      const stdoutLine = entries.find((e) => e.event === "agent_stdout")?.fields?.line;
      expect(typeof stdoutLine).toBe("string");
      if (typeof stdoutLine === "string") {
        const parsed = z.object({ present: z.array(z.string()) }).parse(JSON.parse(stdoutLine));
        expect(parsed.present).toEqual([]);
      }
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }
  });

  it("prepares and reuses per-branch git worktrees when worktreeDir is configured", async () => {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), "projectz-worktree-test-"));
    tempDirs.push(sandbox);

    const repoDir = path.join(sandbox, "repo");
    const worktreeRoot = path.join(sandbox, "worktrees");
    await execFileAsync("git", ["init", repoDir]);
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
    await writeFile(path.join(repoDir, "README.md"), "# test\n");
    await execFileAsync("git", ["add", "README.md"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "initial"], { cwd: repoDir });

    const firstWorktree = await prepareWorktreeIfConfigured(
      { repoDir, worktreeDir: worktreeRoot },
      "feat/proj-7"
    );
    expect(firstWorktree).toBe(path.join(worktreeRoot, "feat-proj-7"));
    expect(existsSync(path.join(firstWorktree, "README.md"))).toBe(true);

    const secondWorktree = await prepareWorktreeIfConfigured(
      { repoDir, worktreeDir: worktreeRoot },
      "feat/proj-7"
    );
    expect(secondWorktree).toBe(firstWorktree);
  });

  async function initGitRepo(dir: string, defaultBranch = "main"): Promise<void> {
    await execFileAsync("git", ["init", "-b", defaultBranch, dir]);
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: dir });
  }

  async function commitFile(
    repoDir: string,
    fileName: string,
    content: string,
    message: string
  ): Promise<string> {
    await writeFile(path.join(repoDir, fileName), content);
    await execFileAsync("git", ["add", fileName], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", message], { cwd: repoDir });
    return (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoDir })).stdout.trim();
  }

  async function tryGitConfigGet(repoDir: string, key: string): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync("git", ["config", "--get", key], { cwd: repoDir });
      return stdout.trim();
    } catch {
      return null;
    }
  }

  function createRecordingLogger(): {
    logger: WorkerLogger;
    warnings: Array<{ event: string; fields?: Record<string, unknown> }>;
  } {
    const warnings: Array<{ event: string; fields?: Record<string, unknown> }> = [];
    return {
      warnings,
      logger: {
        info() {},
        warn(event, fields) {
          warnings.push({ event, fields });
        },
        error() {},
      },
    };
  }

  async function createRepoWithBareOrigin(prefix: string): Promise<{
    sandbox: string;
    originDir: string;
    repoDir: string;
    publisherDir: string;
    worktreeRoot: string;
    initialSha: string;
  }> {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(sandbox);
    const originDir = path.join(sandbox, "origin.git");
    const seedDir = path.join(sandbox, "seed");
    const repoDir = path.join(sandbox, "repo");
    const publisherDir = path.join(sandbox, "publisher");
    const worktreeRoot = path.join(sandbox, "worktrees");

    await execFileAsync("git", ["init", "--bare", "-b", "main", originDir]);
    await initGitRepo(seedDir, "main");
    const initialSha = await commitFile(seedDir, "README.md", "# initial\n", "initial");
    await execFileAsync("git", ["remote", "add", "origin", originDir], { cwd: seedDir });
    await execFileAsync("git", ["push", "-u", "origin", "main"], { cwd: seedDir });

    await execFileAsync("git", ["clone", originDir, repoDir]);
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: repoDir });

    await execFileAsync("git", ["clone", originDir, publisherDir]);
    await execFileAsync("git", ["config", "user.email", "pub@example.com"], { cwd: publisherDir });
    await execFileAsync("git", ["config", "user.name", "Publisher"], { cwd: publisherDir });

    return { sandbox, originDir, repoDir, publisherDir, worktreeRoot, initialSha };
  }

  it("starts a new ticket worktree from fetched origin/<base> when primary checkout is behind", async () => {
    const { repoDir, publisherDir, worktreeRoot } =
      await createRepoWithBareOrigin("projectz-wt-behind-");
    await execFileAsync("git", ["config", "branch.autoSetupMerge", "always"], { cwd: repoDir });

    const upstreamSha = await commitFile(
      publisherDir,
      "upstream.txt",
      "from origin/main\n",
      "advance origin/main"
    );
    await execFileAsync("git", ["push", "origin", "main"], { cwd: publisherDir });

    const wtDir = await prepareWorktreeIfConfigured(
      { repoDir, worktreeDir: worktreeRoot },
      "feat/proj-behind"
    );
    const wtHead = (
      await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: wtDir })
    ).stdout.trim();
    expect(wtHead).toBe(upstreamSha);
    expect(existsSync(path.join(wtDir, "upstream.txt"))).toBe(true);
    expect(await tryGitConfigGet(repoDir, "branch.feat/proj-behind.remote")).toBeNull();
    expect(await tryGitConfigGet(repoDir, "branch.feat/proj-behind.merge")).toBeNull();
  });

  it("isolates a new ticket worktree from other branches and unpushed local base commits", async () => {
    const { repoDir, worktreeRoot, initialSha } =
      await createRepoWithBareOrigin("projectz-wt-isolated-");

    await commitFile(repoDir, "local-main.txt", "unpushed\n", "unpushed main commit");
    await execFileAsync("git", ["checkout", "-b", "feat/other"], { cwd: repoDir });
    await commitFile(repoDir, "other-branch.txt", "other\n", "other branch commit");

    const wtDir = await prepareWorktreeIfConfigured(
      { repoDir, worktreeDir: worktreeRoot },
      "feat/proj-isolated"
    );
    const wtHead = (
      await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: wtDir })
    ).stdout.trim();
    expect(wtHead).toBe(initialSha);
    expect(existsSync(path.join(wtDir, "local-main.txt"))).toBe(false);
    expect(existsSync(path.join(wtDir, "other-branch.txt"))).toBe(false);
  });

  it("checks out a remote-only ticket branch with --track even when branch.autoSetupMerge is false", async () => {
    const { repoDir, publisherDir, worktreeRoot, initialSha } = await createRepoWithBareOrigin(
      "projectz-wt-remote-branch-"
    );
    await execFileAsync("git", ["config", "branch.autoSetupMerge", "false"], { cwd: repoDir });

    // Create a tag colliding with the branch name on the initial commit to ensure refs/remotes/origin/* is checked.
    await execFileAsync("git", ["tag", "fix/proj-remote", initialSha], { cwd: repoDir });

    await execFileAsync("git", ["checkout", "-b", "fix/proj-remote"], { cwd: publisherDir });
    const remoteBranchSha = await commitFile(
      publisherDir,
      "remote-fix.txt",
      "prior attempt\n",
      "prior ticket commit"
    );
    await execFileAsync("git", ["push", "origin", "fix/proj-remote"], { cwd: publisherDir });

    const wtDir = await prepareWorktreeIfConfigured(
      { repoDir, worktreeDir: worktreeRoot },
      "fix/proj-remote"
    );
    const wtHead = (
      await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: wtDir })
    ).stdout.trim();
    expect(wtHead).toBe(remoteBranchSha);
    expect(existsSync(path.join(wtDir, "remote-fix.txt"))).toBe(true);
    expect(await tryGitConfigGet(repoDir, "branch.fix/proj-remote.remote")).toBe("origin");
    expect(await tryGitConfigGet(repoDir, "branch.fix/proj-remote.merge")).toBe(
      "refs/heads/fix/proj-remote"
    );
  });

  it("starts new ticket branches from configured baseBranch with --no-track", async () => {
    const { repoDir, publisherDir, worktreeRoot } = await createRepoWithBareOrigin(
      "projectz-wt-base-branch-"
    );
    await execFileAsync("git", ["config", "branch.autoSetupMerge", "always"], { cwd: repoDir });

    await execFileAsync("git", ["checkout", "-b", "develop"], { cwd: publisherDir });
    const developSha = await commitFile(
      publisherDir,
      "develop.txt",
      "from develop\n",
      "develop commit"
    );
    await execFileAsync("git", ["push", "origin", "develop"], { cwd: publisherDir });

    const fromRemoteBase = await prepareWorktreeIfConfigured(
      { repoDir, worktreeDir: worktreeRoot, baseBranch: "develop" },
      "feat/proj-dev"
    );
    expect(
      (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: fromRemoteBase })).stdout.trim()
    ).toBe(developSha);
    expect(await tryGitConfigGet(repoDir, "branch.feat/proj-dev.remote")).toBeNull();
    expect(await tryGitConfigGet(repoDir, "branch.feat/proj-dev.merge")).toBeNull();

    // Local-only baseBranch fallback when remote ref does not exist.
    await execFileAsync("git", ["checkout", "-b", "release/v2"], { cwd: repoDir });
    const releaseSha = await commitFile(
      repoDir,
      "release.txt",
      "from local release\n",
      "release commit"
    );
    await execFileAsync("git", ["checkout", "main"], { cwd: repoDir });

    const fromLocalBase = await prepareWorktreeIfConfigured(
      { repoDir, worktreeDir: worktreeRoot, baseBranch: "release/v2" },
      "feat/proj-rel"
    );
    expect(
      (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: fromLocalBase })).stdout.trim()
    ).toBe(releaseSha);
    expect(await tryGitConfigGet(repoDir, "branch.feat/proj-rel.remote")).toBeNull();
    expect(await tryGitConfigGet(repoDir, "branch.feat/proj-rel.merge")).toBeNull();
  });

  it("throws when explicitly configured baseBranch cannot be resolved locally or on origin", async () => {
    const { repoDir, worktreeRoot } = await createRepoWithBareOrigin("projectz-wt-missing-base-");
    const { logger, warnings } = createRecordingLogger();

    await expect(
      prepareWorktreeIfConfigured(
        { repoDir, worktreeDir: worktreeRoot, baseBranch: "nonexistent-base" },
        "feat/proj-missing",
        { logger }
      )
    ).rejects.toThrow(/nonexistent-base/);
    expect(warnings.some((w) => w.event === "worker_worktree_base_fallback")).toBe(false);

    // Also throws without redundant fallback when origin fetch fails.
    await execFileAsync("git", ["remote", "set-url", "origin", path.join(repoDir, "missing.git")], {
      cwd: repoDir,
    });
    const offlineLog = createRecordingLogger();
    await expect(
      prepareWorktreeIfConfigured(
        { repoDir, worktreeDir: worktreeRoot, baseBranch: "still-missing" },
        "feat/proj-missing-offline",
        { logger: offlineLog.logger }
      )
    ).rejects.toThrow(/still-missing/);
    expect(offlineLog.warnings.some((w) => w.event === "worker_worktree_fetch_failed")).toBe(true);
    expect(offlineLog.warnings.some((w) => w.event === "worker_worktree_base_fallback")).toBe(
      false
    );
  });

  it("logs warnings and falls back cleanly when origin fetch fails or no default ref exists", async () => {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), "projectz-wt-no-origin-"));
    tempDirs.push(sandbox);

    const mainRepo = path.join(sandbox, "main-repo");
    const mainWorktrees = path.join(sandbox, "main-wt");
    await initGitRepo(mainRepo, "main");
    const mainSha = await commitFile(mainRepo, "README.md", "# local\n", "local main");
    const mainLog = createRecordingLogger();

    const wtFromLocalMain = await prepareWorktreeIfConfigured(
      { repoDir: mainRepo, worktreeDir: mainWorktrees },
      "feat/proj-local-only",
      { logger: mainLog.logger }
    );
    expect(
      (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: wtFromLocalMain })).stdout.trim()
    ).toBe(mainSha);
    expect(mainLog.warnings.map((w) => w.event)).toEqual(["worker_worktree_fetch_failed"]);

    const trunkRepo = path.join(sandbox, "trunk-repo");
    const trunkWorktrees = path.join(sandbox, "trunk-wt");
    await initGitRepo(trunkRepo, "trunk");
    const trunkSha = await commitFile(trunkRepo, "README.md", "# trunk\n", "trunk commit");
    const trunkLog = createRecordingLogger();

    const wtFromHead = await prepareWorktreeIfConfigured(
      { repoDir: trunkRepo, worktreeDir: trunkWorktrees },
      "feat/proj-head-fallback",
      { logger: trunkLog.logger }
    );
    expect(
      (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: wtFromHead })).stdout.trim()
    ).toBe(trunkSha);
    expect(trunkLog.warnings.map((w) => w.event)).toEqual([
      "worker_worktree_fetch_failed",
      "worker_worktree_base_fallback",
    ]);
  });

  it("reuses existing worktrees and local branches without fetching or resetting", async () => {
    const { repoDir, publisherDir, worktreeRoot, initialSha } =
      await createRepoWithBareOrigin("projectz-wt-reuse-");

    const existingWt = await prepareWorktreeIfConfigured(
      { repoDir, worktreeDir: worktreeRoot },
      "feat/existing-wt"
    );

    await execFileAsync("git", ["checkout", "-b", "feat/existing-local"], { cwd: repoDir });
    const localBranchSha = await commitFile(
      repoDir,
      "local-work.txt",
      "keep me\n",
      "local branch commit"
    );
    await execFileAsync("git", ["checkout", "main"], { cwd: repoDir });

    await commitFile(publisherDir, "upstream.txt", "new\n", "advance origin/main");
    await execFileAsync("git", ["push", "origin", "main"], { cwd: publisherDir });
    await execFileAsync("git", ["checkout", "-b", "feat/existing-local", initialSha], {
      cwd: publisherDir,
    });
    await commitFile(publisherDir, "remote-work.txt", "remote\n", "divergent remote commit");
    await execFileAsync("git", ["push", "origin", "feat/existing-local"], { cwd: publisherDir });

    const { logger, warnings } = createRecordingLogger();
    const reusedWt = await prepareWorktreeIfConfigured(
      { repoDir, worktreeDir: worktreeRoot },
      "feat/existing-wt",
      { logger }
    );
    expect(reusedWt).toBe(existingWt);

    const checkedOutLocal = await prepareWorktreeIfConfigured(
      { repoDir, worktreeDir: worktreeRoot },
      "feat/existing-local",
      { logger }
    );
    expect(
      (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: checkedOutLocal })).stdout.trim()
    ).toBe(localBranchSha);
    expect(existsSync(path.join(checkedOutLocal, "local-work.txt"))).toBe(true);
    expect(existsSync(path.join(checkedOutLocal, "remote-work.txt"))).toBe(false);

    const originMainRef = (
      await execFileAsync("git", ["rev-parse", "refs/remotes/origin/main"], { cwd: repoDir })
    ).stdout.trim();
    expect(originMainRef).toBe(initialSha);
    expect(warnings).toEqual([]);
  });

  it("passes baseBranch config and forwarding logger from WorkerClientRunner to prepareWorktree", async () => {
    const sockets: FakeWebSocket[] = [];
    const loggedWarnings: Array<{ event: string; fields?: Record<string, unknown> }> = [];
    let capturedBaseBranch: string | undefined;
    let capturedHasLogger = false;
    let resolveSpawned: (() => void) | undefined;
    const spawnedPromise = new Promise<void>((resolve) => {
      resolveSpawned = resolve;
    });

    const logger: WorkerLogger = {
      info() {},
      warn(event, fields) {
        loggedWarnings.push({ event, fields });
      },
      error() {},
    };

    const runner = new WorkerClientRunner(makeConfig({ baseBranch: "develop" }), {
      api: {
        async resolveProject() {
          return { id: "proj_1", key: "PROJ", name: "Project Z" };
        },
        async listReadyTasks() {
          return [];
        },
        async claimTask() {
          return {
            ok: true,
            leaseId: "lease-1",
            fencingToken: 1,
            expiresAt: "2026-12-31T04:00:00.000Z",
            recommendedBranch: "fix/proj-123",
          };
        },
        async renewLease() {
          return { fencingToken: 1, expiresAt: "2026-12-31T04:00:00.000Z" };
        },
      },
      wsFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
      spawner: {
        async prepareWorktree(cfg, branch, options) {
          capturedBaseBranch = cfg.baseBranch;
          capturedHasLogger = typeof options?.logger?.warn === "function";
          options?.logger?.warn("worker_worktree_fetch_failed", {
            repoDir: cfg.repoDir,
            branch,
            error: new Error("offline"),
          });
          return `/tmp/wt/${branch}`;
        },
        spawnAgent(options) {
          resolveSpawned?.();
          return {
            runId: options.runId,
            workItemId: options.ticket.workItemId,
            itemKey: options.ticket.itemKey,
            branch: options.branch,
            pid: 9999,
            completion: Promise.resolve({ exitCode: 0, signal: null }),
            terminate() {},
          };
        },
      },
      logger,
    });

    const runPromise = runner.start();
    await flushMicrotasks();
    const socket = sockets[0];
    expect(socket).toBeDefined();
    socket?.emitOpen();
    socket?.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: "wrk-test-1",
      actorId: "actor-1",
      serverTime: "2026-12-31T03:00:00.000Z",
      heartbeatIntervalMs: 30_000,
      heartbeatTimeoutMs: 90_000,
      role: "builder",
      reviewFocus: null,
      readyTickets: [makeTicket({ workItemId: "wi_123", itemKey: "PROJ-123" })],
      reviewTickets: [],
      backlogTickets: [],
    });

    await spawnedPromise;
    await runner.stop("test_done");
    await runPromise;

    expect(capturedBaseBranch).toBe("develop");
    expect(capturedHasLogger).toBe(true);
    expect(loggedWarnings.some((w) => w.event === "worker_worktree_fetch_failed")).toBe(true);

    const logFrames = (socket?.sentFrames ?? [])
      .map((frame) => WorkerClientToServerMessageSchema.parse(JSON.parse(frame)))
      .filter((msg) => msg.kind === "worker_logs");
    const forwardedEvents = logFrames.flatMap((msg) =>
      msg.kind === "worker_logs" ? msg.entries.map((e) => e.event) : []
    );
    expect(forwardedEvents).toContain("worker_worktree_fetch_failed");
  });

  it("prepares an isolated detached-HEAD review worktree and cleans it up", async () => {
    const sandbox = await mkdtemp(path.join(os.tmpdir(), "projectz-review-wt-test-"));
    tempDirs.push(sandbox);

    const repoDir = path.join(sandbox, "repo");
    const reviewWorktreeRoot = path.join(sandbox, "review-worktrees");

    await execFileAsync("git", ["init", repoDir]);
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: repoDir });

    await writeFile(path.join(repoDir, "README.md"), "# base\n");
    await execFileAsync("git", ["add", "README.md"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "base commit"], { cwd: repoDir });
    await execFileAsync("git", ["branch", "-M", "main"], { cwd: repoDir });
    const baseCommitSha = (
      await execFileAsync("git", ["rev-parse", "main"], { cwd: repoDir })
    ).stdout.trim();

    await execFileAsync("git", ["checkout", "-b", "feat/proj-200"], { cwd: repoDir });
    await writeFile(path.join(repoDir, "feature.txt"), "feature change\n");
    await execFileAsync("git", ["add", "feature.txt"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "feature commit"], { cwd: repoDir });
    const headSha = (
      await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repoDir })
    ).stdout.trim();

    await execFileAsync("git", ["checkout", "main"], { cwd: repoDir });
    await writeFile(path.join(repoDir, "main-only.txt"), "main advance\n");
    await execFileAsync("git", ["add", "main-only.txt"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "advance main"], { cwd: repoDir });
    const mainSha = (
      await execFileAsync("git", ["rev-parse", "main"], { cwd: repoDir })
    ).stdout.trim();
    const expectedMergeBase = (
      await execFileAsync("git", ["merge-base", "main", headSha], { cwd: repoDir })
    ).stdout.trim();
    expect(expectedMergeBase).toBe(baseCommitSha);

    const prepared = await prepareReviewWorktree(
      { repoDir, worktreeDir: reviewWorktreeRoot, baseBranch: undefined },
      {
        itemKey: "PROJ-200",
        focus: "code",
        headSha,
        branchName: "feat/proj-200",
        prNumber: 42,
      }
    );

    expect(existsSync(prepared.cwd)).toBe(true);
    expect(prepared.reviewedSha).toBe(headSha);
    expect(prepared.frozenDefaultSha).toBe(mainSha);
    expect(prepared.baseSha).toBe(expectedMergeBase);

    const worktreeHead = (
      await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: prepared.cwd })
    ).stdout.trim();
    expect(worktreeHead).toBe(headSha);

    const abbrevRef = (
      await execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: prepared.cwd })
    ).stdout.trim();
    expect(abbrevRef).toBe("HEAD");

    const porcelainStatus = (
      await execFileAsync("git", ["status", "--porcelain"], { cwd: prepared.cwd })
    ).stdout.trim();
    expect(porcelainStatus).toBe("");

    const realWorktreePath = await realpath(prepared.cwd);
    const listBeforeCleanup = (
      await execFileAsync("git", ["worktree", "list", "--porcelain"], { cwd: repoDir })
    ).stdout;
    expect(listBeforeCleanup).toContain(`worktree ${realWorktreePath}`);

    await prepared.cleanup();

    expect(existsSync(prepared.cwd)).toBe(false);
    const listAfterCleanup = (
      await execFileAsync("git", ["worktree", "list", "--porcelain"], { cwd: repoDir })
    ).stdout;
    const worktreeEntries = listAfterCleanup
      .split(/\r?\n/)
      .filter((line) => line.startsWith("worktree "));
    expect(worktreeEntries).toHaveLength(1);
    expect(listAfterCleanup).not.toContain(realWorktreePath);
    expect(listAfterCleanup).not.toContain(path.basename(prepared.cwd));
  });
});

function makeLogInput(overrides: Partial<WorkerLogInput> = {}): WorkerLogInput {
  return {
    kind: "log",
    level: "info",
    stream: "daemon",
    event: "worker_heartbeat",
    message: "heartbeat",
    workItemId: null,
    itemKey: null,
    runId: null,
    details: null,
    timestamp: "2026-12-24T00:00:00.000Z",
    ...overrides,
  };
}

function collectLoggedEntries(socket: FakeWebSocket | undefined): WorkerLogInput[] {
  if (!socket) {
    return [];
  }
  const entries: WorkerLogInput[] = [];
  for (const frame of socket.parsedSentMessages()) {
    if (frame.kind === "worker_logs") {
      entries.push(...frame.entries);
    }
  }
  return entries;
}

describe("worker log formatting, redaction, forwarding, and lifecycle streaming", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("formats stdout/stderr, classifies important events, formats messages, redacts secrets, handles cycles/errors, and truncates long messages", () => {
    const stdoutEntry = formatWorkerLogEntry("info", "agent_stdout", {
      clientId: "wrk-1",
      workItemId: "wi_1",
      itemKey: "PROJ-1",
      runId: "run_1",
      line: "building project...",
    });
    expect(stdoutEntry).toMatchObject({
      kind: "log",
      stream: "stdout",
      level: "info",
      event: "agent_stdout",
      message: "building project...",
      workItemId: "wi_1",
      itemKey: "PROJ-1",
      runId: "run_1",
      details: null,
    });

    const stderrEntry = formatWorkerLogEntry("info", "agent_stderr", {
      line: "warning: deprecated flag",
    });
    expect(stderrEntry).toMatchObject({
      kind: "log",
      stream: "stderr",
      level: "warn",
      event: "agent_stderr",
      message: "warning: deprecated flag",
      workItemId: null,
      itemKey: null,
      runId: null,
      details: null,
    });

    const importantEntry = formatWorkerLogEntry("error", "worker_agent_exited", {
      clientId: "wrk-1",
      workItemId: "wi_9",
      itemKey: "PROJ-9",
      runId: "run_9",
      exitCode: 2,
      signal: "SIGTERM",
      branch: "feat/proj-9",
      error: new Error("boom"),
    });
    expect(IMPORTANT_WORKER_EVENTS.has("worker_agent_exited")).toBe(true);
    expect(formatWorkerLogEntry("error", "worker_lease_lost", { itemKey: "PROJ-9" }).kind).toBe(
      "event"
    );
    expect(
      formatWorkerLogEntry("error", "worker_review_lease_lost", { itemKey: "PROJ-9" }).kind
    ).toBe("event");
    expect(importantEntry.kind).toBe("event");
    expect(importantEntry.stream).toBe("daemon");
    expect(importantEntry.level).toBe("error");
    expect(importantEntry.message).toContain("worker_agent_exited");
    expect(importantEntry.message).toContain("PROJ-9");
    expect(importantEntry.message).toContain("exitCode=2");
    expect(importantEntry.message).toContain("signal=SIGTERM");
    expect(importantEntry.message).toContain("branch=feat/proj-9");
    expect(importantEntry.message).toContain("error=boom");
    expect(importantEntry.details).toMatchObject({
      exitCode: 2,
      signal: "SIGTERM",
      branch: "feat/proj-9",
      error: { name: "Error", message: "boom" },
    });

    const cyclic: Record<string, unknown> = { label: "node" };
    cyclic.self = cyclic;

    const redactedEntry = formatWorkerLogEntry("warn", "worker_custom_diag", {
      clientId: "wrk-1",
      token: "tok-123",
      fencingToken: 7,
      nested: {
        secretValue: "s3cr3t",
        password: "pw",
        authorization: "Bearer xyz",
        safe: "ok",
        list: [{ apiToken: "hidden", ok: true }],
      },
      cyclic,
      err: new Error("diag failed"),
    });
    expect(redactedEntry.kind).toBe("log");
    expect(redactedEntry.details).toEqual({
      token: "[REDACTED]",
      fencingToken: "[REDACTED]",
      nested: {
        secretValue: "[REDACTED]",
        password: "[REDACTED]",
        authorization: "[REDACTED]",
        safe: "ok",
        list: [{ apiToken: "[REDACTED]", ok: true }],
      },
      cyclic: {
        label: "node",
        self: "[Circular]",
      },
      err: {
        name: "Error",
        message: "diag failed",
        stack: expect.any(String),
      },
    });

    const emptyDetailsEntry = formatWorkerLogEntry("info", "worker_ws_connected", {
      clientId: "wrk-1",
      line: "ignored",
      workItemId: "   ",
      itemKey: "",
      runId: null,
    });
    expect(emptyDetailsEntry.workItemId).toBeNull();
    expect(emptyDetailsEntry.itemKey).toBeNull();
    expect(emptyDetailsEntry.runId).toBeNull();
    expect(emptyDetailsEntry.details).toBeNull();

    const longLine = "x".repeat(WORKER_LOG_MAX_MESSAGE_LENGTH + 500);
    const truncated = formatWorkerLogEntry("info", "agent_stdout", { line: longLine });
    expect(truncated.message.length).toBe(WORKER_LOG_MAX_MESSAGE_LENGTH);

    const { logger: baseLogger, entries: baseEntries } = createSilentLogger();
    let wrappedLogger: WorkerLogger | null = null;
    const forwarded: WorkerLogInput[] = [];
    wrappedLogger = createForwardingWorkerLogger(baseLogger, (entry) => {
      forwarded.push(entry);
      wrappedLogger?.warn("recursive_event", { note: "should-not-recurse" });
      throw new Error("sink failure");
    });
    wrappedLogger.info("worker_job_started", { itemKey: "PROJ-1" });
    expect(baseEntries.map((entry) => entry.event)).toEqual([
      "worker_job_started",
      "recursive_event",
    ]);
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]?.event).toBe("worker_job_started");
  });

  it("redacts expanded secret keys case-insensitively while preserving non-secret keys", () => {
    const entry = formatWorkerLogEntry("warn", "worker_secret_key_check", {
      itemKey: "PROJ-35",
      apiKey: "sk-1",
      api_key: "sk-2",
      "x-api-key": "sk-3",
      privateKey: "priv-1",
      privateKeyPkcs8: "priv-2",
      private_key: "priv-3",
      cookie: "session=abc",
      "Set-Cookie": "sid=xyz; HttpOnly",
      credential: "user:pass",
      credentials: { user: "admin" },
      token: "tok-1",
      secret: "sec-1",
      password: "pw-1",
      authorization: "Bearer xyz",
      publicKey: "pub-123",
      targetRepoId: "repo_1",
      exitCode: 0,
      safe: "ok",
      label: "worker",
      nested: {
        itemKey: "PROJ-35",
        API_KEY: "sk-nested",
        "X-Api-Key": "sk-nested-header",
        PRIVATE_KEY_PKCS8: "priv-nested",
        Cookie: "nested=1",
        "set-cookie": "nested-set=1",
        Credential: "nested-cred",
        CREDENTIALS: "nested-creds",
        publicKey: "pub-nested",
        safe: "still-safe",
      },
    });

    expect(entry.itemKey).toBe("PROJ-35");
    expect(entry.details).toEqual({
      apiKey: "[REDACTED]",
      api_key: "[REDACTED]",
      "x-api-key": "[REDACTED]",
      privateKey: "[REDACTED]",
      privateKeyPkcs8: "[REDACTED]",
      private_key: "[REDACTED]",
      cookie: "[REDACTED]",
      "Set-Cookie": "[REDACTED]",
      credential: "[REDACTED]",
      credentials: "[REDACTED]",
      token: "[REDACTED]",
      secret: "[REDACTED]",
      password: "[REDACTED]",
      authorization: "[REDACTED]",
      publicKey: "pub-123",
      targetRepoId: "repo_1",
      exitCode: 0,
      safe: "ok",
      label: "worker",
      nested: {
        itemKey: "PROJ-35",
        API_KEY: "[REDACTED]",
        "X-Api-Key": "[REDACTED]",
        PRIVATE_KEY_PKCS8: "[REDACTED]",
        Cookie: "[REDACTED]",
        "set-cookie": "[REDACTED]",
        Credential: "[REDACTED]",
        CREDENTIALS: "[REDACTED]",
        publicKey: "pub-nested",
        safe: "still-safe",
      },
    });
  });

  it("redacts secret values in agent stdout and stderr lines idempotently without over-redacting", () => {
    const cases: Array<
      [streamEvent: "agent_stdout" | "agent_stderr", input: string, expected: string]
    > = [
      [
        "agent_stdout",
        "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
        "Authorization: Bearer [REDACTED]",
      ],
      ["agent_stderr", "Bearer tok_secret_123", "Bearer [REDACTED]"],
      ["agent_stdout", "apm_abc123XYZ_-", "[REDACTED]"],
      ["agent_stderr", "pz_secret999", "[REDACTED]"],
      ["agent_stdout", "API_KEY=sk-test-12345", "API_KEY=[REDACTED]"],
      ["agent_stderr", 'api_key: "sk-quoted-987"', 'api_key: "[REDACTED]"'],
      ["agent_stdout", "private_key_pkcs8='MIIEvgIBADAN'", "private_key_pkcs8='[REDACTED]'"],
      [
        "agent_stdout",
        "https://example.com/hook?apiKey=sk_url_123&ok=1",
        "https://example.com/hook?apiKey=[REDACTED]&ok=1",
      ],
      [
        "agent_stderr",
        "url=https://example.com/hook?token=shorttok&page=2",
        "url=https://example.com/hook?token=[REDACTED]&page=2",
      ],
      [
        "agent_stdout",
        '{"apiKey":"sk-json-123","password":"pw","ok":true,"fencingToken":7}',
        '{"apiKey":"[REDACTED]","password":"[REDACTED]","ok":true,"fencingToken":7}',
      ],
      ["agent_stderr", "Authorization: Basic dXNlcjpwYXNz", "Authorization: Basic [REDACTED]"],
      ["agent_stdout", "Cookie: theme=dark; session=abc123", "Cookie: [REDACTED]"],
      ["agent_stderr", "Set-Cookie: sid=xyz123; Path=/; HttpOnly", "Set-Cookie: [REDACTED]"],
      ["agent_stdout", "credential=user:pass", "credential=[REDACTED]"],
      ["agent_stdout", "Bearer [REDACTED]", "Bearer [REDACTED]"],
      ["agent_stderr", "token=[REDACTED]", "token=[REDACTED]"],
      ["agent_stdout", "Cookie: [REDACTED]", "Cookie: [REDACTED]"],
      [
        "agent_stdout",
        'hasToken=true token=false apiKey=null secret=undefined password="" maxTokens=100 fencingToken=7',
        'hasToken=true token=false apiKey=null secret=undefined password="" maxTokens=100 fencingToken=7',
      ],
      ["agent_stderr", "token=1234567890", "token=[REDACTED]"],
      ["agent_stdout", "Invalid or inactive bearer token", "Invalid or inactive bearer token"],
      [
        "agent_stderr",
        "Cannot revoke the bearer token of your own active bearer session",
        "Cannot revoke the bearer token of your own active bearer session",
      ],
      ["agent_stdout", "Bearer auth token", "Bearer auth token"],
      ["agent_stderr", "Bearer <token>", "Bearer <token>"],
      // Quoted Authorization credentials
      ["agent_stdout", 'Authorization: Bearer "mysecret123"', 'Authorization: Bearer "[REDACTED]"'],
      ["agent_stderr", "Authorization: Bearer 'mysecret123'", "Authorization: Bearer '[REDACTED]'"],
      ["agent_stdout", 'Authorization: Basic "dXNlcjpwYXNz"', 'Authorization: Basic "[REDACTED]"'],
      ["agent_stderr", "authorization: token 'abc123'", "authorization: token '[REDACTED]'"],
      [
        "agent_stdout",
        'Authorization: Bearer \\"mysecret123\\"',
        'Authorization: Bearer \\"[REDACTED]\\"',
      ],
      ["agent_stderr", 'Authorization: Bearer "[REDACTED]"', 'Authorization: Bearer "[REDACTED]"'],
      ["agent_stdout", 'Bearer "mysecret123"', 'Bearer "[REDACTED]"'],
      ["agent_stderr", "Bearer 'mysecret123'", "Bearer '[REDACTED]'"],
      // Idempotency with trailing punctuation and bracket boundaries
      ["agent_stdout", "Cookie: [REDACTED]; Path=/", "Cookie: [REDACTED]; Path=/"],
      ["agent_stderr", "token=[REDACTED].", "token=[REDACTED]."],
      ["agent_stdout", "api_key=[REDACTED]!", "api_key=[REDACTED]!"],
      ["agent_stderr", "Authorization: Bearer [REDACTED].", "Authorization: Bearer [REDACTED]."],
      ["agent_stdout", "password=abc]def", "password=[REDACTED]"],
      ["agent_stderr", "password=abc]def next=ok", "password=[REDACTED] next=ok"],
      ["agent_stdout", "password=abc]", "password=[REDACTED]"],
      ["agent_stderr", "[password=abc]", "[password=[REDACTED]]"],
      ["agent_stdout", "[password=abc] token=def]ghi", "[password=[REDACTED]] token=[REDACTED]"],
      ["agent_stderr", "token=[REDACTED]suffix", "token=[REDACTED]"],
      ["agent_stdout", "token=[REDACTED].secret", "token=[REDACTED]"],
      // Comma-folded Set-Cookie and multi-parameter Authorization: Digest headers
      ["agent_stdout", "Set-Cookie: sid=xyz123, csrf=abc456", "Set-Cookie: [REDACTED]"],
      ["agent_stderr", "Set-Cookie: [REDACTED], csrf=abc456", "Set-Cookie: [REDACTED]"],
      [
        "agent_stdout",
        'Authorization: Digest username="Mufasa", realm="testrealm@host.com", response="6629fae49393a05397450978507c4ef1"',
        "Authorization: Digest [REDACTED]",
      ],
      [
        "agent_stderr",
        'Authorization: Digest [REDACTED], response="6629fae49393a05397450978507c4ef1"',
        "Authorization: Digest [REDACTED]",
      ],
      [
        "agent_stdout",
        '{"err":"Authorization: Digest username=\\"Mufasa\\", response=\\"6629fae4\\""}',
        '{"err":"Authorization: Digest [REDACTED]"}',
      ],
      // Empty end-of-line assignments must not cross newlines
      ["agent_stdout", "token=\nnext_line_value", "token=\nnext_line_value"],
      [
        "agent_stderr",
        "private_key:\n  -----BEGIN PRIVATE KEY-----\n  MIIEvgIBADAN",
        "private_key:\n  -----BEGIN PRIVATE KEY-----\n  MIIEvgIBADAN",
      ],
      // Escaped JSON secret pairs
      ["agent_stdout", '{\\"apiKey\\":\\"sk-escaped-123\\"}', '{\\"apiKey\\":\\"[REDACTED]\\"}'],
      [
        "agent_stderr",
        '{"payload":"{\\"api_key\\": \\"sk-inner-456\\", \\"ok\\": true}"}',
        '{"payload":"{\\"api_key\\": \\"[REDACTED]\\", \\"ok\\": true}"}',
      ],
      [
        "agent_stdout",
        '{\\"apiKey\\":\\"sk-with\\\\\\"quote\\"}',
        '{\\"apiKey\\":\\"[REDACTED]\\"}',
      ],
      [
        "agent_stderr",
        '{\\"Authorization\\":\\"Bearer eyJ.a.b\\"}',
        '{\\"Authorization\\":\\"[REDACTED]\\"}',
      ],
      [
        "agent_stdout",
        '{\\"apiKey\\":\\"sk-trailing\\\\\\\\\\"}',
        '{\\"apiKey\\":\\"[REDACTED]\\"}',
      ],
      ["agent_stdout", '{\\"token\\":\\"[REDACTED]\\"}', '{\\"token\\":\\"[REDACTED]\\"}'],
      ["agent_stderr", '{"err":"bad token=abc\\"}"}', '{"err":"bad token=[REDACTED]\\"}"}'],
    ];

    for (const [event, input, expected] of cases) {
      const entry = formatWorkerLogEntry("info", event, { line: input });
      expect(entry.message, `${event}: ${input}`).toBe(expected);
      const secondPass = formatWorkerLogEntry("info", event, { line: entry.message });
      expect(secondPass.message, `idempotent ${event}: ${entry.message}`).toBe(expected);
    }

    const daemonEntry = formatWorkerLogEntry("error", "worker_agent_exited", {
      itemKey: "PROJ-9",
      exitCode: 2,
      signal: "SIGTERM",
      branch: "feat/proj-9",
      error: new Error("boom"),
    });
    expect(daemonEntry.message).toBe(
      "worker_agent_exited PROJ-9 branch=feat/proj-9 exitCode=2 signal=SIGTERM error=boom"
    );
  });

  it("redacts secrets in serialized errors, nested detail strings, and before message truncation", () => {
    const leakyError = new Error(
      "HTTP 401 with Bearer eyJhbG.abc.def and api_key=sk_err_123 token=apm_err_999"
    );
    const entry = formatWorkerLogEntry("error", "worker_server_error", {
      error: leakyError,
      note: "failed with pz_nested_123",
      args: ["--token", "secret=myval"],
    });

    expect(entry.message).not.toContain("eyJhbG.abc.def");
    expect(entry.message).not.toContain("sk_err_123");
    expect(entry.message).not.toContain("apm_err_999");
    expect(entry.message).toContain("Bearer [REDACTED]");
    expect(entry.message).toContain("api_key=[REDACTED]");
    expect(entry.message).toContain("token=[REDACTED]");

    const serializedDetails = entry.details as {
      error: { name: string; message: string; stack?: string };
      note: string;
      args: string[];
    };
    expect(serializedDetails.error.message).toBe(
      "HTTP 401 with Bearer [REDACTED] and api_key=[REDACTED] token=[REDACTED]"
    );
    expect(serializedDetails.error.stack).toEqual(expect.any(String));
    expect(serializedDetails.error.stack).not.toContain("eyJhbG.abc.def");
    expect(serializedDetails.error.stack).not.toContain("sk_err_123");
    expect(serializedDetails.error.stack).not.toContain("apm_err_999");
    expect(serializedDetails.note).toBe("failed with [REDACTED]");
    expect(serializedDetails.args).toEqual(["--token", "secret=[REDACTED]"]);

    const directError = redactLogDetails(leakyError) as {
      name: string;
      message: string;
      stack?: string;
    };
    expect(directError.message).toBe(
      "HTTP 401 with Bearer [REDACTED] and api_key=[REDACTED] token=[REDACTED]"
    );
    expect(directError.stack).not.toContain("eyJhbG.abc.def");
    expect(directError.stack).not.toContain("sk_err_123");
    expect(directError.stack).not.toContain("apm_err_999");

    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      createConsoleWorkerLogger().error("worker_server_error", { error: leakyError });
      expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
      const loggedPayload = String(consoleErrorSpy.mock.calls[0]?.[0] ?? "");
      expect(loggedPayload).not.toContain("eyJhbG.abc.def");
      expect(loggedPayload).not.toContain("sk_err_123");
      expect(loggedPayload).not.toContain("apm_err_999");
    } finally {
      consoleErrorSpy.mockRestore();
    }

    const boundaryLine = `${"a".repeat(WORKER_LOG_MAX_MESSAGE_LENGTH - 5)} apm_supersecret12345`;
    const truncatedEntry = formatWorkerLogEntry("info", "agent_stdout", { line: boundaryLine });
    expect(truncatedEntry.message.length).toBeLessThanOrEqual(WORKER_LOG_MAX_MESSAGE_LENGTH);
    expect(truncatedEntry.message).not.toContain("apm_su");
  });

  it("preserves finite numeric usage token counters while redacting invalid values and other token keys", () => {
    const allowlistedKeys = [
      "inputTokens",
      "outputTokens",
      "cachedTokens",
      "input_tokens",
      "output_tokens",
      "cached_tokens",
      "cache_read_tokens",
      "thinking_tokens",
      "total_tokens",
    ] as const;

    const numericFields: Record<string, unknown> = {
      itemKey: "PROJ-61",
      token: 123,
      bearerToken: 456,
      apiToken: 789,
      fencingToken: 42,
      INPUTTOKENS: 99,
    };
    const expectedDetails: Record<string, unknown> = {
      token: "[REDACTED]",
      bearerToken: "[REDACTED]",
      apiToken: "[REDACTED]",
      fencingToken: "[REDACTED]",
      INPUTTOKENS: "[REDACTED]",
    };

    allowlistedKeys.forEach((key, index) => {
      const value = index === 0 ? 0 : index * 100;
      numericFields[key] = value;
      expectedDetails[key] = value;
    });

    const entry = formatWorkerLogEntry("info", "worker_usage_reported", numericFields);
    expect(entry.details).toEqual(expectedDetails);
    expect(redactLogDetails(numericFields)).toEqual({
      itemKey: "PROJ-61",
      ...expectedDetails,
    });

    const consoleLine = formatConsoleLogLine("info", "worker_usage_reported", numericFields, {
      color: false,
      now: () => new Date(2026, 0, 1, 12, 0, 0),
    });
    allowlistedKeys.forEach((key, index) => {
      const value = index === 0 ? 0 : index * 100;
      expect(consoleLine).toContain(`${key}=${value}`);
    });
    for (const secretKey of ["token", "bearerToken", "apiToken", "fencingToken", "INPUTTOKENS"]) {
      expect(consoleLine).toContain(`${secretKey}=[REDACTED]`);
    }

    const badValues: unknown[] = [
      "secret-str",
      { raw: 1 },
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ];
    for (const badValue of badValues) {
      const fields: Record<string, unknown> = {};
      const expected: Record<string, unknown> = {};
      for (const key of allowlistedKeys) {
        fields[key] = badValue;
        expected[key] = "[REDACTED]";
      }
      expect(formatWorkerLogEntry("info", "worker_usage_bad", fields).details).toEqual(expected);
      expect(redactLogDetails(fields)).toEqual(expected);
      const badConsoleLine = formatConsoleLogLine("info", "worker_usage_bad", fields, {
        color: false,
        now: () => new Date(2026, 0, 1, 12, 0, 0),
      });
      for (const key of allowlistedKeys) {
        expect(badConsoleLine).toContain(`${key}=[REDACTED]`);
      }
    }
  });

  it("batches on interval and batchSize, flushes immediately for events/errors, buffers when disconnected, evicts oldest logs before events, preserves failed batches, and clears timer on dispose", () => {
    vi.useFakeTimers();

    let canSend = false;
    let sendResult = true;
    const sentBatches: WorkerLogInput[][] = [];

    const forwarder = new WorkerLogForwarder({
      canSend: () => canSend,
      sendBatch: (batch) => {
        if (!sendResult) {
          return false;
        }
        sentBatches.push(batch);
        return true;
      },
      flushIntervalMs: 250,
      batchSize: 3,
      maxPending: 4,
    });

    forwarder.enqueue(makeLogInput({ event: "log_1" }));
    forwarder.enqueue(makeLogInput({ event: "evt_1", kind: "event" }));
    forwarder.enqueue(makeLogInput({ event: "log_2" }));
    forwarder.enqueue(makeLogInput({ event: "log_3" }));
    forwarder.enqueue(makeLogInput({ event: "log_4" }));
    expect(sentBatches).toEqual([]);

    canSend = true;
    forwarder.flush();
    expect(sentBatches.flat().map((e) => e.event)).toEqual(["evt_1", "log_2", "log_3", "log_4"]);
    expect(sentBatches.map((batch) => batch.length)).toEqual([3, 1]);

    sentBatches.length = 0;
    forwarder.enqueue(makeLogInput({ event: "interval_1" }));
    forwarder.enqueue(makeLogInput({ event: "interval_2" }));
    expect(sentBatches).toEqual([]);
    vi.advanceTimersByTime(249);
    expect(sentBatches).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(sentBatches).toHaveLength(1);
    expect(sentBatches[0]?.map((e) => e.event)).toEqual(["interval_1", "interval_2"]);

    sentBatches.length = 0;
    forwarder.enqueue(makeLogInput({ event: "batch_1" }));
    forwarder.enqueue(makeLogInput({ event: "batch_2" }));
    expect(sentBatches).toEqual([]);
    forwarder.enqueue(makeLogInput({ event: "batch_3" }));
    expect(sentBatches).toHaveLength(1);
    expect(sentBatches[0]?.map((e) => e.event)).toEqual(["batch_1", "batch_2", "batch_3"]);

    sentBatches.length = 0;
    forwarder.enqueue(makeLogInput({ event: "urgent_event", kind: "event" }));
    expect(sentBatches.flat().map((e) => e.event)).toEqual(["urgent_event"]);

    sentBatches.length = 0;
    forwarder.enqueue(makeLogInput({ event: "urgent_error", level: "error" }));
    expect(sentBatches.flat().map((e) => e.event)).toEqual(["urgent_error"]);

    sentBatches.length = 0;
    sendResult = false;
    forwarder.enqueue(makeLogInput({ event: "retry_1" }));
    forwarder.enqueue(makeLogInput({ event: "retry_2", kind: "event" }));
    expect(sentBatches).toEqual([]);

    sendResult = true;
    forwarder.flush();
    expect(sentBatches.flat().map((e) => e.event)).toEqual(["retry_1", "retry_2"]);

    sentBatches.length = 0;
    forwarder.enqueue(makeLogInput({ event: "disposed_log" }));
    forwarder.dispose();
    vi.advanceTimersByTime(1000);
    expect(sentBatches).toEqual([]);
  });

  it("tracks WorkerWebSocketClient isReady transitions and chunks sendLogs by WORKER_LOG_MAX_BATCH_SIZE", () => {
    const sockets: FakeWebSocket[] = [];
    const client = new WorkerWebSocketClient({
      baseUrl: "https://projectz.example.com",
      projectId: "proj_1",
      clientId: "wrk-ws-1",
      name: "ws-worker",
      hostname: "host-1",
      runtime: "agy",
      maxConcurrency: 1,
      statusSupplier: () => ({ status: "idle", activeJobs: [] }),
      onMessage: () => {},
      webSocketFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
    });

    expect(client.isReady()).toBe(false);
    expect(client.sendLogs([makeLogInput()])).toBe(false);

    client.connect();
    const socket = sockets[0];
    socket?.emitOpen();
    expect(client.isReady()).toBe(false);
    expect(client.sendLogs([makeLogInput()])).toBe(false);

    socket?.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: "wrk-ws-1",
      actorId: "actor-1",
      serverTime: "2026-12-24T00:00:00.000Z",
      heartbeatIntervalMs: 60_000,
      heartbeatTimeoutMs: 180_000,
      role: "builder",
      reviewFocus: null,
      readyTickets: [],
      reviewTickets: [],
      backlogTickets: [],
    });
    expect(client.isReady()).toBe(true);
    expect(client.sendLogs([])).toBe(false);

    const total = WORKER_LOG_MAX_BATCH_SIZE + 5;
    const entries = Array.from({ length: total }, (_, idx) =>
      makeLogInput({ event: `ev_${idx}`, message: `msg_${idx}` })
    );
    expect(client.sendLogs(entries)).toBe(true);

    const logFrames = (socket?.parsedSentMessages() ?? []).filter(
      (frame) => frame.kind === "worker_logs"
    );
    expect(logFrames).toHaveLength(2);
    expect(logFrames[0]?.entries).toHaveLength(WORKER_LOG_MAX_BATCH_SIZE);
    expect(logFrames[1]?.entries).toHaveLength(5);

    socket?.emitUnexpectedClose();
    expect(client.isReady()).toBe(false);
    expect(client.sendLogs([makeLogInput()])).toBe(false);
    client.close();
  });

  it("streams builder lifecycle events, stdout/stderr, non-zero exit error level, and startup/shutdown flushes", async () => {
    const sockets: FakeWebSocket[] = [];
    const { logger } = createSilentLogger();
    const api: WorkerApiClientLike = {
      async resolveProject(): Promise<ResolvedProject> {
        return { id: "proj_1", key: "PROJ", name: "Project Z" };
      },
      async listReadyTasks() {
        return [];
      },
      async claimTask(): Promise<ClaimTaskOutcome> {
        return {
          ok: true,
          leaseId: "lease_1",
          fencingToken: 11,
          expiresAt: "2026-12-24T01:00:00.000Z",
          recommendedBranch: "feat/proj-50",
        };
      },
      async renewLease(): Promise<RenewLeaseResult> {
        return { fencingToken: 11, expiresAt: "2026-12-24T01:30:00.000Z" };
      },
    };

    const config = makeConfig({ once: true });
    const runner = new WorkerClientRunner(config, {
      api,
      wsFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
      spawner: {
        async prepareWorktree() {
          return "/tmp/proj-50";
        },
        spawnAgent(options: SpawnAgentProcessOptions): SpawnedAgentHandle {
          options.logger.info("agent_stdout", {
            runId: options.runId,
            workItemId: options.ticket.workItemId,
            itemKey: options.ticket.itemKey,
            line: "builder stdout line",
          });
          options.logger.warn("agent_stderr", {
            runId: options.runId,
            workItemId: options.ticket.workItemId,
            itemKey: options.ticket.itemKey,
            line: "builder stderr line",
          });
          return {
            runId: options.runId,
            pid: 4321,
            workItemId: options.ticket.workItemId,
            itemKey: options.ticket.itemKey,
            branch: options.branch,
            completion: Promise.resolve({ exitCode: 1, signal: null }),
            terminate: () => {},
          };
        },
      },
      logger,
    });

    const runPromise = runner.start();
    await flushMicrotasks();
    const socket = sockets[0];
    socket?.emitOpen();
    socket?.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: config.clientId,
      actorId: "actor-builder-1",
      serverTime: "2026-12-24T00:00:00.000Z",
      heartbeatIntervalMs: 60_000,
      heartbeatTimeoutMs: 180_000,
      role: "builder",
      reviewFocus: null,
      readyTickets: [makeTicket({ workItemId: "wi_50", itemKey: "PROJ-50" })],
      reviewTickets: [],
      backlogTickets: [],
    });

    const summary = await runPromise;
    expect(summary).toEqual({ completedCount: 0, failedCount: 1 });
    expect(socket?.closedCalls).toHaveLength(1);

    const logged = collectLoggedEntries(socket);
    const events = logged.map((entry) => entry.event);
    expect(events).toContain("worker_project_resolved");
    expect(events).toContain("worker_ws_connected");
    expect(events).toContain("worker_registered");
    expect(events).toContain("worker_job_started");
    expect(events).toContain("worker_agent_spawned");
    expect(events).toContain("agent_stdout");
    expect(events).toContain("agent_stderr");
    expect(events).toContain("worker_agent_exited");

    const stdout = logged.find((entry) => entry.event === "agent_stdout");
    expect(stdout).toMatchObject({
      kind: "log",
      stream: "stdout",
      level: "info",
      workItemId: "wi_50",
      itemKey: "PROJ-50",
      message: "builder stdout line",
    });

    const stderr = logged.find((entry) => entry.event === "agent_stderr");
    expect(stderr).toMatchObject({
      kind: "log",
      stream: "stderr",
      level: "warn",
      workItemId: "wi_50",
      itemKey: "PROJ-50",
      message: "builder stderr line",
    });

    const spawned = logged.find((entry) => entry.event === "worker_agent_spawned");
    expect(spawned).toMatchObject({
      kind: "event",
      level: "info",
      workItemId: "wi_50",
      itemKey: "PROJ-50",
    });
    expect(spawned?.details).toMatchObject({ pid: 4321, branch: "feat/proj-50", runtime: "agy" });

    const exited = logged.find((entry) => entry.event === "worker_agent_exited");
    expect(exited).toMatchObject({
      kind: "event",
      level: "error",
      workItemId: "wi_50",
      itemKey: "PROJ-50",
    });
  });

  it("streams reviewer lifecycle events and flushes logs before closing socket", async () => {
    const sockets: FakeWebSocket[] = [];
    const { logger } = createSilentLogger();
    const reviewedSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const api: WorkerApiClientLike = {
      async resolveProject(): Promise<ResolvedProject> {
        return { id: "proj_1", key: "PROJ", name: "Project Z" };
      },
      async listReadyTasks() {
        return [];
      },
      async claimTask(): Promise<ClaimTaskOutcome> {
        throw new Error("unused");
      },
      async renewLease(): Promise<RenewLeaseResult> {
        throw new Error("unused");
      },
      async claimReview(): Promise<ClaimReviewOutcome> {
        return {
          ok: true,
          lease: {
            leaseId: "rev_lease_51",
            workItemId: "wi_rev_51",
            focus: "code",
            reviewedSha,
            actorId: "actor-rev-1",
            expiresAt: "2026-12-24T01:00:00.000Z",
          },
        };
      },
    };

    const config = makeReviewerConfig({ once: true });
    const runner = new WorkerClientRunner(config, {
      api,
      wsFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
      spawner: {
        async prepareReviewWorktree(): Promise<PreparedReviewWorktree> {
          return {
            cwd: "/tmp/rev-51",
            reviewedSha,
            baseSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            frozenDefaultSha: "cccccccccccccccccccccccccccccccccccccccc",
            async cleanup() {},
          };
        },
        spawnAgent(options: SpawnAgentProcessOptions): SpawnedAgentHandle {
          return {
            runId: options.runId,
            pid: 9876,
            workItemId: options.ticket.workItemId,
            itemKey: options.ticket.itemKey,
            branch: options.branch,
            completion: Promise.resolve({ exitCode: 0, signal: null }),
            terminate: () => {},
          };
        },
      },
      logger,
    });

    const runPromise = runner.start();
    await flushMicrotasks();
    const socket = sockets[0];
    socket?.emitOpen();
    socket?.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: config.clientId,
      actorId: "actor-rev-1",
      serverTime: "2026-12-24T00:00:00.000Z",
      heartbeatIntervalMs: 60_000,
      heartbeatTimeoutMs: 180_000,
      role: "reviewer",
      reviewFocus: "code",
      readyTickets: [],
      backlogTickets: [],
      reviewTickets: [
        makeReviewTicket({
          workItemId: "wi_rev_51",
          itemKey: "PROJ-51",
          focus: "code",
          headSha: reviewedSha,
        }),
      ],
    });

    const summary = await runPromise;
    expect(summary).toEqual({ completedCount: 1, failedCount: 0 });
    expect(socket?.closedCalls).toHaveLength(1);

    const logged = collectLoggedEntries(socket);
    const events = logged.map((entry) => entry.event);
    expect(events).toContain("worker_review_job_started");
    expect(events).toContain("worker_review_agent_spawned");
    expect(events).toContain("worker_review_agent_exited");

    const spawned = logged.find((entry) => entry.event === "worker_review_agent_spawned");
    expect(spawned).toMatchObject({
      kind: "event",
      level: "info",
      workItemId: "wi_rev_51",
      itemKey: "PROJ-51",
    });
    expect(spawned?.details).toMatchObject({
      pid: 9876,
      focus: "code",
      reviewedSha,
      runtime: "agy",
    });

    const exited = logged.find((entry) => entry.event === "worker_review_agent_exited");
    expect(exited).toMatchObject({
      kind: "event",
      level: "info",
      workItemId: "wi_rev_51",
      itemKey: "PROJ-51",
    });
  });
});

describe("POSIX process-group isolation and SIGKILL shutdown escalation", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function isProcessAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return !(
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "ESRCH"
      );
    }
  }

  async function waitForProcessExit(pid: number, timeoutMs = 3_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!isProcessAlive(pid)) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return !isProcessAlive(pid);
  }

  it("signals negative pid on POSIX and falls back cleanly on Windows, missing pid, and errors", () => {
    const killCalls: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    const childKillCalls: NodeJS.Signals[] = [];
    const fakeChild = {
      pid: 4242,
      kill(signal?: NodeJS.Signals | number) {
        if (typeof signal === "string") {
          childKillCalls.push(signal);
        }
        return true;
      },
    };

    // POSIX: signals process group (-pid) without calling child.kill
    signalSpawnedProcess(fakeChild, "SIGTERM", "linux", (pid, signal) => {
      killCalls.push({ pid, signal });
    });
    expect(killCalls).toEqual([{ pid: -4242, signal: "SIGTERM" }]);
    expect(childKillCalls).toEqual([]);

    // POSIX: ignores ESRCH without falling back to child.kill
    signalSpawnedProcess(fakeChild, "SIGKILL", "darwin", () => {
      const err = Object.assign(new Error("no such process"), { code: "ESRCH" });
      throw err;
    });
    expect(childKillCalls).toEqual([]);

    // POSIX: non-ESRCH error falls back to child.kill
    signalSpawnedProcess(fakeChild, "SIGTERM", "linux", () => {
      const err = Object.assign(new Error("operation not permitted"), { code: "EPERM" });
      throw err;
    });
    expect(childKillCalls).toEqual(["SIGTERM"]);

    // Windows: always uses child.kill directly
    killCalls.length = 0;
    childKillCalls.length = 0;
    signalSpawnedProcess(fakeChild, "SIGTERM", "win32", (pid, signal) => {
      killCalls.push({ pid, signal });
    });
    expect(killCalls).toEqual([]);
    expect(childKillCalls).toEqual(["SIGTERM"]);

    // Missing pid: falls back to child.kill
    childKillCalls.length = 0;
    signalSpawnedProcess(
      { pid: undefined, kill: fakeChild.kill },
      "SIGTERM",
      "linux",
      (pid, sig) => {
        killCalls.push({ pid, signal: sig });
      }
    );
    expect(killCalls).toEqual([]);
    expect(childKillCalls).toEqual(["SIGTERM"]);

    // Fallback ESRCH is safely ignored
    expect(() =>
      signalSpawnedProcess(
        {
          pid: undefined,
          kill() {
            throw Object.assign(new Error("no such process"), { code: "ESRCH" });
          },
        },
        "SIGKILL",
        "win32"
      )
    ).not.toThrow();

    // Non-ESRCH error from fallback child.kill is rethrown
    expect(() =>
      signalSpawnedProcess(
        {
          pid: undefined,
          kill() {
            throw Object.assign(new Error("permission denied"), { code: "EPERM" });
          },
        },
        "SIGKILL",
        "win32"
      )
    ).toThrow(/permission denied/);
  });

  function findGrandchildPid(
    entries: Array<{ level: string; event: string; fields?: Record<string, unknown> }>
  ): number | null {
    for (const entry of entries) {
      const line = entry.fields?.line;
      if (entry.event === "agent_stdout" && typeof line === "string") {
        const match = line.match(/^GRANDCHILD_PID=(\d+)$/);
        if (match?.[1]) {
          return Number.parseInt(match[1], 10);
        }
      }
    }
    return null;
  }

  it.skipIf(process.platform === "win32")(
    "spawns detached process groups on POSIX and terminates grandchildren on SIGTERM",
    async () => {
      const { logger, entries } = createSilentLogger();
      const childScript = [
        'const { spawn } = require("node:child_process");',
        'const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"], { stdio: "ignore" });',
        'console.log("GRANDCHILD_PID=" + grandchild.pid);',
        "setInterval(() => {}, 10000);",
      ].join("\n");

      const config = makeConfig({
        runtime: "custom",
        agentBin: undefined,
        customCmd: `${process.execPath} -e {prompt}`,
        repoDir: os.tmpdir(),
      });

      const handle = spawnAgentProcess({
        runId: "run-pgid-sigterm",
        config,
        project: { id: "proj_1", key: "PROJ", name: "Project Z" },
        ticket: makeTicket(),
        cwd: os.tmpdir(),
        branch: "fix/projz-33",
        prompt: childScript,
        logger,
      });

      let grandchildPid: number | null = null;
      try {
        expect(handle.pid).not.toBeNull();
        const deadline = Date.now() + 3_000;
        while (Date.now() < deadline && grandchildPid === null) {
          grandchildPid = findGrandchildPid(entries);
          if (grandchildPid === null) {
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
        }

        if (handle.pid === null || grandchildPid === null) {
          throw new Error("Expected child and grandchild PIDs to be recorded");
        }
        expect(isProcessAlive(handle.pid)).toBe(true);
        expect(isProcessAlive(grandchildPid)).toBe(true);

        handle.terminate("SIGTERM");
        const exit = await handle.completion;
        expect(exit.signal).toBe("SIGTERM");
        expect(await waitForProcessExit(grandchildPid)).toBe(true);
      } finally {
        if (handle.pid !== null && isProcessAlive(handle.pid)) {
          try {
            process.kill(-handle.pid, "SIGKILL");
          } catch {
            // Already exited.
          }
        }
        if (grandchildPid !== null && isProcessAlive(grandchildPid)) {
          try {
            process.kill(grandchildPid, "SIGKILL");
          } catch {
            // Already exited.
          }
        }
      }
    }
  );

  it.skipIf(process.platform === "win32")(
    "escalates SIGTERM to SIGKILL on real subprocesses (and grandchildren) ignoring SIGTERM",
    async () => {
      const { logger, entries } = createSilentLogger();
      const sockets: FakeWebSocket[] = [];
      const childScript = [
        'const { spawn } = require("node:child_process");',
        'process.on("SIGTERM", () => {});',
        'const grandchild = spawn(process.execPath, ["-e", "process.on(\\"SIGTERM\\", () => {}); setInterval(() => {}, 10000);"], { stdio: "ignore" });',
        'console.log("GRANDCHILD_PID=" + grandchild.pid);',
        "setInterval(() => {}, 10000);",
      ].join("\n");

      const spawnedRef: { pid: number | null } = { pid: null };
      let grandchildPid: number | null = null;

      const runner = new WorkerClientRunner(
        makeConfig({
          claimMode: "agent",
          runtime: "custom",
          agentBin: undefined,
          customCmd: `${process.execPath} -e {prompt}`,
          repoDir: os.tmpdir(),
        }),
        {
          api: {
            async resolveProject() {
              return { id: "proj_1", key: "PROJ", name: "Project Z" };
            },
            async listReadyTasks() {
              return [];
            },
            async claimTask() {
              throw new Error("Should not pre-claim in agent mode");
            },
            async renewLease() {
              throw new Error("Should not renew in agent mode");
            },
          },
          wsFactory: () => {
            const socket = new FakeWebSocket();
            sockets.push(socket);
            return socket;
          },
          spawner: {
            prepareWorktree: async (cfg) => cfg.repoDir,
            spawnAgent: (options) => {
              const handle = spawnAgentProcess({
                ...options,
                prompt: childScript,
              });
              spawnedRef.pid = handle.pid;
              return handle;
            },
          },
          logger,
          stopGraceMs: 50,
          stopKillGraceMs: 150,
        }
      );

      try {
        const runPromise = runner.start();
        const wsDeadline = Date.now() + 3_000;
        while (Date.now() < wsDeadline && sockets.length === 0) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        const ws = sockets[0];
        expect(ws).toBeDefined();
        ws?.emitOpen();
        ws?.emitServerMessage({
          kind: "worker_registered",
          projectId: "proj_1",
          clientId: "wrk-test-1",
          actorId: "actor-1",
          serverTime: "2026-12-25T17:00:00.000Z",
          heartbeatIntervalMs: 60_000,
          heartbeatTimeoutMs: 180_000,
          role: "builder",
          reviewFocus: null,
          readyTickets: [makeTicket()],
          reviewTickets: [],
          backlogTickets: [],
        });

        const pidDeadline = Date.now() + 3_000;
        while (Date.now() < pidDeadline && grandchildPid === null) {
          grandchildPid = findGrandchildPid(entries);
          if (grandchildPid === null) {
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
        }

        const spawnedPid = spawnedRef.pid;
        if (spawnedPid === null || grandchildPid === null) {
          throw new Error("Expected child and grandchild PIDs to be recorded");
        }

        await runner.stop("sigterm");
        const summary = await runPromise;

        expect(summary).toEqual({ completedCount: 0, failedCount: 1 });
        expect(entries.some((entry) => entry.event === "worker_stop_grace_timeout")).toBe(true);
        expect(entries.some((entry) => entry.event === "worker_stop_force_kill")).toBe(true);
        expect(entries.some((entry) => entry.event === "worker_stop_kill_timeout")).toBe(false);
        expect(await waitForProcessExit(spawnedPid)).toBe(true);
        expect(await waitForProcessExit(grandchildPid)).toBe(true);
      } finally {
        if (spawnedRef.pid !== null && isProcessAlive(spawnedRef.pid)) {
          try {
            process.kill(-spawnedRef.pid, "SIGKILL");
          } catch {
            // Already exited.
          }
        }
        if (grandchildPid !== null && isProcessAlive(grandchildPid)) {
          try {
            process.kill(grandchildPid, "SIGKILL");
          } catch {
            // Already exited.
          }
        }
      }
    }
  );

  it("escalates to SIGKILL after stopKillGraceMs and bounds final wait if a job never settles", async () => {
    vi.useFakeTimers();

    const sockets: FakeWebSocket[] = [];
    const { logger, entries } = createSilentLogger();
    const terminatedSignals: Array<NodeJS.Signals | undefined> = [];

    const runner = new WorkerClientRunner(makeConfig({ claimMode: "agent" }), {
      api: {
        async resolveProject() {
          return { id: "proj_1", key: "PROJ", name: "Project Z" };
        },
        async listReadyTasks() {
          return [];
        },
        async claimTask() {
          throw new Error("Should not pre-claim in agent mode");
        },
        async renewLease() {
          throw new Error("Should not renew in agent mode");
        },
      },
      wsFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
      spawner: {
        prepareWorktree: async (cfg) => cfg.repoDir,
        spawnAgent: (options) => ({
          runId: options.runId,
          pid: 5555,
          workItemId: options.ticket.workItemId,
          itemKey: options.ticket.itemKey,
          branch: options.branch,
          // Never resolves even after SIGKILL to verify bounded wait.
          completion: new Promise<SpawnedAgentExit>(() => {}),
          terminate(signal) {
            terminatedSignals.push(signal);
          },
        }),
      },
      logger,
      stopGraceMs: 50,
      stopKillGraceMs: 100,
    });

    const runPromise = runner.start();
    await vi.advanceTimersByTimeAsync(10);

    const ws = sockets[0];
    expect(ws).toBeDefined();
    ws?.emitOpen();
    ws?.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: "wrk-test-1",
      actorId: "actor-1",
      serverTime: "2026-12-25T17:00:00.000Z",
      heartbeatIntervalMs: 60_000,
      heartbeatTimeoutMs: 180_000,
      role: "builder",
      reviewFocus: null,
      readyTickets: [makeTicket()],
      reviewTickets: [],
      backlogTickets: [],
    });
    await vi.advanceTimersByTimeAsync(10);

    const stopPromise = runner.stop("sigterm");

    // Grace timeout fires -> sends SIGTERM
    await vi.advanceTimersByTimeAsync(50);
    expect(terminatedSignals).toEqual(["SIGTERM"]);

    // Kill grace timeout fires -> escalates to SIGKILL
    await vi.advanceTimersByTimeAsync(100);
    expect(terminatedSignals).toEqual(["SIGTERM", "SIGKILL"]);

    // Final bounded wait fires -> stop() and runPromise resolve cleanly
    await vi.advanceTimersByTimeAsync(100);
    await stopPromise;
    await runPromise;

    expect(entries.some((entry) => entry.event === "worker_stop_grace_timeout")).toBe(true);
    expect(entries.some((entry) => entry.event === "worker_stop_force_kill")).toBe(true);
    expect(entries.some((entry) => entry.event === "worker_stop_kill_timeout")).toBe(true);
    expect(IMPORTANT_WORKER_EVENTS.has("worker_stop_force_kill")).toBe(true);
    expect(IMPORTANT_WORKER_EVENTS.has("worker_stop_kill_timeout")).toBe(true);
  });

  it("resolves stop() cleanly after --once completes", async () => {
    const sockets: FakeWebSocket[] = [];
    const { logger } = createSilentLogger();

    const runner = new WorkerClientRunner(makeConfig({ once: true, dryRun: true }), {
      api: {
        async resolveProject() {
          return { id: "proj_1", key: "PROJ", name: "Project Z" };
        },
        async listReadyTasks() {
          return [];
        },
        async claimTask() {
          throw new Error("Should not claim in dry-run mode");
        },
        async renewLease() {
          throw new Error("Should not renew in dry-run mode");
        },
      },
      wsFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
      logger,
    });

    const runPromise = runner.start();
    await flushMicrotasks();

    const ws = sockets[0];
    expect(ws).toBeDefined();
    ws?.emitOpen();
    ws?.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: "wrk-test-1",
      actorId: "actor-1",
      serverTime: "2026-12-25T17:00:00.000Z",
      heartbeatIntervalMs: 60_000,
      heartbeatTimeoutMs: 180_000,
      role: "builder",
      reviewFocus: null,
      readyTickets: [makeTicket()],
      reviewTickets: [],
      backlogTickets: [],
    });

    const summary = await runPromise;
    expect(summary).toEqual({ completedCount: 1, failedCount: 0 });
    await expect(runner.stop("late_shutdown")).resolves.toBeUndefined();
  });

  it("resolves stop() cleanly after PM --dry-run completes", async () => {
    const sockets: FakeWebSocket[] = [];
    const { logger } = createSilentLogger();

    const runner = new WorkerClientRunner(makeConfigWithArgs(["--role", "triage", "--dry-run"]), {
      api: {
        async resolveProject() {
          return { id: "proj_1", key: "PROJ", name: "Project Z" };
        },
        async listReadyTasks() {
          return [];
        },
        async listBacklogTasks() {
          return [
            {
              workItemId: "wi_pm_1",
              itemKey: "PROJ-20",
              title: "Refine backlog item",
              type: "feature",
              status: "backlog",
              priority: 1,
              lane: null,
              targetRepoId: null,
              labels: [],
            },
          ];
        },
        async claimTask() {
          throw new Error("Should not claim in PM dry-run mode");
        },
        async renewLease() {
          throw new Error("Should not renew in PM dry-run mode");
        },
      },
      wsFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
      logger,
    });

    const summary = await runner.start();
    expect(summary).toEqual({ completedCount: 1, failedCount: 0 });
    expect(sockets).toHaveLength(0);
    await expect(runner.stop("late_shutdown")).resolves.toBeUndefined();
  });

  it("rejects start() and resolves stop() when listBacklogTasks rejects in PM --dry-run", async () => {
    const sockets: FakeWebSocket[] = [];
    const { logger } = createSilentLogger();

    const runner = new WorkerClientRunner(makeConfigWithArgs(["--role", "triage", "--dry-run"]), {
      api: {
        async resolveProject() {
          return { id: "proj_1", key: "PROJ", name: "Project Z" };
        },
        async listReadyTasks() {
          return [];
        },
        async listBacklogTasks() {
          throw new Error("backlog lookup failed");
        },
        async claimTask() {
          throw new Error("Should not claim in PM dry-run mode");
        },
        async renewLease() {
          throw new Error("Should not renew in PM dry-run mode");
        },
      },
      wsFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
      logger,
    });

    await expect(runner.start()).rejects.toThrow("backlog lookup failed");
    expect(sockets).toHaveLength(0);
    await expect(runner.stop("late_shutdown")).resolves.toBeUndefined();
  });

  it("resolves stop() and start() without opening a WebSocket when stop() arrives during resolveProject()", async () => {
    const sockets: FakeWebSocket[] = [];
    const { logger } = createSilentLogger();
    let resolveProject!: (project: { id: string; key: string; name: string }) => void;

    const runner = new WorkerClientRunner(makeConfig(), {
      api: {
        resolveProject() {
          return new Promise((resolve) => {
            resolveProject = resolve;
          });
        },
        async listReadyTasks() {
          return [];
        },
        async claimTask() {
          throw new Error("Should not claim");
        },
        async renewLease() {
          throw new Error("Should not renew");
        },
      },
      wsFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
      logger,
    });

    const runPromise = runner.start();
    await vi.waitFor(() => {
      expect(resolveProject).toBeTypeOf("function");
    });
    const stopPromise = runner.stop("sigint");
    resolveProject({ id: "proj_1", key: "PROJ", name: "Project Z" });

    const [summary] = await Promise.all([runPromise, stopPromise]);
    expect(summary).toEqual({ completedCount: 0, failedCount: 0 });
    expect(sockets).toHaveLength(0);
  });

  it("rejects start() and resolves stop() when resolveProject() rejects after stop()", async () => {
    const sockets: FakeWebSocket[] = [];
    const { logger } = createSilentLogger();
    let rejectProject!: (error: unknown) => void;

    const runner = new WorkerClientRunner(makeConfig(), {
      api: {
        resolveProject() {
          return new Promise((_resolve, reject) => {
            rejectProject = reject;
          });
        },
        async listReadyTasks() {
          return [];
        },
        async claimTask() {
          throw new Error("Should not claim");
        },
        async renewLease() {
          throw new Error("Should not renew");
        },
      },
      wsFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
      logger,
    });

    const runPromise = runner.start();
    await vi.waitFor(() => {
      expect(rejectProject).toBeTypeOf("function");
    });
    const stopPromise = runner.stop("sigterm");
    rejectProject(new Error("project lookup failed"));

    await expect(runPromise).rejects.toThrow("project lookup failed");
    await expect(stopPromise).resolves.toBeUndefined();
    expect(sockets).toHaveLength(0);
  });

  it("resolves stop() and start() cleanly when stop() is called before start()", async () => {
    const sockets: FakeWebSocket[] = [];
    const { logger } = createSilentLogger();
    let resolveCalled = false;

    const runner = new WorkerClientRunner(makeConfig(), {
      api: {
        async resolveProject() {
          resolveCalled = true;
          return { id: "proj_1", key: "PROJ", name: "Project Z" };
        },
        async listReadyTasks() {
          return [];
        },
        async claimTask() {
          throw new Error("Should not claim");
        },
        async renewLease() {
          throw new Error("Should not renew");
        },
      },
      wsFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        return socket;
      },
      logger,
    });

    await expect(runner.stop("early_sigint")).resolves.toBeUndefined();
    await expect(runner.start()).resolves.toEqual({ completedCount: 0, failedCount: 0 });
    expect(resolveCalled).toBe(false);
    expect(sockets).toHaveLength(0);
  });
});

describe("console worker logger", () => {
  const fixedDate = new Date(2026, 11, 29, 4, 7, 9);
  const plainOptions: ConsoleWorkerLoggerOptions = {
    color: false,
    now: () => fixedDate,
  };
  const escapePrefix = "\u001b[";

  it("formats non-JSON human-readable lines with local HH:MM:SS timestamps, 6-char tags, and optional itemKey", () => {
    const infoLine = formatConsoleLogLine(
      "info",
      "worker_job_started",
      { itemKey: "PROJ-42", branch: "feat/proj-42" },
      plainOptions
    );
    const warnLine = formatConsoleLogLine("warn", "worker_lease_expiring", {}, plainOptions);
    const errorLine = formatConsoleLogLine("error", "worker_job_failed", {}, plainOptions);
    const stdoutLine = formatConsoleLogLine(
      "info",
      "agent_stdout",
      { itemKey: "PROJ-42", line: "Building project" },
      plainOptions
    );
    const stderrLine = formatConsoleLogLine(
      "info",
      "agent_stderr",
      { itemKey: "   ", line: "Warning output" },
      plainOptions
    );
    const blankEventLine = formatConsoleLogLine("info", "   ", {}, plainOptions);

    expect(infoLine).toBe("04:07:09 INFO   PROJ-42 worker_job_started branch=feat/proj-42");
    expect(warnLine).toBe("04:07:09 WARN   worker_lease_expiring");
    expect(errorLine).toBe("04:07:09 ERROR  worker_job_failed");
    expect(stdoutLine).toBe("04:07:09 STDOUT PROJ-42 Building project");
    expect(stderrLine).toBe("04:07:09 STDERR Warning output");
    expect(blankEventLine).toBe("04:07:09 INFO   worker_log");

    for (const line of [infoLine, warnLine, errorLine, stdoutLine, stderrLine]) {
      expect(() => JSON.parse(line)).toThrow();
      expect(line).not.toContain(escapePrefix);
    }
  });

  it("omits redundant keys and nullish values, orders priority keys first, and quotes whitespace/control/empty strings", () => {
    const line = formatConsoleLogLine(
      "info",
      "worker_agent_exited",
      {
        clientId: "wrk-1",
        workItemId: "wi_1",
        runId: "run_1",
        itemKey: "PROJ-7",
        line: "ignored-on-daemon",
        skippedNull: null,
        skippedUndefined: undefined,
        zebra: "plain-value",
        note: "hello world",
        empty: "",
        multiline: "a\nb",
        tabbed: "x\ty",
        code: "E_FAIL",
        status: "failed",
        signal: "SIGTERM",
        exitCode: 1,
        pid: 4321,
        focus: "security",
        branch: "fix/proj-7",
        count: 0,
        ok: false,
        meta: { a: 1 },
      },
      plainOptions
    );

    expect(line).toBe(
      '04:07:09 INFO   PROJ-7 worker_agent_exited branch=fix/proj-7 focus=security pid=4321 exitCode=1 signal=SIGTERM status=failed code=E_FAIL zebra=plain-value note="hello world" empty="" multiline="a\\nb" tabbed="x\\ty" count=0 ok=false meta={"a":1}'
    );
    expect(line).not.toContain("clientId=");
    expect(line).not.toContain("workItemId=");
    expect(line).not.toContain("runId=");
    expect(line).not.toContain("itemKey=");
    expect(line).not.toMatch(/(?:^|\s)line=/);
    expect(line).not.toContain("skippedNull");
    expect(line).not.toContain("skippedUndefined");
  });

  it("renders agent_stdout and agent_stderr as raw redacted lines without trailing space when empty", () => {
    const emptyStdout = formatConsoleLogLine("info", "agent_stdout", { line: "" }, plainOptions);
    const emptyStderrWithKey = formatConsoleLogLine(
      "error",
      "agent_stderr",
      { itemKey: "PROJ-9", line: undefined },
      plainOptions
    );
    const redactedStdout = formatConsoleLogLine(
      "info",
      "agent_stdout",
      { line: "auth Bearer secret_tok_123 and apm_stream_456 pz_stream_789" },
      plainOptions
    );
    const redactedStderr = formatConsoleLogLine(
      "info",
      "agent_stderr",
      { line: "api_key=sk_stderr_999" },
      plainOptions
    );

    expect(emptyStdout).toBe("04:07:09 STDOUT");
    expect(emptyStderrWithKey).toBe("04:07:09 STDERR PROJ-9");
    expect(redactedStdout).toBe("04:07:09 STDOUT auth Bearer [REDACTED] and [REDACTED] [REDACTED]");
    expect(redactedStderr).toBe("04:07:09 STDERR api_key=[REDACTED]");
  });

  it("renders indented error headers and redacted stack frames without duplicating the header line", () => {
    const err = new Error("request failed with Bearer tok_err_1 and apm_err_2");
    err.stack = [
      "Error: request failed with Bearer tok_err_1 and apm_err_2",
      "",
      "    at fetchTask (/repo/src/client.ts:12:5)",
      "    at run (/repo/src/runner.ts:99:3)",
    ].join("\n");

    const fromError = formatConsoleLogLine(
      "error",
      "worker_server_error",
      { itemKey: "PROJ-5", status: 500, error: err },
      plainOptions
    );
    expect(fromError).toBe(
      [
        "04:07:09 ERROR  PROJ-5 worker_server_error status=500",
        "  Error: request failed with Bearer [REDACTED] and [REDACTED]",
        "    at fetchTask (/repo/src/client.ts:12:5)",
        "    at run (/repo/src/runner.ts:99:3)",
      ].join("\n")
    );

    const fromObject = formatConsoleLogLine(
      "error",
      "worker_server_error",
      {
        error: {
          name: "CustomError",
          message: "token=abc_secret",
          stack: "token=[REDACTED]\n\n    at stepOne (/a.ts:1:1)",
        },
      },
      plainOptions
    );
    expect(fromObject).toBe(
      [
        "04:07:09 ERROR  worker_server_error",
        "  CustomError: token=[REDACTED]",
        "    at stepOne (/a.ts:1:1)",
      ].join("\n")
    );

    const fromEmptyObject = formatConsoleLogLine(
      "error",
      "worker_server_error",
      { error: { name: "", message: "", stack: "" } },
      plainOptions
    );
    expect(fromEmptyObject).toBe(
      ["04:07:09 ERROR  worker_server_error", '  {"name":"","message":"","stack":""}'].join("\n")
    );

    const fromPlainObject = formatConsoleLogLine(
      "error",
      "worker_server_error",
      { error: { code: "ECONNREFUSED", token: "secret-val" } },
      plainOptions
    );
    expect(fromPlainObject).toBe(
      [
        "04:07:09 ERROR  worker_server_error",
        '  error: {"code":"ECONNREFUSED","token":"[REDACTED]"}',
      ].join("\n")
    );

    const fromString = formatConsoleLogLine(
      "error",
      "worker_server_error",
      { error: "first line pz_err_str\nsecond line\n\nthird line" },
      plainOptions
    );
    expect(fromString).toBe(
      [
        "04:07:09 ERROR  worker_server_error",
        "  error: first line [REDACTED]",
        "    second line",
        "    third line",
      ].join("\n")
    );

    const fromFallback = formatConsoleLogLine(
      "error",
      "worker_server_error",
      { error: 42 },
      plainOptions
    );
    expect(fromFallback).toBe("04:07:09 ERROR  worker_server_error\n  error: 42");
  });

  it("redacts secret-named keys, prefixed tokens, Bearer tokens, and circular references including root-fields cycles", () => {
    const nested: Record<string, unknown> = { ok: true };
    nested.self = nested;
    const fields: Record<string, unknown> = {
      token: "raw-token",
      apiKey: "raw-api-key",
      secret: "raw-secret",
      authorization: "Bearer raw-auth",
      password: "raw-password",
      credential: "raw-credential",
      cookie: "sid=raw-cookie",
      note: "apm_prefixed_1 pz_prefixed_2 Bearer bearer_tok_3",
      nested,
    };
    fields.self = fields;

    const line = formatConsoleLogLine("warn", "worker_diag", fields, plainOptions);

    for (const leaked of [
      "raw-token",
      "raw-api-key",
      "raw-secret",
      "raw-auth",
      "raw-password",
      "raw-credential",
      "raw-cookie",
      "apm_prefixed_1",
      "pz_prefixed_2",
      "bearer_tok_3",
    ]) {
      expect(line).not.toContain(leaked);
    }

    expect(line).toContain("token=[REDACTED]");
    expect(line).toContain("apiKey=[REDACTED]");
    expect(line).toContain("secret=[REDACTED]");
    expect(line).toContain("authorization=[REDACTED]");
    expect(line).toContain("password=[REDACTED]");
    expect(line).toContain("credential=[REDACTED]");
    expect(line).toContain("cookie=[REDACTED]");
    expect(line).toContain('note="[REDACTED] [REDACTED] Bearer [REDACTED]"');
    expect(line).toContain('nested={"ok":true,"self":"[Circular]"}');
    expect(line).toContain("self=[Circular]");
  });

  it("routes logs to console.info, console.warn, and console.error with exactly one call per entry", () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const logger = createConsoleWorkerLogger(plainOptions);
      logger.info("worker_started");
      logger.error("agent_stdout", { line: "out" });
      logger.warn("worker_slow");
      logger.info("agent_stderr", { line: "err" });
      logger.error("worker_crashed");

      expect(infoSpy).toHaveBeenCalledTimes(2);
      expect(warnSpy).toHaveBeenCalledTimes(2);
      expect(errorSpy).toHaveBeenCalledTimes(1);

      expect(infoSpy.mock.calls[0]?.[0]).toBe("04:07:09 INFO   worker_started");
      expect(infoSpy.mock.calls[1]?.[0]).toBe("04:07:09 STDOUT out");
      expect(warnSpy.mock.calls[0]?.[0]).toBe("04:07:09 WARN   worker_slow");
      expect(warnSpy.mock.calls[1]?.[0]).toBe("04:07:09 STDERR err");
      expect(errorSpy.mock.calls[0]?.[0]).toBe("04:07:09 ERROR  worker_crashed");
    } finally {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("detects color support via explicit option, NO_COLOR, FORCE_COLOR, and TTY flags", () => {
    expect(
      shouldUseColor("stdout", { color: true, env: { NO_COLOR: "1" }, stdoutIsTTY: false })
    ).toBe(true);
    expect(
      shouldUseColor("stderr", { color: false, env: { FORCE_COLOR: "1" }, stderrIsTTY: true })
    ).toBe(false);

    expect(
      shouldUseColor("stdout", {
        env: { NO_COLOR: "1", FORCE_COLOR: "1" },
        stdoutIsTTY: true,
      })
    ).toBe(false);
    expect(shouldUseColor("stdout", { env: { NO_COLOR: "" }, stdoutIsTTY: true })).toBe(true);

    expect(shouldUseColor("stdout", { env: { FORCE_COLOR: "0" }, stdoutIsTTY: true })).toBe(false);
    expect(shouldUseColor("stdout", { env: { FORCE_COLOR: "false" }, stdoutIsTTY: true })).toBe(
      false
    );
    expect(shouldUseColor("stdout", { env: { FORCE_COLOR: "1" }, stdoutIsTTY: false })).toBe(true);
    expect(shouldUseColor("stderr", { env: { FORCE_COLOR: "true" }, stderrIsTTY: false })).toBe(
      true
    );

    expect(shouldUseColor("stdout", { env: {}, stdoutIsTTY: true, stderrIsTTY: false })).toBe(true);
    expect(shouldUseColor("stderr", { env: {}, stdoutIsTTY: true, stderrIsTTY: false })).toBe(
      false
    );
    expect(shouldUseColor("stderr", { env: {}, stdoutIsTTY: false, stderrIsTTY: true })).toBe(true);

    const colored = formatConsoleLogLine(
      "error",
      "worker_server_error",
      {
        itemKey: "PROJ-12",
        status: 500,
        error: new Error("boom"),
      },
      { color: true, now: () => fixedDate }
    );
    expect(colored).toContain(`${escapePrefix}2m04:07:09${escapePrefix}0m`);
    expect(colored).toContain(`${escapePrefix}31mERROR ${escapePrefix}0m`);
    expect(colored).toContain(`${escapePrefix}32mPROJ-12${escapePrefix}0m`);
    expect(colored).toContain(`${escapePrefix}2mstatus=${escapePrefix}0m500`);
    expect(colored).toContain(`${escapePrefix}31mError: boom${escapePrefix}0m`);
    expect(colored).toContain(`${escapePrefix}2mat `);

    const uncolored = formatConsoleLogLine(
      "error",
      "worker_server_error",
      { itemKey: "PROJ-12", status: 500, error: new Error("boom") },
      plainOptions
    );
    expect(uncolored).not.toContain(escapePrefix);
  });
});
