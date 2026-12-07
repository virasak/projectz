import type { z } from "zod";
import { DomainError, type DomainErrorCode } from "./errors";

export function parseJsonWithSchema<T>(
  raw: string,
  schema: z.ZodType<T>,
  label: string,
  errorCode: DomainErrorCode = "BAD_REQUEST"
): T {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    throw new DomainError(errorCode, `Invalid JSON stored in ${label}`);
  }
  const parsed = schema.safeParse(decoded);
  if (!parsed.success) {
    throw new DomainError(errorCode, `Invalid schema stored in ${label}`);
  }
  return parsed.data;
}
