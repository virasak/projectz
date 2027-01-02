import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type UsageReportInput,
  UsageReportInputSchema,
  type UsageReportResponse,
} from "../../src/domain/schemas";
import type {
  WorkerReadyTicket,
  WorkerReviewTicket,
  WorkerServerToClientMessage,
} from "../../src/domain/worker-protocol";
import {
  buildSpawnCommand,
  createUsageStreamParser,
  ProjectzApiClient,
  ProjectzApiError,
  type SpawnCommandContext,
  spawnAgentProcess,
  type WorkerApiClientLike,
  type WorkerClientConfig,
  WorkerClientRunner,
  type WorkerLogger,
  type WorkerWebSocketLike,
} from "../src/index";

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

  close(code?: number, reason?: string): void {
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

function makeBaseConfig(overrides: Partial<WorkerClientConfig> = {}): WorkerClientConfig {
  return {
    url: "http://localhost:8787",
    project: "PROJ",
    repoDir: "/tmp/repo",
    runtime: "claude",
    role: "builder",
    reviewFocus: "code",
    isAdvisory: false,
    skill: "implement-ticket",
    mcpServer: "projectz-builder",
    claimMode: "agent",
    maxConcurrency: 1,
    agentArgs: [],
    clientId: "worker-test-1",
    name: "Test Worker",
    hostname: "test-host",
    pollFallbackMs: 0,
    leaseTtlSeconds: 600,
    dryRun: false,
    once: true,
    help: false,
    skillPath: undefined,
    ...overrides,
  };
}

const tempDirs: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("createUsageStreamParser", () => {
  it("parses claude stream-json and avoids double-counting assistant turns vs result summary", () => {
    const parser = createUsageStreamParser({
      runId: "run-claude-1",
      runtime: "claude",
    });

    expect(
      parser.handleLine(
        JSON.stringify({
          type: "system",
          subtype: "init",
          model: "claude-sonnet-4-5-20250929",
        })
      )
    ).toEqual({ logLine: null });

    expect(
      parser.handleLine(
        JSON.stringify({
          type: "assistant",
          message: {
            model: "claude-sonnet-4-5-20250929",
            usage: {
              input_tokens: 100,
              output_tokens: 40,
              cache_read_input_tokens: 20,
            },
            content: [
              { type: "text", text: "First step." },
              { type: "tool_use", name: "bash", input: {} },
              { type: "text", text: "Running tests." },
            ],
          },
        })
      )
    ).toEqual({ logLine: "First step.\nRunning tests." });

    expect(
      parser.handleLine(
        JSON.stringify({
          type: "assistant",
          message: {
            usage: {
              input_tokens: 200,
              output_tokens: 60,
              cache_read_input_tokens: 30,
            },
            content: [{ type: "text", text: "Done editing." }],
          },
        })
      )
    ).toEqual({ logLine: "Done editing." });

    expect(
      parser.handleLine(
        JSON.stringify({
          type: "result",
          num_turns: 3,
          total_cost_usd: 0.1234567,
          usage: {
            input_tokens: 500,
            output_tokens: 150,
            cache_read_input_tokens: 80,
          },
          result: "Implemented feature cleanly.",
        })
      )
    ).toEqual({ logLine: "Implemented feature cleanly." });

    const finalized = parser.finalize();
    expect(UsageReportInputSchema.parse(finalized)).toEqual({
      runId: "run-claude-1",
      runtime: "claude",
      model: "claude-sonnet-4-5-20250929",
      effort: null,
      turnsDelta: 3,
      inputTokens: 500,
      outputTokens: 150,
      cachedTokens: 80,
      costUsdDelta: 0.123457,
      costSource: "reported",
      reviewFocus: null,
    });
  });

  it("falls back to first modelUsage key for claude when model is unset", () => {
    const parser = createUsageStreamParser({
      runId: "run-claude-model-fallback",
      runtime: "claude",
    });

    parser.handleLine(
      JSON.stringify({
        type: "result",
        num_turns: 1,
        cost_usd: 0.01,
        usage: { input_tokens: 10, output_tokens: 5 },
        modelUsage: { "claude-opus-4-1": { costUSD: 0.01 } },
        result: "ok",
      })
    );

    expect(parser.finalize()).toEqual({
      runId: "run-claude-model-fallback",
      runtime: "claude",
      model: "claude-opus-4-1",
      effort: null,
      turnsDelta: 1,
      inputTokens: 10,
      outputTokens: 5,
      cachedTokens: 0,
      costUsdDelta: 0.01,
      costSource: "reported",
      reviewFocus: null,
    });
  });

  it("falls back to summed assistant turns for crashed claude runs without terminal result", () => {
    const parser = createUsageStreamParser({
      runId: "run-claude-partial",
      runtime: "claude",
      model: "sonnet",
    });

    parser.handleLine(
      JSON.stringify({
        type: "assistant",
        message: {
          usage: { input_tokens: 120, output_tokens: 30, cache_read_input_tokens: 15 },
          content: [{ type: "text", text: "Working..." }],
        },
      })
    );
    parser.handleLine(
      JSON.stringify({
        type: "assistant",
        message: {
          usage: { input_tokens: 80, output_tokens: 20, cache_read_input_tokens: 5 },
          content: [{ type: "text", text: "Still working..." }],
        },
      })
    );

    const finalized = parser.finalize();
    expect(UsageReportInputSchema.parse(finalized)).toEqual({
      runId: "run-claude-partial",
      runtime: "claude",
      model: "sonnet",
      effort: null,
      turnsDelta: 2,
      inputTokens: 200,
      outputTokens: 50,
      cachedTokens: 20,
      costUsdDelta: 0,
      costSource: "unpriced",
      reviewFocus: null,
    });
  });

  it("parses codex --json events and sums turn.completed usage", () => {
    const parser = createUsageStreamParser({
      runId: "run-codex-1",
      runtime: "codex",
    });

    expect(
      parser.handleLine(
        JSON.stringify({
          type: "thread.started",
          model: "gpt-5-codex",
        })
      )
    ).toEqual({ logLine: null });

    expect(
      parser.handleLine(
        JSON.stringify({
          type: "item.completed",
          item: { text: "Checked repository layout." },
        })
      )
    ).toEqual({ logLine: "Checked repository layout." });

    expect(
      parser.handleLine(
        JSON.stringify({
          type: "item.completed",
          item: { command: "npm test" },
        })
      )
    ).toEqual({ logLine: "npm test" });

    expect(
      parser.handleLine(
        JSON.stringify({
          type: "turn.completed",
          usage: { input_tokens: 400, cached_input_tokens: 100, output_tokens: 50 },
        })
      )
    ).toEqual({ logLine: null });

    expect(
      parser.handleLine(
        JSON.stringify({
          type: "turn.completed",
          usage: { input_tokens: 600, cached_input_tokens: 250, output_tokens: 90 },
        })
      )
    ).toEqual({ logLine: null });

    const finalized = parser.finalize();
    expect(UsageReportInputSchema.parse(finalized)).toEqual({
      runId: "run-codex-1",
      runtime: "codex",
      model: "gpt-5-codex",
      effort: null,
      turnsDelta: 2,
      inputTokens: 1000,
      outputTokens: 140,
      cachedTokens: 350,
      costUsdDelta: 0,
      costSource: "unpriced",
      reviewFocus: null,
    });
  });

  it("parses agy stream-json camelCase/snake_case usage without double-counting and suppresses noisy metadata", () => {
    const parser = createUsageStreamParser({
      runId: "run-agy-1",
      runtime: "agy",
      reviewFocus: "security",
    });

    expect(
      parser.handleLine(
        JSON.stringify({
          type: "init",
          model: "gemini-3-pro",
          sessionId: "s-1",
        })
      )
    ).toEqual({ logLine: null });

    expect(
      parser.handleLine(
        JSON.stringify({
          type: "step_finish",
          delta: "Analyzing diff...",
          usage: {
            inputTokens: 300,
            outputTokens: 80,
            cachedContentTokenCount: 50,
          },
          costUsd: 0.02,
        })
      )
    ).toEqual({ logLine: "Analyzing diff..." });

    expect(
      parser.handleLine(
        JSON.stringify({
          type: "done",
          turns: 4,
          totalCostUsd: 0.0954321,
          usage: {
            prompt_tokens: 900,
            completion_tokens: 220,
            cached_tokens: 120,
          },
          result: "Review complete.",
        })
      )
    ).toEqual({ logLine: "Review complete." });

    const finalized = parser.finalize();
    expect(UsageReportInputSchema.parse(finalized)).toEqual({
      runId: "run-agy-1",
      runtime: "agy",
      model: "gemini-3-pro",
      effort: null,
      turnsDelta: 4,
      inputTokens: 900,
      outputTokens: 220,
      cachedTokens: 120,
      costUsdDelta: 0.095432,
      costSource: "reported",
      reviewFocus: "security",
    });
  });

  it("handles agy unpriced turn-only usage", () => {
    const parser = createUsageStreamParser({
      runId: "run-agy-unpriced",
      runtime: "agy",
    });

    parser.handleLine(
      JSON.stringify({
        type: "usage",
        usage: { input_tokens: 11, output_tokens: 7, cached_input_tokens: 3 },
      })
    );
    expect(parser.finalize()).toEqual({
      runId: "run-agy-unpriced",
      runtime: "agy",
      model: null,
      effort: null,
      turnsDelta: 1,
      inputTokens: 11,
      outputTokens: 7,
      cachedTokens: 3,
      costUsdDelta: 0,
      costSource: "unpriced",
      reviewFocus: null,
    });
  });

  it("parses real agy v1.6.4 single-step stream without adding thinking_tokens or double-counting", () => {
    const parser = createUsageStreamParser({
      runId: "run-agy-v164-single",
      runtime: "agy",
    });

    expect(
      parser.handleLine(
        JSON.stringify({
          event: "init",
          conversation_id: "754c30f2-ce96-46aa-bc33-ff4ef51bf32f",
          init: {
            cwd: "/home/virasak/.gemini/antigravity/worktrees/projectz/projz-61",
            tools: ["run_command"],
            permission_mode: "always-proceed",
          },
        })
      )
    ).toEqual({ logLine: null });

    expect(
      parser.handleLine(
        JSON.stringify({
          event: "step_update",
          step_update: {
            conversation_id: "754c30f2-ce96-46aa-bc33-ff4ef51bf32f",
            step_index: 0,
            state: "DONE",
            step_type: "user_input",
          },
        })
      )
    ).toEqual({ logLine: null });

    expect(
      parser.handleLine(
        JSON.stringify({
          event: "step_update",
          step_update: {
            conversation_id: "754c30f2-ce96-46aa-bc33-ff4ef51bf32f",
            step_index: 1,
            state: "ACTIVE",
            step_type: "agent_response",
            text_delta: "ok",
          },
        })
      )
    ).toEqual({ logLine: "ok" });

    expect(
      parser.handleLine(
        JSON.stringify({
          event: "step_update",
          step_update: {
            conversation_id: "754c30f2-ce96-46aa-bc33-ff4ef51bf32f",
            step_index: 1,
            state: "DONE",
            step_type: "agent_response",
            text_delta: "\n",
            duration_seconds: 1.751231881,
            usage: {
              input_tokens: 21769,
              output_tokens: 22,
              thinking_tokens: 20,
              cache_read_tokens: 0,
              total_tokens: 21791,
            },
          },
        })
      )
    ).toEqual({ logLine: null });

    expect(
      parser.handleLine(
        JSON.stringify({
          event: "result",
          result: {
            conversation_id: "754c30f2-ce96-46aa-bc33-ff4ef51bf32f",
            status: "SUCCESS",
            response: "ok\n",
            duration_seconds: 1.850663752,
            num_turns: 1,
            usage: {
              input_tokens: 21769,
              output_tokens: 22,
              thinking_tokens: 20,
              cache_read_tokens: 0,
              total_tokens: 21791,
            },
          },
        })
      )
    ).toEqual({ logLine: "ok" });

    expect(UsageReportInputSchema.parse(parser.finalize())).toEqual({
      runId: "run-agy-v164-single",
      runtime: "agy",
      model: null,
      effort: null,
      turnsDelta: 1,
      inputTokens: 21769,
      outputTokens: 22,
      cachedTokens: 0,
      costUsdDelta: 0,
      costSource: "unpriced",
      reviewFocus: null,
    });
  });

  it("parses real agy v1.6.4 multi-step tool call stream with cache_read_tokens", () => {
    const parser = createUsageStreamParser({
      runId: "run-agy-v164-multi",
      runtime: "agy",
    });

    expect(
      parser.handleLine(
        JSON.stringify({
          event: "init",
          conversation_id: "754c30f2-ce96-46aa-bc33-ff4ef51bf32f",
          init: {
            cwd: "/home/virasak/.gemini/antigravity/worktrees/projectz/projz-61",
            tools: ["run_command"],
            permission_mode: "always-proceed",
          },
        })
      )
    ).toEqual({ logLine: null });

    expect(
      parser.handleLine(
        JSON.stringify({
          event: "step_update",
          step_update: {
            conversation_id: "754c30f2-ce96-46aa-bc33-ff4ef51bf32f",
            step_index: 0,
            state: "DONE",
            step_type: "user_input",
          },
        })
      )
    ).toEqual({ logLine: null });

    expect(
      parser.handleLine(
        JSON.stringify({
          event: "step_update",
          step_update: {
            conversation_id: "754c30f2-ce96-46aa-bc33-ff4ef51bf32f",
            step_index: 1,
            state: "DONE",
            step_type: "agent_response",
            usage: {
              input_tokens: 21785,
              output_tokens: 94,
              thinking_tokens: 54,
              cache_read_tokens: 0,
              total_tokens: 21879,
            },
          },
        })
      )
    ).toEqual({ logLine: null });

    expect(
      parser.handleLine(
        JSON.stringify({
          event: "step_update",
          step_update: {
            conversation_id: "754c30f2-ce96-46aa-bc33-ff4ef51bf32f",
            step_index: 2,
            state: "ACTIVE",
            step_type: "tool",
            tool_name: "run_command",
            tool_info: { name: "run_command", parameters: { CommandLine: "echo hello" } },
          },
        })
      )
    ).toEqual({ logLine: null });

    expect(
      parser.handleLine(
        JSON.stringify({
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
        })
      )
    ).toEqual({ logLine: null });

    expect(
      parser.handleLine(
        JSON.stringify({
          event: "step_update",
          step_update: {
            conversation_id: "754c30f2-ce96-46aa-bc33-ff4ef51bf32f",
            step_index: 3,
            state: "DONE",
            step_type: "agent_response",
            text_delta: "done\n",
            usage: {
              input_tokens: 2334,
              output_tokens: 9,
              thinking_tokens: 7,
              cache_read_tokens: 19579,
              total_tokens: 2343,
            },
          },
        })
      )
    ).toEqual({ logLine: "done" });

    expect(
      parser.handleLine(
        JSON.stringify({
          event: "result",
          result: {
            conversation_id: "754c30f2-ce96-46aa-bc33-ff4ef51bf32f",
            status: "SUCCESS",
            response: "done\n",
            num_turns: 1,
            usage: {
              input_tokens: 24119,
              output_tokens: 103,
              thinking_tokens: 61,
              cache_read_tokens: 19579,
              total_tokens: 24222,
            },
          },
        })
      )
    ).toEqual({ logLine: "done" });

    expect(UsageReportInputSchema.parse(parser.finalize())).toEqual({
      runId: "run-agy-v164-multi",
      runtime: "agy",
      model: null,
      effort: null,
      turnsDelta: 1,
      inputTokens: 24119,
      outputTokens: 103,
      cachedTokens: 19579,
      costUsdDelta: 0,
      costSource: "unpriced",
      reviewFocus: null,
    });
  });

  it("sums completed agy v1.6.4 step_update usage for partial runs without a result event", () => {
    const parser = createUsageStreamParser({
      runId: "run-agy-v164-partial",
      runtime: "agy",
    });

    parser.handleLine(
      JSON.stringify({
        event: "init",
        conversation_id: "754c30f2-ce96-46aa-bc33-ff4ef51bf32f",
        init: {
          cwd: "/home/virasak/.gemini/antigravity/worktrees/projectz/projz-61",
          tools: ["run_command"],
          permission_mode: "always-proceed",
        },
      })
    );
    parser.handleLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "754c30f2-ce96-46aa-bc33-ff4ef51bf32f",
          step_index: 0,
          state: "DONE",
          step_type: "user_input",
        },
      })
    );
    parser.handleLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "754c30f2-ce96-46aa-bc33-ff4ef51bf32f",
          step_index: 1,
          state: "DONE",
          step_type: "agent_response",
          usage: {
            input_tokens: 21785,
            output_tokens: 94,
            thinking_tokens: 54,
            cache_read_tokens: 0,
            total_tokens: 21879,
          },
        },
      })
    );
    parser.handleLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "754c30f2-ce96-46aa-bc33-ff4ef51bf32f",
          step_index: 2,
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "run_command",
          tool_info: { name: "run_command", parameters: { CommandLine: "echo hello" } },
        },
      })
    );
    parser.handleLine(
      JSON.stringify({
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
      })
    );
    parser.handleLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "754c30f2-ce96-46aa-bc33-ff4ef51bf32f",
          step_index: 3,
          state: "DONE",
          step_type: "agent_response",
          text_delta: "done\n",
          usage: {
            input_tokens: 2334,
            output_tokens: 9,
            thinking_tokens: 7,
            cache_read_tokens: 19579,
            total_tokens: 2343,
          },
        },
      })
    );

    expect(UsageReportInputSchema.parse(parser.finalize())).toEqual({
      runId: "run-agy-v164-partial",
      runtime: "agy",
      model: null,
      effort: null,
      turnsDelta: 2,
      inputTokens: 24119,
      outputTokens: 103,
      cachedTokens: 19579,
      costUsdDelta: 0,
      costSource: "unpriced",
      reviewFocus: null,
    });
  });

  it("handles real agy v1.6.4 ERROR result with num_turns 0 standalone and after step_update usage", () => {
    const errorLine = JSON.stringify({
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
    });

    const standalone = createUsageStreamParser({
      runId: "run-agy-v164-error",
      runtime: "agy",
    });
    expect(standalone.handleLine(errorLine)).toEqual({ logLine: "invalid model selection" });
    expect(UsageReportInputSchema.parse(standalone.finalize())).toEqual({
      runId: "run-agy-v164-error",
      runtime: "agy",
      model: null,
      effort: null,
      turnsDelta: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      costUsdDelta: 0,
      costSource: "unpriced",
      reviewFocus: null,
    });

    const afterStep = createUsageStreamParser({
      runId: "run-agy-v164-error-after-step",
      runtime: "agy",
    });
    afterStep.handleLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 1,
          state: "DONE",
          step_type: "agent_response",
          usage: {
            input_tokens: 100,
            output_tokens: 10,
            thinking_tokens: 5,
            cache_read_tokens: 20,
            total_tokens: 110,
          },
        },
      })
    );
    expect(afterStep.handleLine(errorLine)).toEqual({ logLine: "invalid model selection" });
    expect(UsageReportInputSchema.parse(afterStep.finalize())).toEqual({
      runId: "run-agy-v164-error-after-step",
      runtime: "agy",
      model: null,
      effort: null,
      turnsDelta: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      costUsdDelta: 0,
      costSource: "unpriced",
      reviewFocus: null,
    });
  });

  it("reads future agy cost fields from nested result payload and outer envelope", () => {
    const cases: Array<{
      label: string;
      frame: Record<string, unknown>;
      expectedCost: number;
    }> = [
      {
        label: "payload cost_usd",
        frame: {
          event: "result",
          result: {
            status: "SUCCESS",
            response: "ok",
            num_turns: 1,
            cost_usd: 0.12,
            usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0 },
          },
        },
        expectedCost: 0.12,
      },
      {
        label: "envelope totalCostUsd",
        frame: {
          event: "result",
          totalCostUsd: 0.34,
          result: {
            status: "SUCCESS",
            response: "ok",
            num_turns: 1,
            usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0 },
          },
        },
        expectedCost: 0.34,
      },
      {
        label: "payload total_cost_usd overrides envelope costUsd",
        frame: {
          event: "result",
          costUsd: 0.99,
          result: {
            status: "SUCCESS",
            response: "ok",
            num_turns: 1,
            total_cost_usd: 0.56,
            usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0 },
          },
        },
        expectedCost: 0.56,
      },
    ];

    for (const testCase of cases) {
      const parser = createUsageStreamParser({
        runId: `run-agy-cost-${testCase.label.replaceAll(" ", "-")}`,
        runtime: "agy",
      });
      parser.handleLine(JSON.stringify(testCase.frame));
      const finalized = UsageReportInputSchema.parse(parser.finalize());
      expect(finalized.costSource, testCase.label).toBe("reported");
      expect(finalized.costUsdDelta, testCase.label).toBe(testCase.expectedCost);
    }
  });

  it("survives malformed JSON, invalid numbers, missing fields, and plain text passthrough", () => {
    const longModel = `m-${"x".repeat(200)}`;
    const parser = createUsageStreamParser({
      runId: "run-defensive",
      runtime: "agy",
      model: longModel,
    });

    expect(parser.handleLine("plain stdout text")).toEqual({ logLine: "plain stdout text" });
    expect(parser.handleLine("{not valid json")).toEqual({ logLine: "{not valid json" });
    expect(parser.handleLine("12345")).toEqual({ logLine: "12345" });
    expect(
      parser.handleLine(
        JSON.stringify({
          type: "result",
          num_turns: -5,
          total_cost_usd: -1.5,
          usage: {
            input_tokens: "oops",
            output_tokens: -10,
            cached_tokens: null,
          },
          error: { message: "recoverable error" },
        })
      )
    ).toEqual({ logLine: "recoverable error" });

    const finalized = parser.finalize();
    expect(finalized.model?.length).toBe(120);
    expect(UsageReportInputSchema.parse(finalized)).toEqual({
      runId: "run-defensive",
      runtime: "agy",
      model: longModel.slice(0, 120),
      effort: null,
      turnsDelta: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      costUsdDelta: 0,
      costSource: "unpriced",
      reviewFocus: null,
    });
  });

  it("handles custom runtime defensively", () => {
    const parser = createUsageStreamParser({
      runId: "run-custom",
      runtime: "custom",
    });

    expect(parser.handleLine("hello world")).toEqual({ logLine: "hello world" });
    parser.handleLine(
      JSON.stringify({
        total_cost_usd: 0.25,
        turns: 2,
        usage: { input_tokens: 50, output_tokens: 25 },
      })
    );
    expect(UsageReportInputSchema.parse(parser.finalize())).toEqual({
      runId: "run-custom",
      runtime: "custom",
      model: null,
      effort: null,
      turnsDelta: 2,
      inputTokens: 50,
      outputTokens: 25,
      cachedTokens: 0,
      costUsdDelta: 0.25,
      costSource: "reported",
      reviewFocus: null,
    });
  });

  it("parses real grok 1.0.122 single-turn stream with cacheReadTokens and cost_usd", () => {
    const parser = createUsageStreamParser({
      runId: "run-grok-single",
      runtime: "grok",
    });

    expect(
      parser.handleLine(
        JSON.stringify({
          type: "system",
          subtype: "init",
          model: "grok-4-fast",
        })
      )
    ).toEqual({ logLine: null });
    expect(
      parser.handleLine(JSON.stringify({ type: "user", message: { content: "hi" } }))
    ).toEqual({ logLine: null });
    expect(
      parser.handleLine(JSON.stringify({ type: "thinking", content: "hmm" }))
    ).toEqual({ logLine: null });
    expect(
      parser.handleLine(
        JSON.stringify({
          type: "assistant",
          message: {
            usage: {
              inputTokens: 10251,
              outputTokens: 92,
              cacheReadTokens: 28800,
              cacheWriteTokens: 0,
              reasoningTokens: 49,
            },
            content: [{ type: "text", text: "Done." }],
          },
        })
      )
    ).toEqual({ logLine: "Done." });
    expect(
      parser.handleLine(
        JSON.stringify({
          type: "result",
          num_turns: 1,
          cost_usd: 0.042,
          usage: {
            inputTokens: 10251,
            outputTokens: 92,
            cacheReadTokens: 28800,
            cacheWriteTokens: 0,
            reasoningTokens: 49,
          },
          result: "Done.",
        })
      )
    ).toEqual({ logLine: "Done." });

    expect(UsageReportInputSchema.parse(parser.finalize())).toEqual({
      runId: "run-grok-single",
      runtime: "grok",
      model: "grok-4-fast",
      effort: null,
      turnsDelta: 1,
      inputTokens: 10251,
      outputTokens: 92,
      cachedTokens: 28800,
      costUsdDelta: 0.042,
      costSource: "reported",
      reviewFocus: null,
    });
  });

  it("parses real grok 1.0.122 multi-step tool_call stream, partial runs, and num_turns override", () => {
    const parser = createUsageStreamParser({
      runId: "run-grok-multi",
      runtime: "grok",
    });

    parser.handleLine(JSON.stringify({ type: "system", subtype: "init", model: "grok-4" }));
    parser.handleLine(
      JSON.stringify({
        type: "assistant",
        message: {
          usage: {
            inputTokens: 5000,
            outputTokens: 40,
            cacheReadTokens: 10000,
            cacheWriteTokens: 0,
            reasoningTokens: 15,
          },
          content: [{ type: "text", text: "Checking repo" }],
        },
      })
    );
    expect(
      parser.handleLine(JSON.stringify({ type: "tool_call", name: "bash", input: { cmd: "ls" } }))
    ).toEqual({ logLine: null });
    parser.handleLine(
      JSON.stringify({
        type: "assistant",
        message: {
          usage: {
            inputTokens: 5251,
            outputTokens: 52,
            cacheReadTokens: 18800,
            cacheWriteTokens: 0,
            reasoningTokens: 34,
          },
          content: [{ type: "text", text: "All clear" }],
        },
      })
    );
    parser.handleLine(
      JSON.stringify({
        type: "result",
        num_turns: 3,
        cost_usd: 0.088,
        usage: {
          inputTokens: 10251,
          outputTokens: 92,
          cacheReadTokens: 28800,
          cacheWriteTokens: 0,
          reasoningTokens: 49,
        },
        result: "Finished.",
      })
    );

    expect(UsageReportInputSchema.parse(parser.finalize())).toEqual({
      runId: "run-grok-multi",
      runtime: "grok",
      model: "grok-4",
      effort: null,
      turnsDelta: 3,
      inputTokens: 10251,
      outputTokens: 92,
      cachedTokens: 28800,
      costUsdDelta: 0.088,
      costSource: "reported",
      reviewFocus: null,
    });

    const partial = createUsageStreamParser({
      runId: "run-grok-partial",
      runtime: "grok",
    });
    partial.handleLine(JSON.stringify({ type: "system", subtype: "init", model: "grok-4" }));
    partial.handleLine(
      JSON.stringify({
        type: "assistant",
        message: {
          usage: {
            inputTokens: 100,
            outputTokens: 20,
            cacheReadTokens: 300,
          },
          content: [{ type: "text", text: "Step 1" }],
        },
      })
    );
    partial.handleLine(
      JSON.stringify({
        type: "assistant",
        message: {
          usage: {
            inputTokens: 200,
            outputTokens: 30,
            cacheReadTokens: 400,
          },
          content: [{ type: "text", text: "Step 2" }],
        },
      })
    );

    expect(UsageReportInputSchema.parse(partial.finalize())).toEqual({
      runId: "run-grok-partial",
      runtime: "grok",
      model: "grok-4",
      effort: null,
      turnsDelta: 2,
      inputTokens: 300,
      outputTokens: 50,
      cachedTokens: 700,
      costUsdDelta: 0,
      costSource: "unpriced",
      reviewFocus: null,
    });
  });
});

describe("buildSpawnCommand structured output flags", () => {
  const context: SpawnCommandContext = {
    prompt: "do task",
    workItemId: "wi_1",
    itemKey: "PROJ-1",
    projectId: "proj_1",
    projectKey: "PROJ",
    branch: "feat/proj-1",
    repoDir: "/tmp/repo",
    fencingToken: 1,
  };

  it("adds structured output flags for agy, claude, and codex when absent", () => {
    const agy = buildSpawnCommand(
      { runtime: "agy", agentArgs: [], model: "gemini-3", effort: "high" },
      context
    );
    expect(agy.args).toContain("--output-format");
    expect(agy.args[agy.args.indexOf("--output-format") + 1]).toBe("stream-json");

    const claude = buildSpawnCommand(
      { runtime: "claude", agentArgs: [], model: "sonnet" },
      context
    );
    expect(claude.args).toContain("--output-format");
    expect(claude.args[claude.args.indexOf("--output-format") + 1]).toBe("stream-json");
    expect(claude.args).toContain("--verbose");

    const codex = buildSpawnCommand({ runtime: "codex", agentArgs: [], model: "gpt-5" }, context);
    expect(codex.args).toContain("--json");
  });

  it("does not duplicate flags already provided in agentArgs", () => {
    const agy = buildSpawnCommand(
      { runtime: "agy", agentArgs: ["--output-format=json"] },
      context
    );
    expect(agy.args.filter((arg) => arg.startsWith("--output-format"))).toEqual([
      "--output-format=json",
    ]);

    const claude = buildSpawnCommand(
      { runtime: "claude", agentArgs: ["--output-format", "stream-json", "--verbose"] },
      context
    );
    expect(claude.args.filter((arg) => arg === "--output-format")).toHaveLength(1);
    expect(claude.args.filter((arg) => arg === "--verbose")).toHaveLength(1);

    const codex = buildSpawnCommand({ runtime: "codex", agentArgs: ["--json"] }, context);
    expect(codex.args.filter((arg) => arg === "--json")).toHaveLength(1);
  });
});

describe("spawnAgentProcess NDJSON capture and buffer guard", () => {
  it("parses NDJSON usage, forwards readable logs, and caps lines over 1 MiB", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "projectz-usage-spawn-"));
    tempDirs.push(dir);
    const scriptPath = path.join(dir, "fake-claude.mjs");
    await writeFile(
      scriptPath,
      [
        `console.log(JSON.stringify({ type: "system", subtype: "init", model: "claude-sonnet-4-5" }));`,
        `console.log(JSON.stringify({ type: "assistant", message: { usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: "text", text: "Step one" }] } }));`,
        `process.stdout.write("A".repeat(1_200_000) + "\\n");`,
        `console.log(JSON.stringify({ type: "result", num_turns: 2, total_cost_usd: 0.042, usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 10 }, result: "All done" }));`,
      ].join("\n"),
      "utf8"
    );

    const { logger, entries } = createSilentLogger();
    const handle = spawnAgentProcess({
      runId: "run-spawn-1",
      config: makeBaseConfig({
        runtime: "custom",
        customCmd: `node ${scriptPath}`,
        repoDir: dir,
      }),
      project: { id: "proj_1", key: "PROJ", name: "Project" },
      ticket: {
        workItemId: "wi_1",
        itemKey: "PROJ-1",
        title: "Test",
        type: "feature",
        status: "ready",
        priority: 1,
        lane: null,
        targetRepoId: null,
        labels: [],
      },
      cwd: dir,
      branch: "feat/proj-1",
      prompt: "ignored",
      logger,
    });

    const exit = await handle.completion;
    expect(exit.exitCode).toBe(0);
    expect(exit.usage).toEqual({
      runId: "run-spawn-1",
      runtime: "custom",
      model: "claude-sonnet-4-5",
      effort: null,
      turnsDelta: 2,
      inputTokens: 100,
      outputTokens: 40,
      cachedTokens: 10,
      costUsdDelta: 0.042,
      costSource: "reported",
      reviewFocus: null,
    });

    const stdoutLines = entries
      .filter((entry) => entry.event === "agent_stdout")
      .map((entry) => String(entry.fields?.line ?? ""));
    expect(stdoutLines.some((line) => line.length === 1_048_576 && line.startsWith("AAA"))).toBe(
      true
    );
    expect(stdoutLines.some((line) => line.includes("All done"))).toBe(true);
  });

  it("suppresses raw claude metadata frames while forwarding readable text", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "projectz-usage-claude-"));
    tempDirs.push(dir);
    const wrapperPath = path.join(dir, "fake-claude.mjs");
    await writeFile(
      wrapperPath,
      [
        `#!/usr/bin/env node`,
        `console.log(JSON.stringify({ type: "system", subtype: "init", model: "claude-sonnet-4-5" }));`,
        `console.log(JSON.stringify({ type: "assistant", message: { usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: "text", text: "Hello builder" }] } }));`,
        `console.log(JSON.stringify({ type: "result", num_turns: 1, total_cost_usd: 0.015, usage: { input_tokens: 50, output_tokens: 20, cache_read_input_tokens: 5 }, result: "Finished" }));`,
      ].join("\n"),
      { encoding: "utf8", mode: 0o755 }
    );

    const { logger, entries } = createSilentLogger();
    const handle = spawnAgentProcess({
      runId: "run-claude-spawn",
      config: makeBaseConfig({
        runtime: "claude",
        agentBin: wrapperPath,
        repoDir: dir,
      }),
      project: { id: "proj_1", key: "PROJ", name: "Project" },
      ticket: {
        workItemId: "wi_2",
        itemKey: "PROJ-2",
        title: "Test",
        type: "feature",
        status: "ready",
        priority: 1,
        lane: null,
        targetRepoId: null,
        labels: [],
      },
      cwd: dir,
      branch: "feat/proj-2",
      prompt: "ignored",
      logger,
    });

    const exit = await handle.completion;
    expect(exit.exitCode).toBe(0);
    expect(exit.usage).toEqual({
      runId: "run-claude-spawn",
      runtime: "claude",
      model: "claude-sonnet-4-5",
      effort: null,
      turnsDelta: 1,
      inputTokens: 50,
      outputTokens: 20,
      cachedTokens: 5,
      costUsdDelta: 0.015,
      costSource: "reported",
      reviewFocus: null,
    });
    const stdoutLines = entries
      .filter((entry) => entry.event === "agent_stdout")
      .map((entry) => entry.fields?.line);
    expect(stdoutLines).toEqual(["Hello builder", "Finished"]);
  });
});

describe("ProjectzApiClient.reportUsage", () => {
  it("POSTs usage payload and validates response", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      new Response(
        JSON.stringify({
          id: "ue_1",
          workItemId: "wi_1",
          runId: "run_1",
          deduplicated: false,
          status: "in_progress",
          turnsUsed: 3,
          costUsdUsed: 0.05,
          budgetExceeded: false,
          terminal: false,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    const client = new ProjectzApiClient({
      baseUrl: "http://localhost:8787",
      token: "tok",
      fetchImpl: fetchMock,
    });

    const input: UsageReportInput = {
      runId: "run_1",
      runtime: "claude",
      model: "claude-sonnet-4-5",
      turnsDelta: 3,
      inputTokens: 100,
      outputTokens: 50,
      cachedTokens: 10,
      costUsdDelta: 0.05,
      costSource: "reported",
      reviewFocus: null,
    };

    const result = await client.reportUsage("wi_1", input);
    expect(result.id).toBe("ue_1");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("http://localhost:8787/api/v1/work-items/wi_1/usage");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual(input);
  });
});

describe("WorkerClientRunner usage reporting", () => {
  const project = { id: "proj_1", key: "PROJ", name: "Project" };
  const usageResponse: UsageReportResponse = {
    id: "ue_1",
    workItemId: "wi_1",
    runId: "run_1",
    deduplicated: false,
    status: "in_progress",
    turnsUsed: 2,
    costUsdUsed: 0.03,
    budgetExceeded: false,
    terminal: false,
  };

  async function flushMicrotasks(rounds = 8): Promise<void> {
    for (let i = 0; i < rounds; i += 1) {
      await Promise.resolve();
    }
  }

  function makeBuilderTicket(overrides: Partial<WorkerReadyTicket> = {}): WorkerReadyTicket {
    return {
      workItemId: "wi_1",
      itemKey: "PROJ-1",
      title: "Build thing",
      type: "feature",
      status: "ready",
      priority: 1,
      lane: null,
      targetRepoId: null,
      labels: [],
      ...overrides,
    };
  }

  function startBuilderRunnerForUsage(options: {
    ticket?: WorkerReadyTicket;
    reportUsage: NonNullable<WorkerApiClientLike["reportUsage"]>;
    apiOverrides?: Partial<WorkerApiClientLike>;
  }): {
    runPromise: Promise<{ completedCount: number; failedCount: number }>;
    ws: FakeWebSocket;
    entries: Array<{ level: string; event: string; fields?: Record<string, unknown> }>;
  } {
    const ticket = options.ticket ?? makeBuilderTicket();
    const ws = new FakeWebSocket();
    const { logger, entries } = createSilentLogger();
    const api: WorkerApiClientLike = {
      resolveProject: async () => project,
      listReadyTasks: async () => [ticket],
      claimTask: async () => ({
        ok: true,
        leaseId: "lease_1",
        fencingToken: 1,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        recommendedBranch: "feat/proj-1",
      }),
      renewLease: async () => ({
        fencingToken: 1,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }),
      reportUsage: options.reportUsage,
      ...options.apiOverrides,
    };

    const runner = new WorkerClientRunner(makeBaseConfig({ role: "builder", once: true }), {
      api,
      logger,
      wsFactory: () => ws,
      spawner: {
        prepareWorktree: async () => "/tmp/repo",
        spawnAgent: (opts) => ({
          runId: opts.runId,
          pid: 123,
          workItemId: opts.ticket.workItemId,
          itemKey: opts.ticket.itemKey,
          branch: opts.branch,
          completion: Promise.resolve({
            exitCode: 0,
            signal: null,
            usage: {
              runId: opts.runId,
              runtime: "claude",
              model: "claude-sonnet-4-5",
              turnsDelta: 2,
              inputTokens: 100,
              outputTokens: 40,
              cachedTokens: 5,
              costUsdDelta: 0.03,
              costSource: "reported",
              reviewFocus: null,
            },
          }),
          terminate: () => {},
        }),
      },
    });

    const runPromise = runner.start();
    return { runPromise, ws, entries };
  }

  function registerBuilder(ws: FakeWebSocket, ticket: WorkerReadyTicket): void {
    ws.emitOpen();
    ws.emitServerMessage({
      kind: "worker_registered",
      projectId: project.id,
      clientId: "worker-test-1",
      actorId: "actor_1",
      serverTime: new Date().toISOString(),
      heartbeatIntervalMs: 30_000,
      heartbeatTimeoutMs: 90_000,
      role: "builder",
      reviewFocus: null,
      readyTickets: [ticket],
      reviewTickets: [],
      backlogTickets: [],
    });
  }

  it("reports usage for builder runs and does not fail the job if reportUsage rejects", async () => {
    vi.useFakeTimers();
    const ticket = makeBuilderTicket();
    const reportUsage = vi.fn(async () => {
      throw new Error("control plane unreachable");
    });
    const { runPromise, ws, entries } = startBuilderRunnerForUsage({ ticket, reportUsage });

    await flushMicrotasks();
    registerBuilder(ws, ticket);
    await flushMicrotasks();
    expect(reportUsage).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    await flushMicrotasks();
    expect(reportUsage).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(2_000);
    const summary = await runPromise;

    expect(summary).toEqual({ completedCount: 1, failedCount: 0 });
    expect(reportUsage).toHaveBeenCalledTimes(3);
    const firstCall = reportUsage.mock.calls[0] as unknown[] | undefined;
    const secondCall = reportUsage.mock.calls[1] as unknown[] | undefined;
    const thirdCall = reportUsage.mock.calls[2] as unknown[] | undefined;
    const firstPayload = firstCall?.[1] as UsageReportInput;
    const secondPayload = secondCall?.[1] as UsageReportInput;
    const thirdPayload = thirdCall?.[1] as UsageReportInput;
    expect(secondCall?.[0]).toBe("wi_1");
    expect(thirdCall?.[0]).toBe("wi_1");
    expect(secondPayload).toBe(firstPayload);
    expect(thirdPayload).toBe(firstPayload);
    expect(secondPayload.runId).toBe(firstPayload.runId);
    expect(thirdPayload.runId).toBe(firstPayload.runId);
    expect(reportUsage).toHaveBeenCalledWith(
      "wi_1",
      expect.objectContaining({
        costSource: "reported",
        costUsdDelta: 0.03,
        reviewFocus: null,
      }),
      expect.objectContaining({ timeoutMs: expect.any(Number) })
    );
    expect(entries.filter((entry) => entry.event === "worker_usage_reported")).toHaveLength(0);
    expect(entries.filter((entry) => entry.event === "worker_usage_report_failed")).toHaveLength(1);
    const failedLog = entries.find((entry) => entry.event === "worker_usage_report_failed");
    expect(failedLog?.fields?.model).toBe("claude-sonnet-4-5");
    expect(failedLog?.fields?.effort).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["network error", () => new TypeError("fetch failed")],
    [
      "timeout error",
      () => new DOMException("Request timed out after 15000ms", "TimeoutError"),
    ],
    ["HTTP 429", () => new ProjectzApiError(429, "RATE_LIMITED", "slow down")],
    ["HTTP 503", () => new ProjectzApiError(503, "UNAVAILABLE", "service unavailable")],
  ])(
    "retries usage report twice on %s and logs worker_usage_reported once when attempt 3 succeeds",
    async (_label, createError) => {
      vi.useFakeTimers();
      const ticket = makeBuilderTicket();
      let attempts = 0;
      const reportUsage = vi.fn(async (_workItemId: string, _payload: UsageReportInput) => {
        attempts += 1;
        if (attempts < 3) {
          throw createError();
        }
        return usageResponse;
      });
      const { runPromise, ws, entries } = startBuilderRunnerForUsage({ ticket, reportUsage });

      await flushMicrotasks();
      registerBuilder(ws, ticket);
      await flushMicrotasks();
      expect(reportUsage).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(999);
      await flushMicrotasks();
      expect(reportUsage).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await flushMicrotasks();
      expect(reportUsage).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(1_999);
      await flushMicrotasks();
      expect(reportUsage).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      const summary = await runPromise;

      expect(summary).toEqual({ completedCount: 1, failedCount: 0 });
      expect(reportUsage).toHaveBeenCalledTimes(3);
      const firstPayload = reportUsage.mock.calls[0]?.[1];
      expect(reportUsage.mock.calls[1]?.[0]).toBe("wi_1");
      expect(reportUsage.mock.calls[2]?.[0]).toBe("wi_1");
      expect(reportUsage.mock.calls[1]?.[1]).toBe(firstPayload);
      expect(reportUsage.mock.calls[2]?.[1]).toBe(firstPayload);
      expect(reportUsage.mock.calls[1]?.[1].runId).toBe(firstPayload?.runId);
      expect(reportUsage.mock.calls[2]?.[1].runId).toBe(firstPayload?.runId);
      expect(entries.filter((entry) => entry.event === "worker_usage_reported")).toHaveLength(1);
      expect(entries.filter((entry) => entry.event === "worker_usage_report_failed")).toHaveLength(
        0
      );
      expect(vi.getTimerCount()).toBe(0);
    }
  );

  it.each([400, 401, 403, 404, 409, 422])(
    "does not retry usage report on non-retryable HTTP %i",
    async (status) => {
      vi.useFakeTimers();
      const ticket = makeBuilderTicket();
      const startMs = Date.now();
      const reportUsage = vi.fn(async () => {
        throw new ProjectzApiError(status, "NON_RETRYABLE", `status ${status}`);
      });
      const { runPromise, ws, entries } = startBuilderRunnerForUsage({ ticket, reportUsage });

      await flushMicrotasks();
      registerBuilder(ws, ticket);
      const summary = await runPromise;

      expect(summary).toEqual({ completedCount: 1, failedCount: 0 });
      expect(Date.now() - startMs).toBe(0);
      expect(reportUsage).toHaveBeenCalledTimes(1);
      expect(entries.filter((entry) => entry.event === "worker_usage_reported")).toHaveLength(0);
      expect(entries.filter((entry) => entry.event === "worker_usage_report_failed")).toHaveLength(
        1
      );
      expect(vi.getTimerCount()).toBe(0);
    }
  );

  it("stops retrying immediately when remaining time is less than or equal to the next backoff delay", async () => {
    vi.useFakeTimers();
    const ticket = makeBuilderTicket();
    const startMs = Date.now();
    const reportUsage = vi.fn(
      () =>
        new Promise<UsageReportResponse>((_resolve, reject) => {
          setTimeout(() => {
            reject(new ProjectzApiError(503, "UNAVAILABLE", "still down"));
          }, 19_000);
        })
    );
    const { runPromise, ws, entries } = startBuilderRunnerForUsage({ ticket, reportUsage });

    await flushMicrotasks();
    registerBuilder(ws, ticket);
    await flushMicrotasks();
    expect(reportUsage).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(19_000);
    const summary = await runPromise;

    expect(summary).toEqual({ completedCount: 1, failedCount: 0 });
    expect(Date.now() - startMs).toBe(19_000);
    expect(reportUsage).toHaveBeenCalledTimes(1);
    expect(entries.filter((entry) => entry.event === "worker_usage_reported")).toHaveLength(0);
    expect(entries.filter((entry) => entry.event === "worker_usage_report_failed")).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("logs worker_usage_report_failed once and preserves outcome when all 3 retryable HTTP 502 attempts fail", async () => {
    vi.useFakeTimers();
    const ticket = makeBuilderTicket();
    const reportUsage = vi.fn(async () => {
      throw new ProjectzApiError(502, "BAD_GATEWAY", "upstream failed");
    });
    const { runPromise, ws, entries } = startBuilderRunnerForUsage({ ticket, reportUsage });

    await flushMicrotasks();
    registerBuilder(ws, ticket);
    await flushMicrotasks();
    expect(reportUsage).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    await flushMicrotasks();
    expect(reportUsage).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(2_000);
    const summary = await runPromise;

    expect(summary).toEqual({ completedCount: 1, failedCount: 0 });
    expect(reportUsage).toHaveBeenCalledTimes(3);
    expect(entries.filter((entry) => entry.event === "worker_usage_reported")).toHaveLength(0);
    expect(entries.filter((entry) => entry.event === "worker_usage_report_failed")).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("caps real ProjectzApiClient usage retries at 20000ms (15s timeout + 1s wait + 4s shortened timeout) and aborts fetch cleanly", async () => {
    vi.useFakeTimers();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const startMs = Date.now();
      const abortStates: boolean[] = [];
      const fetchImpl = vi.fn<typeof fetch>((_input, init) => {
        const index = abortStates.length;
        abortStates.push(false);
        return new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          const onAbort = () => {
            abortStates[index] = true;
            reject(new DOMException("aborted", "AbortError"));
          };
          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener("abort", onAbort, { once: true });
        });
      });
      const apiClient = new ProjectzApiClient({
        baseUrl: "http://localhost:8787",
        token: "tok",
        fetchImpl,
      });
      const ticket = makeBuilderTicket();
      vi.spyOn(apiClient, "resolveProject").mockResolvedValue(project);
      vi.spyOn(apiClient, "listReadyTasks").mockResolvedValue([ticket]);
      vi.spyOn(apiClient, "claimTask").mockResolvedValue({
        ok: true,
        leaseId: "lease_1",
        fencingToken: 1,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        recommendedBranch: "feat/proj-1",
      });
      vi.spyOn(apiClient, "renewLease").mockResolvedValue({
        fencingToken: 1,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
      const ws = new FakeWebSocket();
      const { logger, entries } = createSilentLogger();
      const runner = new WorkerClientRunner(makeBaseConfig({ role: "builder", once: true }), {
        api: apiClient,
        logger,
        wsFactory: () => ws,
        spawner: {
          prepareWorktree: async () => "/tmp/repo",
          spawnAgent: (opts) => ({
            runId: opts.runId,
            pid: 123,
            workItemId: opts.ticket.workItemId,
            itemKey: opts.ticket.itemKey,
            branch: opts.branch,
            completion: Promise.resolve({
              exitCode: 0,
              signal: null,
              usage: {
                runId: opts.runId,
                runtime: "claude",
                model: "claude-sonnet-4-5",
                turnsDelta: 2,
                inputTokens: 100,
                outputTokens: 40,
                cachedTokens: 5,
                costUsdDelta: 0.03,
                costSource: "reported",
                reviewFocus: null,
              },
            }),
            terminate: () => {},
          }),
        },
      });
      const runPromise = runner.start();

      await flushMicrotasks();
      registerBuilder(ws, ticket);
      await flushMicrotasks();
      expect(fetchImpl).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(14_999);
      await flushMicrotasks();
      expect(abortStates).toEqual([false]);

      await vi.advanceTimersByTimeAsync(1);
      await flushMicrotasks();
      expect(abortStates).toEqual([true]);
      expect(fetchImpl).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(999);
      await flushMicrotasks();
      expect(fetchImpl).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      await flushMicrotasks();
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(abortStates).toEqual([true, false]);

      await vi.advanceTimersByTimeAsync(3_999);
      await flushMicrotasks();
      expect(abortStates).toEqual([true, false]);

      await vi.advanceTimersByTimeAsync(1);
      const summary = await runPromise;

      expect(summary).toEqual({ completedCount: 1, failedCount: 0 });
      expect(Date.now() - startMs).toBe(20_000);
      expect(abortStates).toEqual([true, true]);
      expect(entries.filter((entry) => entry.event === "worker_usage_reported")).toHaveLength(0);
      expect(entries.filter((entry) => entry.event === "worker_usage_report_failed")).toHaveLength(
        1
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(unhandled).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("caps a never-settling custom reportUsage promise at 20000ms with no leaked timers or unhandled rejections", async () => {
    vi.useFakeTimers();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const startMs = Date.now();
      const reportUsage = vi.fn(() => new Promise<UsageReportResponse>(() => {}));
      const ticket = makeBuilderTicket();
      const { runPromise, ws, entries } = startBuilderRunnerForUsage({ ticket, reportUsage });

      await flushMicrotasks();
      registerBuilder(ws, ticket);
      await flushMicrotasks();
      expect(reportUsage).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(19_999);
      await flushMicrotasks();
      expect(entries.filter((entry) => entry.event === "worker_usage_report_failed")).toHaveLength(
        0
      );

      await vi.advanceTimersByTimeAsync(1);
      const summary = await runPromise;

      expect(summary).toEqual({ completedCount: 1, failedCount: 0 });
      expect(Date.now() - startMs).toBe(20_000);
      expect(reportUsage).toHaveBeenCalledTimes(1);
      expect(entries.filter((entry) => entry.event === "worker_usage_reported")).toHaveLength(0);
      expect(entries.filter((entry) => entry.event === "worker_usage_report_failed")).toHaveLength(
        1
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(unhandled).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("reports usage for reviewer runs with ticket.focus", async () => {
    const ticket: WorkerReviewTicket = {
      workItemId: "wi_1",
      itemKey: "PROJ-1",
      title: "Review thing",
      type: "feature",
      status: "in_review",
      priority: 1,
      lane: null,
      targetRepoId: null,
      labels: [],
      focus: "security",
      headSha: "abc1234",
      branchName: "feat/proj-1",
      prNumber: 7,
      prUrl: null,
      lastReviewedSha: null,
    };
    const reportUsage = vi.fn(async () => usageResponse);
    const api: WorkerApiClientLike = {
      resolveProject: async () => project,
      listReadyTasks: async () => [],
      claimTask: async () => ({
        ok: false,
        conflict: true,
        status: 409,
        code: "CONFLICT",
        message: "unused",
      }),
      renewLease: async () => ({
        fencingToken: 1,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }),
      reportUsage,
    };

    const ws = new FakeWebSocket();
    const { logger, entries } = createSilentLogger();
    const runner = new WorkerClientRunner(
      makeBaseConfig({ role: "reviewer", reviewFocus: "security", once: true }),
      {
        api,
        logger,
        wsFactory: () => ws,
        spawner: {
          prepareReviewWorktree: async () => ({
            cwd: "/tmp/rev",
            reviewedSha: "abc1234",
            baseSha: "0001111",
            frozenDefaultSha: "0001111",
            cleanup: async () => {},
          }),
          spawnAgent: (opts) => ({
            runId: opts.runId,
            pid: 456,
            workItemId: opts.ticket.workItemId,
            itemKey: opts.ticket.itemKey,
            branch: opts.branch,
            completion: Promise.resolve({
              exitCode: 0,
              signal: null,
              usage: {
                runId: opts.runId,
                runtime: "codex",
                model: "gpt-5",
                turnsDelta: 1,
                inputTokens: 80,
                outputTokens: 20,
                cachedTokens: 0,
                costUsdDelta: 0,
                costSource: "unpriced",
                reviewFocus: null,
              },
            }),
            terminate: () => {},
          }),
        },
      }
    );

    const runPromise = runner.start();
    await new Promise((resolve) => setTimeout(resolve, 10));
    ws.emitOpen();
    ws.emitServerMessage({
      kind: "worker_registered",
      projectId: project.id,
      clientId: "worker-test-1",
      actorId: "actor_2",
      serverTime: new Date().toISOString(),
      heartbeatIntervalMs: 30_000,
      heartbeatTimeoutMs: 90_000,
      role: "reviewer",
      reviewFocus: "security",
      readyTickets: [],
      reviewTickets: [ticket],
        backlogTickets: [],
    });

    const summary = await runPromise;
    expect(summary).toEqual({ completedCount: 1, failedCount: 0 });
    expect(reportUsage).toHaveBeenCalledTimes(1);
    expect(reportUsage).toHaveBeenCalledWith(
      "wi_1",
      expect.objectContaining({
        runtime: "codex",
        costSource: "unpriced",
        reviewFocus: "security",
      }),
      expect.objectContaining({ timeoutMs: expect.any(Number) })
    );
    expect(entries.some((entry) => entry.event === "worker_usage_reported")).toBe(true);
    const reportedLog = entries.find((entry) => entry.event === "worker_usage_reported");
    expect(reportedLog?.fields?.model).toBe("gpt-5");
    expect(reportedLog?.fields?.effort).toBeNull();
  });

  it("skips reporting empty zero-counter usage on exit.error (e.g. ENOENT) but reports non-zero partial usage", async () => {
    const ticket: WorkerReadyTicket = {
      workItemId: "wi_enoent",
      itemKey: "PROJ-9",
      title: "Spawn failure",
      type: "bug",
      status: "ready",
      priority: 1,
      lane: null,
      targetRepoId: null,
      labels: [],
    };
    const reportUsage = vi.fn(async () => usageResponse);
    const api: WorkerApiClientLike = {
      resolveProject: async () => project,
      listReadyTasks: async () => [ticket],
      claimTask: async () => ({
        ok: true,
        leaseId: "lease_enoent",
        fencingToken: 1,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        recommendedBranch: "fix/proj-9",
      }),
      renewLease: async () => ({
        fencingToken: 1,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }),
      reportUsage,
    };

    const ws1 = new FakeWebSocket();
    const { logger: logger1, entries: entries1 } = createSilentLogger();
    const runner1 = new WorkerClientRunner(makeBaseConfig({ role: "builder", once: true }), {
      api,
      logger: logger1,
      wsFactory: () => ws1,
      spawner: {
        prepareWorktree: async () => "/tmp/repo",
        spawnAgent: (opts) => ({
          runId: opts.runId,
          pid: null,
          workItemId: opts.ticket.workItemId,
          itemKey: opts.ticket.itemKey,
          branch: opts.branch,
          completion: Promise.resolve({
            exitCode: null,
            signal: null,
            error: Object.assign(new Error("spawn missing-bin ENOENT"), { code: "ENOENT" }),
            usage: {
              runId: opts.runId,
              runtime: "claude",
              model: "sonnet",
              effort: null,
              turnsDelta: 0,
              inputTokens: 0,
              outputTokens: 0,
              cachedTokens: 0,
              costUsdDelta: 0,
              costSource: "unpriced",
              reviewFocus: null,
            },
          }),
          terminate: () => {},
        }),
      },
    });

    const run1 = runner1.start();
    await new Promise((resolve) => setTimeout(resolve, 10));
    ws1.emitOpen();
    ws1.emitServerMessage({
      kind: "worker_registered",
      projectId: project.id,
      clientId: "worker-test-1",
      actorId: "actor_1",
      serverTime: new Date().toISOString(),
      heartbeatIntervalMs: 30_000,
      heartbeatTimeoutMs: 90_000,
      role: "builder",
      reviewFocus: null,
      readyTickets: [ticket],
      reviewTickets: [],
      backlogTickets: [],
    });

    await run1;
    expect(reportUsage).not.toHaveBeenCalled();
    expect(entries1.some((entry) => entry.event === "worker_usage_reported")).toBe(false);

    const ws2 = new FakeWebSocket();
    const { logger: logger2, entries: entries2 } = createSilentLogger();
    const runner2 = new WorkerClientRunner(makeBaseConfig({ role: "builder", once: true }), {
      api,
      logger: logger2,
      wsFactory: () => ws2,
      spawner: {
        prepareWorktree: async () => "/tmp/repo",
        spawnAgent: (opts) => ({
          runId: opts.runId,
          pid: 99,
          workItemId: opts.ticket.workItemId,
          itemKey: opts.ticket.itemKey,
          branch: opts.branch,
          completion: Promise.resolve({
            exitCode: null,
            signal: null,
            error: new Error("stream broken"),
            usage: {
              runId: opts.runId,
              runtime: "agy",
              model: "gemini-3",
              effort: "high",
              turnsDelta: 1,
              inputTokens: 50,
              outputTokens: 10,
              cachedTokens: 0,
              costUsdDelta: 0,
              costSource: "unpriced",
              reviewFocus: null,
            },
          }),
          terminate: () => {},
        }),
      },
    });

    const run2 = runner2.start();
    await new Promise((resolve) => setTimeout(resolve, 10));
    ws2.emitOpen();
    ws2.emitServerMessage({
      kind: "worker_registered",
      projectId: project.id,
      clientId: "worker-test-1",
      actorId: "actor_1",
      serverTime: new Date().toISOString(),
      heartbeatIntervalMs: 30_000,
      heartbeatTimeoutMs: 90_000,
      role: "builder",
      reviewFocus: null,
      readyTickets: [ticket],
      reviewTickets: [],
      backlogTickets: [],
    });

    await run2;
    expect(reportUsage).toHaveBeenCalledTimes(1);
    const reportedLog = entries2.find((entry) => entry.event === "worker_usage_reported");
    expect(reportedLog?.fields?.model).toBe("gemini-3");
    expect(reportedLog?.fields?.effort).toBe("high");
  });

  it("captures runtime effort, modelUsage fallback without double-counting, and custom multi-turn accumulation", () => {
    const cases: Array<{
      runtime: "agy" | "claude" | "codex" | "grok" | "custom";
      lines: Record<string, unknown>[];
      expectedModel: string | null;
      expectedEffort: string | null;
    }> = [
      {
        runtime: "agy",
        lines: [
          { event: "init", init: { model: "gemini-init", effort: "low" } },
          { event: "step_update", step_update: { state: "DONE", usage: {} } },
          {
            event: "result",
            result: { model: "gemini-final", thinking_effort: "high", num_turns: 1 },
          },
        ],
        expectedModel: "gemini-final",
        expectedEffort: "high",
      },
      {
        runtime: "claude",
        lines: [
          { type: "system", subtype: "init", model: "claude-sonnet", effort: "medium" },
          { type: "result", reasoningEffort: "high", num_turns: 1 },
        ],
        expectedModel: "claude-sonnet",
        expectedEffort: "high",
      },
      {
        runtime: "codex",
        lines: [{ type: "thread.started", model: "gpt-5-codex", reasoning_effort: "xhigh" }],
        expectedModel: "gpt-5-codex",
        expectedEffort: "xhigh",
      },
      {
        runtime: "grok",
        lines: [
          { type: "system", subtype: "init", model: "grok-4", reasoning_effort: "low" },
          {
            type: "assistant",
            message: { effort: "high", usage: { inputTokens: 5, outputTokens: 2 } },
          },
        ],
        expectedModel: "grok-4",
        expectedEffort: "high",
      },
      {
        runtime: "custom",
        lines: [
          {
            type: "turn",
            model: "c-1",
            thinking_effort: "medium",
            usage: { input_tokens: 10, output_tokens: 4 },
          },
          { type: "turn", reasoning_effort: "high", usage: { input_tokens: 20, output_tokens: 6 } },
        ],
        expectedModel: "c-1",
        expectedEffort: "high",
      },
    ];

    for (const tc of cases) {
      const parser = createUsageStreamParser({
        runId: `run-effort-${tc.runtime}`,
        runtime: tc.runtime,
        effort: "default-effort",
      });
      for (const line of tc.lines) {
        parser.handleLine(JSON.stringify(line));
      }
      const finalized = UsageReportInputSchema.parse(parser.finalize());
      expect(finalized.model, tc.runtime).toBe(tc.expectedModel);
      expect(finalized.effort, tc.runtime).toBe(tc.expectedEffort);
    }

    // modelUsage fallback sums entries when event.usage is absent or empty, excluding thinking_tokens
    const fallbackParser = createUsageStreamParser({
      runId: "run-modelusage-fallback",
      runtime: "claude",
    });
    fallbackParser.handleLine(
      JSON.stringify({
        type: "result",
        num_turns: 2,
        usage: {},
        modelUsage: {
          "claude-sonnet-4-5": {
            inputTokens: 100,
            outputTokens: 20,
            thinking_tokens: 50,
            cacheReadInputTokens: 30,
          },
          "claude-haiku-4-5": {
            input_tokens: 40,
            output_tokens: 10,
            cache_read_input_tokens: 5,
          },
        },
      })
    );
    expect(UsageReportInputSchema.parse(fallbackParser.finalize())).toEqual({
      runId: "run-modelusage-fallback",
      runtime: "claude",
      model: "claude-sonnet-4-5",
      effort: null,
      turnsDelta: 2,
      inputTokens: 140,
      outputTokens: 30,
      cachedTokens: 35,
      costUsdDelta: 0,
      costSource: "unpriced",
      reviewFocus: null,
    });

    // Does NOT double-count modelUsage when event.usage already has token counts
    const noDoubleParser = createUsageStreamParser({
      runId: "run-modelusage-no-double",
      runtime: "claude",
    });
    noDoubleParser.handleLine(
      JSON.stringify({
        type: "result",
        num_turns: 1,
        usage: { input_tokens: 50, output_tokens: 15, cache_read_input_tokens: 5 },
        modelUsage: {
          "claude-sonnet-4-5": {
            inputTokens: 50,
            outputTokens: 15,
            cacheReadInputTokens: 5,
          },
        },
      })
    );
    expect(UsageReportInputSchema.parse(noDoubleParser.finalize())).toEqual({
      runId: "run-modelusage-no-double",
      runtime: "claude",
      model: "claude-sonnet-4-5",
      effort: null,
      turnsDelta: 1,
      inputTokens: 50,
      outputTokens: 15,
      cachedTokens: 5,
      costUsdDelta: 0,
      costSource: "unpriced",
      reviewFocus: null,
    });

    // custom accumulates multi-turn non-terminal frames and lets terminal result summarize cleanly
    const customAccum = createUsageStreamParser({
      runId: "run-custom-accum",
      runtime: "custom",
    });
    customAccum.handleLine(
      JSON.stringify({ usage: { input_tokens: 100, output_tokens: 20 }, cost_usd: 0.01 })
    );
    customAccum.handleLine(
      JSON.stringify({ usage: { input_tokens: 200, output_tokens: 30 }, cost_usd: 0.02 })
    );
    expect(UsageReportInputSchema.parse(customAccum.finalize())).toEqual({
      runId: "run-custom-accum",
      runtime: "custom",
      model: null,
      effort: null,
      turnsDelta: 2,
      inputTokens: 300,
      outputTokens: 50,
      cachedTokens: 0,
      costUsdDelta: 0.03,
      costSource: "reported",
      reviewFocus: null,
    });
    customAccum.handleLine(
      JSON.stringify({
        type: "result",
        num_turns: 2,
        total_cost_usd: 0.05,
        usage: { input_tokens: 320, output_tokens: 55, cached_tokens: 10 },
      })
    );
    expect(UsageReportInputSchema.parse(customAccum.finalize())).toEqual({
      runId: "run-custom-accum",
      runtime: "custom",
      model: null,
      effort: null,
      turnsDelta: 2,
      inputTokens: 320,
      outputTokens: 55,
      cachedTokens: 10,
      costUsdDelta: 0.05,
      costSource: "reported",
      reviewFocus: null,
    });
  });

  it("drops ignored config.effort on claude in spawnAgentProcess while keeping agentArgs effort", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "projectz-effort-spawn-"));
    tempDirs.push(dir);
    const binPath = path.join(dir, "noop-agent.mjs");
    await writeFile(binPath, `#!/usr/bin/env node\nconsole.log("ok");\n`, {
      encoding: "utf8",
      mode: 0o755,
    });
    const { logger } = createSilentLogger();
    const ticket: WorkerReadyTicket = {
      workItemId: "wi_eff",
      itemKey: "PROJ-E",
      title: "Effort test",
      type: "feature",
      status: "ready",
      priority: 1,
      lane: null,
      targetRepoId: null,
      labels: [],
    };
    const projectObj = { id: "proj_1", key: "PROJ", name: "Project" };

    const ignoredHandle = spawnAgentProcess({
      runId: "run-eff-ignored",
      config: makeBaseConfig({
        runtime: "claude",
        model: "claude-sonnet",
        effort: "high",
        agentBin: binPath,
        repoDir: dir,
      }),
      project: projectObj,
      ticket,
      cwd: dir,
      branch: "feat/eff",
      prompt: "ignored",
      logger,
    });
    const ignoredExit = await ignoredHandle.completion;
    expect(ignoredExit.usage?.model).toBe("claude-sonnet");
    expect(ignoredExit.usage?.effort).toBeNull();

    const explicitHandle = spawnAgentProcess({
      runId: "run-eff-explicit",
      config: makeBaseConfig({
        runtime: "claude",
        model: "claude-sonnet",
        effort: "low",
        agentArgs: ["--model=arg-model", "--effort", "xhigh"],
        agentBin: binPath,
        repoDir: dir,
      }),
      project: projectObj,
      ticket,
      cwd: dir,
      branch: "feat/eff",
      prompt: "ignored",
      logger,
    });
    const explicitExit = await explicitHandle.completion;
    expect(explicitExit.usage?.model).toBe("arg-model");
    expect(explicitExit.usage?.effort).toBe("xhigh");
  });
});
