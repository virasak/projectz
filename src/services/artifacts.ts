import {
  ALLOWED_MEDIA_CONTENT_TYPES,
  type AllowedMediaContentType,
  MAX_MEDIA_BYTES,
} from "../domain/schemas";
import { generateUlid } from "../domain/ulid";
import { DomainError } from "../lib/errors";

export { MAX_MEDIA_BYTES };

const TEXT_ENCODER = new TextEncoder();
const MEDIA_MIME_EXT: Record<AllowedMediaContentType, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};

function isAllowedMediaContentType(contentType: string): contentType is AllowedMediaContentType {
  return (ALLOWED_MEDIA_CONTENT_TYPES as readonly string[]).includes(contentType);
}

async function sha256HexBytes(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function sanitizePrefix(prefix: string): string {
  const cleaned = prefix.replace(/[^a-zA-Z0-9_-]/g, "-").replace(/-+/g, "-");
  return cleaned || "artifact";
}

function assertValidWorkItemSegment(workItemId: string): void {
  if (!workItemId || workItemId.includes("/") || workItemId.includes("\\") || workItemId.includes("..")) {
    throw new DomainError("BAD_REQUEST", "Invalid work item ID for artifact storage");
  }
}

/** Stores a pre-serialized immutable JSON string artifact in R2 under `artifacts/<workItemId>/<prefix>-<ulid>.json`. */
export async function putImmutableJsonStringArtifact(
  bucket: R2Bucket,
  workItemId: string,
  prefix: string,
  jsonBody: string
): Promise<{ key: string; bytes: number }> {
  assertValidWorkItemSegment(workItemId);
  const safePrefix = sanitizePrefix(prefix);
  const key = `artifacts/${workItemId}/${safePrefix}-${generateUlid()}.json`;
  const bytes = TEXT_ENCODER.encode(jsonBody).byteLength;
  await bucket.put(key, jsonBody, {
    httpMetadata: {
      contentType: "application/json; charset=utf-8",
    },
  });
  return { key, bytes };
}

/** Stores an immutable JSON artifact in R2 under `artifacts/<workItemId>/<prefix>-<ulid>.json`. */
export async function putImmutableJsonArtifact(
  bucket: R2Bucket,
  workItemId: string,
  prefix: string,
  payload: unknown
): Promise<{ key: string; bytes: number }> {
  return putImmutableJsonStringArtifact(bucket, workItemId, prefix, JSON.stringify(payload));
}

/** Fetches an immutable artifact object from R2 after validating the key path. */
export async function getArtifactObject(
  bucket: R2Bucket,
  rawKey: string
): Promise<R2ObjectBody | null> {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawKey).replace(/^\/+/, "");
  } catch {
    throw new DomainError("BAD_REQUEST", "Invalid artifact key encoding");
  }

  if (
    decoded.length === 0 ||
    decoded === "artifacts" ||
    decoded === "artifacts/" ||
    decoded.includes("..") ||
    decoded.includes("\\") ||
    decoded.includes("\0")
  ) {
    throw new DomainError("BAD_REQUEST", "Invalid artifact key");
  }

  const key = decoded.startsWith("artifacts/") ? decoded : `artifacts/${decoded}`;
  if (key.length <= "artifacts/".length) {
    throw new DomainError("BAD_REQUEST", "Invalid artifact key");
  }

  return bucket.get(key);
}

export { readStreamWithByteLimit } from "../lib/http";

/** Stores a public visual media artifact under `media/<workItemId>/<ulid>.<ext>` in R2. */
export async function putPublicMediaArtifact(
  bucket: R2Bucket,
  workItemId: string,
  contentType: string,
  bytes: ArrayBuffer
): Promise<{ key: string; byteSize: number; sha256: string; contentType: string }> {
  assertValidWorkItemSegment(workItemId);
  const normalizedMime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!isAllowedMediaContentType(normalizedMime)) {
    throw new DomainError(
      "BAD_REQUEST",
      `Unsupported media contentType '${contentType}'. Allowed: ${ALLOWED_MEDIA_CONTENT_TYPES.join(", ")}`
    );
  }
  const ext = MEDIA_MIME_EXT[normalizedMime];
  if (bytes.byteLength === 0) {
    throw new DomainError("BAD_REQUEST", "Media payload must not be empty");
  }
  if (bytes.byteLength > MAX_MEDIA_BYTES) {
    const maxMiB = MAX_MEDIA_BYTES / (1024 * 1024);
    throw new DomainError(
      "PAYLOAD_TOO_LARGE",
      `Media payload exceeds ${maxMiB} MiB limit (${bytes.byteLength} bytes)`
    );
  }

  const sha256 = await sha256HexBytes(bytes);
  const key = `media/${workItemId}/${generateUlid()}.${ext}`;
  await bucket.put(key, bytes, {
    httpMetadata: {
      contentType: normalizedMime,
      cacheControl: "public, max-age=31536000, immutable",
    },
  });

  return {
    key,
    byteSize: bytes.byteLength,
    sha256,
    contentType: normalizedMime,
  };
}

/** Fetches a public media object from R2, strictly scoped to the `media/` prefix. */
export async function getPublicMediaObject(
  bucket: R2Bucket,
  rawKey: string
): Promise<R2ObjectBody | null> {
  if (rawKey.includes("..") || rawKey.includes("\\") || rawKey.includes("\0")) {
    throw new DomainError("BAD_REQUEST", "Invalid media key");
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawKey).replace(/^\/+/, "");
  } catch {
    throw new DomainError("BAD_REQUEST", "Invalid media key encoding");
  }

  if (
    decoded.length <= "media/".length ||
    !decoded.startsWith("media/") ||
    decoded.includes("..") ||
    decoded.includes("\\") ||
    decoded.includes("\0")
  ) {
    throw new DomainError("BAD_REQUEST", "Invalid media key");
  }

  return bucket.get(decoded);
}

/** Builds the public URL for a stored media R2 key. */
export function buildPublicMediaUrl(
  env: { R2_PUBLIC_HOST?: string; APP_BASE_URL?: string },
  r2Key: string
): string {
  const normalizedKey = r2Key.replace(/^\/+/, "");
  const publicHost = env.R2_PUBLIC_HOST?.trim().replace(/\/+$/, "");
  if (publicHost) {
    return `${publicHost}/${normalizedKey}`;
  }
  const appBase = env.APP_BASE_URL?.trim().replace(/\/+$/, "");
  if (appBase) {
    return `${appBase}/${normalizedKey}`;
  }
  return `/${normalizedKey}`;
}
