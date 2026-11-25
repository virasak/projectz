const TEXT_ENCODER = new TextEncoder();

function toHex(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/** Computes a lowercase hex SHA-256 digest of a UTF-8 string. */
export async function sha256Hex(input: string): Promise<string> {
  const encoded = TEXT_ENCODER.encode(input);
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  return toHex(digest);
}

/** Compares two strings in constant time using Web Crypto timingSafeEqual. */
export function timingSafeEqualHex(a: string, b: string): boolean {
  const bytesA = TEXT_ENCODER.encode(a);
  const bytesB = TEXT_ENCODER.encode(b);
  if (bytesA.byteLength !== bytesB.byteLength) {
    return false;
  }
  return crypto.subtle.timingSafeEqual(bytesA, bytesB);
}

/** Generates a cryptographically random API bearer token with the given prefix. */
export function generateApiToken(prefix = "apm_"): string {
  const randomBytes = new Uint8Array(32);
  crypto.getRandomValues(randomBytes);
  return `${prefix}${toBase64Url(randomBytes)}`;
}
