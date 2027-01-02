import { describe, expect, it } from "vitest";
import {
  AcpRequestTimeoutError,
  spawnAcpProcess,
} from "../src/agents/acp";
import {
  createUsageStreamParser,
  signalSpawnedProcess,
  spawnAgentProcess,
  type WorkerClientConfig,
  type WorkerLogger,
} from "../src/index";

interface LoggedEvent {
  level: "info" | "warn" | "error";
  event: string;
  fields?: Record<string, unknown>;
}

function createTestLogger() {
  const events: LoggedEvent[] = [];
  const logger: WorkerLogger = {
    info(event, fields) {
      events.push({ level: "info", event, fields });
    },
    warn(event, fields) {
      events.push({ level: "warn", event, fields });
    },
    error(event, fields) {
      events.push({ level: "error", event, fields });
    },
  };
  return { events, logger };
}

function spawnFakeAcp(script: string, overrides: Partial<WorkerClientConfig> = {}) {
  const { events, logger } = createTestLogger();
  const config: WorkerClientConfig = {
    url: "https://example.test",
    project: "PROJZ",
    clientId: "wrk-acp-test",
    name: "acp-test-worker",
    hostname: "localhost",
    token: "secret-token",
    devActorId: "dev-actor-42",
    role: "builder",
    reviewFocus: "code",
    isAdvisory: false,
    runtime: "acp",
    agentBin: process.execPath,
    agentArgs: ["-e", script],
    model: "acp-model-1",
    skill: "projectz-builder",
    skillPath: undefined,
    mcpServer: "projectz-builder",
    repoDir: process.cwd(),
    maxConcurrency: 1,
    claimMode: "client",
    leaseTtlSeconds: 900,
    pollFallbackMs: 0,
    once: true,
    dryRun: false,
    help: false,
    ...overrides,
  };

  const handle = spawnAgentProcess({
    runId: "run_acp_1",
    config,
    project: { id: "proj_1", key: "PROJZ", name: "ProjectZ" },
    ticket: {
      workItemId: "wi_acp_1",
      itemKey: "PROJZ-99",
      title: "Test ACP",
      type: "feature",
      status: "ready",
      priority: 1,
      lane: null,
      targetRepoId: null,
      labels: [],
    },
    cwd: process.cwd(),
    branch: "feat/projz-99",
    prompt: "Implement ACP support",
    logger,
  });

  return { handle, events };
}

function attachTestLineStream(
  stream: NodeJS.ReadableStream | null,
  onLine: (line: string) => void
): () => void {
  if (!stream) {
    return () => {};
  }
  let buffer = "";
  stream.setEncoding("utf8");
  const onData = (chunk: string): void => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      let line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.endsWith("\r")) {
        line = line.slice(0, -1);
      }
      if (line.length > 0) {
        onLine(line);
      }
      newline = buffer.indexOf("\n");
    }
  };
  stream.on("data", onData);
  return () => {
    stream.off("data", onData);
    if (buffer.length > 0) {
      onLine(buffer);
      buffer = "";
    }
  };
}

function spawnAcpWithHandshakeTimeout(
  script: string,
  options: { handshakeTimeoutMs: number; model?: string | null }
) {
  const { events, logger } = createTestLogger();
  const model = options.model === undefined ? "acp-model-1" : options.model;
  const usageParser = createUsageStreamParser({
    runId: "run_acp_timeout",
    runtime: "acp",
    model,
  });
  const handle = spawnAcpProcess(
    {
      runId: "run_acp_timeout",
      command: { bin: process.execPath, args: ["-e", script] },
      cwd: process.cwd(),
      env: process.env,
      prompt: "Implement ACP support",
      workItemId: "wi_acp_1",
      itemKey: "PROJZ-99",
      mcpServer: "projectz-builder",
      mcpUrl: "https://example.test/mcp",
      authToken: "secret-token",
      devActorId: "dev-actor-42",
      model,
      effort: null,
      reviewFocus: null,
      usageParser,
      logger,
      signalProcessGroup: (child, signal) => signalSpawnedProcess(child, signal),
      attachLineStream: attachTestLineStream,
    },
    { handshakeTimeoutMs: options.handshakeTimeoutMs }
  );
  return { handle, events };
}

const LINE_READER_PRELUDE = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}
`;

describe("ACP adapter stdio integration", () => {
  it("runs the full ACP lifecycle with HTTP MCP, model selection, updates, permission auto-approval, and usage", async () => {
    const script = `
${LINE_READER_PRELUDE}
let seen = {};
let promptId = null;
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    seen.init = msg.params;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { mcpCapabilities: { http: true } },
      },
    });
    return;
  }
  if (msg.method === "session/new") {
    seen.sessionNew = msg.params;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "sess_123" },
    });
    return;
  }
  if (msg.method === "session/set_model") {
    seen.setModel = msg.params;
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/prompt") {
    promptId = msg.id;
    seen.prompt = msg.params;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Working on ticket..." },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "tool_call",
          title: "Edit file",
          status: "in_progress",
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "usage_update",
          usage: { input_tokens: 100, output_tokens: 25 },
          cost: { amount: 0.015, currency: "USD" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: "perm_1",
      method: "session/request_permission",
      params: {
        options: [
          { optionId: "deny_opt", kind: "reject_once" },
          { optionId: "once_opt", kind: "allow_once" },
          { optionId: "always_opt", kind: "allow_always" },
        ],
      },
    });
    return;
  }
  if (msg.id === "perm_1") {
    seen.permResponse = msg.result;
    process.stderr.write("ASSERTION:" + JSON.stringify(seen) + "\\n");
    send({
      jsonrpc: "2.0",
      id: promptId,
      result: {
        stopReason: "end_turn",
        usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2 },
      },
    });
  }
});
`;

    const { handle, events } = spawnFakeAcp(script);
    const result = await handle.completion;

    expect(result.exitCode).toBe(0);
    expect(result.error).toBeUndefined();
    expect(result.usage).toMatchObject({
      runId: "run_acp_1",
      runtime: "acp",
      model: "acp-model-1",
      turnsDelta: 1,
      inputTokens: 10,
      outputTokens: 5,
      cachedTokens: 2,
      costUsdDelta: 0.015,
      costSource: "reported",
    });

    const stderrAssertion = events.find(
      (entry) =>
        entry.event === "agent_stderr" &&
        typeof entry.fields?.line === "string" &&
        entry.fields.line.startsWith("ASSERTION:")
    );
    expect(stderrAssertion).toBeDefined();
    const seen = JSON.parse(String(stderrAssertion?.fields?.line).slice("ASSERTION:".length));
    expect(seen.init.protocolVersion).toBe(1);
    expect(seen.sessionNew.mcpServers).toEqual([
      {
        type: "http",
        name: "projectz-builder",
        url: "https://example.test/mcp",
        headers: [
          { name: "Authorization", value: "Bearer secret-token" },
          { name: "x-dev-actor-id", value: "dev-actor-42" },
        ],
      },
    ]);
    expect(seen.setModel).toEqual({ sessionId: "sess_123", modelId: "acp-model-1" });
    expect(seen.prompt).toEqual({
      sessionId: "sess_123",
      prompt: [{ type: "text", text: "Implement ACP support" }],
    });
    expect(seen.permResponse).toEqual({
      outcome: { outcome: "selected", optionId: "always_opt" },
    });

    expect(events.some((e) => e.event === "acp_session_started")).toBe(true);
    expect(
      events.some((e) => e.event === "agent_stdout" && e.fields?.line === "Working on ticket...")
    ).toBe(true);
    expect(
      events.some(
        (e) => e.event === "agent_stdout" && e.fields?.line === "[tool:in_progress] Edit file"
      )
    ).toBe(true);
  });

  it("sends empty mcpServers when agent mcpCapabilities.http is false", async () => {
    const script = `
${LINE_READER_PRELUDE}
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: false } } },
    });
    return;
  }
  if (msg.method === "session/new") {
    process.stderr.write("MCPS:" + JSON.stringify(msg.params.mcpServers) + "\\n");
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_no_http" } });
    return;
  }
  if (msg.method === "session/prompt") {
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`;
    const { handle, events } = spawnFakeAcp(script, { model: undefined });
    const result = await handle.completion;

    expect(result.exitCode).toBe(0);
    const mcpLog = events.find(
      (entry) =>
        entry.event === "agent_stderr" &&
        typeof entry.fields?.line === "string" &&
        entry.fields.line.startsWith("MCPS:")
    );
    expect(mcpLog?.fields?.line).toBe("MCPS:[]");
  });

  it("warns and continues when session/set_model returns -32601", async () => {
    const script = `
${LINE_READER_PRELUDE}
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_model_err" } });
    return;
  }
  if (msg.method === "session/set_model") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: "session/set_model not supported" },
    });
    return;
  }
  if (msg.method === "session/prompt") {
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`;
    const { handle, events } = spawnFakeAcp(script);
    const result = await handle.completion;

    expect(result.exitCode).toBe(0);
    const warn = events.find((e) => e.level === "warn" && e.event === "acp_set_model_failed");
    expect(warn?.fields?.note).toBe(
      "ACP server does not support session/set_model; continuing with server/default model"
    );
  });

  it("maps non-end_turn stopReasons to exit code 1", async () => {
    for (const stopReason of ["refusal", "max_tokens"]) {
      const script = `
${LINE_READER_PRELUDE}
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_stop" } });
  } else if (msg.method === "session/prompt") {
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: ${JSON.stringify(stopReason)} } });
  }
});
`;
      const { handle, events } = spawnFakeAcp(script, { model: undefined });
      const result = await handle.completion;
      expect(result.exitCode).toBe(1);
      expect(
        events.some(
          (e) =>
            e.level === "warn" &&
            e.event === "acp_prompt_non_terminal_stop" &&
            e.fields?.stopReason === stopReason
        )
      ).toBe(true);
    }
  });

  it("responds with -32601 to unknown agent-to-client requests", async () => {
    const script = `
${LINE_READER_PRELUDE}
let promptId = null;
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_unknown_req" } });
  } else if (msg.method === "session/prompt") {
    promptId = msg.id;
    send({ jsonrpc: "2.0", id: 999, method: "fs/read_text_file", params: { path: "/etc/hosts" } });
  } else if (msg.id === 999) {
    process.stderr.write("UNKNOWN_RESP:" + JSON.stringify(msg.error) + "\\n");
    send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
  }
});
`;
    const { handle, events } = spawnFakeAcp(script, { model: undefined });
    const result = await handle.completion;

    expect(result.exitCode).toBe(0);
    const errLog = events.find(
      (e) =>
        e.event === "agent_stderr" &&
        typeof e.fields?.line === "string" &&
        e.fields.line.startsWith("UNKNOWN_RESP:")
    );
    expect(errLog).toBeDefined();
    const err = JSON.parse(String(errLog?.fields?.line).slice("UNKNOWN_RESP:".length));
    expect(err.code).toBe(-32601);
  });

  it("sends session/cancel and stops the child when terminate() is called", async () => {
    const script = `
${LINE_READER_PRELUDE}
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_cancel" } });
  } else if (msg.method === "session/prompt") {
    process.stderr.write("PROMPT_STARTED\\n");
  } else if (msg.method === "session/cancel") {
    process.stderr.write("CANCELLED:" + msg.params.sessionId + "\\n");
    process.exit(0);
  }
});
`;
    const { handle, events } = spawnFakeAcp(script, { model: undefined });

    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("Timed out waiting for PROMPT_STARTED")),
        5_000
      );
      const timer = setInterval(() => {
        if (events.some((e) => e.event === "agent_stderr" && e.fields?.line === "PROMPT_STARTED")) {
          clearInterval(timer);
          clearTimeout(timeout);
          resolve();
        }
      }, 20);
    });

    handle.terminate("SIGTERM");
    const result = await handle.completion;
    expect(
      events.some((e) => e.event === "agent_stderr" && e.fields?.line === "CANCELLED:sess_cancel")
    ).toBe(true);
    expect(result.exitCode !== null || result.signal !== null).toBe(true);
  });

  it("resolves cleanly when the agent crashes mid-prompt", async () => {
    const script = `
${LINE_READER_PRELUDE}
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_crash" } });
  } else if (msg.method === "session/prompt") {
    process.exit(42);
  }
});
`;
    const { handle } = spawnFakeAcp(script, { model: undefined });
    const result = await handle.completion;

    expect(result.exitCode).toBe(42);
    expect(result.error?.message).toContain("exited before session/prompt completed");
  });

  it("terminates cleanly after grace period if agent ignores stdin EOF after end_turn", async () => {
    const script = `
${LINE_READER_PRELUDE}
setInterval(() => {}, 10000);
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_linger" } });
  } else if (msg.method === "session/prompt") {
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`;
    const { handle } = spawnFakeAcp(script, { model: undefined });
    const start = Date.now();
    const result = await handle.completion;
    const elapsedMs = Date.now() - start;

    expect(result.exitCode).toBe(0);
    expect(elapsedMs).toBeGreaterThanOrEqual(1_800);
    expect(elapsedMs).toBeLessThan(8_000);
  });

  function requirePid(pid: number | null): number {
    if (pid === null) {
      throw new Error("expected ACP child pid");
    }
    return pid;
  }

  function expectProcessGone(pid: number): void {
    try {
      process.kill(pid, 0);
    } catch (error) {
      expect((error as NodeJS.ErrnoException).code).toBe("ESRCH");
      return;
    }
    throw new Error(`expected pid ${pid} to be gone (ESRCH)`);
  }

  const IGNORE_SIGTERM_PRELUDE = `
process.on("SIGTERM", () => {});
setInterval(() => {}, 60_000);
${LINE_READER_PRELUDE}
`;

  it("escalates to SIGKILL when the child ignores SIGTERM after session/prompt completion", {
    timeout: 20_000,
  }, async () => {
    const script = `
${IGNORE_SIGTERM_PRELUDE}
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_ignore_term" } });
  } else if (msg.method === "session/prompt") {
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`;
    const { handle, events } = spawnFakeAcp(script, { model: undefined });
    const result = await handle.completion;

    expect(result.exitCode).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.error).toBeUndefined();
    expectProcessGone(requirePid(handle.pid));
    expect(events.some((event) => event.level === "warn" && event.event === "acp_force_kill")).toBe(
      true
    );
    expect(events.some((event) => event.event === "acp_kill_timeout")).toBe(false);
  });

  it("escalates to SIGKILL and preserves the protocol error when runProtocol rejects", {
    timeout: 20_000,
  }, async () => {
    const script = `
${IGNORE_SIGTERM_PRELUDE}
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32000, message: "init failed" },
    });
  }
});
`;
    const { handle, events } = spawnFakeAcp(script, { model: undefined });
    const result = await handle.completion;

    expect(result.signal).toBe("SIGKILL");
    expect(result.error?.message).toContain("init failed");
    expectProcessGone(requirePid(handle.pid));
    expect(events.some((event) => event.level === "warn" && event.event === "acp_force_kill")).toBe(
      true
    );
    expect(events.some((event) => event.event === "acp_kill_timeout")).toBe(false);
  });

  it("terminate(SIGKILL) still reaches the child while SIGTERM escalation is in progress", {
    timeout: 20_000,
  }, async () => {
    const script = `
${IGNORE_SIGTERM_PRELUDE}
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_force_kill" } });
  } else if (msg.method === "session/prompt") {
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    process.stderr.write("PROMPT_DONE\\n");
  }
});
`;
    const { handle, events } = spawnFakeAcp(script, { model: undefined });
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("Timed out waiting for PROMPT_DONE")),
        5_000
      );
      const timer = setInterval(() => {
        if (
          events.some(
            (event) => event.event === "agent_stderr" && event.fields?.line === "PROMPT_DONE"
          )
        ) {
          clearInterval(timer);
          clearTimeout(timeout);
          resolve();
        }
      }, 20);
    });

    await new Promise((resolve) => setTimeout(resolve, 2_500));
    const pid = requirePid(handle.pid);
    expect(() => process.kill(pid, 0)).not.toThrow();
    const started = Date.now();
    handle.terminate("SIGKILL");
    const result = await handle.completion;

    expect(Date.now() - started).toBeLessThan(1_500);
    expect(result.exitCode).toBe(0);
    expect(result.signal).toBeNull();
    expectProcessGone(pid);
  });

  it("times out a hung initialize, including non-JSON stdout noise, and stops the child", async () => {
    const handshakeTimeoutMs = 200;
    const script = `
${LINE_READER_PRELUDE}
setInterval(() => {}, 10_000);
process.stdout.write("still waiting for interactive auth\\n");
setInterval(() => {
  process.stdout.write("still waiting for interactive auth\\n");
}, 20);
rl.on("line", () => {});
`;
    const { handle, events } = spawnAcpWithHandshakeTimeout(script, { handshakeTimeoutMs });
    const result = await handle.completion;

    expect(result.error).toBeInstanceOf(AcpRequestTimeoutError);
    expect(result.error?.message).toBe(
      `ACP 'initialize' request timed out after ${handshakeTimeoutMs}ms`
    );
    expect(
      events.some(
        (event) =>
          event.level === "warn" &&
          event.event === "acp_request_timeout" &&
          event.fields?.method === "initialize" &&
          event.fields?.timeoutMs === handshakeTimeoutMs
      )
    ).toBe(true);
    expect(
      events.some(
        (event) =>
          event.event === "agent_stdout" &&
          event.fields?.line === "still waiting for interactive auth"
      )
    ).toBe(true);
    expectProcessGone(requirePid(handle.pid));
  });

  it("times out a hung session/new and stops the child", async () => {
    const handshakeTimeoutMs = 200;
    const script = `
${LINE_READER_PRELUDE}
setInterval(() => {}, 10_000);
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  }
});
`;
    const { handle, events } = spawnAcpWithHandshakeTimeout(script, { handshakeTimeoutMs });
    const result = await handle.completion;

    expect(result.error).toBeInstanceOf(AcpRequestTimeoutError);
    expect(result.error?.message).toBe(
      `ACP 'session/new' request timed out after ${handshakeTimeoutMs}ms`
    );
    expect(
      events.some(
        (event) =>
          event.level === "warn" &&
          event.event === "acp_request_timeout" &&
          event.fields?.method === "session/new" &&
          event.fields?.timeoutMs === handshakeTimeoutMs
      )
    ).toBe(true);
    expectProcessGone(requirePid(handle.pid));
  });

  it("times out a hung session/set_model without calling session/prompt and stops the child", async () => {
    const handshakeTimeoutMs = 200;
    const script = `
${LINE_READER_PRELUDE}
setInterval(() => {}, 10_000);
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_model_hang" } });
    return;
  }
  if (msg.method === "session/prompt") {
    process.stderr.write("PROMPT_CALLED\\n");
  }
});
`;
    const { handle, events } = spawnAcpWithHandshakeTimeout(script, { handshakeTimeoutMs });
    const result = await handle.completion;

    expect(result.error).toBeInstanceOf(AcpRequestTimeoutError);
    expect(result.error?.message).toBe(
      `ACP 'session/set_model' request timed out after ${handshakeTimeoutMs}ms`
    );
    expect(events.some((event) => event.event === "acp_set_model_failed")).toBe(false);
    expect(
      events.some((event) => event.event === "agent_stderr" && event.fields?.line === "PROMPT_CALLED")
    ).toBe(false);
    expectProcessGone(requirePid(handle.pid));
  });

  it("lets session/prompt run longer than the handshake timeout", async () => {
    const handshakeTimeoutMs = 200;
    const script = `
${LINE_READER_PRELUDE}
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_slow_prompt" } });
  } else if (msg.method === "session/prompt") {
    setTimeout(() => {
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }, ${handshakeTimeoutMs + 250});
  }
});
`;
    const { handle, events } = spawnAcpWithHandshakeTimeout(script, {
      handshakeTimeoutMs,
      model: null,
    });
    const started = Date.now();
    const result = await handle.completion;

    expect(result.exitCode).toBe(0);
    expect(result.error).toBeUndefined();
    expect(Date.now() - started).toBeGreaterThan(handshakeTimeoutMs);
    expect(events.some((event) => event.event === "acp_request_timeout")).toBe(false);
  });

  it("uses promptResult usage and cost without double-counting streaming usage_update", async () => {
    const script = `
${LINE_READER_PRELUDE}
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_no_double_count" } });
  } else if (msg.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "usage_update",
          usage: { input_tokens: 100, output_tokens: 25 },
          cost: { amount: 0.015, currency: "USD" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        stopReason: "end_turn",
        usage: { inputTokens: 12, outputTokens: 7, cacheReadTokens: 3 },
        cost: { amount: 0.04, currency: "USD" },
      },
    });
  }
});
`;
    const { handle } = spawnFakeAcp(script, { model: undefined });
    const result = await handle.completion;

    expect(result.exitCode).toBe(0);
    expect(result.usage).toMatchObject({
      turnsDelta: 1,
      inputTokens: 12,
      outputTokens: 7,
      cachedTokens: 3,
      costUsdDelta: 0.04,
      costSource: "reported",
    });
  });

  it("retains streaming usage_update totals when promptResult omits usage and cost", async () => {
    const script = `
${LINE_READER_PRELUDE}
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_fallback_both" } });
  } else if (msg.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "usage_update",
          usage: { input_tokens: 100, output_tokens: 25 },
          cost: { amount: 0.015, currency: "USD" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn" },
    });
  }
});
`;
    const { handle } = spawnFakeAcp(script, { model: undefined });
    const result = await handle.completion;

    expect(result.exitCode).toBe(0);
    expect(result.usage).toMatchObject({
      turnsDelta: 1,
      inputTokens: 100,
      outputTokens: 25,
      cachedTokens: 0,
      costUsdDelta: 0.015,
      costSource: "reported",
    });
  });

  it("retains streaming tokens and replaces cost when promptResult reports only cost", async () => {
    const script = `
${LINE_READER_PRELUDE}
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_cost_only" } });
  } else if (msg.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "usage_update",
          usage: { input_tokens: 100, output_tokens: 25 },
          cost: { amount: 0.015, currency: "USD" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        stopReason: "end_turn",
        cost: { amount: 0.05 },
      },
    });
  }
});
`;
    const { handle } = spawnFakeAcp(script, { model: undefined });
    const result = await handle.completion;

    expect(result.exitCode).toBe(0);
    expect(result.usage).toMatchObject({
      turnsDelta: 1,
      inputTokens: 100,
      outputTokens: 25,
      cachedTokens: 0,
      costUsdDelta: 0.05,
      costSource: "reported",
    });
  });
});
