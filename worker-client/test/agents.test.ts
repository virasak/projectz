import { describe, expect, it, vi } from "vitest";
import {
  WorkerAgentRuntimeSchema,
  type WorkerReadyTicket,
  type WorkerServerToClientMessage,
} from "../../src/domain/worker-protocol";
import {
  AGENT_ADAPTERS,
  agyAdapter,
  claudeAdapter,
  codexAdapter,
  customAdapter,
  getCodingAgentAdapter,
  isWorkerAgentRuntime,
  listCodingAgentRuntimes,
  type SpawnCommandContext,
  type UsageEventSink,
  type WorkerApiClientLike,
  type WorkerClientConfig,
  WorkerClientRunner,
  type WorkerLogger,
  type WorkerWebSocketLike,
} from "../src/index";

function createContext(overrides: Partial<SpawnCommandContext> = {}): SpawnCommandContext {
  return {
    prompt: "Implement feature",
    workItemId: "wi_1",
    itemKey: "PROJZ-59",
    projectId: "proj_1",
    projectKey: "PROJZ",
    branch: "feat/projz-59",
    repoDir: "/repo",
    mcpServer: "projectz-builder",
    model: null,
    fencingToken: 42,
    reviewedSha: null,
    baseSha: null,
    frozenDefaultSha: null,
    reviewFocus: null,
    ...overrides,
  };
}

function createFakeSink() {
  const sink: UsageEventSink = {
    captureModel: vi.fn(),
    incrementTurns: vi.fn(),
    applyTurnUsage: vi.fn(() => true),
    applyTurnCost: vi.fn(),
    applyFinalSummary: vi.fn(),
  };
  return sink;
}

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

  send(_data: string): void {}

  close(code = 1000, reason = ""): void {
    this.readyState = 3;
    this.emit("close", { code, reason });
  }

  open(): void {
    this.readyState = 1;
    this.emit("open", {});
    this.emitMessage({
      kind: "worker_registered",
      projectId: "proj_1",
      clientId: "wrk-test",
      actorId: "actor-1",
      serverTime: "2026-12-29T00:00:00.000Z",
      heartbeatIntervalMs: 30_000,
      heartbeatTimeoutMs: 90_000,
      role: "builder",
      reviewFocus: null,
      readyTickets: [SAMPLE_READY_TICKET],
      reviewTickets: [],
      backlogTickets: [],
    });
  }

  emitMessage(message: WorkerServerToClientMessage): void {
    this.emit("message", { data: JSON.stringify(message) });
  }

  private emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

const SAMPLE_READY_TICKET: WorkerReadyTicket = {
  workItemId: "wi_dry",
  itemKey: "PROJZ-59",
  title: "Refactor coding agent adapters",
  type: "chore",
  status: "ready",
  priority: 1,
  lane: null,
  targetRepoId: null,
  labels: [],
};

describe("coding agent adapter registry", () => {
  it("matches WorkerAgentRuntimeSchema.options exhaustively", () => {
    const expected = [...WorkerAgentRuntimeSchema.options].sort();
    expect(Object.keys(AGENT_ADAPTERS).sort()).toEqual(expected);
    expect(listCodingAgentRuntimes().sort()).toEqual(expected);
  });

  it("guards valid runtimes and rejects unknown or prototype keys", () => {
    for (const runtime of WorkerAgentRuntimeSchema.options) {
      expect(isWorkerAgentRuntime(runtime)).toBe(true);
      expect(getCodingAgentAdapter(runtime).id).toBe(runtime);
    }

    for (const invalid of ["unknown", "", "toString", "constructor", "__proto__"]) {
      expect(isWorkerAgentRuntime(invalid)).toBe(false);
      expect(getCodingAgentAdapter(invalid)).toBeNull();
    }
  });
});

describe("agyAdapter", () => {
  it("declares expected metadata", () => {
    expect(agyAdapter.id).toBe("agy");
    expect(agyAdapter.supportsEffort).toBe(true);
    expect(agyAdapter.preservesRoleTokenEnv).toBe(false);
    expect(agyAdapter.dryRunPlaceholderBin).toBeUndefined();
    expect(agyAdapter.validateConfig).toBeUndefined();
  });

  it("builds default, model/effort, and deduplicated output-format commands", () => {
    const context = createContext();
    expect(agyAdapter.buildCommand({ agentArgs: [] }, context)).toEqual({
      bin: "agy",
      args: [
        "-p",
        "Implement feature",
        "--dangerously-skip-permissions",
        "--mode",
        "auto",
        "--output-format",
        "stream-json",
      ],
    });

    expect(
      agyAdapter.buildCommand(
        {
          agentBin: "/opt/agy",
          agentArgs: ["--output-format=json", "--extra"],
          model: "gemini-2.5-pro",
          effort: "high",
        },
        context
      )
    ).toEqual({
      bin: "/opt/agy",
      args: [
        "-p",
        "Implement feature",
        "--dangerously-skip-permissions",
        "--mode",
        "auto",
        "--model",
        "gemini-2.5-pro",
        "--effort",
        "high",
        "--output-format=json",
        "--extra",
      ],
    });
  });

  it("handles terminal, turn, and non-turn usage events via sink", () => {
    const sink = createFakeSink();
    const terminal = agyAdapter.handleUsageEvent(
      { type: "result", model: "agy-m1", result: "Done!" },
      "{}",
      sink
    );
    expect(terminal).toEqual({ logLine: "Done!" });
    expect(sink.captureModel).toHaveBeenCalledWith("agy-m1");
    expect(sink.applyFinalSummary).toHaveBeenCalledTimes(1);

    const turnSink = createFakeSink();
    const turn = agyAdapter.handleUsageEvent(
      {
        type: "step_finish",
        message: { model: "agy-m2", usage: { input_tokens: 10 }, text: "Step ok" },
        cost_usd: 0.25,
      },
      "{}",
      turnSink
    );
    expect(turn).toEqual({ logLine: "Step ok" });
    expect(turnSink.incrementTurns).toHaveBeenCalledTimes(1);
    expect(turnSink.applyTurnUsage).toHaveBeenCalledWith({ input_tokens: 10 });
    expect(turnSink.applyTurnCost).toHaveBeenCalledWith(0.25);

    const infoSink = createFakeSink();
    const info = agyAdapter.handleUsageEvent(
      { type: "delta", delta: "hi", costUsd: 0.1 },
      "{}",
      infoSink
    );
    expect(info).toEqual({ logLine: "hi" });
    expect(infoSink.incrementTurns).not.toHaveBeenCalled();
    expect(infoSink.applyTurnCost).toHaveBeenCalledWith(0.1);
  });
});

describe("claudeAdapter", () => {
  it("declares expected metadata", () => {
    expect(claudeAdapter.id).toBe("claude");
    expect(claudeAdapter.supportsEffort).toBe(false);
    expect(claudeAdapter.preservesRoleTokenEnv).toBe(false);
    expect(claudeAdapter.dryRunPlaceholderBin).toBeUndefined();
    expect(claudeAdapter.validateConfig).toBeUndefined();
  });

  it("builds default and deduplicated commands", () => {
    const context = createContext();
    expect(claudeAdapter.buildCommand({ agentArgs: [] }, context)).toEqual({
      bin: "claude",
      args: [
        "-p",
        "Implement feature",
        "--dangerously-skip-permissions",
        "--output-format",
        "stream-json",
        "--verbose",
      ],
    });

    expect(
      claudeAdapter.buildCommand(
        {
          agentBin: "claude-custom",
          agentArgs: ["--output-format", "text", "--verbose"],
          model: "claude-sonnet-4",
          effort: "high",
        },
        context
      )
    ).toEqual({
      bin: "claude-custom",
      args: [
        "-p",
        "Implement feature",
        "--dangerously-skip-permissions",
        "--model",
        "claude-sonnet-4",
        "--output-format",
        "text",
        "--verbose",
      ],
    });
  });

  it("handles system, assistant, and result events via sink", () => {
    const initSink = createFakeSink();
    expect(
      claudeAdapter.handleUsageEvent(
        { type: "system", subtype: "init", model: "claude-init" },
        "{}",
        initSink
      )
    ).toEqual({ logLine: null });
    expect(initSink.captureModel).toHaveBeenCalledWith("claude-init");

    const assistantSink = createFakeSink();
    expect(
      claudeAdapter.handleUsageEvent(
        {
          type: "assistant",
          message: {
            model: "claude-msg",
            usage: { output_tokens: 5 },
            content: [{ type: "text", text: "Working" }],
          },
        },
        "{}",
        assistantSink
      )
    ).toEqual({ logLine: "Working" });
    expect(assistantSink.incrementTurns).toHaveBeenCalledTimes(1);
    expect(assistantSink.applyTurnUsage).toHaveBeenCalledWith({ output_tokens: 5 });

    const resultSink = createFakeSink();
    expect(
      claudeAdapter.handleUsageEvent({ type: "result", result: "Finished" }, "{}", resultSink)
    ).toEqual({ logLine: "Finished" });
    expect(resultSink.applyFinalSummary).toHaveBeenCalledTimes(1);
  });
});

describe("codexAdapter", () => {
  it("declares expected metadata", () => {
    expect(codexAdapter.id).toBe("codex");
    expect(codexAdapter.supportsEffort).toBe(false);
    expect(codexAdapter.preservesRoleTokenEnv).toBe(true);
    expect(codexAdapter.dryRunPlaceholderBin).toBeUndefined();
    expect(codexAdapter.validateConfig).toBeUndefined();
  });

  it("builds default commands and respects override flags", () => {
    const context = createContext();
    expect(codexAdapter.buildCommand({ agentArgs: [] }, context)).toEqual({
      bin: "codex",
      args: ["exec", "Implement feature", "--full-auto", "--json"],
    });

    expect(
      codexAdapter.buildCommand(
        {
          agentBin: "/usr/local/bin/codex",
          agentArgs: ["-s", "workspace-write", "--json"],
          model: "o3",
        },
        context
      )
    ).toEqual({
      bin: "/usr/local/bin/codex",
      args: ["exec", "Implement feature", "-m", "o3", "-s", "workspace-write", "--json"],
    });
  });

  it("handles thread.started, turn.completed, item.completed, and error events via sink", () => {
    const turnSink = createFakeSink();
    expect(
      codexAdapter.handleUsageEvent(
        { type: "turn.completed", model: "codex-1", usage: { input_tokens: 7 }, cost_usd: 0.05 },
        "{}",
        turnSink
      )
    ).toEqual({ logLine: null });
    expect(turnSink.captureModel).toHaveBeenCalledWith("codex-1");
    expect(turnSink.incrementTurns).toHaveBeenCalledTimes(1);
    expect(turnSink.applyTurnUsage).toHaveBeenCalledWith({ input_tokens: 7 });
    expect(turnSink.applyTurnCost).toHaveBeenCalledWith(0.05);

    const itemSink = createFakeSink();
    expect(
      codexAdapter.handleUsageEvent(
        { type: "item.completed", item: { command: "npm test" } },
        "{}",
        itemSink
      )
    ).toEqual({ logLine: "npm test" });

    const errorSink = createFakeSink();
    expect(codexAdapter.handleUsageEvent({ error: { message: "boom" } }, "{}", errorSink)).toEqual({
      logLine: "boom",
    });
  });
});

describe("customAdapter", () => {
  it("declares expected metadata and validates customCmd", () => {
    expect(customAdapter.id).toBe("custom");
    expect(customAdapter.supportsEffort).toBe(false);
    expect(customAdapter.preservesRoleTokenEnv).toBe(false);
    expect(customAdapter.dryRunPlaceholderBin).toBe("<custom-cmd-not-set>");
    expect(customAdapter.validateConfig?.({})).toBe(
      "--custom-cmd is required when --runtime is 'custom'"
    );
    expect(customAdapter.validateConfig?.({ customCmd: "my-agent {prompt}" })).toBeNull();
  });

  it("substitutes placeholders and throws when customCmd is missing", () => {
    const context = createContext({ model: null });
    expect(() => customAdapter.buildCommand({ agentArgs: [] }, context)).toThrow(
      "customCmd is required when runtime is 'custom'"
    );

    expect(
      customAdapter.buildCommand(
        {
          customCmd: 'my-agent --key {itemKey} --model {model} "{prompt}" --token {fencingToken}',
          model: "custom-m1",
          agentArgs: ["--tail"],
        },
        context
      )
    ).toEqual({
      bin: "my-agent",
      args: [
        "--key",
        "PROJZ-59",
        "--model",
        "custom-m1",
        "Implement feature",
        "--token",
        "42",
        "--tail",
      ],
    });
  });

  it("reports summary events and passes through plain JSON lines", () => {
    const usageRaw = JSON.stringify({ usage: { input_tokens: 3 }, text: "ok" });
    const usageSink = createFakeSink();
    expect(
      customAdapter.handleUsageEvent(
        { usage: { input_tokens: 3 }, text: "ok" },
        usageRaw,
        usageSink
      )
    ).toEqual({ logLine: "ok" });
    expect(usageSink.applyFinalSummary).toHaveBeenCalledTimes(1);

    const plainRaw = JSON.stringify({ model: "m-custom", hello: "world" });
    const plainSink = createFakeSink();
    expect(
      customAdapter.handleUsageEvent({ model: "m-custom", hello: "world" }, plainRaw, plainSink)
    ).toEqual({ logLine: plainRaw });
    expect(plainSink.applyFinalSummary).not.toHaveBeenCalled();
    expect(plainSink.captureModel).toHaveBeenCalledWith("m-custom");
  });
});

describe("WorkerClientRunner dry-run preview with adapter placeholder", () => {
  it("uses dryRunPlaceholderBin when custom runtime lacks customCmd", async () => {
    const events: Array<{ event: string; fields?: Record<string, unknown> }> = [];
    const logger: WorkerLogger = {
      info(event, fields) {
        events.push({ event, fields });
      },
      warn(event, fields) {
        events.push({ event, fields });
      },
      error(event, fields) {
        events.push({ event, fields });
      },
    };

    const api: WorkerApiClientLike = {
      resolveProject: async () => ({ id: "proj_1", key: "PROJZ", name: "ProjectZ" }),
      listReadyTasks: async () => [SAMPLE_READY_TICKET],
      claimTask: async () => {
        throw new Error("claimTask should not be called in dryRun");
      },
      renewLease: async () => {
        throw new Error("renewLease should not be called in dryRun");
      },
    };

    const config: WorkerClientConfig = {
      url: "https://example.test",
      project: "PROJZ",
      clientId: "wrk-test",
      name: "test-worker",
      hostname: "localhost",
      role: "builder",
      reviewFocus: "code",
      isAdvisory: false,
      runtime: "custom",
      agentArgs: [],
      skill: "projectz-worker",
      skillPath: undefined,
      mcpServer: "projectz-builder",
      repoDir: "/repo",
      maxConcurrency: 1,
      claimMode: "client",
      leaseTtlSeconds: 900,
      pollFallbackMs: 0,
      once: true,
      dryRun: true,
      help: false,
    };

    const runner = new WorkerClientRunner(config, {
      api,
      logger,
      wsFactory: () => {
        const ws = new FakeWebSocket();
        queueMicrotask(() => ws.open());
        return ws;
      },
    });

    const summary = await runner.start();
    expect(summary).toEqual({ completedCount: 1, failedCount: 0 });
    const dryRunEvent = events.find((entry) => entry.event === "worker_dry_run_ticket");
    expect(dryRunEvent?.fields?.commandBin).toBe("<custom-cmd-not-set>");
    expect(dryRunEvent?.fields?.commandArgsCount).toBe(0);
  });
});
