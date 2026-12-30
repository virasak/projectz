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

export interface ConsoleWorkerLoggerOptions {
  color?: boolean;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  stdoutIsTTY?: boolean;
  stderrIsTTY?: boolean;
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

const REDACTED = "[REDACTED]";
const SECRET_KEY_PATTERN =
  /token|secret|password|authorization|api[_-]?key|private[_-]?key|cookie|credential/i;
const TOKEN_USAGE_COUNTER_KEYS: ReadonlySet<string> = new Set([
  "inputTokens",
  "outputTokens",
  "cachedTokens",
  "input_tokens",
  "output_tokens",
  "cached_tokens",
  "cache_read_tokens",
  "thinking_tokens",
  "total_tokens",
]);
const PREFIXED_TOKEN_PATTERN = /\b(?:apm|pz)_[A-Za-z0-9._~+/=-]+/g;
const BEARER_PREFIX_PATTERN = /\b(Bearer[ \t]+)/gi;
const BEARER_TOKEN_HEAD_PATTERN = /[A-Za-z0-9._~+/=-]+/y;
const BEARER_PROSE_WORDS: ReadonlySet<string> = new Set([
  "token",
  "tokens",
  "auth",
  "authentication",
  "header",
  "headers",
  "scheme",
  "session",
  "sessions",
  "credential",
  "credentials",
  "prefix",
  "format",
  "required",
  "missing",
  "invalid",
  "expired",
  "of",
  "is",
  "was",
  "are",
]);
const KEY_VALUE_PREFIX_PATTERN = /((?:\\?["'])?)([A-Za-z0-9_.-]+)\1([ \t]*[:=][ \t]*)/g;
const AUTHORIZATION_SCHEME_PATTERN = /(bearer|basic|digest|token)([ \t]+)/iy;
const IGNORED_SECRET_VALUES: ReadonlySet<string> = new Set([
  "",
  "true",
  "false",
  "null",
  "undefined",
  "[redacted]",
]);
const SHORT_NUMERIC_PATTERN = /^\d{1,6}$/;
const TOKEN_CONTINUATION_PATTERN = /[A-Za-z0-9_~+/=-]/;
const UNQUOTED_STOP_CHARS = new Set([" ", "\t", "\r", "\n", '"', "'", ",", ";", ")", "}", "&"]);
const COOKIE_STOP_CHARS = new Set(["\r", "\n", ")", "}", '"', "'"]);
const DIGEST_STOP_CHARS = new Set(["\r", "\n", ";", ")", "}", '"', "'"]);
const REDACTED_BOUNDARY_CHARS = new Set([
  " ",
  "\t",
  "\r",
  "\n",
  '"',
  "'",
  "\\",
  ",",
  ";",
  ":",
  ")",
  "}",
  "]",
  "&",
  "!",
  "?",
]);
const COOKIE_REDACTED_BOUNDARY_CHARS = new Set([
  " ",
  "\t",
  "\r",
  "\n",
  '"',
  "'",
  "\\",
  ";",
  ":",
  ")",
  "}",
  "]",
  "&",
  "!",
  "?",
]);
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

interface QuoteToken {
  quoteChar: '"' | "'";
  escapeLen: 0 | 1;
  length: 1 | 2;
}

interface QuotedScanResult {
  end: number;
  afterClosing: number;
}

function matchQuoteTokenAt(text: string, index: number): QuoteToken | null {
  const ch = text[index];
  if (ch === '"' || ch === "'") {
    return { quoteChar: ch, escapeLen: 0, length: 1 };
  }
  if (ch === "\\") {
    const next = text[index + 1];
    if (next === '"' || next === "'") {
      return { quoteChar: next, escapeLen: 1, length: 2 };
    }
  }
  return null;
}

function isAlreadyRedactedToken(
  text: string,
  start: number,
  boundaryChars: ReadonlySet<string>
): boolean {
  const end = start + REDACTED.length;
  if (end > text.length) {
    return false;
  }
  if (text.slice(start, end).toUpperCase() !== REDACTED) {
    return false;
  }
  const after = text[end];
  if (after === undefined || boundaryChars.has(after)) {
    return true;
  }
  if (after === ".") {
    const afterDot = text[end + 1];
    return afterDot === undefined || !TOKEN_CONTINUATION_PATTERN.test(afterDot);
  }
  return false;
}

function shouldSkipRedaction(value: string): boolean {
  const trimmed = value.trim();
  return IGNORED_SECRET_VALUES.has(trimmed.toLowerCase()) || SHORT_NUMERIC_PATTERN.test(trimmed);
}

function scanQuotedValueEnd(
  text: string,
  start: number,
  quoteChar: '"' | "'",
  escapeLen: 0 | 1
): QuotedScanResult {
  let cursor = start;
  while (cursor < text.length) {
    const ch = text[cursor];
    if (ch === "\r" || ch === "\n") {
      return { end: cursor, afterClosing: cursor };
    }
    if (escapeLen === 0) {
      if (ch === "\\" && cursor + 1 < text.length) {
        cursor += 2;
        continue;
      }
      if (ch === quoteChar) {
        return { end: cursor, afterClosing: cursor + 1 };
      }
      cursor += 1;
      continue;
    }

    if (ch === "\\") {
      let backslashes = 0;
      while (text[cursor + backslashes] === "\\") {
        backslashes += 1;
      }
      if (text[cursor + backslashes] === quoteChar) {
        if (backslashes % 2 === 0) {
          return { end: cursor + backslashes, afterClosing: cursor + backslashes };
        }
        if (backslashes % 4 === 1) {
          return {
            end: cursor + backslashes - 1,
            afterClosing: cursor + backslashes + 1,
          };
        }
        cursor += backslashes + 1;
        continue;
      }
      cursor += backslashes;
      continue;
    }
    if (ch === quoteChar) {
      return { end: cursor, afterClosing: cursor };
    }
    cursor += 1;
  }
  return { end: text.length, afterClosing: text.length };
}

function updateOpenBracketCount(text: string, from: number, to: number, current: number): number {
  let count = current;
  for (let i = from; i < to; i += 1) {
    const ch = text[i];
    if (ch === "[") {
      count += 1;
    } else if (ch === "]" && count > 0) {
      count -= 1;
    }
  }
  return count;
}

function scanUntil(
  text: string,
  start: number,
  stopChars: ReadonlySet<string>,
  openBracketsBeforeKey: number
): number {
  let cursor = start;
  let valueBracketDepth = 0;
  while (cursor < text.length) {
    const ch = text[cursor];
    if (ch === undefined || stopChars.has(ch)) {
      break;
    }
    if (ch === "\\") {
      const next = text[cursor + 1];
      if (next === '"' || next === "'") {
        break;
      }
    }
    if (ch === "[") {
      valueBracketDepth += 1;
    } else if (ch === "]") {
      if (valueBracketDepth > 0) {
        valueBracketDepth -= 1;
      } else if (openBracketsBeforeKey > 0) {
        break;
      }
    }
    cursor += 1;
  }
  return cursor;
}

function hasPrecedingEquals(text: string, index: number): boolean {
  let cursor = index - 1;
  while (cursor >= 0) {
    const ch = text[cursor];
    if (ch !== " " && ch !== "\t") {
      return ch === "=";
    }
    cursor -= 1;
  }
  return false;
}

function scanDigestValueEnd(text: string, start: number, openBracketsBeforeKey: number): number {
  let cursor = start;
  let valueBracketDepth = 0;
  while (cursor < text.length) {
    const quoteToken = matchQuoteTokenAt(text, cursor);
    if (quoteToken !== null && hasPrecedingEquals(text, cursor)) {
      const quoted = scanQuotedValueEnd(
        text,
        cursor + quoteToken.length,
        quoteToken.quoteChar,
        quoteToken.escapeLen
      );
      if (quoted.afterClosing === quoted.end) {
        return quoted.end;
      }
      cursor = quoted.afterClosing;
      continue;
    }
    const ch = text[cursor];
    if (ch === undefined || DIGEST_STOP_CHARS.has(ch)) {
      break;
    }
    if (ch === "[") {
      valueBracketDepth += 1;
    } else if (ch === "]") {
      if (valueBracketDepth > 0) {
        valueBracketDepth -= 1;
      } else if (openBracketsBeforeKey > 0) {
        break;
      }
    }
    cursor += 1;
  }
  return cursor;
}

function trimTrailingHorizontalWhitespace(text: string, start: number, end: number): number {
  let trimmedEnd = end;
  while (trimmedEnd > start) {
    const prev = text[trimmedEnd - 1];
    if (prev !== " " && prev !== "\t") {
      break;
    }
    trimmedEnd -= 1;
  }
  return trimmedEnd;
}

function redactKeyValueAssignments(text: string): string {
  KEY_VALUE_PREFIX_PATTERN.lastIndex = 0;
  let result = "";
  let lastCopied = 0;
  let bracketScanCursor = 0;
  let openBrackets = 0;
  let changed = false;

  let match = KEY_VALUE_PREFIX_PATTERN.exec(text);
  while (match !== null) {
    const key = match[2] ?? "";
    const separator = match[3] ?? "";
    if (!SECRET_KEY_PATTERN.test(key)) {
      match = KEY_VALUE_PREFIX_PATTERN.exec(text);
      continue;
    }

    openBrackets = updateOpenBracketCount(text, bracketScanCursor, match.index, openBrackets);
    bracketScanCursor = match.index;

    const valueStart = match.index + match[0].length;
    const lowerKey = key.toLowerCase();
    let replaceStart = valueStart;
    let replaceEnd = valueStart;
    let nextIndex = valueStart;

    if (lowerKey.includes("authorization")) {
      AUTHORIZATION_SCHEME_PATTERN.lastIndex = valueStart;
      const authMatch = AUTHORIZATION_SCHEME_PATTERN.exec(text);
      if (authMatch !== null) {
        const scheme = (authMatch[1] ?? "").toLowerCase();
        const spaces = authMatch[2] ?? "";
        replaceStart = valueStart + scheme.length + spaces.length;

        if (scheme === "digest") {
          if (isAlreadyRedactedToken(text, replaceStart, COOKIE_REDACTED_BOUNDARY_CHARS)) {
            KEY_VALUE_PREFIX_PATTERN.lastIndex = replaceStart + REDACTED.length;
            bracketScanCursor = replaceStart + REDACTED.length;
            match = KEY_VALUE_PREFIX_PATTERN.exec(text);
            continue;
          }
          const scanEnd = scanDigestValueEnd(text, replaceStart, openBrackets);
          replaceEnd = trimTrailingHorizontalWhitespace(text, replaceStart, scanEnd);
          nextIndex = scanEnd;
        } else {
          const authQuote = matchQuoteTokenAt(text, replaceStart);
          if (authQuote !== null) {
            replaceStart += authQuote.length;
            const quoted = scanQuotedValueEnd(
              text,
              replaceStart,
              authQuote.quoteChar,
              authQuote.escapeLen
            );
            replaceEnd = quoted.end;
            nextIndex = quoted.afterClosing;
          } else {
            if (isAlreadyRedactedToken(text, replaceStart, REDACTED_BOUNDARY_CHARS)) {
              KEY_VALUE_PREFIX_PATTERN.lastIndex = replaceStart + REDACTED.length;
              bracketScanCursor = replaceStart + REDACTED.length;
              match = KEY_VALUE_PREFIX_PATTERN.exec(text);
              continue;
            }
            replaceEnd = scanUntil(text, replaceStart, UNQUOTED_STOP_CHARS, openBrackets);
            nextIndex = replaceEnd;
          }
        }

        const credential = text.slice(replaceStart, replaceEnd);
        if (!shouldSkipRedaction(credential)) {
          result += text.slice(lastCopied, replaceStart) + REDACTED;
          lastCopied = replaceEnd;
          changed = true;
        }
        KEY_VALUE_PREFIX_PATTERN.lastIndex = nextIndex;
        bracketScanCursor = nextIndex;
        match = KEY_VALUE_PREFIX_PATTERN.exec(text);
        continue;
      }
    }

    const quoteToken = matchQuoteTokenAt(text, valueStart);
    if (quoteToken !== null) {
      replaceStart = valueStart + quoteToken.length;
      const quoted = scanQuotedValueEnd(
        text,
        replaceStart,
        quoteToken.quoteChar,
        quoteToken.escapeLen
      );
      replaceEnd = quoted.end;
      nextIndex = quoted.afterClosing;
    } else if (lowerKey.includes("cookie") && separator.includes(":")) {
      if (isAlreadyRedactedToken(text, valueStart, COOKIE_REDACTED_BOUNDARY_CHARS)) {
        KEY_VALUE_PREFIX_PATTERN.lastIndex = valueStart + REDACTED.length;
        match = KEY_VALUE_PREFIX_PATTERN.exec(text);
        continue;
      }
      const scanEnd = scanUntil(text, valueStart, COOKIE_STOP_CHARS, openBrackets);
      replaceEnd = trimTrailingHorizontalWhitespace(text, valueStart, scanEnd);
      nextIndex = scanEnd;
    } else {
      if (isAlreadyRedactedToken(text, valueStart, REDACTED_BOUNDARY_CHARS)) {
        KEY_VALUE_PREFIX_PATTERN.lastIndex = valueStart + REDACTED.length;
        match = KEY_VALUE_PREFIX_PATTERN.exec(text);
        continue;
      }
      replaceEnd = scanUntil(text, valueStart, UNQUOTED_STOP_CHARS, openBrackets);
      nextIndex = replaceEnd;
    }

    const rawValue = text.slice(replaceStart, replaceEnd);
    if (!shouldSkipRedaction(rawValue)) {
      result += text.slice(lastCopied, replaceStart) + REDACTED;
      lastCopied = replaceEnd;
      changed = true;
    }

    KEY_VALUE_PREFIX_PATTERN.lastIndex = nextIndex;
    bracketScanCursor = nextIndex;
    match = KEY_VALUE_PREFIX_PATTERN.exec(text);
  }

  if (!changed) {
    return text;
  }
  return result + text.slice(lastCopied);
}

function redactBearerTokens(text: string): string {
  BEARER_PREFIX_PATTERN.lastIndex = 0;
  let result = "";
  let lastCopied = 0;
  let changed = false;

  let match = BEARER_PREFIX_PATTERN.exec(text);
  while (match !== null) {
    const valueStart = match.index + match[0].length;
    const quoteToken = matchQuoteTokenAt(text, valueStart);
    let replaceStart = valueStart;
    let replaceEnd = valueStart;
    let nextIndex = valueStart;

    if (quoteToken !== null) {
      replaceStart = valueStart + quoteToken.length;
      const quoted = scanQuotedValueEnd(
        text,
        replaceStart,
        quoteToken.quoteChar,
        quoteToken.escapeLen
      );
      replaceEnd = quoted.end;
      nextIndex = quoted.afterClosing;
    } else {
      BEARER_TOKEN_HEAD_PATTERN.lastIndex = valueStart;
      const tokenMatch = BEARER_TOKEN_HEAD_PATTERN.exec(text);
      if (tokenMatch === null) {
        match = BEARER_PREFIX_PATTERN.exec(text);
        continue;
      }
      replaceEnd = valueStart + tokenMatch[0].length;
      nextIndex = replaceEnd;
    }

    const token = text.slice(replaceStart, replaceEnd);
    if (!BEARER_PROSE_WORDS.has(token.toLowerCase()) && !shouldSkipRedaction(token)) {
      result += text.slice(lastCopied, replaceStart) + REDACTED;
      lastCopied = replaceEnd;
      changed = true;
    }
    BEARER_PREFIX_PATTERN.lastIndex = nextIndex;
    match = BEARER_PREFIX_PATTERN.exec(text);
  }

  if (!changed) {
    return text;
  }
  return result + text.slice(lastCopied);
}

const SECRET_FLAG_PREFIX_PATTERN = /((?:^|[\s;|&])--?([A-Za-z0-9][A-Za-z0-9_.-]*)[ \t]+)/g;
const PLACEHOLDER_VALUE_PATTERN = /^\{[A-Za-z0-9_.-]+\}$/;

export function isSecretFlagName(flag: string): boolean {
  if (!flag.startsWith("-") || flag.includes("=")) {
    return false;
  }
  const name = flag.replace(/^-+/, "");
  return name.length > 0 && SECRET_KEY_PATTERN.test(name);
}

function shouldSkipFlagValueRedaction(value: string): boolean {
  const trimmed = value.trim();
  return (
    trimmed.length === 0 ||
    trimmed.toUpperCase() === REDACTED ||
    PLACEHOLDER_VALUE_PATTERN.test(trimmed)
  );
}

export function redactSecretArgs(args: readonly string[]): string[] {
  const result: string[] = [];
  let redactNext = false;
  for (const arg of args) {
    if (redactNext) {
      redactNext = false;
      if (!arg.startsWith("-")) {
        result.push(shouldSkipFlagValueRedaction(arg) ? arg : REDACTED);
        continue;
      }
    }
    result.push(redactSecretText(arg));
    redactNext = isSecretFlagName(arg);
  }
  return result;
}

function redactSpaceSeparatedSecretFlags(text: string): string {
  SECRET_FLAG_PREFIX_PATTERN.lastIndex = 0;
  let result = "";
  let lastCopied = 0;
  let changed = false;

  let match = SECRET_FLAG_PREFIX_PATTERN.exec(text);
  while (match !== null) {
    const flagName = match[2] ?? "";
    if (!SECRET_KEY_PATTERN.test(flagName)) {
      match = SECRET_FLAG_PREFIX_PATTERN.exec(text);
      continue;
    }

    const valueStart = match.index + match[0].length;
    const quoteToken = matchQuoteTokenAt(text, valueStart);
    let replaceStart = valueStart;
    let replaceEnd = valueStart;
    let nextIndex = valueStart;

    if (quoteToken !== null) {
      replaceStart = valueStart + quoteToken.length;
      const quoted = scanQuotedValueEnd(
        text,
        replaceStart,
        quoteToken.quoteChar,
        quoteToken.escapeLen
      );
      replaceEnd = quoted.end;
      nextIndex = quoted.afterClosing;
    } else if (text[valueStart] === "-") {
      SECRET_FLAG_PREFIX_PATTERN.lastIndex = Math.max(0, valueStart - 1);
      match = SECRET_FLAG_PREFIX_PATTERN.exec(text);
      continue;
    } else {
      replaceEnd = scanUntil(text, valueStart, UNQUOTED_STOP_CHARS, 0);
      if (text[replaceEnd] === "}" && text[valueStart] === "{") {
        replaceEnd += 1;
      }
      nextIndex = replaceEnd;
    }

    const rawValue = text.slice(replaceStart, replaceEnd);
    if (!shouldSkipFlagValueRedaction(rawValue)) {
      result += text.slice(lastCopied, replaceStart) + REDACTED;
      lastCopied = replaceEnd;
      changed = true;
    }

    SECRET_FLAG_PREFIX_PATTERN.lastIndex = nextIndex;
    match = SECRET_FLAG_PREFIX_PATTERN.exec(text);
  }

  if (!changed) {
    return text;
  }
  return result + text.slice(lastCopied);
}

export function redactCommandText(text: string): string {
  return redactSecretText(redactSpaceSeparatedSecretFlags(text));
}

export function redactSecretText(text: string): string {
  const withoutAssignments = redactKeyValueAssignments(text);
  const withoutPrefixed = withoutAssignments.replace(PREFIXED_TOKEN_PATTERN, REDACTED);
  return redactBearerTokens(withoutPrefixed);
}

function serializeError(error: Error): Record<string, unknown> {
  return {
    name: error.name,
    message: redactSecretText(error.message),
    stack: typeof error.stack === "string" ? redactSecretText(error.stack) : undefined,
  };
}

const CONSOLE_PRIORITY_FIELD_KEYS = SUMMARY_FIELD_KEYS.filter((key) => key !== "itemKey");

const ANSI = {
  reset: "\u001b[0m",
  dim: "\u001b[2m",
  red: "\u001b[31m",
  green: "\u001b[32m",
  yellow: "\u001b[33m",
  cyan: "\u001b[36m",
  gray: "\u001b[90m",
} as const;

type ConsoleStream = "stdout" | "stderr";

interface ConsoleTarget {
  normalizedEvent: string;
  stream: ConsoleStream;
  tag: "INFO  " | "WARN  " | "ERROR " | "STDOUT" | "STDERR";
  color: string;
  method: "info" | "warn" | "error";
  isStreamEvent: boolean;
}

function resolveConsoleTarget(level: WorkerLogLevel, event: string): ConsoleTarget {
  const normalizedEvent = event.trim() || "worker_log";
  if (normalizedEvent === "agent_stdout") {
    return {
      normalizedEvent,
      stream: "stdout",
      tag: "STDOUT",
      color: ANSI.gray,
      method: "info",
      isStreamEvent: true,
    };
  }
  if (normalizedEvent === "agent_stderr") {
    return {
      normalizedEvent,
      stream: "stderr",
      tag: "STDERR",
      color: ANSI.yellow,
      method: "warn",
      isStreamEvent: true,
    };
  }
  if (level === "error") {
    return {
      normalizedEvent,
      stream: "stderr",
      tag: "ERROR ",
      color: ANSI.red,
      method: "error",
      isStreamEvent: false,
    };
  }
  if (level === "warn") {
    return {
      normalizedEvent,
      stream: "stderr",
      tag: "WARN  ",
      color: ANSI.yellow,
      method: "warn",
      isStreamEvent: false,
    };
  }
  return {
    normalizedEvent,
    stream: "stdout",
    tag: "INFO  ",
    color: ANSI.cyan,
    method: "info",
    isStreamEvent: false,
  };
}

export function shouldUseColor(
  stream: ConsoleStream,
  options?: ConsoleWorkerLoggerOptions
): boolean {
  if (options?.color !== undefined) {
    return options.color;
  }
  const env = options?.env ?? process.env;
  if (typeof env.NO_COLOR === "string" && env.NO_COLOR.length > 0) {
    return false;
  }
  if (typeof env.FORCE_COLOR === "string") {
    const normalized = env.FORCE_COLOR.trim().toLowerCase();
    if (normalized === "0" || normalized === "false") {
      return false;
    }
    if (normalized.length > 0) {
      return true;
    }
  }
  return stream === "stderr"
    ? Boolean(options?.stderrIsTTY ?? process.stderr?.isTTY)
    : Boolean(options?.stdoutIsTTY ?? process.stdout?.isTTY);
}

function colorize(text: string, code: string, enabled: boolean): string {
  return enabled ? `${code}${text}${ANSI.reset}` : text;
}

function formatLocalTime(date: Date): string {
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  const seconds = String(date.getSeconds()).padStart(2, "0");
  return `${hours}:${minutes}:${seconds}`;
}

function shouldQuoteConsoleString(value: string): boolean {
  if (value.length === 0) {
    return true;
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return /\s/.test(value);
}

function safeCompactJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function formatConsoleValue(value: unknown): string {
  if (typeof value === "string") {
    return shouldQuoteConsoleString(value) ? JSON.stringify(value) : value;
  }
  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint" ||
    typeof value === "symbol"
  ) {
    return String(value);
  }
  return safeCompactJson(value);
}

function formatConsoleErrorLines(error: unknown, useColor: boolean): string[] {
  if (typeof error === "string") {
    const split = error.split(/\r?\n/);
    const firstLine = split[0] ?? "";
    const lines = [`  ${colorize(`error: ${firstLine}`, ANSI.red, useColor)}`];
    for (const rawLine of split.slice(1)) {
      const trimmed = rawLine.trim();
      if (trimmed.length > 0) {
        lines.push(`    ${colorize(trimmed, ANSI.dim, useColor)}`);
      }
    }
    return lines;
  }

  if (typeof error === "object" && error !== null) {
    const record = error as Record<string, unknown>;
    if ("name" in record || "message" in record || "stack" in record) {
      const name = typeof record.name === "string" ? record.name.trim() : "";
      const message = typeof record.message === "string" ? record.message.trim() : "";
      const stack = typeof record.stack === "string" ? record.stack : "";
      const header =
        name && message ? `${name}: ${message}` : name || message || safeCompactJson(error);
      const lines = [`  ${colorize(header, ANSI.red, useColor)}`];
      if (stack.length > 0) {
        const headerLines = new Set(
          [header, name, message, ...header.split(/\r?\n/)]
            .map((line) => line.trim())
            .filter((line) => line.length > 0)
        );
        let skippingPrefix = true;
        for (const rawLine of stack.split(/\r?\n/)) {
          const trimmed = rawLine.trim();
          if (trimmed.length === 0) {
            continue;
          }
          if (skippingPrefix && headerLines.has(trimmed)) {
            continue;
          }
          skippingPrefix = false;
          lines.push(`    ${colorize(trimmed, ANSI.dim, useColor)}`);
        }
      }
      return lines;
    }
    return [`  ${colorize(`error: ${safeCompactJson(error)}`, ANSI.red, useColor)}`];
  }

  return [`  ${colorize(`error: ${String(error)}`, ANSI.red, useColor)}`];
}

export function formatConsoleLogLine(
  level: WorkerLogLevel,
  event: string,
  fields?: Record<string, unknown>,
  options?: ConsoleWorkerLoggerOptions
): string {
  const target = resolveConsoleTarget(level, event);
  const useColor = shouldUseColor(target.stream, options);
  const timestamp = formatLocalTime((options?.now ?? (() => new Date()))());
  const rawItemKey = extractTopLevelString(fields, "itemKey", 64);

  const headerParts = [
    colorize(timestamp, ANSI.dim, useColor),
    colorize(target.tag, target.color, useColor),
  ];

  if (rawItemKey !== null) {
    headerParts.push(colorize(redactSecretText(rawItemKey), ANSI.green, useColor));
  }

  if (target.isStreamEvent) {
    const streamLine = redactSecretText(String(fields?.line ?? ""));
    if (streamLine.length > 0) {
      headerParts.push(streamLine);
    }
    return headerParts.join(" ");
  }

  headerParts.push(redactSecretText(target.normalizedEvent));

  const filtered: Record<string, unknown> = {};
  if (fields) {
    for (const [key, value] of Object.entries(fields)) {
      if (OMITTED_DETAIL_KEYS.has(key) || value === null || value === undefined) {
        continue;
      }
      filtered[key] = value;
    }
  }

  const redacted =
    Object.keys(filtered).length > 0
      ? redactObject(filtered, new WeakSet<object>(fields ? [fields, filtered] : [filtered]))
      : {};

  const orderedKeys: string[] = [];
  const seenKeys = new Set<string>(["error"]);
  for (const key of CONSOLE_PRIORITY_FIELD_KEYS) {
    if (Object.hasOwn(redacted, key)) {
      orderedKeys.push(key);
      seenKeys.add(key);
    }
  }
  for (const key of Object.keys(redacted)) {
    if (!seenKeys.has(key)) {
      orderedKeys.push(key);
    }
  }

  for (const key of orderedKeys) {
    const value = redacted[key];
    if (value === null || value === undefined) {
      continue;
    }
    headerParts.push(`${colorize(`${key}=`, ANSI.dim, useColor)}${formatConsoleValue(value)}`);
  }

  const lines = [headerParts.join(" ")];
  const errorValue = Object.hasOwn(redacted, "error") ? redacted.error : undefined;
  if (errorValue !== null && errorValue !== undefined) {
    lines.push(...formatConsoleErrorLines(errorValue, useColor));
  }
  return lines.join("\n");
}

function emitLog(
  level: WorkerLogLevel,
  event: string,
  fields?: Record<string, unknown>,
  options?: ConsoleWorkerLoggerOptions
): void {
  const target = resolveConsoleTarget(level, event);
  const line = formatConsoleLogLine(level, event, fields, options);
  if (target.method === "error") {
    console.error(line);
    return;
  }
  if (target.method === "warn") {
    console.warn(line);
    return;
  }
  console.info(line);
}

export function createConsoleWorkerLogger(options?: ConsoleWorkerLoggerOptions): WorkerLogger {
  return {
    info(event, fields) {
      emitLog("info", event, fields, options);
    },
    warn(event, fields) {
      emitLog("warn", event, fields, options);
    },
    error(event, fields) {
      emitLog("error", event, fields, options);
    },
  };
}

function shouldPreserveTokenUsageCounter(key: string, value: unknown): boolean {
  return TOKEN_USAGE_COUNTER_KEYS.has(key) && typeof value === "number" && Number.isFinite(value);
}

function redactObject(value: object, seen: WeakSet<object>): Record<string, unknown> {
  const redacted: Record<string, unknown> = {};
  for (const [key, entryValue] of Object.entries(value)) {
    if (entryValue === undefined) {
      continue;
    }
    redacted[key] =
      SECRET_KEY_PATTERN.test(key) && !shouldPreserveTokenUsageCounter(key, entryValue)
        ? REDACTED
        : redactLogDetails(entryValue, seen);
  }
  return redacted;
}

export function redactLogDetails(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (value instanceof Error) {
    return serializeError(value);
  }
  if (typeof value === "string") {
    return redactSecretText(value);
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
      message: truncateMessage(redactSecretText(String(fields?.line ?? ""))),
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
      message: truncateMessage(redactSecretText(String(fields?.line ?? ""))),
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
    message: truncateMessage(redactSecretText(formatDaemonMessage(normalizedEvent, fields))),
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
