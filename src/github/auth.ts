import { z } from "zod";

const TEXT_ENCODER = new TextEncoder();
const TOKEN_REFRESH_BUFFER_MS = 60_000;
const GITHUB_API_VERSION = "2022-11-28";

const InstallationTokenResponseSchema = z.object({
  token: z.string().min(1),
  expires_at: z.string().min(1),
});

interface CachedInstallationToken {
  token: string;
  expiresAtMs: number;
}

const installationTokenCache = new Map<string, CachedInstallationToken>();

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

  const pkcs8Bytes = decodePemKeyBytes(privateKeyPem);
  const privateKey = await crypto.subtle.importKey(
    "pkcs8",
    pkcs8Bytes,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );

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
  env: Env,
  installationId: number,
  fetchImpl?: typeof fetch
): Promise<string> {
  const appId = env.GITHUB_APP_ID?.trim();
  const privateKeyPem = env.GITHUB_APP_PRIVATE_KEY?.trim();
  if (!appId || !privateKeyPem) {
    throw new Error("Missing GITHUB_APP_ID or GITHUB_APP_PRIVATE_KEY");
  }

  const cacheKey = `${appId}:${installationId}`;
  const nowMs = Date.now();
  const cached = installationTokenCache.get(cacheKey);
  if (cached && cached.expiresAtMs - TOKEN_REFRESH_BUFFER_MS > nowMs) {
    return cached.token;
  }

  const jwt = await signGitHubAppJwt(appId, privateKeyPem, Math.floor(nowMs / 1000));
  const doFetch = fetchImpl ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  const response = await doFetch(
    `https://api.github.com/app/installations/${installationId}/access_tokens`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": GITHUB_API_VERSION,
        "User-Agent": "agent-pm-control-plane",
      },
    }
  );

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
