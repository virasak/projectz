import { DomainError } from "./errors";
import { logWarn } from "./logger";

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
const SECRET_FORMAT_PREFIX = "enc:v1:";
const IV_BYTE_LENGTH = 12;
const GCM_TAG_MIN_BYTES = 16;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const DEV_FALLBACK_ENCRYPTION_KEY = "dev-only-projectz-settings-encryption-key";

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(encoded: string): Uint8Array<ArrayBuffer> {
  if (!BASE64URL_PATTERN.test(encoded) || encoded.length % 4 === 1) {
    throw new Error("Malformed encrypted secret: invalid base64url segment");
  }
  const normalized = encoded.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);

  let binary: string;
  try {
    binary = atob(padded);
  } catch (error) {
    throw new Error("Malformed encrypted secret: invalid base64url decoding", {
      cause: error,
    });
  }

  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function resolveRawEncryptionKey(opts: { env: Env; aadContext: string }): string {
  const configured = opts.env.SETTINGS_ENCRYPTION_KEY?.trim();
  if (configured) {
    return configured;
  }
  if (opts.env.DEV_BYPASS_AUTH === "true") {
    logWarn("settings_encryption_dev_fallback", { aadContext: opts.aadContext });
    return DEV_FALLBACK_ENCRYPTION_KEY;
  }
  throw new DomainError(
    "BAD_REQUEST",
    "SETTINGS_ENCRYPTION_KEY Worker secret must be configured before storing project VCS credentials"
  );
}

async function deriveEncryptionKey(opts: { env: Env; aadContext: string }): Promise<CryptoKey> {
  const rawKey = resolveRawEncryptionKey(opts);
  const digest = await crypto.subtle.digest("SHA-256", TEXT_ENCODER.encode(rawKey));
  return crypto.subtle.importKey(
    "raw",
    digest,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

function parseEncryptedSecret(encoded: string): {
  iv: Uint8Array<ArrayBuffer>;
  ciphertext: Uint8Array<ArrayBuffer>;
} {
  if (!encoded.startsWith(SECRET_FORMAT_PREFIX)) {
    throw new Error("Malformed encrypted secret: invalid version prefix");
  }
  const parts = encoded.split(":");
  if (parts.length !== 4) {
    throw new Error("Malformed encrypted secret: expected 4 colon-separated segments");
  }
  const [, , ivPart, ciphertextPart] = parts;
  if (!ivPart || !ciphertextPart) {
    throw new Error("Malformed encrypted secret: empty IV or ciphertext segment");
  }

  const iv = fromBase64Url(ivPart);
  if (iv.byteLength !== IV_BYTE_LENGTH) {
    throw new Error(`Malformed encrypted secret: expected ${IV_BYTE_LENGTH}-byte IV`);
  }

  const ciphertext = fromBase64Url(ciphertextPart);
  if (ciphertext.byteLength < GCM_TAG_MIN_BYTES) {
    throw new Error("Malformed encrypted secret: ciphertext shorter than authentication tag");
  }

  return { iv, ciphertext };
}

/**
 * Encrypts a UTF-8 plaintext secret with AES-256-GCM and binds it to `aadContext`.
 * Produces `enc:v1:<base64url(iv12)>:<base64url(ciphertextAndTag)>`.
 */
export async function encryptSecret(
  env: Env,
  plaintext: string,
  aadContext: string
): Promise<string> {
  const key = await deriveEncryptionKey({ env, aadContext });
  const iv = new Uint8Array(new ArrayBuffer(IV_BYTE_LENGTH));
  crypto.getRandomValues(iv);

  const ciphertext = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: TEXT_ENCODER.encode(aadContext),
    },
    key,
    TEXT_ENCODER.encode(plaintext)
  );

  return `${SECRET_FORMAT_PREFIX}${toBase64Url(iv)}:${toBase64Url(new Uint8Array(ciphertext))}`;
}

/**
 * Decrypts a secret produced by `encryptSecret` and verifies its integrity and `aadContext`.
 */
export async function decryptSecret(
  env: Env,
  encoded: string,
  aadContext: string
): Promise<string> {
  const { iv, ciphertext } = parseEncryptedSecret(encoded);
  const key = await deriveEncryptionKey({ env, aadContext });

  try {
    const plaintext = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: TEXT_ENCODER.encode(aadContext),
      },
      key,
      ciphertext
    );
    return TEXT_DECODER.decode(plaintext);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "decryption failed";
    throw new Error(`Failed to decrypt secret: ${detail}`, { cause: error });
  }
}
