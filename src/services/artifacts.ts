import { generateUlid } from "../domain/ulid";
import { DomainError } from "../lib/errors";

const TEXT_ENCODER = new TextEncoder();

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
