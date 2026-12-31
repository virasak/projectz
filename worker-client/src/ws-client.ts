import {
  WORKER_HEARTBEAT_INTERVAL_MS,
  WORKER_LOG_MAX_BATCH_SIZE,
  type WorkerActiveJob,
  type WorkerAgentRuntime,
  type WorkerClientRole,
  type WorkerClientToServerMessage,
  type WorkerLogInput,
  type WorkerServerToClientMessage,
  WorkerServerToClientMessageSchema,
} from "../../src/domain/worker-protocol";
import { DomainError } from "../../src/lib/errors";
import { parseJsonWithSchema } from "../../src/lib/json";
import type { WorkerLogger } from "./logger";

const WS_OPEN = 1;
const WS_CONNECTING = 0;

export interface WorkerWebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: "open" | "message" | "close" | "error",
    listener: (event: unknown) => void
  ): void;
}

export type WorkerWebSocketFactory = (
  url: string,
  options: { headers: Record<string, string> }
) => WorkerWebSocketLike;

export interface WorkerHeartbeatStatusSnapshot {
  status: "idle" | "busy" | "draining";
  activeJobs: WorkerActiveJob[];
  completedCount?: number;
  failedCount?: number;
}

export interface WorkerWebSocketClientOptions {
  baseUrl: string;
  projectId: string;
  clientId: string;
  name: string;
  hostname: string;
  lane?: string;
  role?: WorkerClientRole;
  reviewFocus?: string;
  isAdvisory?: boolean;
  runtime: WorkerAgentRuntime;
  model?: string;
  effort?: string;
  maxConcurrency: number;
  version?: string;
  token?: string;
  devActorId?: string;
  statusSupplier: () => WorkerHeartbeatStatusSnapshot;
  onMessage: (message: WorkerServerToClientMessage) => void;
  onOpen?: () => void;
  onClose?: (info: { code: number; reason: string }) => void;
  onError?: (error: Error) => void;
  logger?: WorkerLogger;
  webSocketFactory?: WorkerWebSocketFactory;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  reconnectJitterMs?: number;
  heartbeatTimeoutMs?: number;
}

const defaultWebSocketFactory: WorkerWebSocketFactory = (url, options) => {
  if (Object.keys(options.headers).length > 0) {
    return new WebSocket(url, { headers: options.headers });
  }
  return new WebSocket(url);
};

export function buildWorkerWebSocketUrl(params: {
  baseUrl: string;
  projectId: string;
  clientId: string;
  name: string;
  hostname: string;
  lane?: string;
  role?: WorkerClientRole;
  reviewFocus?: string;
  isAdvisory?: boolean;
  runtime: WorkerAgentRuntime;
  model?: string;
  effort?: string;
  maxConcurrency: number;
  version?: string;
}): string {
  const url = new URL(params.baseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = `/ws/projects/${encodeURIComponent(params.projectId)}/worker`;
  url.search = "";
  url.searchParams.set("clientId", params.clientId);
  url.searchParams.set("name", params.name);
  url.searchParams.set("hostname", params.hostname);
  if (params.lane) {
    url.searchParams.set("lane", params.lane);
  }
  if (params.role) {
    url.searchParams.set("role", params.role);
  }
  if (params.role === "reviewer") {
    if (params.reviewFocus) {
      url.searchParams.set("reviewFocus", params.reviewFocus);
    }
    url.searchParams.set("isAdvisory", String(Boolean(params.isAdvisory)));
  }
  url.searchParams.set("runtime", params.runtime);
  const model = params.model?.trim();
  if (model) {
    url.searchParams.set("model", model);
  }
  const effort = params.effort?.trim();
  if (effort) {
    url.searchParams.set("effort", effort);
  }
  url.searchParams.set("maxConcurrency", String(params.maxConcurrency));
  if (params.version) {
    url.searchParams.set("version", params.version);
  }
  return url.toString();
}

function extractMessageText(event: unknown): string | null {
  if (typeof event === "object" && event !== null && "data" in event) {
    return typeof event.data === "string" ? event.data : null;
  }
  return null;
}

function extractCloseInfo(event: unknown): { code: number; reason: string } {
  if (typeof event !== "object" || event === null) {
    return { code: 1006, reason: "" };
  }
  const code = "code" in event && typeof event.code === "number" ? event.code : 1006;
  const reason = "reason" in event && typeof event.reason === "string" ? event.reason : "";
  return { code, reason };
}

function extractError(event: unknown): Error {
  if (event instanceof Error) {
    return event;
  }
  if (typeof event === "object" && event !== null) {
    if ("error" in event && event.error instanceof Error) {
      return event.error;
    }
    if ("message" in event && typeof event.message === "string") {
      return new Error(event.message);
    }
  }
  return new Error("WebSocket error");
}

export class WorkerWebSocketClient {
  private readonly options: WorkerWebSocketClientOptions;
  private readonly webSocketFactory: WorkerWebSocketFactory;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly reconnectJitterMs: number;
  private ws: WorkerWebSocketLike | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private closedByClient = false;
  private registered = false;
  private lastPongAt: number | null = null;

  constructor(options: WorkerWebSocketClientOptions) {
    this.options = options;
    this.webSocketFactory = options.webSocketFactory ?? defaultWebSocketFactory;
    this.reconnectBaseMs = options.reconnectBaseMs ?? 1_000;
    this.reconnectMaxMs = options.reconnectMaxMs ?? 30_000;
    this.reconnectJitterMs = options.reconnectJitterMs ?? 250;
  }

  connect(): void {
    if (this.closedByClient) {
      return;
    }
    this.clearReconnectTimer();
    this.clearHeartbeatTimer();
    this.registered = false;
    this.lastPongAt = Date.now();

    const wsUrl = buildWorkerWebSocketUrl({
      baseUrl: this.options.baseUrl,
      projectId: this.options.projectId,
      clientId: this.options.clientId,
      name: this.options.name,
      hostname: this.options.hostname,
      lane: this.options.lane,
      role: this.options.role,
      reviewFocus: this.options.reviewFocus,
      isAdvisory: this.options.isAdvisory,
      runtime: this.options.runtime,
      model: this.options.model,
      effort: this.options.effort,
      maxConcurrency: this.options.maxConcurrency,
      version: this.options.version,
    });

    const headers: Record<string, string> = {};
    if (this.options.token) {
      headers.Authorization = `Bearer ${this.options.token}`;
    }
    if (this.options.devActorId) {
      headers["X-Dev-Actor-Id"] = this.options.devActorId;
    }

    const socket = this.webSocketFactory(wsUrl, { headers });
    this.ws = socket;

    socket.addEventListener("open", () => {
      if (this.ws !== socket || this.closedByClient) {
        return;
      }
      this.options.onOpen?.();
    });

    socket.addEventListener("message", (event) => {
      if (this.ws !== socket || this.closedByClient) {
        return;
      }
      const raw = extractMessageText(event);
      if (raw === null) {
        return;
      }
      let parsed: WorkerServerToClientMessage;
      try {
        parsed = parseJsonWithSchema(
          raw,
          WorkerServerToClientMessageSchema,
          "worker websocket frame"
        );
      } catch (error) {
        if (error instanceof DomainError && error.detailMessage.startsWith("Invalid JSON")) {
          this.options.logger?.warn("worker_ws_invalid_json", {
            clientId: this.options.clientId,
          });
        } else {
          this.options.logger?.warn("worker_ws_invalid_message", {
            clientId: this.options.clientId,
            issues: [
              error instanceof DomainError
                ? error.detailMessage
                : error instanceof Error
                  ? error.message
                  : String(error),
            ],
          });
        }
        return;
      }

      if (parsed.kind === "worker_registered") {
        this.registered = true;
        this.reconnectAttempt = 0;
        this.lastPongAt = Date.now();
        this.startHeartbeat(
          socket,
          parsed.heartbeatIntervalMs || WORKER_HEARTBEAT_INTERVAL_MS,
          this.options.heartbeatTimeoutMs ?? parsed.heartbeatTimeoutMs
        );
      } else if (parsed.kind === "pong") {
        this.lastPongAt = Date.now();
      }

      this.options.onMessage(parsed);
    });

    socket.addEventListener("error", (event) => {
      if (this.ws !== socket) {
        return;
      }
      const err = extractError(event);
      this.options.onError?.(err);
    });

    socket.addEventListener("close", (event) => {
      if (this.ws !== socket) {
        return;
      }
      this.ws = null;
      this.registered = false;
      this.lastPongAt = null;
      this.clearHeartbeatTimer();
      const closeInfo = extractCloseInfo(event);
      this.options.onClose?.(closeInfo);
      if (!this.closedByClient) {
        this.scheduleReconnect();
      }
    });
  }

  private startHeartbeat(socket: WorkerWebSocketLike, intervalMs: number, timeoutMs: number): void {
    this.clearHeartbeatTimer();
    const effectiveIntervalMs = Math.max(100, intervalMs);
    const effectiveTimeoutMs = Math.max(1, timeoutMs);
    this.heartbeatTimer = setInterval(() => {
      if (this.ws !== socket || this.closedByClient) {
        this.clearHeartbeatTimer();
        return;
      }
      const elapsedMs = this.lastPongAt === null ? 0 : Date.now() - this.lastPongAt;
      if (elapsedMs >= effectiveTimeoutMs) {
        this.handleHeartbeatTimeout(socket, elapsedMs, effectiveTimeoutMs);
        return;
      }
      const snapshot = this.options.statusSupplier();
      this.sendMessage({
        kind: "heartbeat",
        status: snapshot.status,
        activeJobs: snapshot.activeJobs,
        completedCount: snapshot.completedCount,
        failedCount: snapshot.failedCount,
        timestamp: new Date().toISOString(),
      });
    }, effectiveIntervalMs);
  }

  private handleHeartbeatTimeout(
    socket: WorkerWebSocketLike,
    elapsedMs: number,
    timeoutMs: number
  ): void {
    if (this.ws !== socket || this.closedByClient) {
      return;
    }
    this.options.logger?.warn("worker_ws_heartbeat_timeout", {
      clientId: this.options.clientId,
      elapsedMs,
      timeoutMs,
    });
    // Detach before closing so sync or delayed close events cannot double-reconnect.
    this.ws = null;
    this.registered = false;
    this.lastPongAt = null;
    this.clearHeartbeatTimer();
    try {
      socket.close(4000, "heartbeat_timeout");
    } catch {
      // Socket already closing or closed.
    }
    this.options.onClose?.({ code: 4000, reason: "heartbeat_timeout" });
    if (!this.closedByClient) {
      this.scheduleReconnect();
    }
  }

  private clearHeartbeatTimer(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(): void {
    this.clearReconnectTimer();
    const expDelay = Math.min(
      this.reconnectMaxMs,
      this.reconnectBaseMs * 2 ** this.reconnectAttempt
    );
    const jitter =
      this.reconnectJitterMs > 0 ? Math.floor(Math.random() * this.reconnectJitterMs) : 0;
    this.reconnectAttempt += 1;
    const delayMs = expDelay + jitter;
    this.options.logger?.info("worker_ws_reconnect_scheduled", {
      clientId: this.options.clientId,
      attempt: this.reconnectAttempt,
      delayMs,
    });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
  }

  private sendMessage(message: WorkerClientToServerMessage): boolean {
    if (!this.ws || this.ws.readyState !== WS_OPEN) {
      return false;
    }
    try {
      this.ws.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  isReady(): boolean {
    return this.registered && this.ws !== null && this.ws.readyState === WS_OPEN;
  }

  sendLogs(entries: readonly WorkerLogInput[]): boolean {
    if (entries.length === 0 || !this.isReady()) {
      return false;
    }
    for (let i = 0; i < entries.length; i += WORKER_LOG_MAX_BATCH_SIZE) {
      const chunk = entries.slice(i, i + WORKER_LOG_MAX_BATCH_SIZE);
      if (!this.sendMessage({ kind: "worker_logs", entries: chunk })) {
        return false;
      }
    }
    return true;
  }

  sendStatus(payload: WorkerHeartbeatStatusSnapshot): boolean {
    return this.sendMessage({
      kind: "worker_status",
      status: payload.status,
      activeJobs: payload.activeJobs,
      completedCount: payload.completedCount,
      failedCount: payload.failedCount,
      timestamp: new Date().toISOString(),
    });
  }

  sendSyncReady(): boolean {
    return this.sendMessage({ kind: "sync_ready" });
  }

  close(code = 1000, reason = "shutdown"): void {
    this.closedByClient = true;
    this.registered = false;
    this.lastPongAt = null;
    this.clearReconnectTimer();
    this.clearHeartbeatTimer();
    const socket = this.ws;
    this.ws = null;
    if (!socket) {
      return;
    }
    if (socket.readyState === WS_OPEN || socket.readyState === WS_CONNECTING) {
      try {
        socket.close(code, reason.slice(0, 120));
      } catch {
        // Socket already closing or closed.
      }
    }
  }
}
