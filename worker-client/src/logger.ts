import {
  WORKER_LOG_MAX_BATCH_SIZE,
  WORKER_LOG_MAX_MESSAGE_LENGTH,
  type WorkerLogInput,
  type WorkerLogLevel,
} from "../../src/domain/worker-protocol";

export interface WorkerLogger {
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

export const IMPORTANT_WORKER_EVENTS: ReadonlySet<string> = new Set([
  "worker_job_started",
  "worker_agent_spawned",
  "worker_agent_exited",
  "worker_job_failed",
  "worker_claim_error",
  "worker_claim_failed",
  "worker_lease_renew_failed",
  "worker_lease_lost",
  "worker_review_job_started",
  "worker_review_agent_spawned",
  "worker_review_agent_exited",
  "worker_review_job_failed",
  "worker_review_claim_error",
  "worker_review_actor_separation",
  "worker_review_claim_failed",
  "worker_review_lease_renew_failed",
  "worker_review_lease_lost",
  "worker_review_worktree_cleanup_failed",
  "worker_stop_grace_timeout",
  "worker_stop_force_kill",
  "worker_stop_kill_timeout",
  "worker_signal_received",
  "worker_server_error",
  "worker_dry_run_ticket",
  "worker_dry_run_review_ticket",
  "worker_shutdown_complete",
]);

const SECRET_KEY_PATTERN = /token|secret|password|authorization/i;
const OMITTED_DETAIL_KEYS = new Set(["clientId", "line", "workItemId", "itemKey", "runId"]);
const SUMMARY_FIELD_KEYS = [
  "itemKey",
  "branch",
  "focus",
  "pid",
  "exitCode",
  "signal",
  "status",
  "code",
] as const;

function serializeError(error: Error): Record<string, unknown> {
  return {
    name: error.name,
    message: error.message,
    stack: error.stack,
  };
}

function serializeField(value: unknown): unknown {
  if (value instanceof Error) {
    return serializeError(value);
  }
  return value;
}

function normalizeFields(fields?: Record<string, unknown>): Record<string, unknown> {
  if (!fields) {
    return {};
  }
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    normalized[key] = serializeField(value);
  }
  return normalized;
}

function emitLog(level: WorkerLogLevel, event: string, fields?: Record<string, unknown>): void {
  const payload = JSON.stringify({
    level,
    event,
    timestamp: new Date().toISOString(),
    ...normalizeFields(fields),
  });
  if (level === "error") {
    console.error(payload);
    return;
  }
  if (level === "warn") {
    console.warn(payload);
    return;
  }
  console.info(payload);
}

export function createConsoleWorkerLogger(): WorkerLogger {
  return {
    info(event, fields) {
      emitLog("info", event, fields);
    },
    warn(event, fields) {
      emitLog("warn", event, fields);
    },
    error(event, fields) {
      emitLog("error", event, fields);
    },
  };
}

function redactObject(value: object, seen: WeakSet<object>): Record<string, unknown> {
  const redacted: Record<string, unknown> = {};
  for (const [key, entryValue] of Object.entries(value)) {
    if (entryValue === undefined) {
      continue;
    }
    redacted[key] = SECRET_KEY_PATTERN.test(key)
      ? "[REDACTED]"
      : redactLogDetails(entryValue, seen);
  }
  return redacted;
}

export function redactLogDetails(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (value instanceof Error) {
    return serializeError(value);
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactLogDetails(item, seen));
    }
    return redactObject(value, seen);
  } finally {
    seen.delete(value);
  }
}

function extractTopLevelString(
  fields: Record<string, unknown> | undefined,
  key: string,
  maxLength: number
): string | null {
  const raw = fields?.[key];
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  return trimmed.slice(0, maxLength);
}

function extractErrorMessage(value: unknown): string | null {
  if (value instanceof Error) {
    return value.message.trim() || value.name;
  }
  if (typeof value === "object" && value !== null && "message" in value) {
    if (typeof value.message === "string" && value.message.trim().length > 0) {
      return value.message.trim();
    }
  }
  return null;
}

function formatDaemonMessage(event: string, fields?: Record<string, unknown>): string {
  if (!fields) {
    return event;
  }
  const parts: string[] = [event];
  for (const key of SUMMARY_FIELD_KEYS) {
    const value = fields[key];
    if (value === undefined || value === null || value === "") {
      continue;
    }
    if (key === "itemKey" && typeof value === "string") {
      parts.push(value);
    } else if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      parts.push(`${key}=${String(value)}`);
    }
  }

  const errorMessage = extractErrorMessage(fields.error);
  const directMessage =
    typeof fields.message === "string" && fields.message.trim().length > 0
      ? fields.message.trim()
      : null;

  if (directMessage && directMessage !== errorMessage) {
    parts.push(directMessage);
  }
  if (errorMessage) {
    parts.push(`error=${errorMessage}`);
  }
  return parts.join(" ");
}

function truncateMessage(message: string): string {
  if (message.length <= WORKER_LOG_MAX_MESSAGE_LENGTH) {
    return message;
  }
  return message.slice(0, WORKER_LOG_MAX_MESSAGE_LENGTH);
}

function buildDetails(fields?: Record<string, unknown>): Record<string, unknown> | null {
  if (!fields) {
    return null;
  }
  const filtered: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (OMITTED_DETAIL_KEYS.has(key) || value === undefined) {
      continue;
    }
    filtered[key] = value;
  }
  if (Object.keys(filtered).length === 0) {
    return null;
  }
  const redacted = redactObject(filtered, new WeakSet<object>([fields, filtered]));
  return Object.keys(redacted).length > 0 ? redacted : null;
}

export function formatWorkerLogEntry(
  level: WorkerLogLevel,
  event: string,
  fields?: Record<string, unknown>
): WorkerLogInput {
  const normalizedEvent = event.trim().slice(0, 80) || "worker_log";
  const workItemId = extractTopLevelString(fields, "workItemId", 120);
  const itemKey = extractTopLevelString(fields, "itemKey", 64);
  const runId = extractTopLevelString(fields, "runId", 120);
  const details = buildDetails(fields);
  const timestamp = new Date().toISOString();

  if (normalizedEvent === "agent_stdout") {
    return {
      kind: "log",
      level: "info",
      stream: "stdout",
      event: normalizedEvent,
      message: truncateMessage(String(fields?.line ?? "")),
      workItemId,
      itemKey,
      runId,
      details,
      timestamp,
    };
  }

  if (normalizedEvent === "agent_stderr") {
    return {
      kind: "log",
      level: "warn",
      stream: "stderr",
      event: normalizedEvent,
      message: truncateMessage(String(fields?.line ?? "")),
      workItemId,
      itemKey,
      runId,
      details,
      timestamp,
    };
  }

  return {
    kind: IMPORTANT_WORKER_EVENTS.has(normalizedEvent) ? "event" : "log",
    level,
    stream: "daemon",
    event: normalizedEvent,
    message: truncateMessage(formatDaemonMessage(normalizedEvent, fields)),
    workItemId,
    itemKey,
    runId,
    details,
    timestamp,
  };
}

export interface WorkerLogForwarderOptions {
  sendBatch: (entries: WorkerLogInput[]) => boolean;
  canSend: () => boolean;
  flushIntervalMs?: number;
  batchSize?: number;
  maxPending?: number;
}

export class WorkerLogForwarder {
  private readonly sendBatch: (entries: WorkerLogInput[]) => boolean;
  private readonly canSend: () => boolean;
  private readonly flushIntervalMs: number;
  private readonly batchSize: number;
  private readonly maxPending: number;
  private readonly queue: WorkerLogInput[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(options: WorkerLogForwarderOptions) {
    this.sendBatch = options.sendBatch;
    this.canSend = options.canSend;
    this.flushIntervalMs = Math.max(1, options.flushIntervalMs ?? 250);
    this.batchSize = Math.min(WORKER_LOG_MAX_BATCH_SIZE, Math.max(1, options.batchSize ?? 25));
    this.maxPending = Math.max(1, options.maxPending ?? 200);
  }

  enqueue(entry: WorkerLogInput): void {
    if (this.disposed) {
      return;
    }
    this.queue.push(entry);
    this.evictOverflow();

    if (
      this.canSend() &&
      (entry.kind === "event" || entry.level === "error" || this.queue.length >= this.batchSize)
    ) {
      this.flush();
      return;
    }

    this.scheduleFlush();
  }

  flush(): void {
    this.clearFlushTimer();
    while (this.canSend() && this.queue.length > 0) {
      const batch = this.queue.slice(0, this.batchSize);
      const sent = this.sendBatch(batch);
      if (!sent) {
        return;
      }
      this.queue.splice(0, batch.length);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.clearFlushTimer();
  }

  private evictOverflow(): void {
    while (this.queue.length > this.maxPending) {
      const oldestLogIndex = this.queue.findIndex((item) => item.kind === "log");
      if (oldestLogIndex >= 0) {
        this.queue.splice(oldestLogIndex, 1);
      } else {
        this.queue.shift();
      }
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== null || this.disposed) {
      return;
    }
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flush();
    }, this.flushIntervalMs);
    this.flushTimer.unref?.();
  }

  private clearFlushTimer(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }
}

export function createForwardingWorkerLogger(
  baseLogger: WorkerLogger,
  onEntry: (entry: WorkerLogInput) => void
): WorkerLogger {
  let forwarding = false;

  const emit = (level: WorkerLogLevel, event: string, fields?: Record<string, unknown>): void => {
    baseLogger[level](event, fields);
    if (forwarding) {
      return;
    }
    forwarding = true;
    try {
      onEntry(formatWorkerLogEntry(level, event, fields));
    } catch {
      // Sink errors must not recurse or break local logging.
    } finally {
      forwarding = false;
    }
  };

  return {
    info(event, fields) {
      emit("info", event, fields);
    },
    warn(event, fields) {
      emit("warn", event, fields);
    },
    error(event, fields) {
      emit("error", event, fields);
    },
  };
}
