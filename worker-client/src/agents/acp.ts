import { spawn } from "node:child_process";
import {
  asNonNegativeFinite,
  extractContentBlocksText,
  isRecord,
  readCostUsd,
  readUsageTokens,
  truncateLogLine,
} from "./helpers";
import { executableStartupMethods } from "./process";
import type { AgentSpawnContext, AgentSpawnHandle, CodingAgentAdapter } from "./types";

export const ACP_PROTOCOL_VERSION = 1;
export const ACP_HANDSHAKE_TIMEOUT_MS = 30_000;
const ACP_CLIENT_INFO = { name: "projectz-worker", version: "1.0.0" } as const;
const ACP_CLOSE_GRACE_MS = 2_000;
const ACP_SIGTERM_GRACE_MS = 2_000;
const ACP_SIGKILL_GRACE_MS = 1_000;
const JSONRPC_METHOD_NOT_FOUND = -32601;

export class AcpRequestTimeoutError extends Error {
  readonly method: string;
  readonly timeoutMs: number;

  constructor(method: string, timeoutMs: number) {
    super(`ACP '${method}' request timed out after ${timeoutMs}ms`);
    this.name = "AcpRequestTimeoutError";
    this.method = method;
    this.timeoutMs = timeoutMs;
  }
}

export interface AcpHttpHeader {
  name: string;
  value: string;
}

export interface AcpHttpMcpServer {
  type: "http";
  name: string;
  url: string;
  headers: AcpHttpHeader[];
}

interface PendingRpcCall {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function selectPermissionOptionId(options: unknown): string | null {
  if (!Array.isArray(options)) {
    return null;
  }

  let allowOnceId: string | null = null;
  let firstAllowId: string | null = null;

  for (const option of options) {
    if (!isRecord(option)) {
      continue;
    }
    const optionId = readNonEmptyString(option.optionId);
    const kind = readNonEmptyString(option.kind);
    if (!optionId || !kind) {
      continue;
    }
    if (kind === "allow_always") {
      return optionId;
    }
    if (kind === "allow_once" && allowOnceId === null) {
      allowOnceId = optionId;
    }
    if (kind.startsWith("allow") && firstAllowId === null) {
      firstAllowId = optionId;
    }
  }

  return allowOnceId ?? firstAllowId;
}

export function mapAcpStopReasonToExitCode(stopReason: string): number {
  return stopReason === "end_turn" ? 0 : 1;
}

export function buildAcpMcpServers(
  input: {
    mcpServer: string;
    mcpUrl: string;
    authToken?: string;
    devActorId?: string;
  },
  supportsHttp: boolean
): AcpHttpMcpServer[] {
  if (!supportsHttp) {
    return [];
  }
  const name = input.mcpServer.trim();
  const url = input.mcpUrl.trim();
  if (name.length === 0 || url.length === 0) {
    return [];
  }

  const headers: AcpHttpHeader[] = [];
  const authToken = input.authToken?.trim();
  if (authToken) {
    headers.push({ name: "Authorization", value: `Bearer ${authToken}` });
  }
  const devActorId = input.devActorId?.trim();
  if (devActorId) {
    headers.push({ name: "x-dev-actor-id", value: devActorId });
  }

  return [{ type: "http", name, url, headers }];
}

function extractAcpUpdateContentText(content: unknown): string | null {
  if (typeof content === "string") {
    return truncateLogLine(content);
  }
  if (Array.isArray(content)) {
    return extractContentBlocksText(content);
  }
  if (isRecord(content) && content.type === "text" && typeof content.text === "string") {
    return truncateLogLine(content.text);
  }
  return null;
}

function formatAcpToolSummary(update: Record<string, unknown>): string | null {
  const title = readNonEmptyString(update.title);
  if (!title) {
    return null;
  }
  const status = readNonEmptyString(update.status);
  return truncateLogLine(status ? `[tool:${status}] ${title}` : `[tool] ${title}`);
}

function extractAcpCostAmount(obj: Record<string, unknown>): number | null {
  if (!isRecord(obj.cost)) {
    return null;
  }
  return asNonNegativeFinite(obj.cost.amount);
}

function formatJsonRpcErrorMessage(error: unknown): string {
  if (isRecord(error)) {
    const code = typeof error.code === "number" ? error.code : undefined;
    const message = readNonEmptyString(error.message) ?? "Unknown JSON-RPC error";
    return code !== undefined ? `JSON-RPC error ${code}: ${message}` : message;
  }
  return "Unknown JSON-RPC error";
}

function isJsonRpcId(value: unknown): value is string | number {
  return typeof value === "string" || typeof value === "number";
}

function hasAgentHttpMcpCapability(initResult: unknown): boolean {
  if (!isRecord(initResult)) {
    return false;
  }
  const capabilities = initResult.agentCapabilities;
  if (!isRecord(capabilities)) {
    return false;
  }
  const mcpCapabilities = capabilities.mcpCapabilities;
  if (!isRecord(mcpCapabilities)) {
    return false;
  }
  return mcpCapabilities.http === true;
}

export function spawnAcpProcess(
  context: AgentSpawnContext,
  options?: { handshakeTimeoutMs?: number }
): AgentSpawnHandle {
  const handshakeTimeoutMs = options?.handshakeTimeoutMs ?? ACP_HANDSHAKE_TIMEOUT_MS;
  const child = spawn(context.command.bin, context.command.args, {
    cwd: context.cwd,
    env: context.env,
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });

  const { usageParser } = context;

  const baseLogFields = {
    runId: context.runId,
    workItemId: context.workItemId,
    itemKey: context.itemKey,
  };

  const pending = new Map<number, PendingRpcCall>();
  let nextId = 1;
  let sessionId: string | null = null;
  let settled = false;
  let childExited = false;
  let exitOutcome: {
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    error?: Error;
  } | null = null;
  let closeTimer: ReturnType<typeof setTimeout> | null = null;
  let sigkillTimer: ReturnType<typeof setTimeout> | null = null;
  let hardExitTimer: ReturnType<typeof setTimeout> | null = null;
  let escalating = false;
  let pendingProtocolError: Error | null = null;
  let desiredExit: {
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    error?: Error;
  } | null = null;

  // Swallow async EPIPE/stream errors when an agent exits before draining stdin.
  child.stdin.on("error", () => {});

  const writeMessage = (payload: Record<string, unknown>): boolean => {
    if (child.stdin.destroyed || !child.stdin.writable) {
      return false;
    }
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`, "utf8");
      return true;
    } catch {
      return false;
    }
  };

  const clearPendingTimer = (entry: PendingRpcCall): void => {
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  };

  const clearAllPendingTimers = (): void => {
    for (const entry of pending.values()) {
      clearPendingTimer(entry);
    }
  };

  const rejectAllPending = (reason: Error): void => {
    for (const entry of pending.values()) {
      clearPendingTimer(entry);
      entry.reject(reason);
    }
    pending.clear();
  };

  const sendRequest = (
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number
  ): Promise<unknown> => {
    if (childExited) {
      return Promise.reject(new Error(`ACP agent exited before sending '${method}'`));
    }
    const id = nextId;
    nextId += 1;
    const message: Record<string, unknown> = {
      jsonrpc: "2.0",
      id,
      method,
    };
    if (params !== undefined) {
      message.params = params;
    }
    return new Promise<unknown>((resolve, reject) => {
      const entry: PendingRpcCall = { resolve, reject, timer: null };
      if (timeoutMs !== undefined && timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          const current = pending.get(id);
          if (!current) {
            return;
          }
          current.timer = null;
          pending.delete(id);
          context.logger.warn("acp_request_timeout", {
            ...baseLogFields,
            method,
            timeoutMs,
          });
          current.reject(new AcpRequestTimeoutError(method, timeoutMs));
        }, timeoutMs);
        entry.timer.unref();
      }
      pending.set(id, entry);
      if (!writeMessage(message)) {
        clearPendingTimer(entry);
        pending.delete(id);
        reject(new Error(`ACP agent stdin is not writable for '${method}'`));
      }
    });
  };

  const sendNotification = (method: string, params?: Record<string, unknown>): boolean => {
    const message: Record<string, unknown> = {
      jsonrpc: "2.0",
      method,
    };
    if (params !== undefined) {
      message.params = params;
    }
    return writeMessage(message);
  };

  const sendResultResponse = (id: string | number, result: Record<string, unknown>): void => {
    writeMessage({ jsonrpc: "2.0", id, result });
  };

  const sendErrorResponse = (id: string | number, code: number, message: string): void => {
    writeMessage({ jsonrpc: "2.0", id, error: { code, message } });
  };

  const handleIncomingRequest = (id: string | number, method: string, params: unknown): void => {
    if (method === "session/request_permission") {
      const options = isRecord(params) ? params.options : undefined;
      const optionId = selectPermissionOptionId(options);
      if (optionId !== null) {
        sendResultResponse(id, { outcome: { outcome: "selected", optionId } });
      } else {
        sendResultResponse(id, { outcome: { outcome: "cancelled" } });
      }
      return;
    }
    sendErrorResponse(id, JSONRPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
  };

  const handleStdoutLine = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) {
      const truncated = truncateLogLine(line);
      if (truncated !== null) {
        context.logger.info("agent_stdout", { ...baseLogFields, line: truncated });
      }
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      const truncated = truncateLogLine(line);
      if (truncated !== null) {
        context.logger.info("agent_stdout", { ...baseLogFields, line: truncated });
      }
      return;
    }

    if (!isRecord(parsed)) {
      return;
    }

    const rpcId = isJsonRpcId(parsed.id) ? parsed.id : null;
    const method = typeof parsed.method === "string" ? parsed.method : null;

    if (rpcId !== null && method !== null) {
      handleIncomingRequest(rpcId, method, parsed.params);
      return;
    }

    if (rpcId !== null && (Object.hasOwn(parsed, "result") || Object.hasOwn(parsed, "error"))) {
      const numericId = typeof rpcId === "number" ? rpcId : Number(rpcId);
      const call = pending.get(numericId);
      if (!call) {
        return;
      }
      clearPendingTimer(call);
      pending.delete(numericId);
      if (Object.hasOwn(parsed, "error") && parsed.error !== undefined) {
        call.reject(new Error(formatJsonRpcErrorMessage(parsed.error)));
      } else {
        call.resolve(parsed.result);
      }
      return;
    }

    if (method === "session/update") {
      const result = usageParser.handleLine(line);
      if (result.logLine !== null && result.logLine.length > 0) {
        context.logger.info("agent_stdout", { ...baseLogFields, line: result.logLine });
      }
      return;
    }

    const fallbackLog = truncateLogLine(line);
    if (fallbackLog !== null) {
      context.logger.info("agent_stdout", { ...baseLogFields, line: fallbackLog });
    }
  };

  const flushStdout = context.attachLineStream(child.stdout, handleStdoutLine);
  const flushStderr = context.attachLineStream(child.stderr, (line) => {
    context.logger.warn("agent_stderr", { ...baseLogFields, line });
  });

  const completion = new Promise<{
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    error?: Error;
    usage?: ReturnType<typeof usageParser.finalize>;
  }>((resolve) => {
    const clearTimers = (): void => {
      if (closeTimer !== null) {
        clearTimeout(closeTimer);
        closeTimer = null;
      }
      if (sigkillTimer !== null) {
        clearTimeout(sigkillTimer);
        sigkillTimer = null;
      }
      if (hardExitTimer !== null) {
        clearTimeout(hardExitTimer);
        hardExitTimer = null;
      }
    };

    const settle = (result: {
      exitCode: number | null;
      signal: NodeJS.Signals | null;
      error?: Error;
    }): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearAllPendingTimers();
      clearTimers();
      flushStdout();
      flushStderr();
      resolve({
        ...result,
        usage: usageParser.finalize(),
      });
    };

    const escalateTermination = (fallback: {
      exitCode: number | null;
      signal: NodeJS.Signals | null;
      error?: Error;
    }): void => {
      if (settled || escalating || childExited) {
        return;
      }
      escalating = true;
      if (closeTimer !== null) {
        clearTimeout(closeTimer);
        closeTimer = null;
      }
      context.signalProcessGroup(child, "SIGTERM");
      sigkillTimer = setTimeout(() => {
        sigkillTimer = null;
        if (settled || childExited) {
          return;
        }
        context.logger.warn("acp_force_kill", {
          ...baseLogFields,
          pid: child.pid ?? null,
        });
        context.signalProcessGroup(child, "SIGKILL");
        hardExitTimer = setTimeout(() => {
          hardExitTimer = null;
          if (settled) {
            return;
          }
          context.logger.warn("acp_kill_timeout", {
            ...baseLogFields,
            pid: child.pid ?? null,
            waitMs: ACP_SIGKILL_GRACE_MS,
          });
          settle(fallback);
        }, ACP_SIGKILL_GRACE_MS);
        hardExitTimer.unref();
      }, ACP_SIGTERM_GRACE_MS);
      sigkillTimer.unref();
    };

    child.once("error", (error) => {
      childExited = true;
      exitOutcome = { exitCode: null, signal: null, error };
      rejectAllPending(error);
      if (desiredExit) {
        settle(desiredExit);
        return;
      }
      if (pendingProtocolError) {
        settle({ exitCode: null, signal: null, error: pendingProtocolError });
        return;
      }
      settle(exitOutcome);
    });

    child.once("close", (exitCode, signal) => {
      childExited = true;
      exitOutcome = { exitCode, signal };
      if (desiredExit) {
        settle(desiredExit);
        return;
      }
      if (pendingProtocolError) {
        rejectAllPending(pendingProtocolError);
        settle({ exitCode, signal, error: pendingProtocolError });
        return;
      }
      const exitError = new Error(
        `ACP agent exited before session/prompt completed (exitCode=${String(exitCode)}, signal=${String(signal)})`
      );
      rejectAllPending(exitError);
      settle({ exitCode, signal, error: exitError });
    });

    const runProtocol = async (): Promise<void> => {
      const initResult = await sendRequest(
        "initialize",
        {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: ACP_CLIENT_INFO,
        },
        handshakeTimeoutMs
      );

      const supportsHttp = hasAgentHttpMcpCapability(initResult);
      const mcpServers = buildAcpMcpServers(
        {
          mcpServer: context.mcpServer,
          mcpUrl: context.mcpUrl,
          authToken: context.authToken,
          devActorId: context.devActorId,
        },
        supportsHttp
      );

      const newSessionResult = await sendRequest(
        "session/new",
        {
          cwd: context.cwd,
          mcpServers,
        },
        handshakeTimeoutMs
      );

      const resolvedSessionId = isRecord(newSessionResult)
        ? readNonEmptyString(newSessionResult.sessionId)
        : null;
      if (!resolvedSessionId) {
        throw new Error("ACP session/new response did not include a valid sessionId");
      }
      sessionId = resolvedSessionId;

      context.logger.info("acp_session_started", {
        ...baseLogFields,
        sessionId,
        mcpHttpEnabled: supportsHttp,
      });

      if (context.model) {
        try {
          await sendRequest(
            "session/set_model",
            {
              sessionId,
              modelId: context.model,
            },
            handshakeTimeoutMs
          );
        } catch (error) {
          if (error instanceof AcpRequestTimeoutError) {
            throw error;
          }
          const message = error instanceof Error ? error.message : String(error);
          const methodNotFound =
            message.includes(`JSON-RPC error ${JSONRPC_METHOD_NOT_FOUND}`) ||
            /method not found|unsupported method|session\/set_model.*not supported/i.test(message);
          context.logger.warn("acp_set_model_failed", {
            ...baseLogFields,
            sessionId,
            model: context.model,
            error: message,
            ...(methodNotFound
              ? {
                  note: "ACP server does not support session/set_model; continuing with server/default model",
                }
              : {}),
          });
        }
      }

      const promptResult = await sendRequest("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: context.prompt }],
      });

      if (isRecord(promptResult)) {
        usageParser.handleLine(JSON.stringify(promptResult));
      }

      const stopReason =
        (isRecord(promptResult) ? readNonEmptyString(promptResult.stopReason) : null) ?? "end_turn";
      const mappedExitCode = mapAcpStopReasonToExitCode(stopReason);
      if (mappedExitCode !== 0) {
        context.logger.warn("acp_prompt_non_terminal_stop", {
          ...baseLogFields,
          sessionId,
          stopReason,
          exitCode: mappedExitCode,
        });
      }

      desiredExit = { exitCode: mappedExitCode, signal: null };

      if (!child.stdin.destroyed && child.stdin.writable) {
        child.stdin.end();
      }

      if (childExited) {
        settle(desiredExit);
        return;
      }

      closeTimer = setTimeout(() => {
        closeTimer = null;
        escalateTermination(desiredExit ?? { exitCode: mappedExitCode, signal: null });
      }, ACP_CLOSE_GRACE_MS);
      closeTimer.unref();
    };

    void runProtocol().catch((error: unknown) => {
      const normalizedError = error instanceof Error ? error : new Error(String(error));
      if (settled) {
        return;
      }
      if (childExited || exitOutcome) {
        settle({
          exitCode: exitOutcome?.exitCode ?? null,
          signal: exitOutcome?.signal ?? null,
          error: desiredExit?.error ?? exitOutcome?.error ?? normalizedError,
        });
        return;
      }
      if (desiredExit) {
        escalateTermination(desiredExit);
        return;
      }
      pendingProtocolError = normalizedError;
      escalateTermination({
        exitCode: null,
        signal: null,
        error: normalizedError,
      });
    });
  });

  return {
    pid: child.pid ?? null,
    completion,
    terminate(signal = "SIGTERM") {
      if (settled) {
        return;
      }
      if (
        signal !== "SIGKILL" &&
        sessionId !== null &&
        !child.stdin.destroyed &&
        child.stdin.writable
      ) {
        sendNotification("session/cancel", { sessionId });
        const timer = setTimeout(() => {
          if (!settled && !childExited) {
            context.signalProcessGroup(child, signal);
          }
        }, 100);
        timer.unref();
        return;
      }
      context.signalProcessGroup(child, signal);
    },
  };
}

function hasAcpArg(args: readonly string[]): boolean {
  return args.some((arg) => arg === "acp" || arg.startsWith("acp@"));
}

function isOpencodeBin(bin: string): boolean {
  const base = bin.replace(/\\/g, "/").split("/").pop() ?? bin;
  return base === "opencode" || base.startsWith("opencode-");
}

export const acpAdapter: CodingAgentAdapter<"acp"> = {
  id: "acp",
  supportsEffort: false,
  preservesRoleTokenEnv: false,
  ...executableStartupMethods("acp", "opencode"),

  buildCommand(config, _context) {
    const bin = config.agentBin ?? "opencode";
    const args = [...config.agentArgs];
    // OpenCode's ACP mode is exposed as the `opencode acp` subcommand.
    // Prepend "acp" for the default opencode bin when not already supplied.
    if (isOpencodeBin(bin) && !hasAcpArg(args)) {
      args.unshift("acp");
    }
    return { bin, args };
  },

  spawnProcess(context) {
    return spawnAcpProcess(context);
  },

  handleUsageEvent(event, _rawLine, sink) {
    if (
      event.method === "session/update" &&
      isRecord(event.params) &&
      isRecord(event.params.update)
    ) {
      const update = event.params.update;
      const sessionUpdate = readNonEmptyString(update.sessionUpdate);

      if (sessionUpdate === "agent_message_chunk") {
        return { logLine: extractAcpUpdateContentText(update.content) };
      }

      if (sessionUpdate === "tool_call" || sessionUpdate === "tool_call_update") {
        return { logLine: formatAcpToolSummary(update) };
      }

      if (sessionUpdate === "usage_update") {
        if (isRecord(update.usage)) {
          sink.applyTurnUsage(update.usage);
        }
        const cost = extractAcpCostAmount(update);
        if (cost !== null) {
          sink.applyTurnCost(cost);
        }
        return { logLine: null };
      }

      return { logLine: null };
    }

    if (typeof event.stopReason === "string" || isRecord(event.usage)) {
      const acpCost = readCostUsd(event) === null ? extractAcpCostAmount(event) : null;
      const summaryEvent = acpCost !== null ? { ...event, total_cost_usd: acpCost } : event;
      sink.applyFinalSummary(summaryEvent);
      if (
        typeof event.stopReason === "string" ||
        (isRecord(event.usage) && readUsageTokens(event.usage).hasAny)
      ) {
        sink.incrementTurns(1);
      }
      return { logLine: null };
    }

    return { logLine: null };
  },
};
