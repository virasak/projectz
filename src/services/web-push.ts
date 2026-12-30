import { z } from "zod";
import {
  MAX_PUSH_PAYLOAD_BYTES,
  PushNotificationPayloadSchema,
  type PushNotificationPayload,
  validatePushEndpointUrl,
} from "../domain/notifications";
import { logWarn } from "../lib/logger";

const UTF8_ENCODER = new TextEncoder();
const VAPID_TTL_SECONDS = 12 * 60 * 60;
const PUSH_FETCH_TIMEOUT_MS = 5_000;
const AES128GCM_RECORD_SIZE = 4096;
const P256_UNCOMPRESSED_KEY_BYTES = 65;
const P256_RAW_PRIVATE_KEY_BYTES = 32;
const WEB_PUSH_AUTH_SECRET_BYTES = 16;

const BASE64URL_RE = /^[A-Za-z0-9_-]*={0,2}$/;

const EcP256JwkSchema = z.object({
  kty: z.literal("EC"),
  crv: z.literal("P-256"),
  x: z.string().min(1),
  y: z.string().min(1),
  d: z.string().min(1),
});

export interface VapidConfig {
  publicKey: string;
  privateKey: string;
  subject: string;
}

export interface WebPushEnv {
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  APP_BASE_URL?: string;
  DEV_BYPASS_AUTH?: string;
  PUSH_ALLOWED_HOSTS?: string;
}

export interface WebPushSubscriptionTarget {
  id: string;
  endpoint: string;
  endpointHost?: string;
  p256dh: string;
  auth: string;
}

export interface WebPushDeliveryResult {
  ok: boolean;
  status: number | null;
  expired: boolean;
  error: string | null;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function base64UrlToBytes(input: string): Uint8Array<ArrayBuffer> {
  const trimmed = input.trim();
  if (trimmed.length === 0 || !BASE64URL_RE.test(trimmed)) {
    throw new Error("Invalid base64url encoding");
  }
  const normalized = trimmed.replace(/-/g, "+").replace(/_/g, "/");
  const paddingLength = (4 - (normalized.length % 4)) % 4;
  const padded = `${normalized}${"=".repeat(paddingLength)}`;
  const binary = atob(padded);
  const buffer = new ArrayBuffer(binary.length);
  const out = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function concatBytes(...chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.byteLength;
  }
  const buffer = new ArrayBuffer(total);
  const out = new Uint8Array(buffer);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function utf8Bytes(value: string): Uint8Array<ArrayBuffer> {
  const encoded = UTF8_ENCODER.encode(value);
  const buffer = new ArrayBuffer(encoded.byteLength);
  const out = new Uint8Array(buffer);
  out.set(encoded);
  return out;
}

export function validateWebPushClientKeys(
  p256dh: string,
  auth: string
): { ok: true } | { ok: false; reason: string } {
  let pubBytes: Uint8Array<ArrayBuffer>;
  try {
    pubBytes = base64UrlToBytes(p256dh);
  } catch {
    return { ok: false, reason: "Subscription p256dh key must be valid base64url" };
  }
  if (pubBytes.byteLength !== P256_UNCOMPRESSED_KEY_BYTES || pubBytes[0] !== 0x04) {
    return {
      ok: false,
      reason: "Subscription p256dh key must be a 65-byte uncompressed P-256 public key",
    };
  }

  let authBytes: Uint8Array<ArrayBuffer>;
  try {
    authBytes = base64UrlToBytes(auth);
  } catch {
    return { ok: false, reason: "Subscription auth secret must be valid base64url" };
  }
  if (authBytes.byteLength !== WEB_PUSH_AUTH_SECRET_BYTES) {
    return { ok: false, reason: "Subscription auth secret must be 16 bytes" };
  }

  return { ok: true };
}

export function getVapidConfig(env: WebPushEnv): VapidConfig | null {
  const publicKey = env.VAPID_PUBLIC_KEY?.trim() ?? "";
  const privateKey = env.VAPID_PRIVATE_KEY?.trim() ?? "";
  if (publicKey.length === 0 || privateKey.length === 0) {
    return null;
  }
  const subject =
    env.VAPID_SUBJECT?.trim() || env.APP_BASE_URL?.trim() || "mailto:admin@localhost";
  return { publicKey, privateKey, subject };
}

async function importVapidPrivateKey(config: VapidConfig): Promise<CryptoKey> {
  const rawPrivate = config.privateKey.trim();
  if (rawPrivate.startsWith("{")) {
    const parsedJson: unknown = JSON.parse(rawPrivate);
    const jwk = EcP256JwkSchema.parse(parsedJson);
    return crypto.subtle.importKey(
      "jwk",
      { ...jwk, key_ops: ["sign"], ext: false },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"]
    );
  }

  const privateBytes = base64UrlToBytes(rawPrivate);
  if (privateBytes.byteLength === P256_RAW_PRIVATE_KEY_BYTES) {
    const publicBytes = base64UrlToBytes(config.publicKey);
    if (publicBytes.byteLength !== P256_UNCOMPRESSED_KEY_BYTES || publicBytes[0] !== 0x04) {
      throw new Error("VAPID public key must be a 65-byte uncompressed P-256 key");
    }
    const x = publicBytes.subarray(1, 33);
    const y = publicBytes.subarray(33, 65);
    return crypto.subtle.importKey(
      "jwk",
      {
        kty: "EC",
        crv: "P-256",
        x: bytesToBase64Url(x),
        y: bytesToBase64Url(y),
        d: bytesToBase64Url(privateBytes),
        key_ops: ["sign"],
        ext: false,
      },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"]
    );
  }

  return crypto.subtle.importKey(
    "pkcs8",
    privateBytes,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"]
  );
}

export async function createVapidAuthHeader(
  endpointOrigin: string,
  config: VapidConfig,
  nowSeconds = Math.floor(Date.now() / 1000)
): Promise<string> {
  const headerB64 = bytesToBase64Url(utf8Bytes(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claimsB64 = bytesToBase64Url(
    utf8Bytes(
      JSON.stringify({
        aud: endpointOrigin,
        exp: nowSeconds + VAPID_TTL_SECONDS,
        sub: config.subject,
      })
    )
  );
  const unsignedToken = `${headerB64}.${claimsB64}`;
  const signingKey = await importVapidPrivateKey(config);
  // Web Crypto ECDSA P-256 produces raw IEEE P1363 r||s (64 bytes), matching JWT ES256.
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    signingKey,
    utf8Bytes(unsignedToken)
  );
  return `vapid t=${unsignedToken}.${bytesToBase64Url(new Uint8Array(signature))}, k=${config.publicKey}`;
}

function isCryptoKeyPair(value: CryptoKey | CryptoKeyPair): value is CryptoKeyPair {
  return "publicKey" in value && "privateKey" in value;
}

async function deriveEcdhBits(
  privateKey: CryptoKey,
  publicKey: CryptoKey,
  length: number
): Promise<ArrayBuffer> {
  // @cloudflare/workers-types v5 generates `$public` instead of `public` on SubtleCryptoDeriveKeyAlgorithm.
  const algorithm = { name: "ECDH", public: publicKey } as SubtleCryptoDeriveKeyAlgorithm;
  return crypto.subtle.deriveBits(algorithm, privateKey, length);
}

export async function encryptWebPushPayload(
  plaintext: string,
  p256dhBase64Url: string,
  authBase64Url: string
): Promise<Uint8Array<ArrayBuffer>> {
  const clientPublicBytes = base64UrlToBytes(p256dhBase64Url);
  if (
    clientPublicBytes.byteLength !== P256_UNCOMPRESSED_KEY_BYTES ||
    clientPublicBytes[0] !== 0x04
  ) {
    throw new Error("Invalid client P-256 public key");
  }
  const authSecret = base64UrlToBytes(authBase64Url);
  if (authSecret.byteLength !== WEB_PUSH_AUTH_SECRET_BYTES) {
    throw new Error("Invalid client auth secret");
  }

  const clientKey = await crypto.subtle.importKey(
    "raw",
    clientPublicBytes,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    []
  );

  const generated = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"]
  );
  if (!isCryptoKeyPair(generated)) {
    throw new Error("Expected ECDH key pair");
  }
  const exportedAsPublic = await crypto.subtle.exportKey("raw", generated.publicKey);
  if (!(exportedAsPublic instanceof ArrayBuffer)) {
    throw new Error("Expected raw ArrayBuffer for ephemeral public key");
  }
  const asPublicBytes = new Uint8Array(exportedAsPublic);
  const sharedSecretBits = await deriveEcdhBits(generated.privateKey, clientKey, 256);

  const salt = new Uint8Array(new ArrayBuffer(16));
  crypto.getRandomValues(salt);

  const keyInfo = concatBytes(utf8Bytes("WebPush: info\0"), clientPublicBytes, asPublicBytes);
  const sharedSecretKey = await crypto.subtle.importKey(
    "raw",
    sharedSecretBits,
    "HKDF",
    false,
    ["deriveBits"]
  );
  const ikmBits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: authSecret, info: keyInfo },
    sharedSecretKey,
    256
  );

  const ikmKey = await crypto.subtle.importKey("raw", ikmBits, "HKDF", false, ["deriveBits"]);
  const cekBits = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt,
      info: utf8Bytes("Content-Encoding: aes128gcm\0"),
    },
    ikmKey,
    128
  );
  const nonceBits = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt,
      info: utf8Bytes("Content-Encoding: nonce\0"),
    },
    ikmKey,
    96
  );

  const cek = await crypto.subtle.importKey("raw", cekBits, { name: "AES-GCM" }, false, [
    "encrypt",
  ]);
  const paddedPlaintext = concatBytes(utf8Bytes(plaintext), new Uint8Array([0x02]));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonceBits }, cek, paddedPlaintext)
  );

  const header = new Uint8Array(new ArrayBuffer(16 + 4 + 1 + asPublicBytes.byteLength));
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, AES128GCM_RECORD_SIZE, false);
  header[20] = asPublicBytes.byteLength;
  header.set(asPublicBytes, 21);

  return concatBytes(header, ciphertext);
}

function sanitizePushError(
  error: unknown,
  secrets: { endpoint: string; p256dh: string; auth: string }
): string {
  const raw = error instanceof Error ? `${error.name}: ${error.message}` : "Push delivery error";
  let cleaned = raw;
  for (const secret of [secrets.endpoint, secrets.p256dh, secrets.auth]) {
    if (secret.length > 0 && cleaned.includes(secret)) {
      cleaned = cleaned.split(secret).join("[redacted]");
    }
  }
  cleaned = cleaned.replace(/https?:\/\/\S+/g, "[redacted-url]").replace(/\s+/g, " ").trim();
  return cleaned.length > 200 ? `${cleaned.slice(0, 199)}…` : cleaned;
}

export async function sendWebPushNotification(
  subscription: WebPushSubscriptionTarget,
  payload: PushNotificationPayload,
  env: WebPushEnv,
  fetchImpl: typeof fetch = fetch
): Promise<WebPushDeliveryResult> {
  const validated = validatePushEndpointUrl(subscription.endpoint, env);
  if (!validated.ok) {
    logWarn("web_push_rejected_endpoint", {
      subscriptionId: subscription.id,
      endpointHost: subscription.endpointHost ?? "invalid",
      status: null,
      error: validated.reason,
    });
    return { ok: false, status: null, expired: false, error: validated.reason };
  }

  const vapidConfig = getVapidConfig(env);
  if (!vapidConfig) {
    return {
      ok: false,
      status: null,
      expired: false,
      error: "Web Push is not configured",
    };
  }

  const parsedPayload = PushNotificationPayloadSchema.safeParse(payload);
  if (!parsedPayload.success) {
    return { ok: false, status: null, expired: false, error: "Invalid push payload schema" };
  }

  const serializedPayload = JSON.stringify(parsedPayload.data);
  if (UTF8_ENCODER.encode(serializedPayload).byteLength > MAX_PUSH_PAYLOAD_BYTES) {
    return {
      ok: false,
      status: null,
      expired: false,
      error: `Push payload exceeds ${MAX_PUSH_PAYLOAD_BYTES} bytes`,
    };
  }

  try {
    const authHeader = await createVapidAuthHeader(validated.url.origin, vapidConfig);
    const body = await encryptWebPushPayload(
      serializedPayload,
      subscription.p256dh,
      subscription.auth
    );
    const response = await fetchImpl(validated.url.toString(), {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(PUSH_FETCH_TIMEOUT_MS),
      headers: {
        Authorization: authHeader,
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        TTL: "86400",
        Urgency: parsedPayload.data.urgency,
      },
      body,
    });

    if (response.status >= 200 && response.status < 300) {
      return { ok: true, status: response.status, expired: false, error: null };
    }

    const expired = response.status === 404 || response.status === 410;
    const error = `HTTP ${response.status}`;
    logWarn("web_push_delivery_failed", {
      subscriptionId: subscription.id,
      endpointHost: validated.host,
      status: response.status,
      error,
    });
    return { ok: false, status: response.status, expired, error };
  } catch (error) {
    const sanitized = sanitizePushError(error, {
      endpoint: subscription.endpoint,
      p256dh: subscription.p256dh,
      auth: subscription.auth,
    });
    logWarn("web_push_delivery_error", {
      subscriptionId: subscription.id,
      endpointHost: validated.host,
      status: null,
      error: sanitized,
    });
    return { ok: false, status: null, expired: false, error: sanitized };
  }
}
