import { DomainError } from "../lib/errors";

const IPV4_LITERAL_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const DECIMAL_HOST_RE = /^\d+$/;

export interface ValidateVcsApiBaseUrlOptions {
  providerLabel: string;
  allowLocalHttp: boolean;
  mode: "github" | "gitlab" | "gitea";
}

function assertAllowedHostAndProtocol(
  parsed: URL,
  options: ValidateVcsApiBaseUrlOptions
): void {
  const { providerLabel, allowLocalHttp } = options;

  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new DomainError(
      "BAD_REQUEST",
      `${providerLabel} apiBaseUrl must not contain credentials, query parameters, or fragments`
    );
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!hostname || hostname.endsWith(".")) {
    throw new DomainError("BAD_REQUEST", `${providerLabel} apiBaseUrl must target a valid hostname`);
  }
  if (hostname.startsWith("[") || hostname.includes(":")) {
    throw new DomainError("BAD_REQUEST", `${providerLabel} apiBaseUrl must not target an IPv6 literal`);
  }

  const isLocalDevHost = hostname === "localhost" || hostname === "127.0.0.1";
  const isIpv4 = IPV4_LITERAL_RE.test(hostname) || DECIMAL_HOST_RE.test(hostname);

  if (parsed.protocol === "http:") {
    if (!allowLocalHttp || !isLocalDevHost) {
      throw new DomainError(
        "BAD_REQUEST",
        `${providerLabel} apiBaseUrl must use https (or http for localhost/127.0.0.1 in development)`
      );
    }
  } else if (parsed.protocol === "https:") {
    if (isIpv4) {
      throw new DomainError(
        "BAD_REQUEST",
        `${providerLabel} apiBaseUrl must not target an IP address literal`
      );
    }
    if (hostname === "localhost" && !allowLocalHttp) {
      throw new DomainError("BAD_REQUEST", `${providerLabel} apiBaseUrl must not target localhost`);
    }
  } else {
    throw new DomainError("BAD_REQUEST", `${providerLabel} apiBaseUrl must use https`);
  }

  if (
    hostname === "local" ||
    hostname === "internal" ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname.endsWith(".localhost")
  ) {
    throw new DomainError(
      "BAD_REQUEST",
      `${providerLabel} apiBaseUrl must not target local or internal domain names`
    );
  }
}

function normalizeProviderPath(
  parsed: URL,
  options: ValidateVcsApiBaseUrlOptions
): string {
  if (parsed.pathname.split("/").some((seg) => seg === "..")) {
    throw new DomainError(
      "BAD_REQUEST",
      `${options.providerLabel} apiBaseUrl must not contain path traversal segments`
    );
  }

  const strippedPath = parsed.pathname.replace(/\/+$/, "");

  switch (options.mode) {
    case "github": {
      if (
        parsed.pathname !== "" &&
        parsed.pathname !== "/" &&
        parsed.pathname !== "/api/v3" &&
        parsed.pathname !== "/api/v3/"
      ) {
        throw new DomainError(
          "BAD_REQUEST",
          `${options.providerLabel} apiBaseUrl pathname must be '/' or '/api/v3'`
        );
      }
      return strippedPath;
    }
    case "gitlab":
      return strippedPath.endsWith("/api/v4") ? strippedPath : `${strippedPath}/api/v4`;
    case "gitea":
      return strippedPath.endsWith("/api/v1") ? strippedPath : `${strippedPath}/api/v1`;
  }
}

/** Validates and normalizes a VCS provider API base URL, blocking SSRF targets and unapproved http URLs. */
export function validateVcsApiBaseUrl(
  rawUrl: string,
  options: ValidateVcsApiBaseUrlOptions
): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new DomainError("BAD_REQUEST", `${options.providerLabel} apiBaseUrl must not be empty`);
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new DomainError("BAD_REQUEST", `${options.providerLabel} apiBaseUrl must be a valid URL`);
  }

  assertAllowedHostAndProtocol(parsed, options);
  const normalizedPath = normalizeProviderPath(parsed, options);
  return `${parsed.origin}${normalizedPath}`;
}
