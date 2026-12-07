import { sha256Hex, timingSafeEqualHex } from "../auth/crypto";

const TEXT_ENCODER = new TextEncoder();
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/** Verifies an HMAC-SHA256 hex digest against a raw request payload using Web Crypto. */
export async function verifyHmacSha256Hex(
  rawBody: ArrayBuffer,
  hexDigest: string,
  secret: string
): Promise<boolean> {
  if (!secret || !SHA256_HEX_RE.test(hexDigest)) {
    return false;
  }

  const signatureBytes = hexToBytes(hexDigest);
  const key = await crypto.subtle.importKey(
    "raw",
    TEXT_ENCODER.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"]
  );

  return crypto.subtle.verify("HMAC", key, signatureBytes, rawBody);
}

/** Compares two non-empty secret strings in constant time via SHA-256 digest comparison. */
export async function timingSafeEqualString(a: string, b: string): Promise<boolean> {
  if (!a || !b) {
    return false;
  }
  const [hashA, hashB] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  return timingSafeEqualHex(hashA, hashB);
}

/** Generates a random lowercase hex webhook secret of the specified byte length. */
export function generateWebhookSecretHex(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}
