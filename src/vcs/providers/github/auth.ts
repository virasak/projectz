import { z } from "zod";
import { sha256Hex } from "../../../auth/crypto";
import { DomainError } from "../../../lib/errors";

const TEXT_ENCODER = new TextEncoder();
const TOKEN_REFRESH_BUFFER_MS = 60_000;
const GITHUB_API_VERSION = "2022-11-28";
const IPV4_LITERAL_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const DECIMAL_HOST_RE = /^\d+$/;
export const DEFAULT_GITHUB_API_BASE_URL = "https://api.github.com";

const InstallationTokenResponseSchema = z.object({
  token: z.string().min(1),
  expires_at: z.string().min(1),
});

export interface GitHubAppCredentials {
  appId: string;
  privateKeyPem: string;
  apiBaseUrl?: string;
  allowLocalHttp?: boolean;
}

interface CachedInstallationToken {
  token: string;
  expiresAtMs: number;
}

const installationTokenCache = new Map<string, CachedInstallationToken>();

/** Validates and normalizes a GitHub API base URL, blocking SSRF targets and unapproved http URLs. */
export function validateGitHubApiBaseUrl(
  rawUrl: string,
  options: { allowLocalHttp: boolean }
): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new DomainError("BAD_REQUEST", "GitHub apiBaseUrl must not be empty");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new DomainError("BAD_REQUEST", "GitHub apiBaseUrl must be a valid URL");
  }

  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new DomainError(
      "BAD_REQUEST",
      "GitHub apiBaseUrl must not contain credentials, query parameters, or fragments"
    );
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!hostname || hostname.endsWith(".")) {
    throw new DomainError("BAD_REQUEST", "GitHub apiBaseUrl must target a valid hostname");
  }
  if (hostname.startsWith("[") || hostname.includes(":")) {
    throw new DomainError("BAD_REQUEST", "GitHub apiBaseUrl must not target an IPv6 literal");
  }

  const isLocalDevHost = hostname === "localhost" || hostname === "127.0.0.1";
  const isIpv4 = IPV4_LITERAL_RE.test(hostname) || DECIMAL_HOST_RE.test(hostname);

  if (parsed.protocol === "http:") {
    if (!options.allowLocalHttp || !isLocalDevHost) {
      throw new DomainError(
        "BAD_REQUEST",
        "GitHub apiBaseUrl must use https (or http for localhost/127.0.0.1 in development)"
      );
    }
  } else if (parsed.protocol === "https:") {
    if (isIpv4) {
      throw new DomainError("BAD_REQUEST", "GitHub apiBaseUrl must not target an IP address literal");
    }
    if (hostname === "localhost" && !options.allowLocalHttp) {
      throw new DomainError("BAD_REQUEST", "GitHub apiBaseUrl must not target localhost");
    }
  } else {
    throw new DomainError("BAD_REQUEST", "GitHub apiBaseUrl must use https");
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
      "GitHub apiBaseUrl must not target local or internal domain names"
    );
  }

  if (
    parsed.pathname !== "" &&
    parsed.pathname !== "/" &&
    parsed.pathname !== "/api/v3" &&
    parsed.pathname !== "/api/v3/"
  ) {
    throw new DomainError(
      "BAD_REQUEST",
      "GitHub apiBaseUrl pathname must be '/' or '/api/v3'"
    );
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${normalizedPath}`;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function encodeDerLength(length: number): Uint8Array {
  if (length < 0x80) {
    return new Uint8Array([length]);
  }
  const bytes: number[] = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>= 8;
  }
  return new Uint8Array([0x80 | bytes.length, ...bytes]);
}

function wrapPkcs1InPkcs8(pkcs1Bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const version = new Uint8Array([0x02, 0x01, 0x00]);
  const rsaAlgorithmIdentifier = new Uint8Array([
    0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
  ]);
  const octetLength = encodeDerLength(pkcs1Bytes.byteLength);
  const privateKeyOctet = new Uint8Array(1 + octetLength.byteLength + pkcs1Bytes.byteLength);
  privateKeyOctet[0] = 0x04;
  privateKeyOctet.set(octetLength, 1);
  privateKeyOctet.set(pkcs1Bytes, 1 + octetLength.byteLength);

  const innerLength =
    version.byteLength + rsaAlgorithmIdentifier.byteLength + privateKeyOctet.byteLength;
  const seqLength = encodeDerLength(innerLength);
  const out = new Uint8Array(1 + seqLength.byteLength + innerLength);
  let offset = 0;
  out[offset] = 0x30;
  offset += 1;
  out.set(seqLength, offset);
  offset += seqLength.byteLength;
  out.set(version, offset);
  offset += version.byteLength;
  out.set(rsaAlgorithmIdentifier, offset);
  offset += rsaAlgorithmIdentifier.byteLength;
  out.set(privateKeyOctet, offset);
  return out;
}

function decodePemKeyBytes(privateKeyPem: string): Uint8Array<ArrayBuffer> {
  const normalized = privateKeyPem.replace(/\\n/g, "\n").trim();
  const isPkcs1 = normalized.includes("-----BEGIN RSA PRIVATE KEY-----");
  const base64Body = normalized
    .replace(/-----BEGIN (?:RSA )?PRIVATE KEY-----/g, "")
    .replace(/-----END (?:RSA )?PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");

  if (!base64Body) {
    throw new Error("GitHub App private key PEM is empty");
  }

  let binary: string;
  try {
    binary = atob(base64Body);
  } catch {
    throw new Error("GitHub App private key PEM contains invalid base64");
  }

  const rawBytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    rawBytes[i] = binary.charCodeAt(i);
  }

  return isPkcs1 ? wrapPkcs1InPkcs8(rawBytes) : rawBytes;
}

async function importGitHubPrivateKey(privateKeyPem: string): Promise<CryptoKey> {
  const pkcs8Bytes = decodePemKeyBytes(privateKeyPem);
  return crypto.subtle.importKey(
    "pkcs8",
    pkcs8Bytes,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
}

/** Validates that a GitHub App private key PEM decodes and imports as PKCS#8 RS256. */
export async function validateGitHubPrivateKeyPem(privateKeyPem: string): Promise<void> {
  await importGitHubPrivateKey(privateKeyPem);
}

/** Signs a short-lived RS256 GitHub App JWT using Web Crypto PKCS#8 key import. */
export async function signGitHubAppJwt(
  appId: string,
  privateKeyPem: string,
  nowSec: number = Math.floor(Date.now() / 1000)
): Promise<string> {
  const trimmedAppId = appId.trim();
  if (!trimmedAppId) {
    throw new Error("GitHub App ID must be non-empty");
  }

  const privateKey = await importGitHubPrivateKey(privateKeyPem);

  const header = { alg: "RS256", typ: "JWT" };
  const payload = {
    iat: nowSec - 60,
    exp: nowSec + 540,
    iss: trimmedAppId,
  };

  const encodedHeader = toBase64Url(TEXT_ENCODER.encode(JSON.stringify(header)));
  const encodedPayload = toBase64Url(TEXT_ENCODER.encode(JSON.stringify(payload)));
  const signingInput = `${encodedHeader}.${encodedPayload}`;

  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    privateKey,
    TEXT_ENCODER.encode(signingInput)
  );

  return `${signingInput}.${toBase64Url(new Uint8Array(signature))}`;
}

/** Clears the in-isolate GitHub installation token cache. */
export function clearGitHubTokenCache(): void {
  installationTokenCache.clear();
}

/** Exchanges a GitHub App JWT for a cached installation access token, refreshing 60s before expiry. */
export async function getInstallationAccessToken(
  credentials: GitHubAppCredentials,
  installationId: number,
  fetchImpl?: typeof fetch,
  nowMs: number = Date.now()
): Promise<string> {
  const appId = credentials.appId.trim();
  const privateKeyPem = credentials.privateKeyPem.trim();
  if (!appId || !privateKeyPem) {
    throw new Error("Missing GitHub App ID or private key PEM");
  }

  const apiBaseUrl = validateGitHubApiBaseUrl(
    credentials.apiBaseUrl?.trim() || DEFAULT_GITHUB_API_BASE_URL,
    { allowLocalHttp: credentials.allowLocalHttp ?? false }
  );
  const keyDigest = await sha256Hex(privateKeyPem);
  const cacheKey = `${apiBaseUrl}:${appId}:${installationId}:${keyDigest}`;
  const cached = installationTokenCache.get(cacheKey);
  if (cached && cached.expiresAtMs - TOKEN_REFRESH_BUFFER_MS > nowMs) {
    return cached.token;
  }

  const jwt = await signGitHubAppJwt(appId, privateKeyPem, Math.floor(nowMs / 1000));
  const doFetch = fetchImpl ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  const response = await doFetch(`${apiBaseUrl}/app/installations/${installationId}/access_tokens`, {
    method: "POST",
    redirect: "error",
    headers: {
      Authorization: `Bearer ${jwt}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": GITHUB_API_VERSION,
      "User-Agent": "agent-pm-control-plane",
    },
  });

  if (!response.ok) {
    const errorBody = await response.text();
    throw new Error(
      `Failed to fetch GitHub installation token (${response.status}): ${errorBody.slice(0, 300)}`
    );
  }

  const rawJson: unknown = await response.json();
  const parsed = InstallationTokenResponseSchema.parse(rawJson);
  const expiresAtMs = Date.parse(parsed.expires_at);
  if (!Number.isFinite(expiresAtMs)) {
    throw new Error(`Invalid GitHub token expiry timestamp: ${parsed.expires_at}`);
  }

  installationTokenCache.set(cacheKey, {
    token: parsed.token,
    expiresAtMs,
  });

  return parsed.token;
}
