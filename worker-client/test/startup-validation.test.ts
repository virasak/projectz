import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type {
  WorkerReadyTicket,
  WorkerServerToClientMessage,
} from "../../src/domain/worker-protocol";
import { AGY_EFFORT_LEVELS } from "../src/agents/agy";
import { GROK_EFFORT_LEVELS, parseGrokModelIds } from "../src/agents/grok";
import { commandExists, execFileText } from "../src/agents/process";
import type { AgentProcessAccess } from "../src/agents/types";
import {
  formatUsage,
  inspectWorkerConfig,
  parseWorkerCliArgs,
  type WorkerClientConfig,
  WorkerClientRunner,
  type WorkerLogger,
  type WorkerWebSocketLike,
} from "../src/index";
import { getEffortWarning } from "../src/spawner";

const isolatedTestCwd = mkdtempSync(path.join(os.tmpdir(), "projectz-startup-cwd-"));
mkdirSync(path.join(isolatedTestCwd, ".git"));
const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

afterAll(() => {
  rmSync(isolatedTestCwd, { recursive: true, force: true });
});

class FakeWebSocket implements WorkerWebSocketLike {
  readyState = 0;
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();

  addEventListener(
    type: "open" | "message" | "close" | "error",
    listener: (event: unknown) => void
  ): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  send(): void {}

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.emit("close", { code: code ?? 1000, reason: reason ?? "" });
  }

  emitOpen(): void {
    this.readyState = 1;
    this.emit("open", {});
  }

  emitServerMessage(message: WorkerServerToClientMessage): void {
    this.emit("message", { data: JSON.stringify(message) });
  }

  private emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

function silentLogger(): {
  logger: WorkerLogger;
  entries: Array<{ event: string; fields?: Record<string, unknown> }>;
} {
  const entries: Array<{ event: string; fields?: Record<string, unknown> }> = [];
  const push = (event: string, fields?: Record<string, unknown>) => {
    entries.push({ event, fields });
  };
  return {
    entries,
    logger: {
      info: push,
      warn: push,
      error: push,
    },
  };
}

function makeConfig(
  extra: string[] = [],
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
      "--poll-fallback-ms",
      "0",
      "--repo-dir",
      isolatedTestCwd,
      ...extra,
    ],
    {},
    { cwd: isolatedTestCwd }
  );
  if (parsed.help) {
    throw new Error("Unexpected help result");
  }
  return { ...parsed.config, ...overrides };
}

function processAccess(partial: Partial<AgentProcessAccess> = {}): AgentProcessAccess {
  return {
    commandExists: partial.commandExists ?? (() => true),
    execFile: partial.execFile ?? (async () => ({ stdout: "", stderr: "" })),
  };
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 20));
}

function registeredMessage(
  role: WorkerClientConfig["role"],
  readyTickets: WorkerReadyTicket[] = []
): WorkerServerToClientMessage {
  return {
    kind: "worker_registered",
    projectId: "proj_1",
    clientId: "wrk-test-1",
    actorId: "actor-1",
    serverTime: "2026-12-30T08:00:00.000Z",
    heartbeatIntervalMs: 30_000,
    heartbeatTimeoutMs: 90_000,
    role,
    reviewFocus: role === "reviewer" ? "code" : null,
    readyTickets,
    reviewTickets: [],
    backlogTickets: [],
  };
}

async function startAndReachResolve(
  config: WorkerClientConfig,
  access: AgentProcessAccess
): Promise<{ entries: Array<{ event: string; fields?: Record<string, unknown> }> }> {
  const sockets: FakeWebSocket[] = [];
  const { logger, entries } = silentLogger();
  const resolveProject = vi.fn(async () => ({ id: "proj_1", key: "PROJ", name: "Project Z" }));
  const claimTask = vi.fn(async () => {
    throw new Error("claim should not run for an empty once queue");
  });
  const runner = new WorkerClientRunner(config, {
    api: {
      resolveProject,
      claimTask,
      async listReadyTasks() {
        return [];
      },
      async listReviewTasks() {
        return [];
      },
      async listBacklogTasks() {
        return [];
      },
      async renewLease() {
        throw new Error("renew should not run");
      },
    },
    agentProcess: access,
    logger,
    wsFactory: () => {
      const socket = new FakeWebSocket();
      sockets.push(socket);
      return socket;
    },
  });

  const run = runner.start();
  await flush();
  expect(resolveProject).toHaveBeenCalledTimes(1);
  expect(claimTask).not.toHaveBeenCalled();
  const socket = sockets[0];
  expect(socket).toBeDefined();
  socket?.emitOpen();
  socket?.emitServerMessage(registeredMessage(config.role));
  await expect(run).resolves.toEqual({ completedCount: 0, failedCount: 0 });
  return { entries };
}

async function expectRejectedBeforeResolve(
  config: WorkerClientConfig,
  access: AgentProcessAccess,
  pattern: RegExp
): Promise<void> {
  const resolveProject = vi.fn();
  const claimTask = vi.fn();
  const runner = new WorkerClientRunner(config, {
    api: {
      resolveProject,
      claimTask,
      async listReadyTasks() {
        return [];
      },
      async renewLease() {
        throw new Error("renew");
      },
    },
    agentProcess: access,
    logger: silentLogger().logger,
  });
  await expect(runner.start()).rejects.toThrow(pattern);
  expect(resolveProject).not.toHaveBeenCalled();
  expect(claimTask).not.toHaveBeenCalled();
}

describe("command lookup", () => {
  it("requires an executable file for path tokens and searches PATH for bare names", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "projectz-bin-"));
    tempDirs.push(dir);
    const executable = path.join(dir, "agy");
    const plain = path.join(dir, "readme.txt");
    writeFileSync(executable, "#!/bin/sh\n");
    writeFileSync(plain, "text");
    chmodSync(executable, 0o755);
    chmodSync(plain, 0o644);

    expect(commandExists(executable, { PATH: "" })).toBe(true);
    chmodSync(executable, 0o644);
    expect(commandExists(executable, { PATH: "" })).toBe(false);
    expect(commandExists(plain, { PATH: "" })).toBe(false);
    expect(commandExists(dir, { PATH: "" })).toBe(false);
    expect(commandExists(path.join(dir, "missing"), { PATH: dir })).toBe(false);

    chmodSync(executable, 0o755);
    expect(commandExists("agy", { PATH: dir })).toBe(true);
    expect(commandExists("missing-agent", { PATH: dir })).toBe(false);
    expect(commandExists(`nested/agy`, { PATH: dir })).toBe(false);
  });
});

const GROK_MODELS_STDOUT = [
  "You are logged in with grok.com.",
  "",
  "Default model: grok-4.7",
  "",
  "Available models:",
  "  * grok-4.7 (default)",
  "  - grok-4.7-build-fast",
  "  - grok-4.6",
  "  - grok-4.5",
  "",
].join("\n");

describe("daemon startup validation", () => {
  it("rejects an agy model missing from the catalog before project resolve", async () => {
    const execFile = vi.fn<AgentProcessAccess["execFile"]>(async () => ({
      stdout: "Fetching available models...\n\ngemini-helium-high\tGemini Helium\n",
      stderr: "",
    }));
    await expectRejectedBeforeResolve(
      makeConfig(["--runtime", "agy", "--model", "gemini-missing", "--once"]),
      processAccess({ execFile }),
      /Model 'gemini-missing' is not available for runtime 'agy'[\s\S]*agy models/
    );
    expect(execFile).toHaveBeenCalledWith("agy", ["models"], { timeout: 20_000 });
    expect(execFile.mock.calls[0]?.[2]).not.toHaveProperty("shell");
  });

  it("continues when the agy model is listed, and skips the probe when model is unset", async () => {
    const present = vi.fn(async () => ({
      stdout: "gemini-helium-high\tGemini Helium High\n",
      stderr: "",
    }));
    await startAndReachResolve(
      makeConfig([
        "--runtime",
        "agy",
        "--model",
        "gemini-helium-high",
        "--effort",
        "high",
        "--once",
      ]),
      processAccess({ execFile: present })
    );
    expect(present).toHaveBeenCalledTimes(1);

    const skipped = vi.fn(async () => ({ stdout: "", stderr: "" }));
    await startAndReachResolve(
      makeConfig(["--runtime", "agy", "--once"]),
      processAccess({ execFile: skipped })
    );
    expect(skipped).not.toHaveBeenCalled();
  });

  it("fails closed when the agy model probe times out, exits non-zero, or lists no ids", async () => {
    const cases: Array<{ execFile: AgentProcessAccess["execFile"]; reason: RegExp }> = [
      {
        execFile: async () => {
          throw Object.assign(new Error("agy models timed out"), { killed: true });
        },
        reason: /timed out/,
      },
      {
        execFile: async () => {
          throw Object.assign(new Error("Command failed: agy models"), {
            stderr: "auth required",
            code: 1,
          });
        },
        reason: /auth required/,
      },
      {
        execFile: async () => {
          throw Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" });
        },
        reason: /ENOENT/,
      },
      {
        execFile: async () => ({ stdout: "\n\n", stderr: "" }),
        reason: /catalog returned no model ids/,
      },
    ];

    for (const testCase of cases) {
      const execFile = vi.fn(testCase.execFile);
      await expectRejectedBeforeResolve(
        makeConfig(["--runtime", "agy", "--model", "gemini-helium-high"]),
        processAccess({ execFile }),
        new RegExp(`Could not list models for runtime 'agy':[\\s\\S]*${testCase.reason.source}`)
      );
      expect(execFile).toHaveBeenCalledTimes(1);
    }
  });

  it("accepts agy effort high and rejects other values without spawning models", async () => {
    expect(AGY_EFFORT_LEVELS).toEqual(["none", "low", "medium", "high", "xhigh", "max"]);
    const accepted = vi.fn(async () => ({ stdout: "", stderr: "" }));
    await startAndReachResolve(
      makeConfig(["--runtime", "agy", "--effort", "high", "--once"]),
      processAccess({ execFile: accepted })
    );
    expect(accepted).not.toHaveBeenCalled();

    const rejected = vi.fn(async () => ({ stdout: "gemini-helium-high\n", stderr: "" }));
    await expectRejectedBeforeResolve(
      makeConfig(["--runtime", "agy", "--effort", "turbo", "--model", "gemini-helium-high"]),
      processAccess({ execFile: rejected }),
      /Effort 'turbo' is not available for runtime 'agy'\. Expected one of: none, low, medium, high, xhigh, max\./
    );
    expect(rejected).not.toHaveBeenCalled();
  });

  it("rejects a missing runtime executable before listing models", async () => {
    const execFile = vi.fn(async () => ({ stdout: "gemini-helium-high\n", stderr: "" }));
    const commandExists = vi.fn(() => false);
    for (const runtime of ["agy", "claude", "codex", "grok"] as const) {
      await expectRejectedBeforeResolve(
        makeConfig([
          "--runtime",
          runtime,
          "--model",
          "any-model",
          "--effort",
          "turbo",
          "--agent-bin",
          `/missing/${runtime}`,
        ]),
        processAccess({ commandExists, execFile }),
        new RegExp(
          `Runtime executable '/missing/${runtime}' for runtime '${runtime}' was not found\\.`
        )
      );
    }
    expect(execFile).not.toHaveBeenCalled();
  });

  it("parses grok model bullets and ignores the login banner", () => {
    expect(parseGrokModelIds(GROK_MODELS_STDOUT)).toEqual([
      "grok-4.7",
      "grok-4.7-build-fast",
      "grok-4.6",
      "grok-4.5",
    ]);
    expect(parseGrokModelIds("Available models:\n\n")).toEqual([]);
    expect(
      parseGrokModelIds("You are logged in with grok.com.\nDefault model: grok-4.7\n")
    ).toEqual([]);
  });

  it("rejects a grok model missing from the catalog before project resolve", async () => {
    const execFile = vi.fn<AgentProcessAccess["execFile"]>(async () => ({
      stdout: GROK_MODELS_STDOUT,
      stderr: "",
    }));
    await expectRejectedBeforeResolve(
      makeConfig(["--runtime", "grok", "--model", "grok-missing", "--once"]),
      processAccess({ execFile }),
      /Model 'grok-missing' is not available for runtime 'grok'[\s\S]*grok models/
    );
    expect(execFile).toHaveBeenCalledWith("grok", ["models"], { timeout: 20_000 });
    expect(execFile.mock.calls[0]?.[2]).not.toHaveProperty("shell");
  });

  it("continues when the grok model is listed, and skips the probe when model is unset", async () => {
    const present = vi.fn(async () => ({ stdout: GROK_MODELS_STDOUT, stderr: "" }));
    await startAndReachResolve(
      makeConfig(["--runtime", "grok", "--model", "grok-4.6", "--effort", "xhigh", "--once"]),
      processAccess({ execFile: present })
    );
    expect(present).toHaveBeenCalledTimes(1);

    const customBin = vi.fn(async () => ({ stdout: GROK_MODELS_STDOUT, stderr: "" }));
    await startAndReachResolve(
      makeConfig([
        "--runtime",
        "grok",
        "--agent-bin",
        "/opt/bin/grok",
        "--model",
        "grok-4.7",
        "--once",
      ]),
      processAccess({ execFile: customBin })
    );
    expect(customBin).toHaveBeenCalledWith("/opt/bin/grok", ["models"], { timeout: 20_000 });

    const skipped = vi.fn(async () => ({ stdout: "", stderr: "" }));
    await startAndReachResolve(
      makeConfig(["--runtime", "grok", "--once"]),
      processAccess({ execFile: skipped })
    );
    expect(skipped).not.toHaveBeenCalled();
  });

  it("fails closed when the grok model probe times out, exits non-zero, or lists no ids", async () => {
    const cases: Array<{ execFile: AgentProcessAccess["execFile"]; reason: RegExp }> = [
      {
        execFile: async () => {
          throw Object.assign(new Error("grok models timed out"), { killed: true });
        },
        reason: /timed out/,
      },
      {
        execFile: async () => {
          throw Object.assign(new Error("Command failed: grok models"), {
            stderr: "auth required",
            code: 1,
          });
        },
        reason: /auth required/,
      },
      {
        execFile: async () => {
          throw Object.assign(new Error("spawn grok ENOENT"), { code: "ENOENT" });
        },
        reason: /ENOENT/,
      },
      {
        execFile: async () => ({ stdout: "You are logged in with grok.com.\n", stderr: "" }),
        reason: /catalog returned no model ids/,
      },
    ];

    for (const testCase of cases) {
      const execFile = vi.fn(testCase.execFile);
      await expectRejectedBeforeResolve(
        makeConfig(["--runtime", "grok", "--model", "grok-4.7"]),
        processAccess({ execFile }),
        new RegExp(`Could not list models for runtime 'grok':[\\s\\S]*${testCase.reason.source}`)
      );
      expect(execFile).toHaveBeenCalledTimes(1);
    }
  });

  it("accepts grok efforts low, medium, high, and xhigh and rejects the rest without spawning models", async () => {
    expect(GROK_EFFORT_LEVELS).toEqual(["low", "medium", "high", "xhigh"]);
    for (const effort of GROK_EFFORT_LEVELS) {
      const accepted = vi.fn(async () => ({ stdout: "", stderr: "" }));
      await startAndReachResolve(
        makeConfig(["--runtime", "grok", "--effort", effort, "--once"]),
        processAccess({ execFile: accepted })
      );
      expect(accepted).not.toHaveBeenCalled();
    }

    for (const effort of ["none", "minimal", "max", "turbo"]) {
      const rejected = vi.fn(async () => ({ stdout: GROK_MODELS_STDOUT, stderr: "" }));
      await expectRejectedBeforeResolve(
        makeConfig(["--runtime", "grok", "--effort", effort, "--model", "grok-4.7"]),
        processAccess({ execFile: rejected }),
        new RegExp(
          `Effort '${effort}' is not available for runtime 'grok'\\. Expected one of: low, medium, high, xhigh\\.`
        )
      );
      expect(rejected).not.toHaveBeenCalled();
    }
  });

  it("does not catalog-check claude or codex models", async () => {
    const execFile = vi.fn(async () => ({ stdout: "", stderr: "" }));
    for (const runtime of ["claude", "codex"] as const) {
      await startAndReachResolve(
        makeConfig(["--runtime", runtime, "--model", "any-model-id", "--once"]),
        processAccess({ execFile })
      );
    }
    expect(execFile).not.toHaveBeenCalled();
  });

  it("still warns and starts when claude, codex, or custom set effort", async () => {
    const execFile = vi.fn(async () => ({ stdout: "", stderr: "" }));
    for (const runtime of ["claude", "codex", "custom"] as const) {
      expect(getEffortWarning(runtime, "high")).toContain(runtime);
      const extra = runtime === "custom" ? ["--custom-cmd", "echo {prompt}"] : [];
      const { entries } = await startAndReachResolve(
        makeConfig(["--runtime", runtime, "--effort", "high", "--once", ...extra]),
        processAccess({
          commandExists: (command) => command === runtime || command === "echo",
          execFile,
        })
      );
      expect(entries.some((entry) => entry.event === "worker_effort_ignored")).toBe(true);
    }
    expect(execFile).not.toHaveBeenCalled();
  });

  it("checks custom executables, including dry-run, and keeps the placeholder path", async () => {
    const execFile = vi.fn();
    const secretRunner = new WorkerClientRunner(
      makeConfig([
        "--runtime",
        "custom",
        "--dry-run",
        "--custom-cmd",
        "/tmp/missing-agent --token pz_super_secret_value",
      ]),
      {
        api: {
          async resolveProject() {
            throw new Error("resolve should not run");
          },
          async listReadyTasks() {
            return [];
          },
          async claimTask() {
            throw new Error("claim should not run");
          },
          async renewLease() {
            throw new Error("renew should not run");
          },
        },
        agentProcess: processAccess({ commandExists: () => false, execFile }),
        logger: silentLogger().logger,
      }
    );
    let message = "";
    try {
      await secretRunner.start();
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain(
      "Runtime executable '/tmp/missing-agent' for runtime 'custom' was not found."
    );
    expect(message).not.toContain("pz_super_secret_value");
    expect(execFile).not.toHaveBeenCalled();

    await expectRejectedBeforeResolve(
      makeConfig(["--runtime", "custom", "--custom-cmd", 'node "unterminated']),
      processAccess(),
      /Unterminated quote/i
    );

    const resolveProject = vi.fn(async () => ({ id: "proj_1", key: "PROJ", name: "Project Z" }));
    const { logger, entries } = silentLogger();
    const sockets: FakeWebSocket[] = [];
    const runner = new WorkerClientRunner(
      makeConfig(["--runtime", "custom", "--dry-run", "--once"]),
      {
        api: {
          resolveProject,
          async listReadyTasks() {
            return [];
          },
          async claimTask() {
            throw new Error("dry-run must not claim");
          },
          async renewLease() {
            throw new Error("dry-run must not renew");
          },
        },
        agentProcess: processAccess({ commandExists: () => false }),
        logger,
        wsFactory: () => {
          const socket = new FakeWebSocket();
          sockets.push(socket);
          return socket;
        },
      }
    );
    const run = runner.start();
    await flush();
    sockets[0]?.emitOpen();
    sockets[0]?.emitServerMessage(
      registeredMessage("builder", [
        {
          workItemId: "wi_1",
          itemKey: "PROJ-1",
          title: "Preview",
          type: "feature",
          status: "ready",
          priority: 1,
          lane: null,
          targetRepoId: null,
          labels: [],
        },
      ])
    );
    await expect(run).resolves.toEqual({ completedCount: 1, failedCount: 0 });
    expect(resolveProject).toHaveBeenCalledTimes(1);
    const preview = entries.find((entry) => entry.event === "worker_dry_run_ticket");
    expect(preview?.fields?.commandBin).toBe("<custom-cmd-not-set>");

    expect(() =>
      parseWorkerCliArgs(
        [
          "--url",
          "https://projectz.example.com",
          "--project",
          "PROJ",
          "--token",
          "tok",
          "--runtime",
          "custom",
          "--repo-dir",
          isolatedTestCwd,
        ],
        {},
        { cwd: isolatedTestCwd }
      )
    ).toThrow(/--custom-cmd is required when --runtime is 'custom'/);
  });

  it("rejects unknown runtime names at config parse and checks every role before START", async () => {
    expect(() =>
      parseWorkerCliArgs(
        [
          "--url",
          "https://projectz.example.com",
          "--project",
          "PROJ",
          "--token",
          "tok",
          "--runtime",
          "bogus",
          "--repo-dir",
          isolatedTestCwd,
        ],
        {},
        { cwd: isolatedTestCwd }
      )
    ).toThrow(/Invalid worker client configuration/);

    for (const role of ["builder", "reviewer", "triage"] as const) {
      for (const mode of [[], ["--once"], ["--dry-run"], ["--once", "--dry-run"]]) {
        await expectRejectedBeforeResolve(
          makeConfig(["--role", role, "--runtime", "agy", "--model", "missing-model", ...mode]),
          processAccess({
            execFile: async () => ({ stdout: "gemini-helium-high\n", stderr: "" }),
          }),
          /Model 'missing-model' is not available for runtime 'agy'/
        );
      }
    }
  });

  it("uses --agent-bin as the catalog argv0", async () => {
    const execFile = vi.fn(async () => ({ stdout: "gemini-helium-high\n", stderr: "" }));
    const exists = vi.fn(() => true);
    await startAndReachResolve(
      makeConfig([
        "--runtime",
        "agy",
        "--agent-bin",
        "/opt/bin/agy",
        "--model",
        "gemini-helium-high",
        "--once",
      ]),
      processAccess({ commandExists: exists, execFile })
    );
    expect(exists).toHaveBeenCalledWith("/opt/bin/agy");
    expect(execFile).toHaveBeenCalledWith("/opt/bin/agy", ["models"], { timeout: 20_000 });
  });

  it("keeps inspect offline for missing executables, bad agy effort, and arbitrary models", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "projectz-inspect-"));
    tempDirs.push(root);
    const execFile = vi.spyOn(await import("../src/agents/process"), "execFileText");
    const inspected = inspectWorkerConfig(
      {
        url: "https://projectz.example.com",
        project: "PROJ",
        runtime: "agy",
        model: "not-a-real-model",
        effort: "turbo",
        agentBin: "/missing/agy",
        repoDir: root,
      },
      { HOME: root, PATH: "" },
      { cwd: root, commandExists: () => false }
    );
    const warnings = inspected.warnings.join("\n");
    expect(warnings).toContain(
      "Runtime executable '/missing/agy' for runtime 'agy' was not found."
    );
    expect(warnings).toContain(
      "Effort 'turbo' is not available for runtime 'agy'. Expected one of: none, low, medium, high, xhigh, max."
    );
    expect(warnings).not.toContain("not-a-real-model");

    const grokInspected = inspectWorkerConfig(
      {
        url: "https://projectz.example.com",
        project: "PROJ",
        runtime: "grok",
        model: "not-a-real-grok-model",
        effort: "turbo",
        agentBin: "/missing/grok",
        repoDir: root,
      },
      { HOME: root, PATH: "" },
      { cwd: root, commandExists: () => false }
    );
    const grokWarnings = grokInspected.warnings.join("\n");
    expect(grokWarnings).toContain(
      "Runtime executable '/missing/grok' for runtime 'grok' was not found."
    );
    expect(grokWarnings).toContain(
      "Effort 'turbo' is not available for runtime 'grok'. Expected one of: low, medium, high, xhigh."
    );
    expect(grokWarnings).not.toContain("not-a-real-grok-model");
    expect(execFile).not.toHaveBeenCalled();
    execFile.mockRestore();

    const usage = formatUsage();
    expect(usage).toContain("agy models");
    expect(usage).toContain("grok models");
    expect(usage).toContain("none, low, medium, high, xhigh, or max");
    expect(usage).toContain("low, medium, high, or xhigh");
    expect(usage).toContain("agy and grok");
  });

  it("does not add a runtime switch in runner, spawner, or config", () => {
    const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../src");
    for (const fileName of ["runner.ts", "spawner.ts", "config.ts"]) {
      const source = readFileSync(path.join(root, fileName), "utf8");
      expect(source).not.toMatch(/switch\s*\(\s*(?:this\.)?config\.runtime/);
      expect(source).not.toMatch(/runtime\s*===\s*["'](?:agy|claude|codex|grok|acp|custom)["']/);
    }
    const protocol = readFileSync(
      path.resolve(root, "../../src/domain/worker-protocol.ts"),
      "utf8"
    );
    expect(protocol).toContain('z.enum(["agy", "claude", "codex", "grok", "acp", "custom"])');
    const workerClientSrc = readFileSync(path.join(root, "agents/process.ts"), "utf8");
    expect(workerClientSrc).not.toContain('z.enum(["agy"');
  });
});

describe("execFileText", () => {
  it("runs an argument array without a shell", async () => {
    const result = await execFileText(process.execPath, ["-e", "process.stdout.write('ok')"], {
      timeout: 5_000,
    });
    expect(result.stdout).toBe("ok");
  });
});
