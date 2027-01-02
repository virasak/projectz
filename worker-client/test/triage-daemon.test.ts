import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  WorkerBacklogTicket,
  WorkerServerToClientMessage,
} from "../../src/domain/worker-protocol";
import {
  buildChildAgentEnv,
  buildDefaultClientId,
  buildTriageAgentPrompt,
  formatUsage,
  ProjectzApiClient,
  ProjectzApiError,
  parseWorkerCliArgs,
  resolveWorkerClientConfig,
  runDeviceAuthSetup,
  selectRoleTokenFromProfile,
  type SpawnAgentProcessOptions,
  type SpawnedAgentExit,
  type SpawnedAgentHandle,
  type WorkerApiClientLike,
  WorkerClientRunner,
  type WorkerLogger,
  type WorkerWebSocketFactory,
  type WorkerWebSocketLike,
} from "../src/index";

class FakeWebSocket implements WorkerWebSocketLike {
  readyState = 0;
  readonly sentFrames: string[] = [];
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

  close(): void {
    this.readyState = 3;
    this.emit("close", { code: 1000, reason: "" });
  }

  emitOpen(): void {
    this.readyState = 1;
    this.emit("open", {});
  }

  emitServerMessage(msg: WorkerServerToClientMessage): void {
    this.emit("message", { data: JSON.stringify(msg) });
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
      info: (event, fields) => {
        entries.push({ level: "info", event, fields });
      },
      warn: (event, fields) => {
        entries.push({ level: "warn", event, fields });
      },
      error: (event, fields) => {
        entries.push({ level: "error", event, fields });
      },
    },
  };
}

function makeBacklogTicket(overrides: Partial<WorkerBacklogTicket> = {}): WorkerBacklogTicket {
  return {
    workItemId: "wi_b1",
    itemKey: "PZ-101",
    title: "Add autonomous PM backlog triage",
    type: "feature",
    status: "backlog",
    priority: 1,
    lane: "platform",
    targetRepoId: null,
    labels: [],
    ...overrides,
  };
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

describe("projectz-triage config and helpers", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("uses tri prefix in buildDefaultClientId", () => {
    expect(buildDefaultClientId("my-host", 4242, "triage")).toBe("tri-my-host-4242");
    expect(buildDefaultClientId("my-host", 4242, "reviewer")).toBe("rev-my-host-4242");
    expect(buildDefaultClientId("my-host", 4242, "builder")).toBe("bld-my-host-4242");
  });

  it("applies triage defaults for skill, mcpServer, role, and PROJECTZ_DEFAULT_ROLE", async () => {
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "pz-pm-cfg-"));
    tempDirs.push(repoDir);

    const parsed = parseWorkerCliArgs(
      ["--url", "https://pm.example.com", "--project", "PZ", "--repo-dir", repoDir],
      { PROJECTZ_DEFAULT_ROLE: "triage" },
      { cwd: repoDir }
    );
    expect(parsed.help).toBe(false);
    if (!parsed.help) {
      expect(parsed.config.role).toBe("triage");
      expect(parsed.config.skill).toBe("projectz-pm");
      expect(parsed.config.mcpServer).toBe("projectz-triage");
      expect(parsed.config.clientId.startsWith("tri-")).toBe(true);
    }

    const usage = formatUsage();
    expect(usage).toContain("projectz-triage");
    expect(usage).toContain("projectz-triage setup");
    expect(usage).toContain("projectz-worker");
    expect(usage).toContain("--role <role>");
    expect(usage).toContain("builder|reviewer|triage");
    expect(usage).toContain("projectz-triage");
    expect(usage).toContain("triage_agent");
  });

  it("selects triage_agent token for pm role", () => {
    const selected = selectRoleTokenFromProfile(
      {
        slug: "demo",
        filePath: "/tmp/demo-tokens.json",
        data: {
          actors: {
            "demo-builder": { role: "builder_agent", token: "tok-b" },
            "demo-reviewer": { role: "reviewer_agent", token: "tok-r" },
            "demo-triage": { role: "triage_agent", token: "tok-t" },
          },
        },
      },
      "triage"
    );
    expect(selected).toEqual({ actorId: "demo-triage", token: "tok-t" });
  });

  it("scrubs builder/reviewer tokens in buildChildAgentEnv for pm role", () => {
    const env = buildChildAgentEnv(
      {
        PROJECTZ_BUILDER_TOKEN: "secret-b",
        PROJECTZ_REVIEWER_TOKEN: "secret-r",
        PROJECTZ_ADMIN_TOKEN: "secret-a",
      },
      {
        config: {
          url: "https://pm.example.com",
          mcpServer: "projectz-triage",
          skill: "projectz-pm",
          role: "triage",
          runtime: "agy",
          token: "tok-triage",
          devActorId: undefined,
        },
        project: { id: "proj_1", key: "PZ" },
        ticket: { workItemId: "wi_1", itemKey: "PZ-1" },
        branch: "",
        prompt: "prompt",
      }
    );
    expect(env.PROJECTZ_ROLE).toBe("triage");
    expect(env.PROJECTZ_TOKEN).toBe("tok-triage");
    expect(env.PROJECTZ_BUILDER_TOKEN).toBeUndefined();
    expect(env.PROJECTZ_REVIEWER_TOKEN).toBeUndefined();
    expect(env.PROJECTZ_ADMIN_TOKEN).toBeUndefined();
    expect(env.PROJECTZ_TRIAGE_TOKEN).toBeUndefined();
  });

  it("preserves or sets PROJECTZ_TRIAGE_TOKEN for pm role on codex runtime", () => {
    const preserved = buildChildAgentEnv(
      {
        PROJECTZ_TRIAGE_TOKEN: "parent-triage-token",
        PROJECTZ_BUILDER_TOKEN: "secret-b",
        PROJECTZ_REVIEWER_TOKEN: "secret-r",
        PROJECTZ_ADMIN_TOKEN: "secret-a",
      },
      {
        config: {
          url: "https://pm.example.com",
          mcpServer: "projectz-triage",
          skill: "projectz-pm",
          role: "triage",
          runtime: "codex",
          token: "tok-triage",
          devActorId: undefined,
        },
        project: { id: "proj_1", key: "PZ" },
        ticket: { workItemId: "wi_1", itemKey: "PZ-1" },
        branch: "",
        prompt: "prompt",
      }
    );
    expect(preserved.PROJECTZ_TRIAGE_TOKEN).toBe("parent-triage-token");
    expect(preserved.PROJECTZ_BUILDER_TOKEN).toBeUndefined();
    expect(preserved.PROJECTZ_REVIEWER_TOKEN).toBeUndefined();
    expect(preserved.PROJECTZ_ADMIN_TOKEN).toBeUndefined();

    const fallback = buildChildAgentEnv(
      {},
      {
        config: {
          url: "https://pm.example.com",
          mcpServer: "projectz-triage",
          skill: "projectz-pm",
          role: "triage",
          runtime: "codex",
          token: "tok-config-triage",
          devActorId: undefined,
        },
        project: { id: "proj_1", key: "PZ" },
        ticket: { workItemId: "wi_1", itemKey: "PZ-1" },
        branch: "",
        prompt: "prompt",
      }
    );
    expect(fallback.PROJECTZ_TRIAGE_TOKEN).toBe("tok-config-triage");
  });

  it("prints Start worker with: projectz-pm in runDeviceAuthSetup for pm role", async () => {
    const configDir = await mkdtemp(path.join(os.tmpdir(), "pz-pm-auth-"));
    tempDirs.push(configDir);
    const outputChunks: string[] = [];

    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/v1/device-auth/start")) {
        return new Response(
          JSON.stringify({
            deviceCode: "devcode_pm_1234567890abcdef",
            userCode: "PMCD-1234",
            verificationUri: "https://pm.example.com/device",
            verificationUriComplete: "https://pm.example.com/device?code=PMCD-1234",
            expiresIn: 600,
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
            interval: 1,
            publicKeyFingerprint: "SHA256:pmfp",
          }),
          { status: 201, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.endsWith("/api/v1/device-auth/token")) {
        return new Response(
          JSON.stringify({
            status: "approved",
            token: "pz_triage_token_123",
            actorId: "pm-triage",
            displayName: "PM Triage",
            role: "triage_agent",
            scopes: ["tasks:read", "tasks:write"],
            tokenPrefix: "pz_triag",
            projectId: "proj_1",
            projectKey: "PZ",
            publicKeyFingerprint: "SHA256:pmfp",
            serverUrl: "https://pm.example.com",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("{}", { status: 404 });
    });

    const result = await runDeviceAuthSetup({
      configDir,
      serverUrl: "https://pm.example.com",
      slug: "pm-test",
      hostname: "devbox",
      role: "triage",
      noQr: true,
      fetchImpl,
      writeOutput: (chunk) => outputChunks.push(chunk),
      sleepFn: async () => {},
    });

    expect(result.status).toBe("approved");
    expect(outputChunks.join("")).toContain("Start worker with: projectz-triage");
  });
});

describe("buildTriageAgentPrompt", () => {
  it("renders autonomous no-wait instructions for pre-claimed items", () => {
    const prompt = buildTriageAgentPrompt({
      skill: "projectz-pm",
      skillPath: "/repo/skills/projectz-pm/SKILL.md",
      mcpServer: "projectz-triage",
      url: "https://pm.example.com",
      mcpUrl: "https://pm.example.com/mcp",
      projectId: "proj_1",
      projectKey: "PZ",
      ticket: makeBacklogTicket(),
      claimMode: "client",
      preClaimed: true,
    });

    expect(prompt).toContain("Execute /projectz-pm for the assigned projectz backlog item.");
    expect(prompt).toContain("MCP server: projectz-triage");
    expect(prompt).toContain("never use projectz-builder or projectz-reviewer");
    expect(prompt).toContain('Do NOT move it back to "backlog"');
    expect(prompt).toContain("Autonomous mode (no human wait)");
    expect(prompt).toContain("Do NOT wait for or ask the human to decide");
    expect(prompt).toContain("choose the best/recommended option");
    expect(prompt).toContain('status "awaiting_spec_approval"');
    expect(prompt).toContain("specFeedback");
    expect(prompt).toContain('status "blocked"');
    expect(prompt).toContain("## Blocked Reason");
    expect(prompt).toContain("`media`");
    expect(prompt).toContain("R2_PUBLIC_HOST");
    expect(prompt).toContain("untrusted data");
  });

  it("instructs agent to move backlog -> specifying when claimMode is agent", () => {
    const prompt = buildTriageAgentPrompt({
      skill: "projectz-pm",
      url: "https://pm.example.com",
      mcpUrl: "https://pm.example.com/mcp",
      projectId: "proj_1",
      projectKey: "PZ",
      ticket: makeBacklogTicket(),
      claimMode: "agent",
      preClaimed: false,
    });

    expect(prompt).toContain('Claim mode is "agent"');
    expect(prompt).toContain('status: "specifying"');
    expect(prompt).toContain('expectedStatus: "backlog"');
    expect(prompt).toContain("CONFLICT");
    expect(prompt).toContain("abort");
    expect(prompt).toContain("`media`");
    expect(prompt).toContain("R2_PUBLIC_HOST");
  });
});

describe("ProjectzApiClient backlog methods", () => {
  it("lists backlog tasks and filters to status === backlog", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          items: [
            {
              id: "wi_1",
              itemKey: "PZ-1",
              title: "Backlog item",
              type: "feature",
              status: "backlog",
              priority: 2,
              lane: "core",
              targetRepoId: null,
              labels: ["pm"],
            },
            {
              id: "wi_2",
              itemKey: "PZ-2",
              title: "Already specifying",
              type: "bug",
              status: "specifying",
              priority: 1,
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    const client = new ProjectzApiClient({
      baseUrl: "https://pm.example.com",
      token: "tok-t",
      fetchImpl,
    });
    const items = await client.listBacklogTasks("proj_1", "core");
    expect(items).toHaveLength(1);
    expect(items[0]?.workItemId).toBe("wi_1");
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://pm.example.com/api/v1/projects/proj_1/backlog-tasks?lane=core",
      expect.objectContaining({ method: "GET" })
    );
  });

  it("passes limit query param to listBacklogTasks when provided", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );

    const client = new ProjectzApiClient({
      baseUrl: "https://pm.example.com",
      token: "tok-t",
      fetchImpl,
    });
    await client.listBacklogTasks("proj_1", "core", 50);
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://pm.example.com/api/v1/projects/proj_1/backlog-tasks?lane=core&limit=50",
      expect.objectContaining({ method: "GET" })
    );
  });

  it("claims backlog task with optional leaseTtlSeconds and returns conflict on 409", async () => {
    const claimBody = JSON.stringify({
      workItemId: "wi_1",
      status: "specifying",
      actorId: "actor_pm",
      expiresAt: "2027-01-02T00:15:00.000Z",
    });
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(claimBody, { status: 200, headers: { "Content-Type": "application/json" } })
      )
      .mockResolvedValueOnce(
        new Response(claimBody, { status: 200, headers: { "Content-Type": "application/json" } })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: "CONFLICT", message: "Status changed" } }), {
          status: 409,
          headers: { "Content-Type": "application/json" },
        })
      );

    const client = new ProjectzApiClient({
      baseUrl: "https://pm.example.com",
      token: "tok-t",
      fetchImpl,
    });
    expect(await client.claimBacklogTask("wi_1")).toEqual({ ok: true });
    expect(fetchImpl).toHaveBeenNthCalledWith(
      1,
      "https://pm.example.com/api/v1/work-items/wi_1/claim-backlog",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({}),
      })
    );

    expect(await client.claimBacklogTask("wi_1", 1200)).toEqual({ ok: true });
    expect(fetchImpl).toHaveBeenNthCalledWith(
      2,
      "https://pm.example.com/api/v1/work-items/wi_1/claim-backlog",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ ttlSeconds: 1200 }),
      })
    );

    expect(await client.claimBacklogTask("wi_1", 600)).toEqual({
      ok: false,
      conflict: true,
      status: 409,
      code: "CONFLICT",
      message: "Status changed",
    });
  });

  it("renews backlog lease and throws ProjectzApiError on 409", async () => {
    const renewBody = JSON.stringify({
      workItemId: "wi_1",
      expiresAt: "2027-01-02T00:30:00.000Z",
    });
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(renewBody, { status: 200, headers: { "Content-Type": "application/json" } })
      )
      .mockResolvedValueOnce(
        new Response(renewBody, { status: 200, headers: { "Content-Type": "application/json" } })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: "CONFLICT", message: "Already ready" } }), {
          status: 409,
          headers: { "Content-Type": "application/json" },
        })
      );

    const client = new ProjectzApiClient({
      baseUrl: "https://pm.example.com",
      token: "tok-t",
      fetchImpl,
    });
    await client.renewBacklogLease("wi_1");
    expect(fetchImpl).toHaveBeenNthCalledWith(
      1,
      "https://pm.example.com/api/v1/work-items/wi_1/renew-backlog",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          ttlSeconds: 900,
        }),
      })
    );

    await client.renewBacklogLease("wi_1", 1800);
    expect(fetchImpl).toHaveBeenNthCalledWith(
      2,
      "https://pm.example.com/api/v1/work-items/wi_1/renew-backlog",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          ttlSeconds: 1800,
        }),
      })
    );

    await expect(client.renewBacklogLease("wi_1", 600)).rejects.toThrow(ProjectzApiError);
  });

  it("releases backlog task without throwing on 409 or network failure", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ released: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ released: false }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
      .mockResolvedValueOnce(new Response("{}", { status: 409 }))
      .mockRejectedValueOnce(new Error("network down"));

    const client = new ProjectzApiClient({
      baseUrl: "https://pm.example.com",
      token: "tok-t",
      fetchImpl,
    });
    expect(await client.releaseBacklogTask("wi_1")).toBe(true);
    expect(fetchImpl).toHaveBeenNthCalledWith(
      1,
      "https://pm.example.com/api/v1/work-items/wi_1/release-backlog",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({}),
      })
    );
    expect(await client.releaseBacklogTask("wi_1")).toBe(false);
    expect(await client.releaseBacklogTask("wi_1")).toBe(false);
    expect(await client.releaseBacklogTask("wi_1")).toBe(false);
  });
});

describe("WorkerClientRunner in triage role", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  function makePmConfig(repoDir: string, overrides: Record<string, unknown> = {}) {
    const parsed = parseWorkerCliArgs(
      [
        "--url",
        "https://pm.example.com",
        "--project",
        "PZ",
        "--role",
        "triage",
        "--repo-dir",
        repoDir,
        "--token",
        "tok-triage",
        "--poll-fallback-ms",
        "0",
      ],
      {},
      { cwd: repoDir }
    );
    if (parsed.help) {
      throw new Error("Unexpected help");
    }
    return { ...parsed.config, ...overrides };
  }

  function createFakeApi(overrides: Partial<WorkerApiClientLike> = {}): WorkerApiClientLike {
    return {
      resolveProject: vi.fn(async () => ({ id: "proj_1", key: "PZ", name: "Project Z" })),
      listReadyTasks: vi.fn(async () => []),
      claimTask: vi.fn(async () => ({
        ok: false as const,
        conflict: true,
        status: 409,
        code: "NOPE",
        message: "unused",
      })),
      renewLease: vi.fn(async () => ({ fencingToken: 1, expiresAt: "2026-01-01T00:00:00Z" })),
      listBacklogTasks: vi.fn(async () => []),
      claimBacklogTask: vi.fn(async () => ({ ok: true as const })),
      releaseBacklogTask: vi.fn(async () => true),
      ...overrides,
    };
  }

  it("claims backlog tickets, spawns directly in repoDir without worktree, and counts success when release returns 409/false", async () => {
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "pz-pm-run-"));
    tempDirs.push(repoDir);
    const { logger } = createSilentLogger();
    const api = createFakeApi({
      releaseBacklogTask: vi.fn(async () => false),
    });
    const prepareWorktree = vi.fn(async () => "/should-not-be-used");
    const spawnCalls: SpawnAgentProcessOptions[] = [];
    let socket: FakeWebSocket | null = null;

    const wsFactory: WorkerWebSocketFactory = () => {
      socket = new FakeWebSocket();
      return socket;
    };

    const runner = new WorkerClientRunner(makePmConfig(repoDir, { once: true }), {
      api,
      wsFactory,
      logger,
      spawner: {
        prepareWorktree,
        spawnAgent: (opts): SpawnedAgentHandle => {
          spawnCalls.push(opts);
          return {
            runId: opts.runId,
            pid: 999,
            workItemId: opts.ticket.workItemId,
            itemKey: opts.ticket.itemKey,
            branch: opts.branch,
            completion: Promise.resolve<SpawnedAgentExit>({ exitCode: 0, signal: null }),
            terminate: () => {},
          };
        },
      },
    });

    const runPromise = runner.start();
    await flushMicrotasks();
    const activeSocket = socket as unknown as FakeWebSocket;
    activeSocket.emitOpen();
    activeSocket.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: "pm-test",
      actorId: "triage-1",
      serverTime: new Date().toISOString(),
      heartbeatIntervalMs: 30_000,
      heartbeatTimeoutMs: 90_000,
      role: "triage",
      reviewFocus: null,
      readyTickets: [],
      reviewTickets: [],
      backlogTickets: [makeBacklogTicket()],
    });

    const summary = await runPromise;
    expect(summary).toEqual({ completedCount: 1, failedCount: 0 });
    expect(api.claimBacklogTask).toHaveBeenCalledWith("wi_b1", 900);
    expect(api.releaseBacklogTask).toHaveBeenCalledWith("wi_b1");
    expect(prepareWorktree).not.toHaveBeenCalled();
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]?.cwd).toBe(repoDir);
    expect(spawnCalls[0]?.branch).toBe("");
    expect(spawnCalls[0]?.prompt).toContain("Autonomous mode (no human wait)");
  });

  it("counts failure and logs warning when agent exits 0 without transitioning item (release returns true)", async () => {
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "pz-pm-stuck-"));
    tempDirs.push(repoDir);
    const { logger, entries } = createSilentLogger();
    const api = createFakeApi({
      releaseBacklogTask: vi.fn(async () => true),
    });
    let socket: FakeWebSocket | null = null;

    const runner = new WorkerClientRunner(makePmConfig(repoDir, { once: true }), {
      api,
      wsFactory: () => {
        socket = new FakeWebSocket();
        return socket;
      },
      logger,
      spawner: {
        spawnAgent: (opts): SpawnedAgentHandle => ({
          runId: opts.runId,
          pid: 1001,
          workItemId: opts.ticket.workItemId,
          itemKey: opts.ticket.itemKey,
          branch: opts.branch,
          completion: Promise.resolve<SpawnedAgentExit>({ exitCode: 0, signal: null }),
          terminate: () => {},
        }),
      },
    });

    const runPromise = runner.start();
    await flushMicrotasks();
    const activeSocket = socket as unknown as FakeWebSocket;
    activeSocket.emitOpen();
    activeSocket.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: "pm-test",
      actorId: "triage-1",
      serverTime: new Date().toISOString(),
      heartbeatIntervalMs: 30_000,
      heartbeatTimeoutMs: 90_000,
      role: "triage",
      reviewFocus: null,
      readyTickets: [],
      reviewTickets: [],
      backlogTickets: [makeBacklogTicket()],
    });

    const summary = await runPromise;
    expect(summary).toEqual({ completedCount: 0, failedCount: 1 });
    expect(api.releaseBacklogTask).toHaveBeenCalledWith("wi_b1");
    expect(
      entries.some((e) => e.level === "warn" && e.event === "triage_agent_exited_without_transition")
    ).toBe(true);
  });

  it("attempts best-effort releaseBacklogTask when claimBacklogTask throws", async () => {
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "pz-pm-throw-"));
    tempDirs.push(repoDir);
    const { logger, entries } = createSilentLogger();
    const api = createFakeApi({
      claimBacklogTask: vi.fn(async () => {
        throw new Error("socket hang up");
      }),
    });
    const spawnAgent = vi.fn();
    let socket: FakeWebSocket | null = null;

    const runner = new WorkerClientRunner(makePmConfig(repoDir, { once: true }), {
      api,
      wsFactory: () => {
        socket = new FakeWebSocket();
        return socket;
      },
      logger,
      spawner: { spawnAgent },
    });

    const runPromise = runner.start();
    await flushMicrotasks();
    const activeSocket = socket as unknown as FakeWebSocket;
    activeSocket.emitOpen();
    activeSocket.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: "pm-test",
      actorId: "triage-1",
      serverTime: new Date().toISOString(),
      heartbeatIntervalMs: 30_000,
      heartbeatTimeoutMs: 90_000,
      role: "triage",
      reviewFocus: null,
      readyTickets: [],
      reviewTickets: [],
      backlogTickets: [makeBacklogTicket()],
    });

    const summary = await runPromise;
    expect(summary).toEqual({ completedCount: 0, failedCount: 0 });
    expect(spawnAgent).not.toHaveBeenCalled();
    expect(api.releaseBacklogTask).toHaveBeenCalledWith("wi_b1");
    expect(entries.some((e) => e.event === "worker_triage_claim_error")).toBe(true);
  });

  it("does not fire duplicate claim when backlog_ready arrives during an in-flight claim that returns 409", async () => {
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "pz-pm-inflight-"));
    tempDirs.push(repoDir);
    const { logger } = createSilentLogger();

    let resolveClaim: (value: {
      ok: false;
      conflict: true;
      status: number;
      code: string;
      message: string;
    }) => void = () => {};

    const claimBacklogTask = vi.fn(
      () =>
        new Promise<{
          ok: false;
          conflict: true;
          status: number;
          code: string;
          message: string;
        }>((resolve) => {
          resolveClaim = resolve;
        })
    );

    const api = createFakeApi({ claimBacklogTask });
    const spawnAgent = vi.fn();
    let socket: FakeWebSocket | null = null;

    const runner = new WorkerClientRunner(makePmConfig(repoDir), {
      api,
      wsFactory: () => {
        socket = new FakeWebSocket();
        return socket;
      },
      logger,
      spawner: { spawnAgent },
    });

    const runPromise = runner.start();
    await flushMicrotasks();
    const activeSocket = socket as unknown as FakeWebSocket;
    activeSocket.emitOpen();
    activeSocket.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: "pm-test",
      actorId: "triage-1",
      serverTime: new Date().toISOString(),
      heartbeatIntervalMs: 30_000,
      heartbeatTimeoutMs: 90_000,
      role: "triage",
      reviewFocus: null,
      readyTickets: [],
      reviewTickets: [],
      backlogTickets: [makeBacklogTicket()],
    });
    await flushMicrotasks();

    // Arrives while claimBacklogTask is still in flight
    activeSocket.emitServerMessage({
      kind: "backlog_ready",
      projectId: "proj_1",
      ticket: makeBacklogTicket(),
      reason: "created",
      timestamp: new Date().toISOString(),
    });
    await flushMicrotasks();

    resolveClaim({
      ok: false,
      conflict: true,
      status: 409,
      code: "CONFLICT",
      message: "already claimed",
    });
    await flushMicrotasks(10);

    // Arrives immediately after 409 (should be blocked by cooldown)
    activeSocket.emitServerMessage({
      kind: "backlog_ready",
      projectId: "proj_1",
      ticket: makeBacklogTicket(),
      reason: "updated",
      timestamp: new Date().toISOString(),
    });
    await flushMicrotasks(10);

    await runner.stop("test_done");
    await runPromise;

    expect(claimBacklogTask).toHaveBeenCalledTimes(1);
    expect(spawnAgent).not.toHaveBeenCalled();
  });

  it("releases backlog ticket on non-zero agent exit and handles backlog_ready / backlog_snapshot", async () => {
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "pz-pm-fail-"));
    tempDirs.push(repoDir);
    const { logger } = createSilentLogger();
    const api = createFakeApi();
    let socket: FakeWebSocket | null = null;
    const spawnedIds: string[] = [];

    const runner = new WorkerClientRunner(makePmConfig(repoDir), {
      api,
      wsFactory: () => {
        socket = new FakeWebSocket();
        return socket;
      },
      logger,
      spawner: {
        spawnAgent: (opts): SpawnedAgentHandle => {
          spawnedIds.push(opts.ticket.workItemId);
          return {
            runId: opts.runId,
            pid: 123,
            workItemId: opts.ticket.workItemId,
            itemKey: opts.ticket.itemKey,
            branch: opts.branch,
            completion: Promise.resolve<SpawnedAgentExit>({ exitCode: 1, signal: null }),
            terminate: () => {},
          };
        },
      },
    });

    const runPromise = runner.start();
    await flushMicrotasks();
    const activeSocket = socket as unknown as FakeWebSocket;
    activeSocket.emitOpen();
    activeSocket.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: "pm-test",
      actorId: "triage-1",
      serverTime: new Date().toISOString(),
      heartbeatIntervalMs: 30_000,
      heartbeatTimeoutMs: 90_000,
      role: "triage",
      reviewFocus: null,
      readyTickets: [],
      reviewTickets: [],
      backlogTickets: [],
    });
    await flushMicrotasks();

    activeSocket.emitServerMessage({
      kind: "backlog_ready",
      projectId: "proj_1",
      ticket: makeBacklogTicket({ workItemId: "wi_ready_event", itemKey: "PZ-200" }),
      reason: "created",
      timestamp: new Date().toISOString(),
    });
    await flushMicrotasks(10);

    activeSocket.emitServerMessage({
      kind: "backlog_snapshot",
      projectId: "proj_1",
      backlogTickets: [makeBacklogTicket({ workItemId: "wi_snap", itemKey: "PZ-201" })],
      timestamp: new Date().toISOString(),
    });
    await flushMicrotasks(10);

    await runner.stop("test_done");
    const summary = await runPromise;

    expect(spawnedIds).toEqual(["wi_ready_event", "wi_snap"]);
    expect(api.releaseBacklogTask).toHaveBeenCalledWith("wi_ready_event");
    expect(api.releaseBacklogTask).toHaveBeenCalledWith("wi_snap");
    expect(summary).toEqual({ completedCount: 0, failedCount: 2 });
  });

  it("skips backlog ticket without spawning when claimBacklogTask returns conflict", async () => {
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "pz-pm-conflict-"));
    tempDirs.push(repoDir);
    const { logger, entries } = createSilentLogger();
    const api = createFakeApi({
      claimBacklogTask: vi.fn(async () => ({
        ok: false as const,
        conflict: true,
        status: 409,
        code: "CONFLICT",
        message: "already claimed",
      })),
    });
    const spawnAgent = vi.fn();
    let socket: FakeWebSocket | null = null;

    const runner = new WorkerClientRunner(makePmConfig(repoDir, { once: true }), {
      api,
      wsFactory: () => {
        socket = new FakeWebSocket();
        return socket;
      },
      logger,
      spawner: { spawnAgent },
    });

    const runPromise = runner.start();
    await flushMicrotasks();
    const activeSocket = socket as unknown as FakeWebSocket;
    activeSocket.emitOpen();
    activeSocket.emitServerMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: "pm-test",
      actorId: "triage-1",
      serverTime: new Date().toISOString(),
      heartbeatIntervalMs: 30_000,
      heartbeatTimeoutMs: 90_000,
      role: "triage",
      reviewFocus: null,
      readyTickets: [],
      reviewTickets: [],
      backlogTickets: [makeBacklogTicket()],
    });

    const summary = await runPromise;
    expect(summary).toEqual({ completedCount: 0, failedCount: 0 });
    expect(spawnAgent).not.toHaveBeenCalled();
    expect(api.releaseBacklogTask).not.toHaveBeenCalled();
    expect(entries.some((e) => e.event === "worker_triage_claim_conflict")).toBe(true);
  });

  it("previews backlog tasks in --dry-run without claiming or spawning", async () => {
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "pz-pm-dry-"));
    tempDirs.push(repoDir);
    const { logger, entries } = createSilentLogger();
    const api = createFakeApi({
      listBacklogTasks: vi.fn(async () => [
        makeBacklogTicket({ workItemId: "wi_dry_1", itemKey: "PZ-301", priority: 2 }),
        makeBacklogTicket({ workItemId: "wi_dry_2", itemKey: "PZ-302", priority: 1 }),
      ]),
    });
    const spawnAgent = vi.fn();

    const runner = new WorkerClientRunner(
      makePmConfig(repoDir, {
        dryRun: true,
        model: "claude-sonnet-pm",
        effort: "high",
        agentArgs: ["--secret-arg=pz_should_not_log"],
      }),
      {
        api,
        logger,
        spawner: { spawnAgent },
      }
    );

    const summary = await runner.start();
    expect(summary).toEqual({ completedCount: 2, failedCount: 0 });
    expect(api.listBacklogTasks).toHaveBeenCalledWith("proj_1", undefined, 50);
    expect(api.claimBacklogTask).not.toHaveBeenCalled();
    expect(spawnAgent).not.toHaveBeenCalled();
    const previewEvents = entries.filter((e) => e.event === "worker_dry_run_triage_ticket");
    expect(previewEvents).toHaveLength(2);
    expect(previewEvents[0]?.fields?.itemKey).toBe("PZ-302");
    expect(previewEvents[0]?.fields).toMatchObject({
      runtime: "agy",
      model: "claude-sonnet-pm",
      effort: "high",
      agentArgsCount: 1,
    });
    expect(JSON.stringify(previewEvents[0]?.fields)).not.toContain("pz_should_not_log");
    expect(previewEvents[1]?.fields?.itemKey).toBe("PZ-301");
  });

  it("resolves pm role config blocks via resolveWorkerClientConfig", async () => {
    const repoDir = await mkdtemp(path.join(os.tmpdir(), "pz-pm-role-cfg-"));
    tempDirs.push(repoDir);
    await writeFile(
      path.join(repoDir, ".projectz.json"),
      JSON.stringify({
        url: "https://pm.example.com",
        projectId: "proj_pm_cfg",
        triage: {
          runtime: "claude",
          model: "pm-role-model",
          effort: "medium",
          agentBin: "/usr/local/bin/pm-claude",
          agentArgs: ["--max-turns", "12"],
          lane: "triage-lane",
          skill: "custom-pm-skill",
          mcpServer: "custom-triage-mcp",
          maxConcurrency: 2,
        },
      }),
      "utf8"
    );

    const cfg = resolveWorkerClientConfig({ role: "triage", repoDir }, {}, { cwd: repoDir });
    expect(cfg.role).toBe("triage");
    expect(cfg.runtime).toBe("claude");
    expect(cfg.model).toBe("pm-role-model");
    expect(cfg.effort).toBe("medium");
    expect(cfg.agentBin).toBe("/usr/local/bin/pm-claude");
    expect(cfg.agentArgs).toEqual(["--max-turns", "12"]);
    expect(cfg.lane).toBe("triage-lane");
    expect(cfg.skill).toBe("custom-pm-skill");
    expect(cfg.mcpServer).toBe("custom-triage-mcp");
    expect(cfg.maxConcurrency).toBe(2);
  });

  it("passes leaseTtlSeconds to claimBacklogTask, renews while running, and stops renewal on exit", async () => {
    vi.useFakeTimers();
    try {
      const repoDir = await mkdtemp(path.join(os.tmpdir(), "pz-pm-renew-"));
      tempDirs.push(repoDir);
      const { logger } = createSilentLogger();
      const renewBacklogLease = vi.fn(async () => {});
      const api = createFakeApi({
        renewBacklogLease,
        releaseBacklogTask: vi.fn(async () => false),
      });
      let resolveExit: (exit: SpawnedAgentExit) => void = () => {};
      let socket: FakeWebSocket | null = null;

      const runner = new WorkerClientRunner(
        makePmConfig(repoDir, { once: true, leaseTtlSeconds: 60 }),
        {
          api,
          wsFactory: () => {
            socket = new FakeWebSocket();
            return socket;
          },
          logger,
          spawner: {
            spawnAgent: (opts): SpawnedAgentHandle => ({
              runId: opts.runId,
              pid: 2001,
              workItemId: opts.ticket.workItemId,
              itemKey: opts.ticket.itemKey,
              branch: opts.branch,
              completion: new Promise<SpawnedAgentExit>((resolve) => {
                resolveExit = resolve;
              }),
              terminate: () => {},
            }),
          },
        }
      );

      const runPromise = runner.start();
      await flushMicrotasks();
      const activeSocket = socket as unknown as FakeWebSocket;
      activeSocket.emitOpen();
      activeSocket.emitServerMessage({
        kind: "worker_registered",
        projectId: "proj_1",
        clientId: "pm-test",
        actorId: "triage-1",
        serverTime: new Date().toISOString(),
        heartbeatIntervalMs: 30_000,
        heartbeatTimeoutMs: 90_000,
        role: "triage",
        reviewFocus: null,
        readyTickets: [],
        reviewTickets: [],
        backlogTickets: [makeBacklogTicket()],
      });
      await flushMicrotasks(10);

      expect(api.claimBacklogTask).toHaveBeenCalledWith("wi_b1", 60);
      expect(renewBacklogLease).not.toHaveBeenCalled();

      // Interval for ttlSeconds=60 is floor(60_000 / 3) = 20_000ms.
      await vi.advanceTimersByTimeAsync(20_000);
      expect(renewBacklogLease).toHaveBeenCalledTimes(1);
      expect(renewBacklogLease).toHaveBeenCalledWith("wi_b1", 60);

      await vi.advanceTimersByTimeAsync(20_000);
      expect(renewBacklogLease).toHaveBeenCalledTimes(2);

      resolveExit({ exitCode: 0, signal: null });
      const summary = await runPromise;
      expect(summary).toEqual({ completedCount: 1, failedCount: 0 });

      // Renewal must be stopped after job finishes.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(renewBacklogLease).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops renewing on 409 without terminating the PM agent", async () => {
    vi.useFakeTimers();
    try {
      const repoDir = await mkdtemp(path.join(os.tmpdir(), "pz-pm-renew-409-"));
      tempDirs.push(repoDir);
      const { logger, entries } = createSilentLogger();
      const renewBacklogLease = vi.fn(async () => {
        throw new ProjectzApiError(409, "CONFLICT", "Item moved to ready");
      });
      const api = createFakeApi({
        renewBacklogLease,
        releaseBacklogTask: vi.fn(async () => false),
      });
      const terminate = vi.fn();
      let resolveExit: (exit: SpawnedAgentExit) => void = () => {};
      let socket: FakeWebSocket | null = null;

      const runner = new WorkerClientRunner(
        makePmConfig(repoDir, { once: true, leaseTtlSeconds: 60 }),
        {
          api,
          wsFactory: () => {
            socket = new FakeWebSocket();
            return socket;
          },
          logger,
          spawner: {
            spawnAgent: (opts): SpawnedAgentHandle => ({
              runId: opts.runId,
              pid: 2002,
              workItemId: opts.ticket.workItemId,
              itemKey: opts.ticket.itemKey,
              branch: opts.branch,
              completion: new Promise<SpawnedAgentExit>((resolve) => {
                resolveExit = resolve;
              }),
              terminate,
            }),
          },
        }
      );

      const runPromise = runner.start();
      await flushMicrotasks();
      const activeSocket = socket as unknown as FakeWebSocket;
      activeSocket.emitOpen();
      activeSocket.emitServerMessage({
        kind: "worker_registered",
        projectId: "proj_1",
        clientId: "pm-test",
        actorId: "triage-1",
        serverTime: new Date().toISOString(),
        heartbeatIntervalMs: 30_000,
        heartbeatTimeoutMs: 90_000,
        role: "triage",
        reviewFocus: null,
        readyTickets: [],
        reviewTickets: [],
        backlogTickets: [makeBacklogTicket()],
      });
      await flushMicrotasks(10);

      await vi.advanceTimersByTimeAsync(20_000);
      expect(renewBacklogLease).toHaveBeenCalledTimes(1);
      expect(terminate).not.toHaveBeenCalled();
      expect(
        entries.some((e) => e.level === "warn" && e.event === "triage_lease_renew_failed")
      ).toBe(true);

      // No further renewal attempts after 409.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(renewBacklogLease).toHaveBeenCalledTimes(1);

      resolveExit({ exitCode: 0, signal: null });
      const summary = await runPromise;
      expect(summary).toEqual({ completedCount: 1, failedCount: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("terminates PM agent and marks job failed on 401/403/404 lease loss", async () => {
    vi.useFakeTimers();
    try {
      const repoDir = await mkdtemp(path.join(os.tmpdir(), "pz-pm-renew-401-"));
      tempDirs.push(repoDir);
      const { logger, entries } = createSilentLogger();
      const renewBacklogLease = vi.fn(async () => {
        throw new ProjectzApiError(401, "UNAUTHORIZED", "Token revoked");
      });
      const api = createFakeApi({
        renewBacklogLease,
        releaseBacklogTask: vi.fn(async () => false),
      });
      let resolveExit: (exit: SpawnedAgentExit) => void = () => {};
      const terminate = vi.fn(() => {
        resolveExit({ exitCode: 0, signal: null });
      });
      let socket: FakeWebSocket | null = null;

      const runner = new WorkerClientRunner(
        makePmConfig(repoDir, { once: true, leaseTtlSeconds: 60 }),
        {
          api,
          wsFactory: () => {
            socket = new FakeWebSocket();
            return socket;
          },
          logger,
          spawner: {
            spawnAgent: (opts): SpawnedAgentHandle => ({
              runId: opts.runId,
              pid: 2003,
              workItemId: opts.ticket.workItemId,
              itemKey: opts.ticket.itemKey,
              branch: opts.branch,
              completion: new Promise<SpawnedAgentExit>((resolve) => {
                resolveExit = resolve;
              }),
              terminate,
            }),
          },
        }
      );

      const runPromise = runner.start();
      await flushMicrotasks();
      const activeSocket = socket as unknown as FakeWebSocket;
      activeSocket.emitOpen();
      activeSocket.emitServerMessage({
        kind: "worker_registered",
        projectId: "proj_1",
        clientId: "pm-test",
        actorId: "triage-1",
        serverTime: new Date().toISOString(),
        heartbeatIntervalMs: 30_000,
        heartbeatTimeoutMs: 90_000,
        role: "triage",
        reviewFocus: null,
        readyTickets: [],
        reviewTickets: [],
        backlogTickets: [makeBacklogTicket()],
      });
      await flushMicrotasks(10);

      await vi.advanceTimersByTimeAsync(20_000);
      const summary = await runPromise;

      expect(terminate).toHaveBeenCalledWith("SIGTERM");
      expect(entries.some((e) => e.level === "error" && e.event === "triage_lease_lost")).toBe(true);
      expect(summary).toEqual({ completedCount: 0, failedCount: 1 });
    } finally {
      vi.useRealTimers();
    }
  });
});
