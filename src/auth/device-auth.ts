import {
  DEVICE_AUTH_POP_MAX_SKEW_SECONDS,
  DEVICE_CODE_BYTES,
  DEVICE_USER_CODE_ALPHABET,
  DEVICE_USER_CODE_LENGTH,
  computePublicKeyFingerprint,
  decodeBase64Url,
  encodeBase64Url,
} from "../domain/device-auth";
import { DomainError } from "../lib/errors";
import { logWarn } from "../lib/logger";
import { timingSafeEqualHex } from "./crypto";

const TEXT_ENCODER = new TextEncoder();
const ED25519_SIGNATURE_BYTES = 64;

function toArrayBufferCopy(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
}

export function generateDeviceCode(): string {
  const bytes = new Uint8Array(DEVICE_CODE_BYTES);
  crypto.getRandomValues(bytes);
  return encodeBase64Url(bytes);
}

export function generateUserCode(): string {
  const bytes = new Uint8Array(DEVICE_USER_CODE_LENGTH);
  crypto.getRandomValues(bytes);
  let code = "";
  for (let i = 0; i < DEVICE_USER_CODE_LENGTH; i++) {
    const byte = bytes[i] as number;
    code += DEVICE_USER_CODE_ALPHABET[byte & 31] as string;
  }
  return code;
}

export interface VerifyEd25519ProofParams {
  publicKeySpki: string;
  publicKeyFingerprint: string;
  message: string;
  timestamp: number;
  signature: string;
  nowSeconds?: number;
}

export async function verifyEd25519Proof(
  params: VerifyEd25519ProofParams
): Promise<void> {
  const nowSeconds = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - params.timestamp) > DEVICE_AUTH_POP_MAX_SKEW_SECONDS) {
    throw new DomainError("UNAUTHORIZED", "Proof timestamp is outside allowed skew");
  }

  let spkiBytes: Uint8Array;
  try {
    spkiBytes = decodeBase64Url(params.publicKeySpki);
  } catch {
    // Intentionally not logged: untrusted public key encoding is rejected as 401 UNAUTHORIZED.
    throw new DomainError("UNAUTHORIZED", "Invalid Ed25519 public key encoding");
  }

  const computedFingerprint = await computePublicKeyFingerprint(spkiBytes);
  if (!timingSafeEqualHex(computedFingerprint, params.publicKeyFingerprint)) {
    throw new DomainError("UNAUTHORIZED", "Public key fingerprint mismatch");
  }

  let sigBytes: Uint8Array;
  try {
    sigBytes = decodeBase64Url(params.signature);
  } catch {
    // Intentionally not logged: untrusted signature encoding is rejected as 401 UNAUTHORIZED.
    throw new DomainError("UNAUTHORIZED", "Invalid Ed25519 signature encoding");
  }
  if (sigBytes.byteLength !== ED25519_SIGNATURE_BYTES) {
    throw new DomainError("UNAUTHORIZED", "Invalid Ed25519 signature length");
  }

  const spkiCopy = toArrayBufferCopy(spkiBytes);
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey(
      "spki",
      spkiCopy,
      { name: "Ed25519" },
      false,
      ["verify"]
    );
  } catch (error) {
    logWarn("device_auth_import_key_failed", { error });
    throw new DomainError("UNAUTHORIZED", "Invalid Ed25519 public key");
  }

  const sigCopy = toArrayBufferCopy(sigBytes);
  const msgCopy = toArrayBufferCopy(TEXT_ENCODER.encode(params.message));
  let valid: boolean;
  try {
    valid = await crypto.subtle.verify({ name: "Ed25519" }, key, sigCopy, msgCopy);
  } catch (error) {
    logWarn("device_auth_verify_failed", { error });
    throw new DomainError("UNAUTHORIZED", "Ed25519 signature verification failed");
  }
  if (!valid) {
    throw new DomainError("UNAUTHORIZED", "Invalid Ed25519 proof signature");
  }
}
