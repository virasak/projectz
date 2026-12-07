import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  type WorkerClientToServerMessage,
  WorkerClientToServerMessageSchema,
  type WorkerReadyTicket,
  type WorkerServerToClientMessage,
} from "../../src/domain/worker-protocol";
import {
  buildSpawnCommand,
  buildWorkerAgentPrompt,
  buildWorkerWebSocketUrl,
  type ClaimTaskOutcome,
  ProjectzApiClient,
  ProjectzApiError,
  parseWorkerCliArgs,
  prepareWorktreeIfConfigured,
  type RenewLeaseResult,
  type ResolvedProject,
  type SpawnAgentProcessOptions,
  type SpawnedAgentExit,
  type SpawnedAgentHandle,
  spawnAgentProcess,
  tokenizeCommandTemplate,
  type WorkerApiClientLike,
  type WorkerClientConfig,
  WorkerClientRunner,
  type WorkerLogger,
  WorkerWebSocketClient,
  type WorkerWebSocketFactory,
  type WorkerWebSocketLike,
} from "../src/index";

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

function makeConfig(overrides: Partial<WorkerClientConfig> = {}): WorkerClientConfig {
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
    ],
    {}
  );
  if (parsed.help) {
    throw new Error("Unexpected help result");
  }
  return {
    ...parsed.config,
    ...overrides,
  };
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
      expect(result.config.clientId).toMatch(/^[a-zA-Z0-9._:-]{2,80}$/);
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

  it("auto-detects skills/projectz-worker/SKILL.md when repoDir is the repository root", () => {
    const repoRoot = path.resolve(import.meta.dirname, "../..");
    const result = parseWorkerCliArgs(
      ["--url", "http://127.0.0.1:8787", "--project", "PROJ", "--repo-dir", repoRoot],
      {}
    );
    expect(result.help).toBe(false);
    if (!result.help) {
      expect(result.config.skillPath).toBe(path.join(repoRoot, "skills/projectz-worker/SKILL.md"));
    }
  });

  it("rejects missing required flags, invalid bounds, and custom runtime without --custom-cmd", () => {
    expect(() => parseWorkerCliArgs(["--project", "PROJ"], {})).toThrow(/url/i);
    expect(() => parseWorkerCliArgs(["--url", "https://example.com"], {})).toThrow(/project/i);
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
    expect(() =>
      parseWorkerCliArgs(
        ["--url", "https://example.com", "--project", "PROJ", "--lease-ttl", "30"],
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
});

describe("worker-client prompt and command builders", () => {
  it("builds pre-claimed and agent-claimed prompts with /projectz-worker instructions", () => {
    const ticket = makeTicket({
      workItemId: "wi_abc",
      itemKey: "PROJ-42",
      title: "Fix race condition",
      type: "bug",
    });

    const preClaimed = buildWorkerAgentPrompt({
      skill: "projectz-worker",
      skillPath: "/repo/skills/projectz-worker/SKILL.md",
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

    expect(preClaimed).toContain("/projectz-worker");
    expect(preClaimed).toContain("fencingToken: 7");
    expect(preClaimed).toContain("recommendedBranch: fix/proj-42");
    expect(preClaimed).toContain("Do NOT call claim_task again");
    expect(preClaimed).toContain("get_task_context");
    expect(preClaimed).toContain("save_checkpoint");
    expect(preClaimed).toContain("submit_for_review");

    const agentClaimed = buildWorkerAgentPrompt({
      skill: "projectz-worker",
      url: "https://projectz.example.com",
      mcpUrl: "https://projectz.example.com/mcp",
      projectId: "proj_1",
      projectKey: "PROJ",
      ticket,
      claimMode: "agent",
      claimResult: null,
    });

    expect(agentClaimed).toContain("/projectz-worker");
    expect(agentClaimed).toContain('Claim mode is "agent"');
    expect(agentClaimed).toContain("Call get_task_context");
    expect(agentClaimed).toContain("Call claim_task");
    expect(agentClaimed).not.toContain("Do NOT call claim_task again");
  });

  it("builds spawn commands for agy, claude, codex, and custom runtimes without shell interpolation", () => {
    const context = {
      prompt: "Execute /projectz-worker {branch}",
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
      args: ["exec", context.prompt, "-m", "gpt-5"],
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
      readyTickets: [],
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
});

describe("WorkerClientRunner", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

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
      readyTickets: [
        makeTicket({ workItemId: "wi_1", itemKey: "PROJ-1", priority: 1 }),
        makeTicket({ workItemId: "wi_conflict", itemKey: "PROJ-2", priority: 2 }),
        makeTicket({ workItemId: "wi_3", itemKey: "PROJ-3", priority: 3 }),
        makeTicket({ workItemId: "wi_4", itemKey: "PROJ-4", priority: 4 }),
      ],
    });

    await vi.advanceTimersByTimeAsync(10);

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

    // Lease renewal interval for ttl=60s is 30_000ms.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(renewCalls.length).toBeGreaterThanOrEqual(2);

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
      readyTickets: [],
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
      readyTickets: [
        makeTicket({ workItemId: "wi_first", itemKey: "PROJ-1", priority: 1 }),
        makeTicket({ workItemId: "wi_second", itemKey: "PROJ-2", priority: 2 }),
      ],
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
      readyTickets: [makeTicket({ workItemId: "wi_dry", itemKey: "PROJ-9" })],
    });

    const drySummary = await dryRunPromise;
    expect(drySummary).toEqual({ completedCount: 1, failedCount: 0 });
    expect(entries.some((e) => e.event === "worker_dry_run_ticket")).toBe(true);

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
      readyTickets: [],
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
      readyTickets: [makeTicket()],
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
    expect(exit).toEqual({ exitCode: 0, signal: null });

    const stdoutLine = entries.find((e) => e.event === "agent_stdout")?.fields?.line;
    expect(typeof stdoutLine).toBe("string");
    if (typeof stdoutLine === "string") {
      const envPayload = z.record(z.string(), z.string()).parse(JSON.parse(stdoutLine));
      expect(envPayload.url).toBe("https://projectz.example.com");
      expect(envPayload.mcpUrl).toBe("https://projectz.example.com/mcp");
      expect(envPayload.projectId).toBe("proj_real");
      expect(envPayload.projectKey).toBe("PROJ");
      expect(envPayload.workItemId).toBe("wi_real_1");
      expect(envPayload.itemKey).toBe("PROJ-99");
      expect(envPayload.fencingToken).toBe("42");
      expect(envPayload.branch).toBe("feat/proj-99");
      expect(envPayload.skill).toBe("projectz-worker");
      expect(envPayload.prompt).toBe(prompt);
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
});
