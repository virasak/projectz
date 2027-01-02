import { describe, expect, it, vi } from "vitest";
import {
  WorkerAgentRuntimeSchema,
  type WorkerReadyTicket,
  type WorkerServerToClientMessage,
} from "../../src/domain/worker-protocol";
import { extractFlagValue, resolveEffectiveModelAndEffort } from "../src/agents/helpers";
import {
  ACP_PROTOCOL_VERSION,
  AGENT_ADAPTERS,
  acpAdapter,
  agyAdapter,
  buildAcpMcpServers,
  claudeAdapter,
  codexAdapter,
  createUsageStreamParser,
  customAdapter,
  getCodingAgentAdapter,
  grokAdapter,
  isWorkerAgentRuntime,
  listCodingAgentRuntimes,
  mapAcpStopReasonToExitCode,
  selectPermissionOptionId,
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
    captureEffort: vi.fn(),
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

  it("handles real event-keyed init frames and suppresses metadata", () => {
    const envelopeModelSink = createFakeSink();
    expect(
      agyAdapter.handleUsageEvent(
        {
          event: "init",
          conversation_id: "754c30f2-ce96-46aa-bc33-ff4ef51bf32f",
          model: "gemini-env-model",
          init: {
            cwd: "/home/virasak/.gemini/antigravity/worktrees/projectz/projz-61",
            tools: ["run_command"],
            permission_mode: "always-proceed",
          },
        },
        "{}",
        envelopeModelSink
      )
    ).toEqual({ logLine: null });
    expect(envelopeModelSink.captureModel).toHaveBeenCalledWith("gemini-env-model");
    expect(envelopeModelSink.incrementTurns).not.toHaveBeenCalled();
    expect(envelopeModelSink.applyTurnUsage).not.toHaveBeenCalled();

    const nestedModelSink = createFakeSink();
    expect(
      agyAdapter.handleUsageEvent(
        {
          event: "init",
          conversation_id: "754c30f2-ce96-46aa-bc33-ff4ef51bf32f",
          init: {
            model: "gemini-nested-model",
            cwd: "/repo",
          },
        },
        "{}",
        nestedModelSink
      )
    ).toEqual({ logLine: null });
    expect(nestedModelSink.captureModel).toHaveBeenCalledWith("gemini-nested-model");
  });

  it("handles real event-keyed step_update frames for text deltas, tool steps, and DONE usage", () => {
    const activeTextSink = createFakeSink();
    expect(
      agyAdapter.handleUsageEvent(
        {
          event: "step_update",
          step_update: {
            conversation_id: "754c30f2-ce96-46aa-bc33-ff4ef51bf32f",
            step_index: 1,
            state: "ACTIVE",
            step_type: "agent_response",
            text_delta: "ok",
          },
        },
        "{}",
        activeTextSink
      )
    ).toEqual({ logLine: "ok" });
    expect(activeTextSink.incrementTurns).not.toHaveBeenCalled();
    expect(activeTextSink.applyTurnUsage).not.toHaveBeenCalled();

    for (const toolFrame of [
      {
        event: "step_update",
        step_update: {
          conversation_id: "754c30f2-ce96-46aa-bc33-ff4ef51bf32f",
          step_index: 2,
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "run_command",
          tool_info: { name: "run_command", parameters: { CommandLine: "echo hello" } },
        },
      },
      {
        event: "step_update",
        step_update: {
          conversation_id: "754c30f2-ce96-46aa-bc33-ff4ef51bf32f",
          step_index: 2,
          state: "DONE",
          step_type: "tool",
          tool_name: "run_command",
          duration_seconds: 0.038430711,
          tool_info: {
            name: "run_command",
            parameters: { CommandLine: "echo hello" },
            output: "Command exited with code 0.\n\nCommand output:\nhello\r\n",
          },
        },
      },
    ]) {
      const toolSink = createFakeSink();
      expect(agyAdapter.handleUsageEvent(toolFrame, "{}", toolSink)).toEqual({ logLine: null });
      expect(toolSink.incrementTurns).not.toHaveBeenCalled();
      expect(toolSink.applyTurnUsage).not.toHaveBeenCalled();
    }

    const doneUsage = {
      input_tokens: 21769,
      output_tokens: 22,
      thinking_tokens: 20,
      cache_read_tokens: 0,
      total_tokens: 21791,
    };
    const nestedCostSink = createFakeSink();
    expect(
      agyAdapter.handleUsageEvent(
        {
          event: "step_update",
          cost_usd: 0.99,
          step_update: {
            conversation_id: "754c30f2-ce96-46aa-bc33-ff4ef51bf32f",
            step_index: 1,
            state: "DONE",
            step_type: "agent_response",
            text_delta: "\n",
            duration_seconds: 1.751231881,
            cost_usd: 0.12,
            usage: doneUsage,
          },
        },
        "{}",
        nestedCostSink
      )
    ).toEqual({ logLine: null });
    expect(nestedCostSink.incrementTurns).toHaveBeenCalledTimes(1);
    expect(nestedCostSink.applyTurnUsage).toHaveBeenCalledWith(doneUsage);
    expect(nestedCostSink.applyTurnCost).toHaveBeenCalledWith(0.12);

    const envelopeCostSink = createFakeSink();
    expect(
      agyAdapter.handleUsageEvent(
        {
          event: "step_update",
          totalCostUsd: 0.34,
          step_update: {
            conversation_id: "754c30f2-ce96-46aa-bc33-ff4ef51bf32f",
            step_index: 3,
            state: "DONE",
            step_type: "agent_response",
            text_delta: "done\n",
            usage: doneUsage,
          },
        },
        "{}",
        envelopeCostSink
      )
    ).toEqual({ logLine: "done" });
    expect(envelopeCostSink.incrementTurns).toHaveBeenCalledTimes(1);
    expect(envelopeCostSink.applyTurnUsage).toHaveBeenCalledWith(doneUsage);
    expect(envelopeCostSink.applyTurnCost).toHaveBeenCalledWith(0.34);
  });

  it("handles real event-keyed result frames with merged payload, model, cost, and error fallback", () => {
    const successSink = createFakeSink();
    const usage = {
      input_tokens: 21769,
      output_tokens: 22,
      thinking_tokens: 20,
      cache_read_tokens: 0,
      total_tokens: 21791,
    };
    expect(
      agyAdapter.handleUsageEvent(
        {
          event: "result",
          model: "agy-envelope-model",
          costUsd: 0.5,
          num_turns: 9,
          result: {
            conversation_id: "754c30f2-ce96-46aa-bc33-ff4ef51bf32f",
            status: "SUCCESS",
            response: "ok\n",
            duration_seconds: 1.850663752,
            num_turns: 1,
            usage,
          },
        },
        "{}",
        successSink
      )
    ).toEqual({ logLine: "ok" });
    expect(successSink.captureModel).toHaveBeenCalledWith("agy-envelope-model");
    expect(successSink.applyFinalSummary).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "SUCCESS",
        response: "ok\n",
        num_turns: 1,
        usage,
        costUsd: 0.5,
      })
    );

    const payloadCostSink = createFakeSink();
    expect(
      agyAdapter.handleUsageEvent(
        {
          event: "result",
          costUsd: 0.5,
          result: {
            status: "SUCCESS",
            response: "done\n",
            num_turns: 2,
            total_cost_usd: 0.75,
            usage,
          },
        },
        "{}",
        payloadCostSink
      )
    ).toEqual({ logLine: "done" });
    expect(payloadCostSink.applyFinalSummary).toHaveBeenCalledWith(
      expect.objectContaining({
        num_turns: 2,
        total_cost_usd: 0.75,
      })
    );

    const errorSink = createFakeSink();
    expect(
      agyAdapter.handleUsageEvent(
        {
          event: "result",
          result: {
            conversation_id: "",
            status: "ERROR",
            response: "",
            error: "invalid model selection",
            duration_seconds: 0,
            num_turns: 0,
            usage: {
              input_tokens: 0,
              output_tokens: 0,
              thinking_tokens: 0,
              cache_read_tokens: 0,
              total_tokens: 0,
            },
            finished_reason: "error",
          },
        },
        "{}",
        errorSink
      )
    ).toEqual({ logLine: "invalid model selection" });
    expect(errorSink.applyFinalSummary).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "ERROR",
        error: "invalid model selection",
        num_turns: 0,
      })
    );
  });

  it("does not increment turns on agy DONE step_update with empty usage object", () => {
    const emptyUsageSink: UsageEventSink = {
      captureModel: vi.fn(),
      captureEffort: vi.fn(),
      incrementTurns: vi.fn(),
      applyTurnUsage: vi.fn(() => false),
      applyTurnCost: vi.fn(),
      applyFinalSummary: vi.fn(),
    };
    expect(
      agyAdapter.handleUsageEvent(
        {
          event: "step_update",
          step_update: {
            step_index: 1,
            state: "DONE",
            step_type: "agent_response",
            effort: "high",
            usage: {},
          },
        },
        "{}",
        emptyUsageSink
      )
    ).toEqual({ logLine: null });
    expect(emptyUsageSink.captureEffort).toHaveBeenCalledWith("high");
    expect(emptyUsageSink.applyTurnUsage).toHaveBeenCalledWith({});
    expect(emptyUsageSink.incrementTurns).not.toHaveBeenCalled();
  });

  it("ignores unknown event-keyed frames even if they carry a synthetic type field", () => {
    const sink = createFakeSink();
    expect(
      agyAdapter.handleUsageEvent(
        {
          event: "future_unknown_event",
          type: "step_finish",
          text: "should not leak",
          usage: { input_tokens: 50, output_tokens: 10 },
          cost_usd: 0.42,
        },
        "{}",
        sink
      )
    ).toEqual({ logLine: null });
    expect(sink.incrementTurns).not.toHaveBeenCalled();
    expect(sink.applyTurnUsage).not.toHaveBeenCalled();
    expect(sink.applyTurnCost).not.toHaveBeenCalled();
    expect(sink.applyFinalSummary).not.toHaveBeenCalled();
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

describe("grokAdapter", () => {
  it("declares expected metadata", () => {
    expect(grokAdapter.id).toBe("grok");
    expect(grokAdapter.supportsEffort).toBe(true);
    expect(grokAdapter.preservesRoleTokenEnv).toBe(false);
    expect(grokAdapter.dryRunPlaceholderBin).toBeUndefined();
    expect(grokAdapter.validateConfig).toBeUndefined();
  });

  it("builds default, model/reasoning-effort, and deduplicated flag commands", () => {
    const context = createContext();
    expect(grokAdapter.buildCommand({ agentArgs: [] }, context)).toEqual({
      bin: "grok",
      args: ["-p", "Implement feature", "--always-approve", "--output-format", "stream-json"],
    });

    expect(
      grokAdapter.buildCommand(
        {
          agentBin: "/opt/grok",
          agentArgs: ["--extra"],
          model: "grok-4",
          effort: "high",
        },
        context
      )
    ).toEqual({
      bin: "/opt/grok",
      args: [
        "-p",
        "Implement feature",
        "--always-approve",
        "--output-format",
        "stream-json",
        "--model",
        "grok-4",
        "--reasoning-effort",
        "high",
        "--extra",
      ],
    });

    expect(
      grokAdapter.buildCommand(
        {
          agentArgs: ["--always-approve", "--output-format=json", "--reasoning-effort=low"],
          model: "grok-4",
          effort: "high",
        },
        context
      )
    ).toEqual({
      bin: "grok",
      args: [
        "-p",
        "Implement feature",
        "--model",
        "grok-4",
        "--always-approve",
        "--output-format=json",
        "--reasoning-effort=low",
      ],
    });

    expect(
      grokAdapter.buildCommand(
        {
          agentArgs: ["--permission-mode", "plan", "--effort", "medium"],
          effort: "high",
        },
        context
      )
    ).toEqual({
      bin: "grok",
      args: [
        "-p",
        "Implement feature",
        "--output-format",
        "stream-json",
        "--permission-mode",
        "plan",
        "--effort",
        "medium",
      ],
    });
  });

  it("handles system, user, thinking, assistant, tool_call, retry, result, and unknown events", () => {
    const initSink = createFakeSink();
    expect(
      grokAdapter.handleUsageEvent(
        { type: "system", subtype: "init", model: "grok-init" },
        "{}",
        initSink
      )
    ).toEqual({ logLine: null });
    expect(initSink.captureModel).toHaveBeenCalledWith("grok-init");

    const nonInitSystemSink = createFakeSink();
    expect(
      grokAdapter.handleUsageEvent(
        { type: "system", subtype: "status", model: "grok-ignored" },
        "{}",
        nonInitSystemSink
      )
    ).toEqual({ logLine: null });
    expect(nonInitSystemSink.captureModel).not.toHaveBeenCalled();

    for (const type of ["user", "thinking", "tool_call"]) {
      const silentSink = createFakeSink();
      expect(grokAdapter.handleUsageEvent({ type, text: "hidden" }, "{}", silentSink)).toEqual({
        logLine: null,
      });
      expect(silentSink.incrementTurns).not.toHaveBeenCalled();
      expect(silentSink.applyTurnUsage).not.toHaveBeenCalled();
    }

    const assistantSink = createFakeSink();
    expect(
      grokAdapter.handleUsageEvent(
        {
          type: "assistant",
          model: "grok-envelope",
          message: {
            model: "grok-msg",
            usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 30 },
            content: [{ type: "text", text: "Hello from grok" }],
          },
        },
        "{}",
        assistantSink
      )
    ).toEqual({ logLine: "Hello from grok" });
    expect(assistantSink.captureModel).toHaveBeenCalledWith("grok-envelope");
    expect(assistantSink.captureModel).toHaveBeenCalledWith("grok-msg");
    expect(assistantSink.incrementTurns).toHaveBeenCalledTimes(1);
    expect(assistantSink.applyTurnUsage).toHaveBeenCalledWith({
      inputTokens: 10,
      outputTokens: 2,
      cacheReadTokens: 30,
    });

    const assistantNoMessageSink = createFakeSink();
    expect(
      grokAdapter.handleUsageEvent({ type: "assistant", model: "grok-bare" }, "{}", assistantNoMessageSink)
    ).toEqual({ logLine: null });
    expect(assistantNoMessageSink.incrementTurns).toHaveBeenCalledTimes(1);
    expect(assistantNoMessageSink.applyTurnUsage).not.toHaveBeenCalled();

    const retryErrorSink = createFakeSink();
    expect(
      grokAdapter.handleUsageEvent(
        { type: "retry", error: { message: "rate limited" }, message: "fallback" },
        "{}",
        retryErrorSink
      )
    ).toEqual({ logLine: "rate limited" });
    expect(
      grokAdapter.handleUsageEvent({ type: "retry", message: "retrying soon" }, "{}", retryErrorSink)
    ).toEqual({ logLine: "retrying soon" });
    expect(grokAdapter.handleUsageEvent({ type: "retry" }, "{}", retryErrorSink)).toEqual({
      logLine: null,
    });

    const resultSink = createFakeSink();
    expect(
      grokAdapter.handleUsageEvent({ type: "result", result: "All done" }, "{}", resultSink)
    ).toEqual({ logLine: "All done" });
    expect(resultSink.applyFinalSummary).toHaveBeenCalledTimes(1);
    expect(
      grokAdapter.handleUsageEvent({ type: "result", error: { message: "boom" } }, "{}", resultSink)
    ).toEqual({ logLine: "boom" });
    expect(
      grokAdapter.handleUsageEvent({ type: "result", text: "summary text" }, "{}", resultSink)
    ).toEqual({ logLine: "summary text" });

    const unknownSink = createFakeSink();
    expect(
      grokAdapter.handleUsageEvent({ type: "future_event", model: "grok-next" }, "{}", unknownSink)
    ).toEqual({ logLine: null });
    expect(unknownSink.captureModel).toHaveBeenCalledWith("grok-next");
    expect(unknownSink.incrementTurns).not.toHaveBeenCalled();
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

  it("accumulates non-terminal usage events, handles terminal summaries, and passes through plain JSON lines", () => {
    const usageRaw = JSON.stringify({
      usage: { input_tokens: 3 },
      cost_usd: 0.02,
      text: "ok",
    });
    const usageSink = createFakeSink();
    expect(
      customAdapter.handleUsageEvent(
        { usage: { input_tokens: 3 }, cost_usd: 0.02, text: "ok" },
        usageRaw,
        usageSink
      )
    ).toEqual({ logLine: "ok" });
    expect(usageSink.applyTurnUsage).toHaveBeenCalledWith({ input_tokens: 3 });
    expect(usageSink.applyTurnCost).toHaveBeenCalledWith(0.02);
    expect(usageSink.incrementTurns).toHaveBeenCalledWith();
    expect(usageSink.applyFinalSummary).not.toHaveBeenCalled();

    const resultRaw = JSON.stringify({
      type: "result",
      num_turns: 2,
      usage: { input_tokens: 10 },
      result: "done",
    });
    const resultSink = createFakeSink();
    expect(
      customAdapter.handleUsageEvent(
        { type: "result", num_turns: 2, usage: { input_tokens: 10 }, result: "done" },
        resultRaw,
        resultSink
      )
    ).toEqual({ logLine: "done" });
    expect(resultSink.applyFinalSummary).toHaveBeenCalledTimes(1);

    const plainRaw = JSON.stringify({
      model: "m-custom",
      reasoning_effort: "medium",
      hello: "world",
    });
    const plainSink = createFakeSink();
    expect(
      customAdapter.handleUsageEvent(
        { model: "m-custom", reasoning_effort: "medium", hello: "world" },
        plainRaw,
        plainSink
      )
    ).toEqual({ logLine: plainRaw });
    expect(plainSink.applyFinalSummary).not.toHaveBeenCalled();
    expect(plainSink.captureModel).toHaveBeenCalledWith("m-custom");
    expect(plainSink.captureEffort).toHaveBeenCalledWith("medium");
  });
});

describe("extractFlagValue and resolveEffectiveModelAndEffort", () => {
  it("supports --flag value, --flag=value, -m, repeated last-wins, and ignores trailing/empty flags", () => {
    expect(extractFlagValue(["--model", "first", "--model=second"], ["--model", "-m"])).toBe(
      "second"
    );
    expect(extractFlagValue(["-m", "short-model"], ["--model", "-m"])).toBe("short-model");
    expect(extractFlagValue(["--model=first", "-m", "   "], ["--model", "-m"])).toBe("first");
    expect(extractFlagValue(["--model"], ["--model", "-m"])).toBeNull();
    expect(extractFlagValue(["--model", ""], ["--model", "-m"])).toBeNull();
    expect(
      extractFlagValue(
        ["--effort", "low", "--reasoning-effort=high", "--effort"],
        ["--effort", "--reasoning-effort"]
      )
    ).toBe("high");
    expect(extractFlagValue(["--unrelated", "value"], ["--model"])).toBeNull();
  });

  it("resolves effective model and effort truthfully across all 5 runtimes", () => {
    // supportsEffort === true runtimes keep config.effort
    expect(
      resolveEffectiveModelAndEffort(
        { model: "gemini-3", effort: "high", agentArgs: [] },
        agyAdapter
      )
    ).toEqual({ model: "gemini-3", effort: "high" });
    expect(
      resolveEffectiveModelAndEffort(
        { model: "grok-4", effort: "medium", agentArgs: [] },
        grokAdapter
      )
    ).toEqual({ model: "grok-4", effort: "medium" });

    // supportsEffort === false runtimes drop ignored config.effort
    for (const adapter of [claudeAdapter, codexAdapter, customAdapter]) {
      expect(
        resolveEffectiveModelAndEffort(
          { model: "cfg-model", effort: "high", agentArgs: [] },
          adapter
        )
      ).toEqual({ model: "cfg-model", effort: null });

      // explicit agentArgs override IS attributed
      expect(
        resolveEffectiveModelAndEffort(
          {
            model: "cfg-model",
            effort: "low",
            agentArgs: ["--model=arg-model", "--reasoning-effort", "xhigh"],
          },
          adapter
        )
      ).toEqual({ model: "arg-model", effort: "xhigh" });
    }
  });
});

describe("acpAdapter", () => {
  it("is registered in schema, registry, and runtime guards", () => {
    expect(WorkerAgentRuntimeSchema.parse("acp")).toBe("acp");
    expect(isWorkerAgentRuntime("acp")).toBe(true);
    expect(listCodingAgentRuntimes()).toContain("acp");
    expect(AGENT_ADAPTERS.acp).toBe(acpAdapter);
    expect(acpAdapter.id).toBe("acp");
    expect(acpAdapter.supportsEffort).toBe(false);
    expect(acpAdapter.preservesRoleTokenEnv).toBe(false);
    expect(typeof acpAdapter.spawnProcess).toBe("function");
    expect(ACP_PROTOCOL_VERSION).toBe(1);
  });

  it("builds command from agentBin and agentArgs", () => {
    const context = createContext();
    // Default bin is opencode and the "acp" subcommand is prepended when missing.
    expect(acpAdapter.buildCommand({ agentArgs: [] }, context)).toEqual({
      bin: "opencode",
      args: ["acp"],
    });
    expect(acpAdapter.buildCommand({ agentArgs: ["--stdio"] }, context)).toEqual({
      bin: "opencode",
      args: ["acp", "--stdio"],
    });
    // Does not duplicate "acp" when already supplied.
    expect(
      acpAdapter.buildCommand({ agentBin: "opencode", agentArgs: ["acp", "--foo"] }, context)
    ).toEqual({
      bin: "opencode",
      args: ["acp", "--foo"],
    });
    expect(
      acpAdapter.buildCommand({ agentBin: "/usr/local/bin/opencode", agentArgs: [] }, context)
    ).toEqual({
      bin: "/usr/local/bin/opencode",
      args: ["acp"],
    });
    // Non-opencode bins are passed through unchanged (they speak ACP directly).
    expect(
      acpAdapter.buildCommand({ agentBin: "/usr/local/bin/my-acp", agentArgs: ["--fast"] }, context)
    ).toEqual({
      bin: "/usr/local/bin/my-acp",
      args: ["--fast"],
    });
  });

  it("selects permission options preferring allow_always, then allow_once, then allow*", () => {
    expect(
      selectPermissionOptionId([
        { optionId: "deny", kind: "reject_once" },
        { optionId: "once", kind: "allow_once" },
        { optionId: "always", kind: "allow_always" },
      ])
    ).toBe("always");
    expect(
      selectPermissionOptionId([
        { optionId: "other-allow", kind: "allow_custom" },
        { optionId: "once", kind: "allow_once" },
      ])
    ).toBe("once");
    expect(selectPermissionOptionId([{ optionId: "other-allow", kind: "allow_custom" }])).toBe(
      "other-allow"
    );
    expect(selectPermissionOptionId([{ optionId: "deny", kind: "reject_always" }])).toBeNull();
    expect(selectPermissionOptionId(null)).toBeNull();
  });

  it("maps ACP stopReason to exit code", () => {
    expect(mapAcpStopReasonToExitCode("end_turn")).toBe(0);
    expect(mapAcpStopReasonToExitCode("refusal")).toBe(1);
    expect(mapAcpStopReasonToExitCode("max_tokens")).toBe(1);
    expect(mapAcpStopReasonToExitCode("cancelled")).toBe(1);
  });

  it("builds HTTP MCP servers only when supported and configured", () => {
    expect(
      buildAcpMcpServers(
        {
          mcpServer: "projectz-builder",
          mcpUrl: "https://example.test/mcp",
          authToken: "tok_123",
          devActorId: "dev-1",
        },
        false
      )
    ).toEqual([]);
    expect(
      buildAcpMcpServers(
        {
          mcpServer: "",
          mcpUrl: "https://example.test/mcp",
        },
        true
      )
    ).toEqual([]);
    expect(
      buildAcpMcpServers(
        {
          mcpServer: "projectz-builder",
          mcpUrl: "https://example.test/mcp",
          authToken: "tok_123",
          devActorId: "dev-1",
        },
        true
      )
    ).toEqual([
      {
        type: "http",
        name: "projectz-builder",
        url: "https://example.test/mcp",
        headers: [
          { name: "Authorization", value: "Bearer tok_123" },
          { name: "x-dev-actor-id", value: "dev-1" },
        ],
      },
    ]);
  });

  it("handles ACP session/update notifications and prompt usage payloads", () => {
    const chunkSink = createFakeSink();
    expect(
      acpAdapter.handleUsageEvent(
        {
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Hello from ACP" },
            },
          },
        },
        "{}",
        chunkSink
      )
    ).toEqual({ logLine: "Hello from ACP" });

    const toolSink = createFakeSink();
    expect(
      acpAdapter.handleUsageEvent(
        {
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            update: {
              sessionUpdate: "tool_call",
              title: "Read package.json",
              status: "in_progress",
            },
          },
        },
        "{}",
        toolSink
      )
    ).toEqual({ logLine: "[tool:in_progress] Read package.json" });

    const usageSink = createFakeSink();
    expect(
      acpAdapter.handleUsageEvent(
        {
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            update: {
              sessionUpdate: "usage_update",
              usage: { input_tokens: 100, output_tokens: 40 },
              cost: { amount: 0.025, currency: "USD" },
            },
          },
        },
        "{}",
        usageSink
      )
    ).toEqual({ logLine: null });
    expect(usageSink.applyTurnUsage).toHaveBeenCalledWith({ input_tokens: 100, output_tokens: 40 });
    expect(usageSink.applyTurnCost).toHaveBeenCalledWith(0.025);

    const promptEvent = {
      stopReason: "end_turn",
      usage: { inputTokens: 12, outputTokens: 8, cacheReadTokens: 4 },
    };
    const promptSink = createFakeSink();
    expect(acpAdapter.handleUsageEvent(promptEvent, "{}", promptSink)).toEqual({ logLine: null });
    expect(promptSink.applyFinalSummary).toHaveBeenCalledWith(promptEvent);
    expect(promptSink.applyTurnUsage).not.toHaveBeenCalled();
    expect(promptSink.applyTurnCost).not.toHaveBeenCalled();
    expect(promptSink.incrementTurns).toHaveBeenCalledWith(1);
  });

  it("normalizes ACP promptResult cost.amount without mutating input or overriding readCostUsd fields", () => {
    const costOnlyEvent: Record<string, unknown> = {
      stopReason: "end_turn",
      usage: { inputTokens: 10, outputTokens: 5 },
      cost: { amount: 0.04, currency: "USD" },
    };
    const costOnlySink = createFakeSink();
    acpAdapter.handleUsageEvent(costOnlyEvent, "{}", costOnlySink);
    expect(costOnlySink.applyFinalSummary).toHaveBeenCalledWith({
      ...costOnlyEvent,
      total_cost_usd: 0.04,
    });
    expect("total_cost_usd" in costOnlyEvent).toBe(false);
    expect(costOnlySink.applyTurnUsage).not.toHaveBeenCalled();
    expect(costOnlySink.applyTurnCost).not.toHaveBeenCalled();
    expect(costOnlySink.incrementTurns).toHaveBeenCalledWith(1);

    const existingTotalCostEvent: Record<string, unknown> = {
      stopReason: "end_turn",
      total_cost_usd: 0.09,
      cost: { amount: 0.04, currency: "USD" },
    };
    const existingTotalCostSink = createFakeSink();
    acpAdapter.handleUsageEvent(existingTotalCostEvent, "{}", existingTotalCostSink);
    expect(existingTotalCostSink.applyFinalSummary).toHaveBeenCalledWith(existingTotalCostEvent);
    expect(existingTotalCostEvent.total_cost_usd).toBe(0.09);

    const existingCostUsdEvent: Record<string, unknown> = {
      stopReason: "end_turn",
      costUsd: 0.07,
      cost: { amount: 0.04, currency: "USD" },
    };
    const existingCostUsdSink = createFakeSink();
    acpAdapter.handleUsageEvent(existingCostUsdEvent, "{}", existingCostUsdSink);
    expect(existingCostUsdSink.applyFinalSummary).toHaveBeenCalledWith(existingCostUsdEvent);
    expect("total_cost_usd" in existingCostUsdEvent).toBe(false);

    const zeroCostEvent: Record<string, unknown> = {
      stopReason: "end_turn",
      cost: { amount: 0, currency: "USD" },
    };
    const zeroCostSink = createFakeSink();
    acpAdapter.handleUsageEvent(zeroCostEvent, "{}", zeroCostSink);
    expect(zeroCostSink.applyFinalSummary).toHaveBeenCalledWith({
      ...zeroCostEvent,
      total_cost_usd: 0,
    });
    expect("total_cost_usd" in zeroCostEvent).toBe(false);

    const emptyUsageEvent: Record<string, unknown> = { usage: {} };
    const emptyUsageSink = createFakeSink();
    acpAdapter.handleUsageEvent(emptyUsageEvent, "{}", emptyUsageSink);
    expect(emptyUsageSink.applyFinalSummary).toHaveBeenCalledWith(emptyUsageEvent);
    expect(emptyUsageSink.incrementTurns).not.toHaveBeenCalled();

    const parser = createUsageStreamParser({
      runId: "run_acp_turns",
      runtime: "acp",
      model: "acp-model-1",
    });
    parser.handleLine(
      JSON.stringify({
        stopReason: "end_turn",
        num_turns: 3,
        usage: { inputTokens: 15, outputTokens: 6 },
      })
    );
    expect(parser.finalize()).toMatchObject({
      turnsDelta: 3,
      inputTokens: 15,
      outputTokens: 6,
      cachedTokens: 0,
    });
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
      skill: "projectz-builder",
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
