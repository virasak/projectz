import { generateUlid } from "../domain/ulid";
import { DomainError } from "../lib/errors";

const TEXT_ENCODER = new TextEncoder();

function sanitizePrefix(prefix: string): string {
  const cleaned = prefix.replace(/[^a-zA-Z0-9_-]/g, "-").replace(/-+/g, "-");
  return cleaned || "artifact";
}

/** Stores an immutable JSON artifact in R2 under `artifacts/<workItemId>/<prefix>-<ulid>.json`. */
export async function putImmutableJsonArtifact(
  bucket: R2Bucket,
  workItemId: string,
  prefix: string,
  payload: unknown
): Promise<{ key: string; bytes: number }> {
  const safePrefix = sanitizePrefix(prefix);
  const key = `artifacts/${workItemId}/${safePrefix}-${generateUlid()}.json`;
  const body = JSON.stringify(payload);
  const bytes = TEXT_ENCODER.encode(body).byteLength;
  await bucket.put(key, body, {
    httpMetadata: {
      contentType: "application/json; charset=utf-8",
    },
  });
  return { key, bytes };
}

/** Fetches an immutable artifact object from R2 after validating the key path. */
export async function getArtifactObject(
  bucket: R2Bucket,
  rawKey: string
): Promise<R2ObjectBody | null> {
  const decoded = decodeURIComponent(rawKey).replace(/^\/+/, "");
  if (decoded.includes("..")) {
    throw new DomainError("BAD_REQUEST", "Invalid artifact key");
  }
  const key = decoded.startsWith("artifacts/") ? decoded : `artifacts/${decoded}`;
  return bucket.get(key);
}
