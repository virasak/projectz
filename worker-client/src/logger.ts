export interface WorkerLogger {
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

function serializeField(value: unknown): unknown {
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      stack: value.stack,
    };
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

function emitLog(
  level: "info" | "warn" | "error",
  event: string,
  fields?: Record<string, unknown>
): void {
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
