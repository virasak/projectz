type LogLevel = "info" | "warn" | "error";

function serializeLogField(value: unknown): unknown {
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
    normalized[key] = serializeLogField(value);
  }
  return normalized;
}

function writeLog(level: LogLevel, event: string, fields?: Record<string, unknown>): void {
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

/** Emits a structured info log entry as JSON. */
export function logInfo(event: string, fields?: Record<string, unknown>): void {
  writeLog("info", event, fields);
}

/** Emits a structured warning log entry as JSON. */
export function logWarn(event: string, fields?: Record<string, unknown>): void {
  writeLog("warn", event, fields);
}

/** Emits a structured error log entry as JSON. */
export function logError(event: string, fields?: Record<string, unknown>): void {
  writeLog("error", event, fields);
}
