export type DomainErrorCode =
  | "CONFLICT"
  | "STALE_FENCING_TOKEN"
  | "CYCLE_DETECTED"
  | "ACTOR_SEPARATION_VIOLATION"
  | "BUDGET_EXCEEDED"
  | "INVALID_TRANSITION"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "BAD_REQUEST"
  | "UNAUTHORIZED"
  | "PAYLOAD_TOO_LARGE";

export type DomainHttpStatus = 400 | 401 | 403 | 404 | 409 | 413;

const ERROR_STATUS_MAP: Record<DomainErrorCode, DomainHttpStatus> = {
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  ACTOR_SEPARATION_VIOLATION: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  STALE_FENCING_TOKEN: 409,
  CYCLE_DETECTED: 409,
  BUDGET_EXCEEDED: 409,
  INVALID_TRANSITION: 409,
  PAYLOAD_TOO_LARGE: 413,
};

function isDomainErrorCode(value: string): value is DomainErrorCode {
  return value in ERROR_STATUS_MAP;
}

/**
 * Typed domain error carrying a stable error code and HTTP status code.
 * Encodes `[CODE]` in `message` so errors remain identifiable across Durable Object RPC boundaries.
 */
export class DomainError extends Error {
  readonly code: DomainErrorCode;
  readonly statusCode: DomainHttpStatus;
  readonly detailMessage: string;

  constructor(code: DomainErrorCode, message: string) {
    const cleanMessage = message.replace(/^\[[A-Z_]+\]\s*/, "");
    super(`[${code}] ${cleanMessage}`);
    this.name = "DomainError";
    this.code = code;
    this.detailMessage = cleanMessage;
    this.statusCode = ERROR_STATUS_MAP[code];
  }
}

/** Maps a DomainError or RPC-serialized DomainError into a typed DomainError, or returns null for unknown errors. */
export function parseDomainError(error: unknown): DomainError | null {
  if (error instanceof DomainError) {
    return error;
  }
  if (error instanceof Error) {
    const match = /^\[([A-Z_]+)\]\s*(.*)$/.exec(error.message);
    if (match) {
      const code = match[1];
      const msg = match[2] ?? error.message;
      if (code && isDomainErrorCode(code)) {
        return new DomainError(code, msg);
      }
    }
  }
  return null;
}

/** Returns HTTP status code for a given DomainErrorCode. */
export function httpStatusForErrorCode(code: DomainErrorCode): DomainHttpStatus {
  return ERROR_STATUS_MAP[code];
}

/** Redacts credentials, tokens, and PEM keys from VCS error messages and bounds length to 240 characters. */
export function sanitizeVcsErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const withoutPem = raw.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi,
    "[REDACTED PRIVATE KEY]"
  );
  const collapsed = withoutPem.replace(/\s+/g, " ").trim();
  const redacted = collapsed
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/PRIVATE-TOKEN:\s*\S+/gi, "PRIVATE-TOKEN: [REDACTED]")
    .replace(/\btoken\s+\S+/gi, "token [REDACTED]")
    .replace(
      /\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|glpat-[A-Za-z0-9_-]+)\b/g,
      "[REDACTED]"
    )
    .replace(
      /(["']?)(access_token|secret|password|authorization)\1(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&}]+)/gi,
      "$1$2$1$3[REDACTED]"
    );
  return redacted.length > 240 ? `${redacted.slice(0, 237)}...` : redacted;
}
