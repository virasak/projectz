import { DomainError } from "./errors";

/** Parses a non-negative integer Content-Length header, saturating safe-integer overflow. */
export function parseContentLength(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : Number.MAX_SAFE_INTEGER;
}

/** Reads a byte stream up to `maxBytes`, cancelling and throwing PAYLOAD_TOO_LARGE if exceeded. */
export async function readStreamWithByteLimit(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  payloadLabel = "Request payload"
): Promise<ArrayBuffer> {
  if (stream === null) {
    return new ArrayBuffer(0);
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      if (totalBytes + value.byteLength > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // Ignore cancellation errors so PAYLOAD_TOO_LARGE always surfaces.
        }
        throw new DomainError(
          "PAYLOAD_TOO_LARGE",
          `${payloadLabel} exceeds ${maxBytes} byte limit`
        );
      }
      chunks.push(value);
      totalBytes += value.byteLength;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore releaseLock errors if stream was already errored or cancelled.
    }
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined.buffer;
}
