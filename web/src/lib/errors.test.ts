import { describe, expect, it } from "vitest";
import { isAbortError } from "./errors";

describe("isAbortError", () => {
  it("returns true for a DOMException named AbortError", () => {
    expect(isAbortError(new DOMException("Aborted", "AbortError"))).toBe(true);
  });

  it("returns true for an Error named AbortError", () => {
    const error = new Error("The operation was aborted");
    error.name = "AbortError";
    expect(isAbortError(error)).toBe(true);
  });

  it("returns false for other DOMException and Error instances", () => {
    expect(isAbortError(new DOMException("Missing", "NotFoundError"))).toBe(false);
    expect(isAbortError(new Error("failed"))).toBe(false);
    expect(isAbortError(new TypeError("bad"))).toBe(false);
  });

  it("returns false for plain objects, null, undefined, and primitives", () => {
    expect(isAbortError({ name: "AbortError" })).toBe(false);
    expect(isAbortError(null)).toBe(false);
    expect(isAbortError(undefined)).toBe(false);
    expect(isAbortError("AbortError")).toBe(false);
    expect(isAbortError(0)).toBe(false);
  });
});
